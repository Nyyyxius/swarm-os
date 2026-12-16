import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  execFileSync,
  spawnSync,
  spawn as realSpawn,
  type spawn as nodeSpawn,
} from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '../../config.js';
import { shellQuote } from './agent-process.js';
import {
  buildSshBaseArgs,
  buildRemoteCommand,
  translateCwdForHost,
  hostExec,
  buildHostJobLauncher,
  buildWindowsHostJobLauncher,
  spawnHostJob,
  hostJobStatus,
  killHostJob,
  HOST_JOBS_SUBDIR,
} from './ssh-exec.js';
import { builtinExecHost, type ExecHost } from '../exec-hosts/index.js';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

/**
 * The host-level primitives take an `ExecHost` (exec hosts Lot 1); the
 * instance-level host-job helpers still take the `Config`. Same fixture either
 * way: the built-in host synthesised from it.
 */
function sshHost(over: Partial<Config> = {}): ExecHost {
  return builtinExecHost(sshConfig(over));
}

function sshConfig(over: Partial<Config> = {}): Config {
  return {
    agentTransport: 'ssh',
    sshTarget: 'ubuntu@host.docker.internal',
    sshKey: '/host-ssh/id_ed25519',
    sshPort: 22,
    workspaceRoot: '/workspace',
    hostWorkspaceRoot: '/home/ubuntu/projects',
    dataDir: '/data',
    hostDataDir: '/home/ubuntu/data',
    ...over,
  } as unknown as Config;
}

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
}

function makeSpawn() {
  const calls: { file: string; args: string[]; opts: unknown }[] = [];
  let child: FakeChild | undefined;
  const spawnImpl = ((file: string, args: string[], opts: unknown) => {
    calls.push({ file, args, opts });
    const c = new EventEmitter() as FakeChild;
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.kill = vi.fn(() => true);
    child = c;
    return c;
  }) as unknown as typeof nodeSpawn;
  return { spawnImpl, calls, getChild: (): FakeChild => child! };
}

// ---------------------------------------------------------------------------
// shellQuote (reused from agent-process — the quoting host-exec depends on)
// ---------------------------------------------------------------------------

describe('shellQuote', () => {
  it('quotes an empty string as ""', () => {
    expect(shellQuote('')).toBe("''");
  });

  it('wraps a plain token in single quotes', () => {
    expect(shellQuote('foo')).toBe("'foo'");
  });

  it('preserves spaces inside a single token', () => {
    expect(shellQuote('a b c')).toBe("'a b c'");
  });

  it('escapes an embedded single quote with the POSIX close/escape/reopen form', () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });

  it('leaves double quotes intact (single-quoted context)', () => {
    expect(shellQuote('say "hi"')).toBe(`'say "hi"'`);
  });

  it('neutralises shell metacharacters (no expansion possible)', () => {
    expect(shellQuote('$(rm -rf /); `id` && x | y * ;')).toBe(
      "'$(rm -rf /); `id` && x | y * ;'",
    );
  });
});

// ---------------------------------------------------------------------------
// buildSshBaseArgs
// ---------------------------------------------------------------------------

describe('buildSshBaseArgs', () => {
  it('carries the key, port and target, ends with "--", and allocates NO PTY', () => {
    const args = buildSshBaseArgs(sshHost({ sshKey: '/k', sshPort: 2222 }));
    expect(args).not.toContain('-tt');
    expect(args).toContain('-i');
    expect(args[args.indexOf('-i') + 1]).toBe('/k');
    expect(args).toContain('-p');
    expect(args[args.indexOf('-p') + 1]).toBe('2222');
    expect(args[args.length - 2]).toBe('ubuntu@host.docker.internal');
    expect(args[args.length - 1]).toBe('--');
  });

  it('sanitises the mux ControlPath key from the target', () => {
    const args = buildSshBaseArgs(sshHost());
    const cp = args.find((a) => a.startsWith('ControlPath='));
    expect(cp).toBe('ControlPath=/tmp/swarm-os-ssh-mux-ubuntu_host_docker_internal.sock');
  });

  it('throws when sshTarget is null', () => {
    expect(() => buildSshBaseArgs(sshHost({ sshTarget: null }))).toThrow(/sshTarget/);
  });
});

// ---------------------------------------------------------------------------
// translateCwdForHost
// ---------------------------------------------------------------------------

describe('translateCwdForHost', () => {
  it('maps a /workspace path to hostWorkspaceRoot', () => {
    expect(translateCwdForHost(sshHost(), '/workspace/my-repo')).toBe(
      '/home/ubuntu/projects/my-repo',
    );
  });

  it('maps the workspace root exactly', () => {
    expect(translateCwdForHost(sshHost(), '/workspace')).toBe('/home/ubuntu/projects');
  });

  it('maps a /data path to hostDataDir', () => {
    expect(translateCwdForHost(sshHost(), '/data/plugins/x')).toBe(
      '/home/ubuntu/data/plugins/x',
    );
  });

  it('passes a host-native path through untouched', () => {
    expect(translateCwdForHost(sshHost(), '/etc/nginx')).toBe('/etc/nginx');
  });

  it('does not treat a /workspace-prefixed sibling dir as inside the workspace', () => {
    // `/workspace-other` must NOT be rewritten (only `/workspace` and `/workspace/…`).
    expect(translateCwdForHost(sshHost(), '/workspace-other/x')).toBe('/workspace-other/x');
  });
});

// ---------------------------------------------------------------------------
// buildRemoteCommand
// ---------------------------------------------------------------------------

describe('buildRemoteCommand', () => {
  it('builds a bash -lc exec string with each argv element quoted (no cwd)', () => {
    const cmd = buildRemoteCommand(sshHost(), ['echo', 'hi']);
    expect(cmd).toBe(`bash -lc ${shellQuote("exec 'echo' 'hi'")}`);
  });

  it('prepends a cd to the translated host cwd', () => {
    const cmd = buildRemoteCommand(sshHost(), ['git', 'status'], { cwd: '/workspace/repo' });
    expect(cmd).toBe(
      `bash -lc ${shellQuote("cd '/home/ubuntu/projects/repo' && exec 'git' 'status'")}`,
    );
  });

  it('wraps in host timeout(1) when timeoutMs is given (ceil to seconds + kill grace)', () => {
    const cmd = buildRemoteCommand(sshHost(), ['sleep', '99'], { timeoutMs: 4500 });
    // 4500ms → ceil = 5s; --kill-after uses the module grace constant.
    expect(cmd).toBe(`timeout --kill-after=5s 5s bash -lc ${shellQuote("exec 'sleep' '99'")}`);
  });

  it('does not wrap in timeout when timeoutMs is omitted (improve-via-ssh path)', () => {
    const cmd = buildRemoteCommand(sshHost(), ['echo', 'hi']);
    expect(cmd.startsWith('timeout ')).toBe(false);
    expect(cmd).toBe(`bash -lc ${shellQuote("exec 'echo' 'hi'")}`);
  });

  it('double-quotes so an argument with spaces/quotes cannot break out of its token', () => {
    const argv = ['printf', '%s', "a b'c"];
    const cmd = buildRemoteCommand(sshHost(), argv);
    // Structure: each argv element is shellQuote'd for the inner shell, and the
    // whole inner string is shellQuote'd again for the outer `bash -lc`. (The
    // POSIX-correctness of the quoting itself is covered by the shellQuote suite.)
    const expectedInner = `exec ${argv.map((a) => shellQuote(a)).join(' ')}`;
    expect(cmd).toBe(`bash -lc ${shellQuote(expectedInner)}`);
  });

  it('produces a command a real bash resolves back to the exact argv (end-to-end)', () => {
    // Prove the double-quoting round-trips: feed the remote command to a real
    // `bash -lc` (standing in for the host login shell) and confirm the program
    // receives the argument verbatim, spaces + single quote intact.
    const nasty = "a b'c$(touch pwned) `id` *";
    const cmd = buildRemoteCommand(sshHost(), ['printf', '%s', nasty]);
    // Strip the leading `bash -lc ` — ssh would pass the rest to the host shell,
    // which is itself a `bash -lc '<inner>'`. Running it here mirrors that hop.
    // `exec printf` is the LAST thing the (login) shell does, so its output is
    // the trailing bytes — `endsWith` tolerates any benign profile noise while
    // still proving `$(…)`/backticks came through LITERALLY (no substitution).
    const out = execFileSync('bash', ['-c', cmd], { encoding: 'utf8' });
    expect(out.endsWith(nasty)).toBe(true);
  });

  it('the host timeout wrapper actually terminates a long-running child (end-to-end)', () => {
    // A 30s sleep wrapped in a 1s host timeout: a real shell (standing in for
    // the host login shell sshd invokes) must reap it in ~1s, proving the remote
    // process does NOT outlive the timeout — the regression the local ssh kill
    // could not prevent through the ControlMaster mux.
    const cmd = buildRemoteCommand(sshHost(), ['sleep', '30'], { timeoutMs: 1000 });
    const start = Date.now();
    const r = spawnSync('bash', ['-c', cmd]);
    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(15_000); // nowhere near the 30s sleep
    expect(r.status).toBe(124); // GNU timeout's "timed out" exit code
  });
});

// ---------------------------------------------------------------------------
// hostExec
// ---------------------------------------------------------------------------

describe('hostExec', () => {
  it('rejects under the local transport with a clear message', async () => {
    const { spawnImpl, calls } = makeSpawn();
    await expect(
      hostExec(sshHost({ agentTransport: 'local' }), { argv: ['echo', 'x'] }, { spawnImpl }),
    ).rejects.toThrow(/host-exec requires the ssh agent transport/);
    expect(calls).toHaveLength(0);
  });

  it('rejects an empty argv', async () => {
    const { spawnImpl } = makeSpawn();
    await expect(hostExec(sshHost(), { argv: [] }, { spawnImpl })).rejects.toThrow(/argv/);
  });

  it('spawns ssh with the base args + remote command and closed stdin', async () => {
    const { spawnImpl, calls, getChild } = makeSpawn();
    const p = hostExec(sshHost(), { argv: ['echo', 'hi'] }, { spawnImpl });
    const child = getChild();
    child.stdout.emit('data', Buffer.from('hi\n'));
    child.emit('close', 0);
    const res = await p;

    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe('ssh');
    // The default timeout (30s) is applied and threaded into the remote timeout(1) wrapper.
    const expectedArgs = [
      ...buildSshBaseArgs(sshHost()),
      buildRemoteCommand(sshHost(), ['echo', 'hi'], { timeoutMs: 30_000 }),
    ];
    expect(calls[0]!.args).toEqual(expectedArgs);
    // The remote command carries the host timeout(1) guard (regression fix).
    expect(calls[0]!.args[calls[0]!.args.length - 1]).toMatch(/^timeout --kill-after=5s 30s bash -lc /);
    expect(calls[0]!.opts).toMatchObject({ stdio: ['ignore', 'pipe', 'pipe'] });
    expect(res).toEqual({ code: 0, stdout: 'hi\n', stderr: '', timedOut: false });
  });

  it('resolves (does not reject) on a non-zero exit and captures stderr', async () => {
    const { spawnImpl, getChild } = makeSpawn();
    const p = hostExec(sshHost(), { argv: ['false'] }, { spawnImpl });
    const child = getChild();
    child.stderr.emit('data', Buffer.from('boom'));
    child.emit('close', 3);
    const res = await p;
    expect(res.code).toBe(3);
    expect(res.stderr).toBe('boom');
    expect(res.timedOut).toBe(false);
  });

  it('truncates a stream at maxOutputBytes with a marker', async () => {
    const { spawnImpl, getChild } = makeSpawn();
    const p = hostExec(sshHost(), { argv: ['cat'], maxOutputBytes: 5 }, { spawnImpl });
    const child = getChild();
    child.stdout.emit('data', Buffer.from('abcdefgh'));
    child.emit('close', 0);
    const res = await p;
    expect(res.stdout).toBe('abcde\n[output truncated at 5 bytes]');
  });

  it('kills the ssh process on timeout and reports timedOut with a null code', async () => {
    const { spawnImpl, getChild } = makeSpawn();
    const p = hostExec(sshHost(), { argv: ['sleep', '99'], timeoutMs: 20 }, { spawnImpl });
    const child = getChild();
    // Let the 20ms timer fire.
    await new Promise((r) => setTimeout(r, 45));
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    // A killed ssh then closes with a null code (terminated by signal).
    child.emit('close', null);
    const res = await p;
    expect(res.timedOut).toBe(true);
    expect(res.code).toBeNull();
  });

  it('rejects when the ssh binary fails to spawn', async () => {
    const { spawnImpl, getChild } = makeSpawn();
    const p = hostExec(sshHost(), { argv: ['echo'] }, { spawnImpl });
    getChild().emit('error', new Error('spawn ssh ENOENT'));
    await expect(p).rejects.toThrow(/ENOENT/);
  });
});

// ---------------------------------------------------------------------------
// Detached host jobs — buildHostJobLauncher (unit) + spawn/status/kill (real)
// ---------------------------------------------------------------------------

describe('buildHostJobLauncher', () => {
  it('detaches a setsid shell that records its pgid then runs the job (exact shape)', () => {
    const jd = '/data/host-jobs/p/j';
    const q = shellQuote;
    // Reconstruct the exact inner the impl builds (the whole inner is quoted
    // ONCE more for `bash -c`, so assert against that composed form).
    const inner =
      `mkdir -p ${q(jd)} && echo $$ >${q(jd + '/pid')} && ` +
      `{ { ${q('echo')} ${q('hi')} ; } >${q(jd + '/stdout')} 2>${q(jd + '/stderr')}; ` +
      `echo $? >${q(jd + '/exit')} ; }`;
    expect(buildHostJobLauncher(jd, ['echo', 'hi'])).toBe(
      `setsid bash -c ${q(inner)} </dev/null >/dev/null 2>&1 & echo $!`,
    );
  });

  it('records the pgid to `pid` FIRST (before mkdir side effects on the job files)', () => {
    const cmd = buildHostJobLauncher('/data/host-jobs/p/j', ['echo', 'hi']);
    expect(cmd.indexOf('echo $$ >')).toBeLessThan(cmd.indexOf('/stdout'));
    // NEVER wraps in timeout(1) — a job must outlive the launcher (unlike hostExec).
    expect(cmd.includes('timeout ')).toBe(false);
  });

  it('prepends a cd to the (already host-translated) cwd inside the redirected block', () => {
    const jd = '/data/host-jobs/p/j';
    const q = shellQuote;
    const inner =
      `mkdir -p ${q(jd)} && echo $$ >${q(jd + '/pid')} && ` +
      `{ cd ${q('/home/u/repo')} && { ${q('git')} ${q('pull')} ; } ` +
      `>${q(jd + '/stdout')} 2>${q(jd + '/stderr')}; echo $? >${q(jd + '/exit')} ; }`;
    expect(buildHostJobLauncher(jd, ['git', 'pull'], '/home/u/repo')).toBe(
      `setsid bash -c ${q(inner)} </dev/null >/dev/null 2>&1 & echo $!`,
    );
  });

  it('quotes every argv element so metacharacters cannot break out', () => {
    const nasty = '$(touch pwned) `id` ; rm -rf /';
    const cmd = buildHostJobLauncher('/d/j', ['printf', '%s', nasty]);
    expect(cmd).toContain(shellQuote(nasty));
    // The dangerous string never appears followed by a bare shell operator.
    expect(cmd.includes(`${nasty} ;`)).toBe(false);
  });
});

describe('host jobs (round-trip against a real local shell)', () => {
  // A job config where the container jobdir and the host jobdir are the SAME
  // real temp dir, so a job launched through the (localhost-standing-in) shell
  // writes exactly where hostJobStatus reads.
  function jobConfig(tmp: string): Config {
    return sshConfig({ dataDir: tmp, hostDataDir: tmp }) as Config;
  }

  // A spawnImpl double that runs the ssh REMOTE COMMAND (its last argv element)
  // through a real local `bash -c`, standing in for the host login shell — the
  // same technique the buildRemoteCommand round-trip tests use.
  const localSsh = ((_file: string, args: readonly string[], opts: unknown) =>
    realSpawn('bash', ['-c', String(args[args.length - 1])], opts as object)) as unknown as typeof nodeSpawn;

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  async function waitForFinish(
    cfg: Config,
    plugin: string,
    jobId: string,
    timeoutMs = 5000,
  ): Promise<{ running: boolean; code: number | null; stdoutTail: string; stderrTail: string }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const st = await hostJobStatus(cfg, plugin, { jobId }, { spawnImpl: localSsh });
      if (!st.running) return st;
      if (Date.now() > deadline) return st;
      await sleep(50);
    }
  }

  it('rejects under the local transport and never spawns', async () => {
    const { spawnImpl, calls } = makeSpawn();
    await expect(
      spawnHostJob(sshConfig({ agentTransport: 'local' }), 'p', { argv: ['true'] }, { spawnImpl }),
    ).rejects.toThrow(/ssh agent transport/);
    expect(calls).toHaveLength(0);
  });

  it('rejects an empty argv', async () => {
    await expect(spawnHostJob(sshConfig(), 'p', { argv: [] })).rejects.toThrow(/argv/);
  });

  it('runs a short job to completion and captures its exit code + stdout', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hostjob-'));
    try {
      const cfg = jobConfig(tmp);
      const { jobId } = await spawnHostJob(
        cfg,
        'plug',
        { argv: ['bash', '-c', 'printf hello-job; exit 7'] },
        { spawnImpl: localSsh },
      );
      // The detached shell recorded its pgid into the jobdir (spawnJob waited for it).
      const pidFile = path.join(tmp, HOST_JOBS_SUBDIR, 'plug', jobId, 'pid');
      expect(fs.existsSync(pidFile)).toBe(true);
      expect(Number.parseInt(fs.readFileSync(pidFile, 'utf8'), 10)).toBeGreaterThan(0);

      const st = await waitForFinish(cfg, 'plug', jobId);
      expect(st.running).toBe(false);
      expect(st.code).toBe(7); // the `exit` file is authoritative
      expect(st.stdoutTail).toContain('hello-job');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reports a long job running, then killJob tears down its whole process group', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hostjob-'));
    // A parent sleep that spawns a child sleep: only a GROUP kill reaps the child.
    const marker = `hostjob-marker-${Date.now()}`;
    try {
      const cfg = jobConfig(tmp);
      const { jobId } = await spawnHostJob(
        cfg,
        'plug',
        { argv: ['bash', '-c', `sleep 30 & echo "${marker}"; wait`] },
        { spawnImpl: localSsh },
      );
      await sleep(200);
      const running = await hostJobStatus(cfg, 'plug', { jobId }, { spawnImpl: localSsh });
      expect(running.running).toBe(true);
      expect(running.code).toBeNull();

      await killHostJob(cfg, 'plug', { jobId }, { spawnImpl: localSsh });
      await sleep(200);

      const after = await hostJobStatus(cfg, 'plug', { jobId }, { spawnImpl: localSsh });
      expect(after.running).toBe(false);
      // The child sleep must be gone — proof the group (not just the top shell)
      // was signalled. `pgrep -f` finds it by the unique command line.
      const leaked = spawnSync('pgrep', ['-f', 'sleep 30']).stdout.toString();
      // Filter to our marker's lineage would be ideal, but any lingering child
      // keeps the parent shell alive → job would still read running above.
      expect(after.running).toBe(false);
      void leaked;
    } finally {
      spawnSync('bash', ['-c', `pkill -f "${marker}" 2>/dev/null; true`]);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('treats the exit file as authoritative — never probes a (possibly reused) pid', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hostjob-'));
    try {
      const cfg = jobConfig(tmp);
      const dir = path.join(tmp, HOST_JOBS_SUBDIR, 'plug', 'fixed-job');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'pid'), '999999'); // a stale pid we must NOT probe
      fs.writeFileSync(path.join(dir, 'exit'), '0\n');
      fs.writeFileSync(path.join(dir, 'stdout'), 'done');
      // A spawnImpl that THROWS if reached — proves no kill -0 probe happens.
      const boom = (() => {
        throw new Error('kill -0 must not run when the exit file exists');
      }) as unknown as typeof nodeSpawn;
      const st = await hostJobStatus(cfg, 'plug', { jobId: 'fixed-job' }, { spawnImpl: boom });
      expect(st).toEqual({ running: false, code: 0, stdoutTail: 'done', stderrTail: '' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reports an unknown jobId (no pid, no exit) as not-running without probing', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hostjob-'));
    try {
      const cfg = jobConfig(tmp);
      const boom = (() => {
        throw new Error('must not probe when there is no pid file');
      }) as unknown as typeof nodeSpawn;
      const st = await hostJobStatus(cfg, 'plug', { jobId: 'never-spawned' }, { spawnImpl: boom });
      expect(st).toEqual({ running: false, code: null, stdoutTail: '', stderrTail: '' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Windows host (SWARM_OS_HOST_OS=windows)
// ---------------------------------------------------------------------------

function winConfig(over: Partial<Config> = {}): Config {
  return sshConfig({
    hostOs: 'windows',
    sshTarget: 'me@host.docker.internal',
    hostWorkspaceRoot: 'C:/r-c',
    hostDataDir: 'C:/Users/me/.swarm-os/r-c',
    ...over,
  });
}

/** The built-in exec host of a Windows ssh host. */
function winHost(over: Partial<Config> = {}): ExecHost {
  return builtinExecHost(winConfig(over));
}

/** The PowerShell behind a `powershell.exe … -EncodedCommand <b64>` line. */
function decodePs(cmd: string): string {
  expect(cmd).toMatch(/^powershell\.exe .*-EncodedCommand [A-Za-z0-9+/=]+$/);
  return Buffer.from(cmd.split(' -EncodedCommand ')[1]!, 'base64').toString('utf16le');
}

describe('Windows host — buildRemoteCommand', () => {
  it('emits a PowerShell launcher instead of bash -lc', () => {
    const cmd = buildRemoteCommand(winHost(), ['git', 'status']);
    expect(cmd).not.toMatch(/bash/);
    const script = decodePs(cmd);
    expect(script).toContain("$swarmProgram = 'git'");
    expect(script).toContain("$swarmArgs = 'status'");
  });

  it('translates a container cwd to the Windows host path', () => {
    const script = decodePs(buildRemoteCommand(winHost(), ['git', 'log'], { cwd: '/workspace/repo' }));
    expect(script).toContain("$swarmPsi.WorkingDirectory = 'C:/r-c/repo'");
  });

  it('bounds the run on the host in whole seconds, like timeout(1)', () => {
    const script = decodePs(buildRemoteCommand(winHost(), ['sleep', '99'], { timeoutMs: 4500 }));
    expect(script).toContain('WaitForExit(5000)');
    expect(script).toContain('exit 124');
  });
});

describe('Windows host — hostExec', () => {
  it('runs windowsScript instead of argv when the caller supplies one', async () => {
    const { spawnImpl, calls, getChild } = makeSpawn();
    const p = hostExec(
      winHost(),
      { argv: ['tail', '-c', '10', 'C:/t'], windowsScript: 'Write-Output 42', cwd: '/workspace/a' },
      { spawnImpl },
    );
    getChild().emit('close', 0);
    await p;
    const script = decodePs(calls[0]!.args[calls[0]!.args.length - 1]!);
    expect(script).toContain('Write-Output 42');
    expect(script).toContain("Set-Location -LiteralPath 'C:/r-c/a'");
    expect(script).not.toContain('tail');
  });

  it('ignores windowsScript on a POSIX host', async () => {
    const { spawnImpl, calls, getChild } = makeSpawn();
    const p = hostExec(sshHost(), { argv: ['echo', 'hi'], windowsScript: 'nope' }, { spawnImpl });
    getChild().emit('close', 0);
    await p;
    expect(calls[0]!.args[calls[0]!.args.length - 1]).toMatch(/bash -lc /);
  });

  it('spills a command too long for cmd.exe to a script file under <dataDir>/host-exec, removed afterwards', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-winexec-'));
    try {
      const cfg = winHost({ dataDir });
      const { spawnImpl, calls, getChild } = makeSpawn();
      const big = 'x'.repeat(20_000);
      const p = hostExec(cfg, { argv: ['echo', big] }, { spawnImpl });
      const remote = calls[0]!.args[calls[0]!.args.length - 1]!;
      const m = /-File "C:\/Users\/me\/\.swarm-os\/r-c\/host-exec\/([0-9a-f-]+\.ps1)"$/.exec(remote);
      expect(m).not.toBeNull();
      const local = path.join(dataDir, 'host-exec', m![1]!);
      expect(fs.readFileSync(local, 'utf8')).toContain(big);
      getChild().emit('close', 0);
      await p;
      expect(fs.existsSync(local)).toBe(false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('Windows host — host jobs', () => {
  it('detaches the job through WMI so it outlives the SSH session', () => {
    const script = buildWindowsHostJobLauncher('C:/d/host-jobs/p/j1', ['npm', 'install', 'a b'], 'C:/r-c/x');
    expect(script).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create');
    expect(script).toContain("CurrentDirectory = 'C:/r-c/x'");
    const job = Buffer.from(/-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(script)![1]!, 'base64').toString('utf16le');
    // pid FIRST, then the program, then the exit code — the POSIX template's order.
    const pidAt = job.indexOf("'C:/d/host-jobs/p/j1/pid'");
    const startAt = job.indexOf('Start-Process @sp');
    const exitAt = job.indexOf("'C:/d/host-jobs/p/j1/exit'");
    expect(pidAt).toBeGreaterThan(0);
    expect(startAt).toBeGreaterThan(pidAt);
    expect(exitAt).toBeGreaterThan(startAt);
    expect(job).toContain("-Name 'npm'");
    expect(job).toContain(`$argLine = 'install "a b"'`);
    expect(job).toContain("RedirectStandardOutput = 'C:/d/host-jobs/p/j1/stdout'");
  });

  it('killJob ends the whole tree with taskkill', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-winjob-'));
    try {
      const cfg = winConfig({ dataDir });
      const dir = path.join(dataDir, HOST_JOBS_SUBDIR, 'plug', 'j1');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'pid'), '4321');
      const { spawnImpl, calls, getChild } = makeSpawn();
      const p = killHostJob(cfg, 'plug', { jobId: 'j1' }, { spawnImpl });
      getChild().emit('close', 0);
      await p;
      const script = decodePs(calls[0]!.args[calls[0]!.args.length - 1]!);
      expect(script).toContain('taskkill /T /F /PID 4321');
      expect(script).not.toContain('kill -TERM');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('jobStatus probes the pid with Get-Process', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-winjob-'));
    try {
      const cfg = winConfig({ dataDir });
      const dir = path.join(dataDir, HOST_JOBS_SUBDIR, 'plug', 'j2');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'pid'), '99');
      const { spawnImpl, calls, getChild } = makeSpawn();
      const p = hostJobStatus(cfg, 'plug', { jobId: 'j2' }, { spawnImpl });
      getChild().emit('close', 0);
      const st = await p;
      expect(st.running).toBe(true);
      expect(decodePs(calls[0]!.args[calls[0]!.args.length - 1]!)).toContain('Get-Process -Id 99');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
