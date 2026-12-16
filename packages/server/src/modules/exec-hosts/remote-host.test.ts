import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * A team on a USER-DEFINED exec host (docs/internal/plans/plan_exec_hosts.md,
 * Lot 2), end to end inside the server: what is spawned (the ssh client argv +
 * remote command), what is written under the host's mount, what is refused, and
 * the transport-lost path (classification, guard, in-place resume).
 *
 * The snapshot (`__snapshots__/remote-host.txt`) is the remote twin of
 * `builtin-freeze.*.txt`: a change to it changes what an agent on a remote host
 * sees, and must be deliberate.
 */

const spawned = vi.hoisted(() => [] as Array<{ file: string; args: string[] }>);
/** > 0: the next spawns throw synchronously (a failed respawn). */
const ptyFail = vi.hoisted(() => ({ count: 0 }));

vi.mock('node-pty', () => ({
  spawn: (file: string, args: string[]) => {
    if (ptyFail.count > 0) {
      ptyFail.count--;
      throw new Error('pty spawn failed (test)');
    }
    spawned.push({ file, args: [...args] });
    return {
      pid: 4242,
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
      write: () => undefined,
      resize: () => undefined,
      kill: () => undefined,
    };
  },
}));

vi.mock('../orchestrator/preamble.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../orchestrator/preamble.js')>();
  return { ...actual, buildPreamble: () => '<PREAMBLE>' };
});

import { Orchestrator, STOP_ORPHAN_KILL_DELAY_MS } from '../orchestrator/index.js';
import { FakeAgentProcess } from '../orchestrator/agent-process.js';
import type { Session } from '../orchestrator/session.js';
import type { Config } from '../../config.js';
import { ExecHostCapacityError, ExecHostRegistry, ExecHostUnavailableError } from './index.js';
import { NoOpPersistence, sessionToRow } from '../orchestrator/persistence.js';
import type { SessionRow } from '../db/index.js';
import type { HostTunnels } from './tunnels.js';
import { FAST_MS, killFifoRescuers, plantFifo } from './fifo.fixture.js';
import { eventBus, type SwarmEvent } from '../../events.js';

let tmpRoot: string;
let mount: string;
const openOrchs: Orchestrator[] = [];
const ORCH_ID = '00000000-0000-4000-8000-000000000002';

function makeConfig(): Config {
  const dataDir = path.join(tmpRoot, 'data');
  const cfg = {
    port: 8787,
    hookUrl: 'http://127.0.0.1:8787',
    mcpPort: 8788,
    projectName: 'test',
    defaultModel: 'claude-opus-4-8',
    defaultEffort: 'high',
    defaultPermissionMode: 'bypassPermissions',
    defaultProvider: 'claude',
    maxOrchestrators: 10,
    maxPromptSizeBytes: 64 * 1024,
    workspaceRoot: path.join(tmpRoot, 'workspace'),
    dataDir,
    logsDir: path.join(dataDir, 'logs'),
    mcpRuntimeDir: path.join(tmpRoot, 'tmp-swarm-os'),
    claudeSourceDir: path.join(tmpRoot, 'claude-source'),
    claudeRuntimeDir: path.join(dataDir, '.claude-runtime'),
    claudeJsonSource: null,
    maxWorkersPerOrch: 5,
    maxMessageSizeBytes: 1024,
    maxInboxSize: 100,
    idleThresholdMs: 2000,
    contextUsageTtlMs: 15_000,
    autoCompactPct: 0,
    workerAutoCompactPct: 0,
    continueAfterCompact: true,
    token: 'tk',
    hookToken: 'hook-token-xyz',
    logLevel: 'fatal',
    agentTransport: 'local',
    sshTarget: null,
    sshKey: '/host-ssh/id_ed25519',
    sshPort: 22,
    hostDataDir: null,
    hostWorkspaceRoot: null,
    geminiAuthType: null,
  };
  fs.mkdirSync(cfg.logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'exec-hosts.json'),
    JSON.stringify({
      hosts: [
        {
          id: 'exec-1',
          ssh: { target: 'agent@exec-1', keyPath: '/keys/exec-1', port: 2222 },
          mount,
          hostRoot: '/srv/swarm-exec',
          home: '/home/agent',
          remotePorts: { mcp: 20010, hook: 20011 },
        },
      ],
    }),
  );
  return cfg as unknown as Config;
}

/** Tunnels double: records calls, host always comes back ready. */
function fakeTunnels(registry: ExecHostRegistry): HostTunnels & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    ensureReady: async (h: { id: string }) => {
      calls.push(`ready:${h.id}`);
      registry.setHealth(h.id, 'ok');
    },
    killOrphans: async (_h: unknown, sid: string) => {
      calls.push(`kill:${sid}`);
      return 0;
    },
    confirmTransportLoss: async () => true,
    masterGeneration: () => 1,
    noteTransportLost: (id: string) => {
      calls.push(`lost:${id}`);
      registry.setHealth(id, 'down', 'transport-lost');
    },
  } as unknown as HostTunnels & { calls: string[] };
}

function newOrch(
  config: Config,
  registry: ExecHostRegistry,
  extra: { tunnels?: HostTunnels; defaultExecHost?: string | null; provider?: string } = {},
): Orchestrator {
  const orch = new Orchestrator(
    {
      id: ORCH_ID,
      name: 'remote',
      role: 'tester',
      defaultModel: 'claude-opus-4-8',
      defaultEffort: 'high',
      defaultPermissionMode: 'bypassPermissions',
      defaultProvider: extra.provider ?? 'claude',
      defaultExecHost: extra.defaultExecHost === undefined ? 'exec-1' : extra.defaultExecHost,
      leadPreamble: null,
      workerPreamble: null,
      lead: { cwd: path.join(mount, 'workspace', 'proj'), prompt: 'LEAD TASK' },
    },
    config,
    { execHosts: registry, ...(extra.tunnels ? { execHostTunnels: extra.tunnels } : {}) },
  );
  openOrchs.push(orch);
  return orch;
}

/** An Orchestrator with explicit deps (boot tests). */
function newOrchWith(
  config: Config,
  registry: ExecHostRegistry,
  extra: { tunnels?: HostTunnels; persistence?: NoOpPersistence; over?: Partial<Orchestrator['init']> },
): Orchestrator {
  const orch = new Orchestrator(
    {
      id: ORCH_ID,
      name: 'boot',
      role: 'tester',
      defaultModel: 'claude-opus-4-8',
      defaultEffort: 'high',
      defaultPermissionMode: 'bypassPermissions',
      leadPreamble: null,
      workerPreamble: null,
      lead: { cwd: path.join(mount, 'workspace', 'proj'), prompt: 'x' },
      ...extra.over,
    },
    config,
    {
      execHosts: registry,
      ...(extra.tunnels ? { execHostTunnels: extra.tunnels } : {}),
      ...(extra.persistence ? { persistence: extra.persistence } : {}),
    },
  );
  openOrchs.push(orch);
  return orch;
}

/** A persisted session row on `exec-1`, as a previous incarnation left it. */
function bootRow(id: string, type: 'lead' | 'worker'): SessionRow {
  return sessionToRow(
    {
      id,
      orchestratorId: ORCH_ID,
      name: id,
      role: 'tester',
      type,
      cwd: path.join(mount, 'workspace', 'proj'),
      model: 'claude-opus-4-8',
      effort: 'high',
      permissionMode: 'bypassPermissions',
      provider: 'claude',
      execHost: 'exec-1',
      status: 'running',
      pid: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      exitCode: null,
      lastError: null,
      stopReason: null,
      logPath: path.join(tmpRoot, `${id}.log`),
      lastActivityAt: new Date().toISOString(),
    } as never,
    'x',
  );
}


function dumpTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const p = path.join(dir, e.name);
      const rel = path.relative(root, p);
      if (e.isSymbolicLink()) out.push(`${rel} -> ${fs.readlinkSync(p)}`);
      else if (e.isDirectory()) {
        out.push(`${rel}/`);
        walk(p);
      } else {
        out.push(`${rel} (${(fs.statSync(p).mode & 0o777).toString(8)})\n${fs.readFileSync(p, 'utf8')}\n<<EOF`);
      }
    }
  };
  walk(root);
  return out;
}

function normalise(text: string, sessions: Session[]): string {
  let t = text.split(tmpRoot).join('<TMP>');
  sessions.forEach((s, i) => {
    t = t.split(s.id).join(`<S${i}>`);
    t = t.split(s.sessionSecret).join(`<SECRET${i}>`);
  });
  return t;
}

beforeEach(() => {
  spawned.length = 0;
  ptyFail.count = 0;
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-remote-host-')));
  mount = path.join(tmpRoot, 'mnt');
  fs.mkdirSync(path.join(mount, 'workspace', 'proj'), { recursive: true });
  fs.mkdirSync(path.join(mount, 'runtime', 'seed'), { recursive: true });
  // The seed the prepare round trip would have fetched (forced onboarded).
  // Explicit 0600, the mode the real write uses: a default mode follows the
  // umask, and the snapshot below records it (664 here, 644 on CI).
  fs.writeFileSync(
    path.join(mount, 'runtime', 'seed', 'claude.json'),
    JSON.stringify({ userID: 'remote-user', hasCompletedOnboarding: true }),
    { mode: 0o600 },
  );
});

afterEach(async () => {
  killFifoRescuers();
  for (const o of openOrchs) {
    try {
      for (const s of o.listSessions()) s.stop('test-cleanup', 0);
    } catch {
      /* ignore */
    }
  }
  openOrchs.length = 0;
  await new Promise((r) => setTimeout(r, 20));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('a team on a user-defined exec host', () => {
  it('spawns mux clients with a pid file and the session marker; files land under the mount (snapshot)', async () => {
    const config = makeConfig();
    const registry = new ExecHostRegistry(config);
    registry.setHealth('exec-1', 'ok');
    const orch = newOrch(config, registry);
    const lead = orch.start();
    const codex = orch.addWorker({ name: 'w-codex', role: 'dev', prompt: 'CODEX TASK', provider: 'codex', model: 'gpt-5.5' });
    const sessions = [lead, codex];
    expect(lead.toView().execHost).toBe('exec-1');
    expect(lead.execHostId).toBe('exec-1');

    const parts: string[] = [];
    for (const [i, s] of sessions.entries()) {
      parts.push(`## session S${i} status=${s.status} configDir=${s.claudeConfigDir ?? 'null'}`);
    }
    for (const [i, sp] of spawned.entries()) {
      parts.push(`## spawn #${i} file=${sp.file}`);
      for (const a of sp.args) parts.push(`argv: ${a}`);
    }
    parts.push('## mount runtime');
    parts.push(...dumpTree(path.join(mount, 'runtime')));
    const dump = normalise(parts.join('\n'), sessions) + '\n';
    await expect(dump).toMatchFileSnapshot('./__snapshots__/remote-host.txt');

    // The key properties, spelled out so a snapshot refresh cannot hide them.
    const leadArgs = spawned[0]?.args ?? [];
    expect(leadArgs).toContain('ControlMaster=no');
    expect(leadArgs).toContain('ProxyCommand=false');
    expect(leadArgs).not.toContain('-R');
    const remote = leadArgs[leadArgs.length - 1] ?? '';
    expect(remote).toContain(`SWARM_OS_SESSION_ID='\\''${lead.id}'\\''`);
    expect(remote).toContain(`/srv/swarm-exec/runtime/pids/${lead.id}`);
    expect(remote).toContain("cd '\\''/srv/swarm-exec/workspace/proj'\\''");
    const settings = fs.readFileSync(path.join(lead.claudeConfigDir ?? '', 'settings.json'), 'utf8');
    expect(settings).toContain('http://127.0.0.1:20011/hooks/notification');
    expect(settings).not.toContain('hook-token-xyz'); // the host's own token, not the instance's
    expect(settings).toContain('-s -m 5 -X POST');
    const seed = JSON.parse(fs.readFileSync(path.join(lead.claudeConfigDir ?? '', '.claude.json'), 'utf8'));
    expect(seed.hasCompletedOnboarding).toBe(true);
    expect(seed.userID).toBe('remote-user');
  });

  it('refuses: a host that is not ok, opencode and kilo, a cwd outside the host workspace, an unknown host', () => {
    const config = makeConfig();
    const registry = new ExecHostRegistry(config);
    // Health unknown: fail fast, nothing spawned, nothing written.
    expect(() => newOrch(config, registry).start()).toThrow(ExecHostUnavailableError);
    expect(spawned).toHaveLength(0);
    expect(fs.existsSync(path.join(mount, 'runtime', 'claude'))).toBe(false);

    registry.setHealth('exec-1', 'ok');
    openOrchs.length = 0;
    for (const provider of ['opencode', 'kilo']) {
      expect(() => newOrch(config, registry, { provider }).start()).toThrow(
        `${provider} cannot run on a remote exec host`,
      );
    }

    const orch = newOrch(config, registry);
    orch.start();
    expect(() =>
      orch.addWorker({ name: 'w', role: 'dev', prompt: 'x', cwd: path.join(tmpRoot, 'workspace') }),
    ).toThrow(/is not on exec host 'exec-1'.*under that host's workspace/);
    // The reverse: a built-in worker on the team's remote tree, the mount being
    // outside the server's workspace — never a worker over NFS.
    expect(() => orch.addWorker({ name: 'w', role: 'dev', prompt: 'x', execHost: 'builtin' })).toThrow(
      /this tree is on exec host 'exec-1', whose mount is outside the server's workspace/,
    );
    expect(() => orch.addWorker({ name: 'w', role: 'dev', prompt: 'x', execHost: 'nope' })).toThrow(
      /unknown exec host/,
    );
  });

  it('a FIFO the host plants at any session file path never blocks: spawn and exit cleanup fail fast (M1)', async () => {
    const config = makeConfig();
    const registry = new ExecHostRegistry(config);
    registry.setHealth('exec-1', 'ok');
    const rt = path.join(mount, 'runtime');
    // The trust seed itself.
    const seed = path.join(rt, 'seed', 'claude.json');
    fs.rmSync(seed);
    plantFifo(seed);
    // Every file a resumed claude worker (known id) gets under the mount.
    const wid = 'w-claude';
    const claudeDir = path.join(rt, 'claude', 'sessions', wid);
    const mcpDir = path.join(rt, 'mcp', `orch-${ORCH_ID}`, `session-${wid}`);
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(mcpDir, { recursive: true });
    for (const f of [path.join(claudeDir, 'settings.json'), path.join(claudeDir, '.claude.json'), path.join(mcpDir, 'mcp.json')]) {
      plantFifo(f);
    }
    const orch = newOrch(config, registry, { tunnels: fakeTunnels(registry) });
    let t0 = Date.now();
    const lead = orch.start({ agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }) });
    const w = orch.addWorker({
      name: 'w',
      role: 'dev',
      prompt: 'W',
      existingId: wid,
      execHost: 'exec-1',
      agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }),
    });
    expect(Date.now() - t0).toBeLessThan(FAST_MS);
    expect([lead.status, w.status]).toEqual(['running', 'running']);
    // The FIFO seed was refused: the minimal seed, still forced onboarded.
    const leadSeed = JSON.parse(fs.readFileSync(path.join(lead.claudeConfigDir ?? '', '.claude.json'), 'utf8'));
    expect(leadSeed).toMatchObject({ hasCompletedOnboarding: true });
    expect(leadSeed.userID).toBeUndefined();
    // The planted FIFOs were replaced by regular files.
    for (const f of [path.join(claudeDir, 'settings.json'), path.join(claudeDir, '.claude.json'), path.join(mcpDir, 'mcp.json')]) {
      expect(fs.lstatSync(f).isFile()).toBe(true);
    }

    // codex / gemini read their config back at exit (`removeMcpConfig`): the
    // host swaps a FIFO in while the agent runs.
    const fc = new FakeAgentProcess({ command: 'x', args: [], cwd: '/' });
    const codex = orch.addWorker({ name: 'c', role: 'dev', prompt: 'C', provider: 'codex', model: 'gpt-5.5', agentProcessOverride: fc });
    const fg = new FakeAgentProcess({ command: 'x', args: [], cwd: '/' });
    const gemini = orch.addWorker({ name: 'g', role: 'dev', prompt: 'G', provider: 'gemini', agentProcessOverride: fg });
    const codexToml = path.join(codex.claudeConfigDir ?? '', 'config.toml');
    const geminiSettings = path.join(gemini.claudeConfigDir ?? '', '.gemini', 'settings.json');
    for (const f of [codexToml, geminiSettings]) {
      fs.rmSync(f);
      plantFifo(f);
    }
    t0 = Date.now();
    codex.stop('user', 0);
    gemini.stop('user', 0);
    fc._simulateExit({ exitCode: 0 });
    fg._simulateExit({ exitCode: 0 });
    await new Promise((r) => setImmediate(r));
    expect(Date.now() - t0).toBeLessThan(FAST_MS);
    expect([codex.status, gemini.status]).toEqual(['killed', 'killed']);
  });

  it('accepts only transcript paths under the session own projects dir', () => {
    const config = makeConfig();
    const registry = new ExecHostRegistry(config);
    registry.setHealth('exec-1', 'ok');
    const lead = newOrch(config, registry).start();
    const hostDir = `/srv/swarm-exec/runtime/claude/sessions/${lead.id}`;
    expect(lead.isExpectedTranscriptPath(`${hostDir}/projects/-srv-x/abc.jsonl`)).toBe(true);
    expect(lead.isExpectedTranscriptPath('/dev/zero')).toBe(false);
    expect(lead.isExpectedTranscriptPath(`${hostDir}/projects/../../other/projects/x.jsonl`)).toBe(false);
    expect(lead.isExpectedTranscriptPath(`${hostDir}/settings.json`)).toBe(false);
    expect(lead.isExpectedTranscriptPath('/srv/swarm-exec/runtime/claude/sessions/other/projects/x.jsonl')).toBe(false);
    expect(lead.isExpectedTranscriptPath('relative/projects/x.jsonl')).toBe(false);
  });

  it('ssh exit 255 = transport-lost: host marked down BEFORE cleanup, worker resumed in place after orphan kill', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const config = makeConfig();
      const registry = new ExecHostRegistry(config);
      registry.setHealth('exec-1', 'ok');
      const tunnels = fakeTunnels(registry);
      const orch = newOrch(config, registry, { tunnels });
      orch.start({ agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }) });
      const fake = new FakeAgentProcess({ command: 'x', args: [], cwd: '/' });
      const worker = orch.addWorker({ name: 'w', role: 'dev', prompt: 'W', agentProcessOverride: fake });
      const mcpJson = path.join(mount, 'runtime', 'mcp', `orch-${ORCH_ID}`, `session-${worker.id}`, 'mcp.json');
      expect(fs.existsSync(mcpJson)).toBe(true);

      fake._simulateExit({ exitCode: 255 });
      await vi.advanceTimersByTimeAsync(0);
      await new Promise((r) => setImmediate(r));
      expect(worker.status).toBe('interrupted');
      expect(worker.stopReason).toBe('transport-lost');
      expect(tunnels.calls).toContain('lost:exec-1');
      // The guard was closed before the exit path: the file under the mount was
      // NOT touched (it is overwritten by the resumed spawn of the same id).
      expect(fs.existsSync(mcpJson)).toBe(true);

      await vi.advanceTimersByTimeAsync(2_000);
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      expect(tunnels.calls).toEqual(['lost:exec-1', 'ready:exec-1', `kill:${worker.id}`]);
      const back = orch.getSession(worker.id);
      expect(back).toBeDefined();
      expect(back).not.toBe(worker);
      expect(back?.status).toBe('running');
      expect(back?.execHostId).toBe('exec-1');
      expect(orch.status).toBe('running');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a lead transport loss keeps the team running and resumes the lead in place', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const config = makeConfig();
      const registry = new ExecHostRegistry(config);
      registry.setHealth('exec-1', 'ok');
      const tunnels = fakeTunnels(registry);
      const orch = newOrch(config, registry, { tunnels });
      const fake = new FakeAgentProcess({ command: 'x', args: [], cwd: '/' });
      const lead = orch.start({ agentProcessOverride: fake });
      fake._simulateExit({ exitCode: 255 });
      await vi.advanceTimersByTimeAsync(0);
      await new Promise((r) => setImmediate(r));
      expect(orch.status).toBe('running');
      expect(lead.status).toBe('interrupted');
      await vi.advanceTimersByTimeAsync(2_000);
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      const back = orch.lead;
      expect(back?.id).toBe(lead.id);
      expect(back).not.toBe(lead);
      expect(back?.status).toBe('running');
    } finally {
      vi.useRealTimers();
    }
  });

  it('removing a terminated remote session deletes its per-session dir and pid file (plan §8 risk 6)', async () => {
    const config = makeConfig();
    const registry = new ExecHostRegistry(config);
    registry.setHealth('exec-1', 'ok');
    const orch = newOrch(config, registry, { tunnels: fakeTunnels(registry) });
    orch.start({ agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }) });
    const f = new FakeAgentProcess({ command: 'x', args: [], cwd: '/' });
    const w = orch.addWorker({ name: 'w', role: 'dev', prompt: 'W', agentProcessOverride: f });
    const dir = w.claudeConfigDir ?? '';
    const pidFile = path.join(mount, 'runtime', 'pids', w.id);
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, '1 2');
    expect(fs.existsSync(dir)).toBe(true);
    w.stop('user', 0);
    await new Promise((r) => setImmediate(r));
    // Kept on exit (the final transcript read goes through its `projects` link).
    expect(fs.existsSync(dir)).toBe(true);
    // Host down: removal does not touch the mount.
    registry.setHealth('exec-1', 'down', 'x');
    w.cleanupHostArtifacts();
    expect(fs.existsSync(dir)).toBe(true);
    registry.setHealth('exec-1', 'ok');
    try {
      orch.hideSession(w.id);
    } catch {
      // The NoOp persistence of this test has no `hideSession`; the cleanup
      // runs before the DB flip.
    }
    expect(orch.getSession(w.id)).toBeUndefined();
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(pidFile)).toBe(false);
  });

  it('exit 255 under a LIVE master is an agent crash: re-filed failed, cleanup done, no resume (M1)', async () => {
    const config = makeConfig();
    const registry = new ExecHostRegistry(config);
    registry.setHealth('exec-1', 'ok');
    const tunnels = fakeTunnels(registry);
    (tunnels as unknown as { confirmTransportLoss: () => Promise<boolean> }).confirmTransportLoss = async () => {
      tunnels.calls.push('confirm');
      registry.setHealth('exec-1', 'ok');
      return false;
    };
    const orch = newOrch(config, registry, { tunnels });
    orch.start({ agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }) });
    const fake = new FakeAgentProcess({ command: 'x', args: [], cwd: '/' });
    const worker = orch.addWorker({ name: 'w', role: 'dev', prompt: 'W', agentProcessOverride: fake });
    const mcpJson = path.join(mount, 'runtime', 'mcp', `orch-${ORCH_ID}`, `session-${worker.id}`, 'mcp.json');
    fake._simulateExit({ exitCode: 255 });
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(worker.status).toBe('failed');
    expect(worker.stopReason).toBeNull();
    expect(worker.lastError).toMatch(/ssh link is up/);
    expect(tunnels.calls).toEqual(['lost:exec-1', 'confirm', `kill:${worker.id}`]);
    // The deferred exit cleanup ran once the host was known healthy.
    expect(fs.existsSync(mcpJson)).toBe(false);
    expect(orch.getSession(worker.id)).toBe(worker);
  });

  it('a non-255 exit stays an ordinary crash; a stop never reads as transport-lost', async () => {
    const config = makeConfig();
    const registry = new ExecHostRegistry(config);
    registry.setHealth('exec-1', 'ok');
    const orch = newOrch(config, registry, { tunnels: fakeTunnels(registry) });
    orch.start({ agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }) });
    const f1 = new FakeAgentProcess({ command: 'x', args: [], cwd: '/' });
    const w1 = orch.addWorker({ name: 'w1', role: 'dev', prompt: 'W', agentProcessOverride: f1 });
    f1._simulateExit({ exitCode: 1 });
    await new Promise((r) => setImmediate(r));
    expect(w1.status).toBe('failed');
    const f2 = new FakeAgentProcess({ command: 'x', args: [], cwd: '/' });
    const w2 = orch.addWorker({ name: 'w2', role: 'dev', prompt: 'W', agentProcessOverride: f2 });
    w2.stop('user', 0);
    await new Promise((r) => setImmediate(r));
    expect(w2.status).toBe('killed');
    expect(registry.health('exec-1').state).toBe('ok');
  });
  it('maxAgents caps NEW sessions on the host; a resumed one keeps its slot', () => {
    const config = makeConfig();
    const file = path.join(config.dataDir, 'exec-hosts.json');
    const def = JSON.parse(fs.readFileSync(file, 'utf8')) as { hosts: Array<Record<string, unknown>> };
    def.hosts[0] = { ...def.hosts[0], maxAgents: 2 };
    fs.writeFileSync(file, JSON.stringify(def));
    const registry = new ExecHostRegistry(config);
    registry.setHealth('exec-1', 'ok');
    const orch = newOrch(config, registry);
    const lead = orch.start({ agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }) });
    const w1 = orch.addWorker({
      name: 'w1',
      role: 'dev',
      prompt: 'W',
      agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }),
    });
    expect(orch.liveSessionsOnHost('exec-1')).toBe(2);
    expect(() => orch.addWorker({ name: 'w2', role: 'dev', prompt: 'W' })).toThrow(ExecHostCapacityError);
    // The resume of an existing id is not a new agent.
    expect(() =>
      orch.addWorker({
        name: 'w1b',
        role: 'dev',
        prompt: 'W',
        existingId: 'resumed-id',
        execHost: 'exec-1',
        agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }),
      }),
    ).not.toThrow();
    // The built-in host has no cap.
    expect(() =>
      orch.addWorker({
        name: 'w3',
        role: 'dev',
        prompt: 'W',
        execHost: 'builtin',
        cwd: path.join(tmpRoot, 'workspace'),
        agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }),
      }),
    ).not.toThrow();
    expect([lead.status, w1.status]).toEqual(['running', 'running']);
  });

  it('team.spawn_worker host rule: own host, else the team list, else the role list (live)', () => {
    const config = makeConfig();
    const registry = new ExecHostRegistry(config);
    let roleList: string[] | null = null;
    const orch = new Orchestrator(
      {
        name: 'allow',
        role: 'tester',
        roleId: 'r1',
        defaultModel: 'claude-opus-4-8',
        defaultEffort: 'high',
        defaultPermissionMode: 'bypassPermissions',
        leadPreamble: null,
        workerPreamble: null,
        lead: { cwd: path.join(mount, 'workspace', 'proj'), prompt: 'x' },
      },
      config,
      { execHosts: registry, execHostAllowFor: () => roleList },
    );
    expect(orch.mayLeadSpawnOn('exec-1', 'exec-1')).toBe(true);
    expect(orch.mayLeadSpawnOn('exec-1', 'builtin')).toBe(false);
    expect(orch.spawnableExecHosts('exec-1')).toEqual(['exec-1']);
    roleList = ['builtin'];
    expect(orch.mayLeadSpawnOn('exec-1', 'builtin')).toBe(true);
    // What `team.whoami` shows the lead: own host first, never twice.
    expect(orch.spawnableExecHosts('exec-1')).toEqual(['exec-1', 'builtin']);
    expect(orch.spawnableExecHosts('builtin')).toEqual(['builtin']);
    // A team list, even empty, wins over the role's.
    orch.setExecHostAllow([]);
    expect(orch.mayLeadSpawnOn('exec-1', 'builtin')).toBe(false);
    orch.setExecHostAllow(['builtin', 'builtin']);
    expect(orch.toView().execHostAllow).toEqual(['builtin']);
    expect(orch.mayLeadSpawnOn('exec-1', 'builtin')).toBe(true);
    orch.setExecHostAllow(null);
    roleList = null;
    expect(orch.mayLeadSpawnOn('exec-1', 'builtin')).toBe(false);
  });

  it('boot with the host down: lead row marked and the resume refused; a worker on it is marked, never moved', async () => {
    const config = makeConfig();
    const registry = new ExecHostRegistry(config);
    registry.setHealth('exec-1', 'down', 'unreachable: connect refused');
    const written: SessionRow[] = [];
    const persistence = new NoOpPersistence();
    (persistence.db as unknown as { upsertSession: (r: SessionRow) => void }).upsertSession = (r) => {
      written.push(r);
    };
    const mk = (over: Partial<Orchestrator['init']> = {}) =>
      new Orchestrator(
        {
          id: ORCH_ID,
          name: 'boot',
          role: 'tester',
          defaultModel: 'claude-opus-4-8',
          defaultEffort: 'high',
          defaultPermissionMode: 'bypassPermissions',
          leadPreamble: null,
          workerPreamble: null,
          lead: { cwd: path.join(mount, 'workspace', 'proj'), prompt: 'x' },
          ...over,
        },
        config,
        { execHosts: registry, persistence },
      );
    fs.mkdirSync(path.join(tmpRoot, 'workspace'), { recursive: true });
    const base: SessionRow = {
      ...sessionToRow(
        {
          id: 'lead-1',
          orchestratorId: ORCH_ID,
          name: 'lead',
          role: 'tester',
          type: 'lead',
          cwd: path.join(mount, 'workspace', 'proj'),
          model: 'claude-opus-4-8',
          effort: 'high',
          permissionMode: 'bypassPermissions',
          provider: 'claude',
          execHost: 'exec-1',
          status: 'running',
          pid: null,
          startedAt: new Date().toISOString(),
          endedAt: null,
          exitCode: null,
          lastError: null,
          stopReason: null,
          logPath: path.join(tmpRoot, 'lead.log'),
          lastActivityAt: new Date().toISOString(),
        } as never,
        'x',
      ),
    };
    const orch = mk();
    openOrchs.push(orch);
    const sibling = { ...base, id: 'w-0', type: 'worker' as const, name: 'w0' };
    await expect(orch.resume({ leadRow: base, workerRows: [sibling], staggerMs: 0 })).rejects.toBeInstanceOf(
      ExecHostUnavailableError,
    );
    expect(written.find((r) => r.id === 'w-0')).toMatchObject({ status: 'interrupted', stop_reason: 'host-unavailable' });
    expect(written[0]).toMatchObject({
      id: 'lead-1',
      status: 'interrupted',
      stop_reason: 'host-unavailable',
      exec_host: 'exec-1',
    });
    expect(written[0]?.last_error).toMatch(/connect refused/);

    // Lead on the built-in host, a worker on the down host.
    written.length = 0;
    const orch2 = mk({ defaultExecHost: null, lead: { cwd: path.join(tmpRoot, 'workspace'), prompt: 'x' } });
    openOrchs.push(orch2);
    const leadRow = { ...base, exec_host: null, cwd: path.join(tmpRoot, 'workspace') };
    const workerRow = { ...base, id: 'w-1', type: 'worker' as const, name: 'w', status: 'interrupted' as const, stop_reason: 'transport-lost' };
    await orch2.resume({ leadRow, workerRows: [workerRow], staggerMs: 0 });
    expect(orch2.status).toBe('running');
    expect(orch2.getSession('w-1')).toBeUndefined();
    const marked = written.find((r) => r.id === 'w-1');
    expect(marked).toMatchObject({ status: 'interrupted', stop_reason: 'host-unavailable', exec_host: 'exec-1' });
  });

  it('a lead whose in-place respawn fails synchronously stays the lead, the team stays running, a later attempt succeeds (m1)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const events: SwarmEvent[] = [];
    const unsubscribe = eventBus.onEvent((ev) => events.push(ev));
    try {
      const config = makeConfig();
      const registry = new ExecHostRegistry(config);
      registry.setHealth('exec-1', 'ok');
      const tunnels = fakeTunnels(registry);
      const orch = newOrch(config, registry, { tunnels });
      const fake = new FakeAgentProcess({ command: 'x', args: [], cwd: '/' });
      const lead = orch.start({ agentProcessOverride: fake });
      fake._simulateExit({ exitCode: 255 });
      await vi.advanceTimersByTimeAsync(0);
      await new Promise((r) => setImmediate(r));
      expect(lead.status).toBe('interrupted');

      events.length = 0;
      ptyFail.count = 1;
      await vi.advanceTimersByTimeAsync(2_000);
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      expect(ptyFail.count).toBe(0); // the attempt did run, and failed
      expect(orch.lead).toBe(lead);
      expect(orch.getSession(lead.id)).toBe(lead);
      expect(orch.status).toBe('running');
      const mine = events.filter((e) => e.sessionId === lead.id);
      expect(mine.some((e) => e.kind === 'session.created')).toBe(false);
      // The last word on this id restores the old view.
      const last = mine.filter((e) => e.kind === 'session.status_changed').pop();
      expect((last?.payload as { status?: string }).status).toBe('interrupted');

      await vi.advanceTimersByTimeAsync(5_000);
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      const back = orch.lead;
      expect(back?.id).toBe(lead.id);
      expect(back).not.toBe(lead);
      expect(back?.status).toBe('running');
      expect(orch.status).toBe('running');
      expect(events.filter((e) => e.sessionId === lead.id && e.kind === 'session.created')).toHaveLength(1);
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it('a worker failing its in-place respawn announces nothing new and keeps its old session', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const events: SwarmEvent[] = [];
    const unsubscribe = eventBus.onEvent((ev) => events.push(ev));
    try {
      const config = makeConfig();
      const registry = new ExecHostRegistry(config);
      registry.setHealth('exec-1', 'ok');
      const orch = newOrch(config, registry, { tunnels: fakeTunnels(registry) });
      orch.start({ agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }) });
      const fake = new FakeAgentProcess({ command: 'x', args: [], cwd: '/' });
      const worker = orch.addWorker({ name: 'w', role: 'dev', prompt: 'W', agentProcessOverride: fake });
      fake._simulateExit({ exitCode: 255 });
      await vi.advanceTimersByTimeAsync(0);
      await new Promise((r) => setImmediate(r));
      events.length = 0;
      ptyFail.count = 1;
      await vi.advanceTimersByTimeAsync(2_000);
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      expect(ptyFail.count).toBe(0);
      expect(orch.getSession(worker.id)).toBe(worker);
      const mine = events.filter((e) => e.sessionId === worker.id);
      expect(mine.some((e) => e.kind === 'session.created')).toBe(false);
      expect((mine.filter((e) => e.kind === 'session.status_changed').pop()?.payload as { status?: string }).status).toBe(
        'interrupted',
      );
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it('maxAgents reserves the slots of sessions waiting for an in-place resume', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const config = makeConfig();
      const file = path.join(config.dataDir, 'exec-hosts.json');
      const def = JSON.parse(fs.readFileSync(file, 'utf8')) as { hosts: Array<Record<string, unknown>> };
      def.hosts[0] = { ...def.hosts[0], maxAgents: 2 };
      fs.writeFileSync(file, JSON.stringify(def));
      const registry = new ExecHostRegistry(config);
      registry.setHealth('exec-1', 'ok');
      const orch = newOrch(config, registry, { tunnels: fakeTunnels(registry) });
      orch.start({ agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }) });
      const fake = new FakeAgentProcess({ command: 'x', args: [], cwd: '/' });
      orch.addWorker({ name: 'w', role: 'dev', prompt: 'W', agentProcessOverride: fake });
      fake._simulateExit({ exitCode: 255 });
      await vi.advanceTimersByTimeAsync(0);
      await new Promise((r) => setImmediate(r));
      registry.setHealth('exec-1', 'ok');
      // The worker is interrupted, its resume pending: its slot is still taken.
      expect(orch.liveSessionsOnHost('exec-1')).toBe(2);
      expect(() => orch.addWorker({ name: 'w2', role: 'dev', prompt: 'W' })).toThrow(ExecHostCapacityError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('boot: survivors the orphan kill could not remove keep the lead from starting next to them', async () => {
    const config = makeConfig();
    const registry = new ExecHostRegistry(config);
    registry.setHealth('exec-1', 'ok');
    const written: SessionRow[] = [];
    const persistence = new NoOpPersistence();
    (persistence.db as unknown as { upsertSession: (r: SessionRow) => void }).upsertSession = (r) => {
      written.push(r);
    };
    const tunnels = fakeTunnels(registry);
    (tunnels as unknown as { killOrphans: (h: unknown, id: string) => Promise<number | null> }).killOrphans = async (
      _h,
      id,
    ) => {
      tunnels.calls.push(`kill:${id}`);
      return id === 'lead-1' ? 1 : 0;
    };
    const orch = newOrchWith(config, registry, { tunnels, persistence });
    const lead = bootRow('lead-1', 'lead');
    await expect(orch.resume({ leadRow: lead, workerRows: [], staggerMs: 0 })).rejects.toThrow(/orphan kill left 1/);
    expect(spawned).toHaveLength(0);
    expect(written.find((r) => r.id === 'lead-1')).toMatchObject({ status: 'interrupted', stop_reason: 'host-unavailable' });
  });

  it('boot: a worker row waiting for its host holds its slot and is orphan-killed when the team stops', async () => {
    const config = makeConfig();
    const registry = new ExecHostRegistry(config);
    const persistence = new NoOpPersistence();
    (persistence.db as unknown as { upsertSession: (r: SessionRow) => void }).upsertSession = () => undefined;
    let down = true;
    const calls: string[] = [];
    const tunnels = {
      ensureReady: async (h: { id: string }) => {
        if (h.id !== 'exec-1') return;
        if (down) {
          registry.setHealth('exec-1', 'down', 'unreachable: test');
          throw new ExecHostUnavailableError('exec-1', 'unreachable: test');
        }
        registry.setHealth('exec-1', 'ok');
      },
      killOrphans: async (_h: unknown, id: string) => {
        calls.push(`kill:${id}`);
        return 0;
      },
      confirmTransportLoss: async () => true,
      masterGeneration: () => 1,
      noteTransportLost: () => undefined,
    } as unknown as HostTunnels;
    fs.mkdirSync(path.join(tmpRoot, 'workspace'), { recursive: true });
    const orch = newOrchWith(config, registry, {
      tunnels,
      persistence,
      over: { defaultExecHost: null, lead: { cwd: path.join(tmpRoot, 'workspace'), prompt: 'x' } },
    });
    const lead = { ...bootRow('lead-1', 'lead'), exec_host: null, cwd: path.join(tmpRoot, 'workspace') };
    const worker = { ...bootRow('w-1', 'worker'), status: 'interrupted' as const, stop_reason: 'transport-lost' };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await orch.resume({ leadRow: lead, workerRows: [worker], staggerMs: 0 });
      expect(orch.getSession('w-1')).toBeUndefined();
      expect(orch.liveSessionsOnHost('exec-1')).toBe(1);
      down = false;
      orch.stop('user');
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      expect(calls).toContain('kill:w-1');
      expect(orch.liveSessionsOnHost('exec-1')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('a requested stop runs the orphan kill after the exit grace, never blocking, skipped when the host is unusable or the id is live again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const config = makeConfig();
      const registry = new ExecHostRegistry(config);
      registry.setHealth('exec-1', 'ok');
      const tunnels = fakeTunnels(registry);
      let release: () => void = () => undefined;
      (tunnels as unknown as { killOrphans: (h: unknown, id: string) => Promise<number> }).killOrphans = (_h, id) => {
        tunnels.calls.push(`kill:${id}`);
        // Never settles until released: the stop must not wait for it.
        return new Promise((r) => (release = () => r(0)));
      };
      const orch = newOrch(config, registry, { tunnels });
      orch.start({ agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }) });
      const settle = async (): Promise<void> => {
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      };

      // 1. stopSession (the KILL button): killed at once, orphan kill only after the grace.
      const w1 = orch.addWorker({
        name: 'w1', role: 'dev', prompt: 'W',
        agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }),
      });
      orch.stopSession(w1.id);
      await settle();
      expect(w1.status).toBe('killed');
      expect(tunnels.calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(STOP_ORPHAN_KILL_DELAY_MS - 1);
      expect(tunnels.calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(tunnels.calls).toEqual([`kill:${w1.id}`]);
      release();

      // 2. host no longer usable when the timer fires: skipped quietly.
      tunnels.calls.length = 0;
      const w2 = orch.addWorker({
        name: 'w2', role: 'dev', prompt: 'W',
        agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }),
      });
      orch.stopSession(w2.id);
      await settle();
      registry.setHealth('exec-1', 'down', 'unreachable: test');
      await vi.advanceTimersByTimeAsync(STOP_ORPHAN_KILL_DELAY_MS);
      expect(tunnels.calls).toEqual([]);
      registry.setHealth('exec-1', 'ok');

      // 3. a crash (not a requested stop) does not go through this path.
      const f3 = new FakeAgentProcess({ command: 'x', args: [], cwd: '/' });
      orch.addWorker({ name: 'w3', role: 'dev', prompt: 'W', agentProcessOverride: f3 });
      f3._simulateExit({ exitCode: 1 });
      await settle();
      await vi.advanceTimersByTimeAsync(STOP_ORPHAN_KILL_DELAY_MS);
      expect(tunnels.calls).toEqual([]);

      // 4. the whole team stops: the lead and the live worker are both orphan-killed.
      const w4 = orch.addWorker({
        name: 'w4', role: 'dev', prompt: 'W',
        agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }),
      });
      const leadId = orch.lead!.id;
      orch.stop('user');
      await settle();
      await vi.advanceTimersByTimeAsync(STOP_ORPHAN_KILL_DELAY_MS);
      expect([...tunnels.calls].sort()).toEqual([`kill:${leadId}`, `kill:${w4.id}`].sort());
    } finally {
      vi.useRealTimers();
    }
  });

  it('a requested stop is not orphan-killed once the same id is live again (in-place respawn)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const config = makeConfig();
      const registry = new ExecHostRegistry(config);
      registry.setHealth('exec-1', 'ok');
      const tunnels = fakeTunnels(registry);
      const orch = newOrch(config, registry, { tunnels });
      orch.start({ agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }) });
      const w = orch.addWorker({
        name: 'w', role: 'dev', prompt: 'W',
        agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }),
      });
      w.stop('user', 0);
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      // A new incarnation under the same id takes the map slot before the grace ends.
      const again = orch.addWorker({
        name: 'w', role: 'dev', prompt: 'W', existingId: w.id, inPlaceResume: true, execHost: 'exec-1',
        agentProcessOverride: new FakeAgentProcess({ command: 'x', args: [], cwd: '/' }),
      });
      expect(again.id).toBe(w.id);
      expect(orch.getSession(w.id)).toBe(again);
      await vi.advanceTimersByTimeAsync(STOP_ORPHAN_KILL_DELAY_MS);
      expect(tunnels.calls.filter((c) => c.startsWith('kill:'))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
