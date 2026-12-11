import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '../../config.js';
import { ExecHostRegistry, ExecHostUnavailableError } from './index.js';
import { HostTunnels, classifyMasterFailure, type MasterSpawn } from './tunnels.js';
import { FAST_MS, killFifoRescuers, plantFifo } from './fifo.fixture.js';

let dir: string | undefined;
let mount: string;

function setup(): { reg: ExecHostRegistry; config: Config } {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tun-'));
  dir = d;
  mount = path.join(d, 'mnt');
  const dataDir = path.join(d, 'data');
  fs.mkdirSync(path.join(mount, 'runtime'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'exec-hosts.json'),
    JSON.stringify({
      hosts: [
        {
          id: 'exec-1',
          ssh: { target: 'agent@exec-1', keyPath: '/keys/k' },
          mount,
          hostRoot: '/srv/x',
          home: '/home/agent',
          remotePorts: { mcp: 20010, hook: 20011 },
        },
      ],
    }),
  );
  const config = {
    agentTransport: 'local',
    dataDir,
    workspaceRoot: '/workspace',
    hookToken: 't',
    mcpPort: 8788,
    projectName: 'p',
  } as unknown as Config;
  return { reg: new ExecHostRegistry(config), config };
}

/** A master "process" that exits with `code`, after writing `stderr` to its fd. */
function fakeMaster(results: Array<{ code: number; stderr?: string }>, calls: string[][]): MasterSpawn {
  return (args, fd) => {
    calls.push(args);
    const r = results.shift() ?? { code: 0 };
    if (r.stderr) fs.writeSync(fd, r.stderr);
    const ee = new EventEmitter() as ChildProcess;
    setImmediate(() => ee.emit('exit', r.code));
    return ee;
  };
}

const listener = { ensureStarted: async () => 41234 };

/**
 * A healthy host, simulated: it sees the server's marker under the test mount
 * (the export), writes its own, answers both forwards, has claude only.
 */
function healthyHost(extra: { seed?: string; facts?: string[]; mount?: string } = {}) {
  return async (_h: unknown, input: { argv: string[] }) => {
    const script = input.argv[2] ?? '';
    const nonce = /host-([a-z0-9-]+)/.exec(script)?.[1] ?? '';
    const hd = path.join(extra.mount ?? mount, 'runtime', '.health');
    const seen = fs.existsSync(path.join(hd, `server-${nonce}`));
    fs.writeFileSync(path.join(hd, `host-${nonce}`), nonce);
    const lines = [
      'chk\thostWrite\tok',
      `chk\tserverMarker\t${seen ? 'ok' : 'missing'}`,
      'chk\ttunnel.mcp\t404',
      'chk\ttunnel.hook\t404',
      ...(extra.facts ?? []),
      'bin\tclaude\t/home/agent/.local/bin/claude\t2.1.0 (Claude Code)',
      'bin\tcodex\t\t',
      '__SWARM_OS_SEED_BEGIN__',
      extra.seed ?? '{"userID":"u"}',
      '__SWARM_OS_SEED_END__',
      '__SWARM_OS_CHECK_OK__',
    ];
    return { code: 0, timedOut: false, stderr: '', stdout: lines.join('\n') };
  };
}

/** A mount table where the test's export is its own `nosymfollow` mount. */
const safeMounts = (): string =>
  `22 1 0:21 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n` +
  `90 22 0:50 / ${mount} rw,nosuid,nodev,nosymfollow,noatime shared:2 - nfs4 h:/srv/x rw\n`;

afterEach(() => {
  killFifoRescuers();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe('classifyMasterFailure', () => {
  it('reads ssh stderr', () => {
    expect(classifyMasterFailure('Error: remote port forwarding failed for listen port 20010')).toBe('port-in-use');
    expect(classifyMasterFailure('agent@h: Permission denied (publickey).')).toBe('auth');
    expect(classifyMasterFailure('ssh: connect to host h port 22: Connection timed out')).toBe('unreachable');
  });
});

describe('HostTunnels.ensureReady', () => {
  it('starts the master with both forwards, checks the host, writes a forced-onboarded seed, marks ok', async () => {
    const { reg, config } = setup();
    const calls: string[][] = [];
    const execs: string[][] = [];
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }], calls),
      // -O exit (stale), then -O check
      runSsh: async (args) => ({ code: args.includes('check') ? 0 : 255, stderr: '' }),
      hostExec: async (h, input) => {
        execs.push(input.argv);
        return healthyHost({ seed: '{"userID":"u","hasCompletedOnboarding":false}' })(h, input);
      },
      sleep: async () => undefined,
      mountInfo: safeMounts,
    });
    const host = reg.require('exec-1');
    await t.ensureReady(host);
    expect(reg.health('exec-1').state).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('127.0.0.1:20010:127.0.0.1:8788');
    expect(calls[0]).toContain('127.0.0.1:20011:127.0.0.1:41234');
    expect(execs[0]?.[0]).toBe('bash');
    const seed = JSON.parse(fs.readFileSync(path.join(mount, 'runtime', 'seed', 'claude.json'), 'utf8'));
    expect(seed).toEqual({ userID: 'u', hasCompletedOnboarding: true });

    // Within the TTL and with the master answering: no new master, no prepare.
    await t.ensureReady(host);
    expect(calls).toHaveLength(1);
    expect(execs).toHaveLength(1);
  });

  it('retries through "port in use" (stale forwards after a blip), then succeeds', async () => {
    const { reg, config } = setup();
    const calls: string[][] = [];
    const sleeps: number[] = [];
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster(
        [
          { code: 255, stderr: 'Error: remote port forwarding failed for listen port 20010\n' },
          { code: 255, stderr: 'Error: remote port forwarding failed for listen port 20010\n' },
          { code: 0 },
        ],
        calls,
      ),
      runSsh: async () => ({ code: 255, stderr: '' }),
      hostExec: healthyHost(),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      mountInfo: safeMounts,
    });
    await t.ensureReady(reg.require('exec-1'), { budgetMs: 60_000 });
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([2_000, 4_000]);
    expect(reg.health('exec-1').state).toBe('ok');
  });

  it('gives up as `tunnel-down: port in use` past the budget; auth failures are immediate', async () => {
    const { reg, config } = setup();
    const busy = { code: 255, stderr: 'Error: remote port forwarding failed for listen port 20010\n' };
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([busy, busy, busy, busy], []),
      runSsh: async () => ({ code: 255, stderr: '' }),
      sleep: async () => undefined,
      mountInfo: safeMounts,
    });
    await expect(t.ensureReady(reg.require('exec-1'), { budgetMs: 3_000 })).rejects.toThrow(
      'tunnel-down: port in use',
    );
    expect(reg.health('exec-1')).toMatchObject({ state: 'down', reason: 'tunnel-down: port in use' });

    const calls: string[][] = [];
    const t2 = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 255, stderr: 'agent@exec-1: Permission denied (publickey).\n' }], calls),
      runSsh: async () => ({ code: 255, stderr: '' }),
      sleep: async () => undefined,
      mountInfo: safeMounts,
    });
    await expect(t2.ensureReady(reg.require('exec-1'), { retry: true })).rejects.toBeInstanceOf(
      ExecHostUnavailableError,
    );
    expect(calls).toHaveLength(1);
    expect(reg.health('exec-1').reason).toMatch(/^auth:/);
  });

  it('a failed check round trip marks the host down', async () => {
    const { reg, config } = setup();
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }], []),
      runSsh: async () => ({ code: 255, stderr: '' }),
      hostExec: async () => ({ code: 255, timedOut: false, stderr: 'Connection closed', stdout: '' }),
      sleep: async () => undefined,
      mountInfo: safeMounts,
    });
    await expect(t.ensureReady(reg.require('exec-1'))).rejects.toThrow(/host check/);
    expect(reg.health('exec-1').state).toBe('down');
  });

  it('noteTransportLost closes the guard at once; the supervision poll notices a dead master', async () => {
    const { reg, config } = setup();
    let alive = true;
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }], []),
      runSsh: async (args) => ({ code: args.includes('check') && alive ? 0 : 255, stderr: '' }),
      hostExec: healthyHost(),
      sleep: async () => undefined,
      mountInfo: safeMounts,
    });
    await t.ensureReady(reg.require('exec-1'));
    alive = false;
    await t._pollOnce();
    expect(reg.health('exec-1')).toMatchObject({ state: 'down', reason: 'tunnel-down: master exited' });
    reg.setHealth('exec-1', 'ok');
    t.noteTransportLost('exec-1');
    expect(reg.health('exec-1')).toMatchObject({ state: 'down', reason: 'transport-lost' });
    await t.stopAll();
  });

  it('full check: a host that does not see the server marker is down; no CLI = degraded; down fails fast', async () => {
    const { reg, config } = setup();
    let execs = 0;
    const blind = async (h: unknown, input: { argv: string[] }) => {
      execs++;
      const r = await healthyHost()(h, input);
      return { ...r, stdout: r.stdout.replace('serverMarker\tok', 'serverMarker\tmissing') };
    };
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }], []),
      runSsh: async (args) => ({ code: args.includes('check') ? 0 : 255, stderr: '' }),
      hostExec: blind,
      sleep: async () => undefined,
      mountInfo: safeMounts,
    });
    const host = reg.require('exec-1');
    await expect(t.ensureReady(host)).rejects.toThrow(/mount-mismatch/);
    expect(reg.health('exec-1').details?.mount).toEqual({
      hostWritable: true,
      serverToHost: false,
      hostToServer: true,
    });
    // Within DOWN_RETRY_MS an ordinary caller gets the cached reason, no new round trip.
    await expect(t.ensureReady(host)).rejects.toThrow(/mount-mismatch/);
    expect(execs).toBe(1);

    const t2 = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }], []),
      runSsh: async (args) => ({ code: args.includes('check') ? 0 : 255, stderr: '' }),
      hostExec: async (h, input) => {
        const r = await healthyHost()(h, input);
        return { ...r, stdout: r.stdout.replace(/bin\tclaude\t[^\n]*/, 'bin\tclaude\t\t') };
      },
      sleep: async () => undefined,
      mountInfo: safeMounts,
    });
    await t2.ensureReady(host, { force: true });
    expect(reg.health('exec-1')).toMatchObject({ state: 'degraded', reason: 'no provider CLI found on the host (bash -lc)' });
    // Degraded is usable.
    expect(() => reg.assertUsable(host)).not.toThrow();
    await t.stopAll();
    await t2.stopAll();
  });

  it('refuses an export mounted without nosymfollow, before any prepare (B1)', async () => {
    const { reg, config } = setup();
    const execs: string[][] = [];
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }], []),
      runSsh: async () => ({ code: 255, stderr: '' }),
      hostExec: async (h, input) => {
        execs.push(input.argv);
        return healthyHost()(h, input);
      },
      sleep: async () => undefined,
      mountInfo: () => safeMounts().replace('rw,nosuid,nodev,nosymfollow,noatime', 'rw,nosuid,nodev,noatime'),
    });
    await expect(t.ensureReady(reg.require('exec-1'))).rejects.toThrow(/without nosymfollow/);
    expect(reg.health('exec-1').state).toBe('down');
    expect(execs).toHaveLength(0);
  });

  it('never replaces a live master after an exit 255; confirmTransportLoss tells a crash from a loss (M1)', async () => {
    const { reg, config } = setup();
    const calls: string[][] = [];
    const ctl: string[] = [];
    let alive = true;
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }, { code: 0 }], calls),
      runSsh: async (args) => {
        ctl.push(args[args.indexOf('-O') + 1] ?? '');
        return { code: args.includes('check') && alive ? 0 : 255, stderr: '' };
      },
      hostExec: healthyHost(),
      sleep: async () => undefined,
      mountInfo: safeMounts,
    });
    const host = reg.require('exec-1');
    await t.ensureReady(host);
    expect(calls).toHaveLength(1);
    // A session's ssh exits 255 (remote command killed) — the master is fine.
    t.noteTransportLost('exec-1');
    expect(reg.health('exec-1').state).toBe('down');
    expect(await t.confirmTransportLoss(host)).toBe(false);
    expect(reg.health('exec-1').state).toBe('ok');
    t.noteTransportLost('exec-1');
    // A spawn right after the loss fails fast; the resume loop retries.
    await expect(t.ensureReady(host)).rejects.toThrow('transport-lost');
    await t.ensureReady(host, { retry: true });
    // The live master was kept: no second master, no `-O exit` after the first.
    expect(calls).toHaveLength(1);
    expect(ctl.filter((c) => c === 'exit')).toHaveLength(1);
    // A real loss: the master is gone.
    alive = false;
    t.noteTransportLost('exec-1');
    expect(await t.confirmTransportLoss(host)).toBe(true);
    expect(reg.health('exec-1')).toMatchObject({ state: 'down', reason: 'transport-lost' });
    await t.stopAll();
  });

  it('an exit 255 on a host already down keeps its reason, even with a live master (M2)', async () => {
    const { reg, config } = setup();
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }], []),
      runSsh: async (args) => ({ code: args.includes('check') ? 0 : 255, stderr: '' }),
      hostExec: healthyHost(),
      sleep: async () => undefined,
      mountInfo: safeMounts,
    });
    const host = reg.require('exec-1');
    await t.ensureReady(host);
    // The host went down for a reason of its own (an unsafe remount)…
    reg.setHealth('exec-1', 'down', 'mount-unsafe: /mnt is mounted without nodev');
    // …then an agent crashes there; the master still answers.
    t.noteTransportLost('exec-1');
    expect(reg.health('exec-1').reason).toMatch(/^mount-unsafe/);
    expect(await t.confirmTransportLoss(host)).toBe(false);
    expect(reg.health('exec-1')).toMatchObject({ state: 'down', reason: 'mount-unsafe: /mnt is mounted without nodev' });
    await t.stopAll();
  });

  it('a master replaced since the session spawned makes its exit 255 a transport loss', async () => {
    const { reg, config } = setup();
    let alive = true;
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }, { code: 0 }], []),
      runSsh: async (args) => ({ code: args.includes('check') && alive ? 0 : 255, stderr: '' }),
      hostExec: healthyHost(),
      sleep: async () => undefined,
      mountInfo: safeMounts,
    });
    const host = reg.require('exec-1');
    await t.ensureReady(host);
    const gen = t.masterGeneration('exec-1');
    expect(gen).toBe(1);
    // The link drops; a concurrent spawn re-creates the master before this
    // session's exit is examined.
    t.noteTransportLost('exec-1');
    alive = false;
    const restarting = t.ensureReady(host, { retry: true });
    alive = true;
    await restarting;
    expect(t.masterGeneration('exec-1')).toBe(2);
    expect(await t.confirmTransportLoss(host, gen)).toBe(true);
    // A session spawned under the new master: its exit 255 is a crash.
    t.noteTransportLost('exec-1');
    expect(await t.confirmTransportLoss(host, 2)).toBe(false);
    expect(reg.health('exec-1').state).toBe('ok');
    await t.stopAll();
  });

  it('a FIFO the host plants as its marker fails the check fast, no worker pinned', async () => {
    const { reg, config } = setup();
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }], []),
      runSsh: async (args) => ({ code: args.includes('check') ? 0 : 255, stderr: '' }),
      hostExec: async (h, input) => {
        const r = await healthyHost()(h, input);
        const nonce = /host-([a-z0-9-]+)/.exec(input.argv[2] ?? '')?.[1] ?? '';
        const marker = path.join(mount, 'runtime', '.health', `host-${nonce}`);
        fs.rmSync(marker);
        plantFifo(marker);
        return r;
      },
      sleep: async () => undefined,
      mountInfo: safeMounts,
    });
    const t0 = Date.now();
    await expect(t.ensureReady(reg.require('exec-1'))).rejects.toBeInstanceOf(ExecHostUnavailableError);
    expect(Date.now() - t0).toBeLessThan(FAST_MS);
    expect(reg.health('exec-1').details?.mount?.hostToServer).toBe(false);
    await t.stopAll();
  });

  it('closes the master of a host removed or disabled in the file, unless sessions still use it', async () => {
    const { reg, config } = setup();
    const file = path.join(config.dataDir, 'exec-hosts.json');
    const def = JSON.parse(fs.readFileSync(file, 'utf8')) as { hosts: Array<Record<string, unknown>> };
    const second = { ...def.hosts[0], id: 'exec-2', mount: `${mount}-2`, remotePorts: { mcp: 20020, hook: 20021 } };
    fs.mkdirSync(path.join(`${mount}-2`, 'runtime'), { recursive: true });
    const write = (hosts: Array<Record<string, unknown>>): void => {
      fs.writeFileSync(file, JSON.stringify({ hosts }));
      // A distinct mtime even on a coarse-grained filesystem.
      const at = new Date(Date.now() + Math.floor(Math.random() * 1e6));
      fs.utimesSync(file, at, at);
    };
    write([def.hosts[0] as Record<string, unknown>, second]);
    const exits: string[] = [];
    let live = 1;
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }, { code: 0 }], []),
      runSsh: async (args) => {
        if (args.includes('exit')) exits.push(args.find((a) => a.startsWith('ControlPath=')) ?? '');
        return { code: args.includes('check') ? 0 : 255, stderr: '' };
      },
      hostExec: (h, input) => healthyHost({ mount: h.id === 'exec-2' ? `${mount}-2` : mount })(h, input),
      sleep: async () => undefined,
      mountInfo: () =>
        safeMounts() + `91 22 0:51 / ${mount}-2 rw,nosuid,nodev,nosymfollow shared:3 - nfs4 h:/srv/y rw\n`,
      liveSessions: (id) => (id === 'exec-2' ? live : 0),
    });
    await t.ensureReady(reg.require('exec-1'));
    await t.ensureReady(reg.require('exec-2'));
    exits.length = 0; // the start-up `-O exit` of each (stale-master policy)

    // exec-2 removed while a session still uses it: kept.
    write([def.hosts[0] as Record<string, unknown>]);
    await t.retireRemovedMasters();
    expect(exits).toHaveLength(0);
    // Its last session is gone: closed at the next pass.
    live = 0;
    await t.retireRemovedMasters();
    expect(exits).toHaveLength(1);
    expect(exits[0]).toContain('exec-2');

    // exec-1 disabled: closed through the file-change notification alone.
    write([{ ...(def.hosts[0] as Record<string, unknown>), enabled: false }]);
    reg.listRemote();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(exits).toHaveLength(2);
    expect(exits[1]).toContain('exec-1');
    await t.stopAll();
  });

  it('ensureReady refuses a host whose master is being retired (stale host object)', async () => {
    const { reg, config } = setup();
    const file = path.join(config.dataDir, 'exec-hosts.json');
    let releaseExit: () => void = () => undefined;
    let exitStarted = false;
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }], []),
      runSsh: async (args) => {
        if (args.includes('exit') && exitStarted === false && retiring) {
          exitStarted = true;
          await new Promise<void>((r) => (releaseExit = r));
          return { code: 0, stderr: '' };
        }
        return { code: args.includes('check') ? 0 : 255, stderr: '' };
      },
      hostExec: healthyHost({ mount }),
      sleep: async () => undefined,
      mountInfo: () => safeMounts(),
    });
    let retiring = false;
    const stale = reg.require('exec-1');
    await t.ensureReady(stale);
    retiring = true;
    fs.writeFileSync(file, JSON.stringify({ hosts: [] }));
    const at = new Date(Date.now() + 5_000);
    fs.utimesSync(file, at, at);
    const retire = t.retireRemovedMasters();
    for (let i = 0; i < 5 && !exitStarted; i++) await new Promise((r) => setImmediate(r));
    expect(exitStarted).toBe(true);
    await expect(t.ensureReady(stale)).rejects.toThrow(/being retired/);
    releaseExit();
    await retire;
    await t.stopAll();
  });

  it('shutdown closes every master it started, including a removed host kept for its sessions', async () => {
    const { reg, config } = setup();
    const file = path.join(config.dataDir, 'exec-hosts.json');
    const exits: string[] = [];
    const t = new HostTunnels(reg, config, {
      hookListener: listener,
      spawnMaster: fakeMaster([{ code: 0 }], []),
      runSsh: async (args) => {
        if (args.includes('exit')) exits.push(args.join(' '));
        return { code: args.includes('check') ? 0 : 255, stderr: '' };
      },
      hostExec: healthyHost(),
      sleep: async () => undefined,
      mountInfo: safeMounts,
      liveSessions: () => 1,
    });
    await t.ensureReady(reg.require('exec-1'));
    exits.length = 0;
    fs.writeFileSync(file, JSON.stringify({ hosts: [] }));
    const at = new Date(Date.now() + 5_000);
    fs.utimesSync(file, at, at);
    expect(reg.listRemote()).toHaveLength(0);
    await t.retireRemovedMasters();
    expect(exits).toHaveLength(0);
    await t.stopAll();
    expect(exits).toHaveLength(1);
    expect(exits[0]).toContain('exec-1');
  });

  it('killOrphans runs the kill script and reports what remains', async () => {
    const { reg, config } = setup();
    const scripts: string[] = [];
    const t = new HostTunnels(reg, config, {
      hostExec: async (_h, input) => {
        scripts.push(input.argv[2] ?? '');
        return { code: 0, timedOut: false, stderr: '', stdout: 'remaining=0\n' };
      },
    });
    expect(await t.killOrphans(reg.require('exec-1'), 's1')).toBe(0);
    expect(scripts[0]).toContain("F='/srv/x/runtime/pids/s1'");
    expect(scripts[0]).toContain("M='SWARM_OS_SESSION_ID=s1'");
    // Built-in host: nothing to do.
    expect(await t.killOrphans(reg.builtin, 's1')).toBe(0);
    expect(scripts).toHaveLength(1);
  });
});
