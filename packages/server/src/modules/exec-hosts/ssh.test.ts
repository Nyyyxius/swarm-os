import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildHostCheckScript,
  buildMasterArgs,
  buildMasterControlArgs,
  buildMuxClientArgs,
  buildOrphanKillScript,
  claudeSharedDirs,
  controlPathFor,
  deriveRemotePorts,
  knownHostsPathFor,
  parseOrphanKillOutput,
  parseHostCheckOutput,
  parseSeed,
  remotePidFile,
  type SshEndpoint,
} from './ssh.js';
import { buildRemoteCommand } from '../orchestrator/agent-process.js';
import { CLAUDE_SHARED_ENTRIES } from '../providers/claude.js';

const EP: SshEndpoint = {
  target: 'agent@exec-1',
  keyPath: '/keys/exec-1',
  port: 2222,
  controlPath: '/data/s/exec-1.sock',
  knownHostsPath: '/data/ssh/known_hosts.exec-1',
};

describe('controlPathFor / knownHostsPathFor', () => {
  it('keys the socket by host id under <dataDir>/s when short enough', () => {
    expect(controlPathFor('/data', 'exec-1')).toBe('/data/s/exec-1.sock');
    expect(knownHostsPathFor('/data', 'exec-1')).toBe('/data/ssh/known_hosts.exec-1');
  });

  it('falls back to a per-instance tmp dir past the Unix socket length limit', () => {
    const long = `/${'d'.repeat(120)}`;
    const p = controlPathFor(long, 'exec-1');
    expect(p.startsWith(os.tmpdir())).toBe(true);
    expect(p.endsWith('/exec-1.sock')).toBe(true);
    expect(Buffer.byteLength(p)).toBeLessThan(104);
    // Stable for one dataDir, different for another.
    expect(controlPathFor(long, 'exec-1')).toBe(p);
    expect(controlPathFor(`${long}x`, 'exec-1')).not.toBe(p);
  });
});

describe('deriveRemotePorts', () => {
  it('is stable, in range, mcp even and hook = mcp + 1', () => {
    const a = deriveRemotePorts('prod', 'exec-1');
    expect(deriveRemotePorts('prod', 'exec-1')).toEqual(a);
    expect(a.mcp % 2).toBe(0);
    expect(a.hook).toBe(a.mcp + 1);
    expect(a.mcp).toBeGreaterThanOrEqual(20_000);
    expect(a.hook).toBeLessThan(40_000);
  });

  it('differs between instances sharing a host', () => {
    expect(deriveRemotePorts('prod', 'exec-1')).not.toEqual(deriveRemotePorts('staging', 'exec-1'));
  });
});

describe('buildMasterArgs (frozen)', () => {
  it('explicit master, ExitOnForwardFailure, keepalive 15x3, two loopback forwards, no remote command', () => {
    expect(
      buildMasterArgs(EP, { remoteMcp: 20010, localMcp: 8788, remoteHook: 20011, localHook: 41234 }),
    ).toEqual([
      '-M', '-N', '-f',
      '-o', 'ControlMaster=yes',
      '-o', 'ControlPath=/data/s/exec-1.sock',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ConnectTimeout=10',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'UserKnownHostsFile=/data/ssh/known_hosts.exec-1',
      '-o', 'BatchMode=yes',
      '-i', '/keys/exec-1',
      '-p', '2222',
      '-R', '127.0.0.1:20010:127.0.0.1:8788',
      '-R', '127.0.0.1:20011:127.0.0.1:41234',
      'agent@exec-1',
    ]);
  });

  it('control ops address the socket only', () => {
    expect(buildMasterControlArgs(EP, 'check')).toEqual([
      '-o', 'ControlPath=/data/s/exec-1.sock', '-O', 'check', 'agent@exec-1',
    ]);
    expect(buildMasterControlArgs(EP, 'exit')[3]).toBe('exit');
  });
});

describe('buildMuxClientArgs (frozen)', () => {
  it('a client never masters, never forwards, never falls back to a direct connection', () => {
    const args = buildMuxClientArgs(EP, { tty: true });
    expect(args).toEqual([
      '-tt',
      '-o', 'ControlMaster=no',
      '-o', 'ControlPath=/data/s/exec-1.sock',
      '-o', 'ProxyCommand=false',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'UserKnownHostsFile=/data/ssh/known_hosts.exec-1',
      '-o', 'BatchMode=yes',
      '-i', '/keys/exec-1',
      '-p', '2222',
      'agent@exec-1',
      '--',
    ]);
    expect(args).not.toContain('-R');
    expect(buildMuxClientArgs(EP)[0]).toBe('-o');
  });
});

describe('buildRemoteCommand with a pid file (frozen)', () => {
  it('records $$ and its start time before exec, best-effort', () => {
    const cmd = buildRemoteCommand({
      remoteCwd: '/srv/x/workspace/repo',
      remoteEnv: { CLAUDE_CONFIG_DIR: '/srv/x/runtime/claude/sessions/s1', SWARM_OS_SESSION_ID: 's1' },
      remoteCommand: 'claude',
      args: ['--model', 'opus'],
      pidFile: '/srv/x/runtime/pids/s1',
    });
    expect(cmd).toBe(
      `bash -lc 'cd '\\''/srv/x/workspace/repo'\\'' && { echo "$$ $(cut -d'\\'' '\\'' -f22 /proc/$$/stat)" > '\\''/srv/x/runtime/pids/s1'\\''; } 2>/dev/null; exec env CLAUDE_CONFIG_DIR='\\''/srv/x/runtime/claude/sessions/s1'\\'' SWARM_OS_SESSION_ID='\\''s1'\\'' '\\''claude'\\'' '\\''--model'\\'' '\\''opus'\\'''`,
    );
  });

  it('really writes "<pid> <starttime>" of the exec-ed process (bash)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pidf-'));
    const pidFile = path.join(dir, 'pid');
    const cmd = buildRemoteCommand({
      remoteCwd: dir,
      remoteCommand: 'sh',
      args: ['-c', 'echo $$'],
      pidFile,
    });
    const r = spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
    const [pid, start] = fs.readFileSync(pidFile, 'utf8').trim().split(' ');
    expect(pid).toBe(r.stdout.trim());
    expect(Number(start)).toBeGreaterThan(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('without a pid file the string is the historical one', () => {
    expect(
      buildRemoteCommand({ remoteCwd: '/w', remoteCommand: 'claude', args: [] }),
    ).toBe(`bash -lc 'cd '\\''/w'\\'' && exec '\\''claude'\\'''`);
  });
});

describe('host prepare script', () => {
  it('lists the shared claude DIRS only', () => {
    const dirs = claudeSharedDirs(CLAUDE_SHARED_ENTRIES);
    expect(dirs).toContain('projects');
    expect(dirs).toContain('session-env');
    expect(dirs).not.toContain('.credentials.json');
    expect(dirs).not.toContain('history.jsonl');
  });

  it('the full check runs for real against a fake home and the output parses (§4.6)', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chk-'));
    const root = path.join(home, 'root');
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ userID: 'u1' }));
    fs.mkdirSync(path.join(home, '.gemini'));
    fs.writeFileSync(path.join(home, '.gemini', 'oauth_creds.json'), '{}');
    // The server's marker, as if written through the mount.
    fs.mkdirSync(path.join(root, 'runtime', '.health'), { recursive: true });
    fs.writeFileSync(path.join(root, 'runtime', '.health', 'server-n1'), 'n1');
    const script = buildHostCheckScript({
      claudeDir: path.join(home, '.claude'),
      sharedDirs: claudeSharedDirs(CLAUDE_SHARED_ENTRIES),
      hostRoot: root,
      geminiDir: path.join(home, '.gemini'),
      binaries: ['bash', 'no-such-cli-xyz', 'bad name;rm'],
      nonce: 'n1',
      ports: { mcp: 1, hook: 2 },
    });
    expect(script).not.toContain('bad name');
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(fs.statSync(path.join(home, '.claude', 'projects')).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(root, 'runtime', 'pids')).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(root, 'runtime', '.health', 'host-n1'), 'utf8')).toBe('n1');
    expect(fs.existsSync(path.join(root, 'runtime', '.health', 'server-n1'))).toBe(false);
    const out = parseHostCheckOutput(r.stdout);
    expect(out.complete).toBe(true);
    expect(out.seed).toEqual({ userID: 'u1' });
    expect(out.facts).toMatchObject({ hostWrite: 'ok', serverMarker: 'ok', geminiOAuth: '1' });
    // Nothing listens on ports 1/2: the forwards read as dead (or curl is absent).
    if (out.facts.curl !== 'missing') expect(out.facts['tunnel.mcp']).toBe('000');
    expect(out.binaries.bash?.path).toMatch(/bash$/);
    expect(out.binaries.bash?.version).toMatch(/bash/i);
    expect(out.binaries['no-such-cli-xyz']).toEqual({ path: null, version: null });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('a truncated output is incomplete; absent seed is null', () => {
    expect(parseHostCheckOutput('chk\thostWrite\tok\n').complete).toBe(false);
    expect(parseSeed('__SWARM_OS_SEED_BEGIN__\n\n__SWARM_OS_SEED_END__')).toBeNull();
    expect(parseSeed('__SWARM_OS_SEED_BEGIN__\n{"a":1}')).toBeNull();
  });
});

describe('orphan kill script', () => {
  it('is frozen', () => {
    expect(buildOrphanKillScript({ pidFile: '/srv/x/runtime/pids/s1', sessionId: 's1', graceS: 2 })).toBe(
      [
        "F='/srv/x/runtime/pids/s1'",
        "M='SWARM_OS_SESSION_ID=s1'",
        'if [ -r "$F" ]; then read P S < "$F"; C=$(cut -d" " -f22 /proc/$P/stat 2>/dev/null); ' +
          'if [ -n "$P" ] && [ -n "$C" ] && [ "$C" = "$S" ]; then kill -TERM "$P" 2>/dev/null; fi; fi',
        'mark() { for p in $(pgrep -u "$(id -u)"); do tr "\\0" "\\n" < /proc/$p/environ 2>/dev/null | grep -qxF "$M" && echo "$p"; done; }',
        'L=$(mark); if [ -n "$L" ]; then sleep 2; L=$(mark); [ -n "$L" ] && kill -KILL $L 2>/dev/null; sleep 0.5; fi',
        'echo "remaining=$(mark | wc -l)"',
        'rm -f "$F"',
      ].join('; '),
    );
    expect(remotePidFile('/srv/x', 's1')).toBe('/srv/x/runtime/pids/s1');
  });

  it.runIf(process.platform === 'linux')(
    'kills a marked detached descendant that ignores SIGTERM, spares an unmarked one',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kill-'));
      const pidFile = path.join(dir, 'pid');
      const sid = `t-${process.pid}-${Date.now()}`;
      // A "session": records its pid like buildRemoteCommand, then leaves a
      // detached grandchild (setsid — what claude's Bash tool does) that traps
      // TERM, and exits.
      const marked = spawnSync(
        'bash',
        [
          '-c',
          `echo "$$ $(cut -d' ' -f22 /proc/$$/stat)" > ${pidFile}; ` +
            `setsid bash -c 'trap "" TERM; sleep 60' </dev/null >/dev/null 2>&1 & echo $!`,
        ],
        { env: { ...process.env, SWARM_OS_SESSION_ID: sid }, encoding: 'utf8' },
      );
      const grandchild = Number(marked.stdout.trim());
      const other = spawnSync('bash', ['-c', `setsid sleep 60 </dev/null >/dev/null 2>&1 & echo $!`], {
        env: { ...process.env, SWARM_OS_SESSION_ID: `${sid}-other` },
        encoding: 'utf8',
      });
      const bystander = Number(other.stdout.trim());
      await new Promise((r) => setTimeout(r, 200));
      const r = spawnSync('bash', ['-c', buildOrphanKillScript({ pidFile, sessionId: sid, graceS: 1 })], {
        encoding: 'utf8',
      });
      expect(parseOrphanKillOutput(r.stdout)).toBe(0);
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          // A zombie still answers kill(0); it is dead for our purpose.
          return !/^\S+ \S+ Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
        } catch {
          return false;
        }
      };
      expect(alive(grandchild)).toBe(false);
      expect(alive(bystander)).toBe(true);
      expect(fs.existsSync(pidFile)).toBe(false);
      process.kill(bystander, 'SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    },
    15_000,
  );

  it('parseOrphanKillOutput', () => {
    expect(parseOrphanKillOutput('remaining=3\n')).toBe(3);
    expect(parseOrphanKillOutput('garbage')).toBeNull();
  });
});
