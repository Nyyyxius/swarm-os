/**
 * Per-host runtime services for USER-DEFINED exec hosts
 * (docs/internal/plans/plan_exec_hosts.md §4.3, §4.4, §4.7):
 *
 *  - the explicit, supervised mux master (one per host, keyed by host id);
 *  - the full host check before a spawn (§4.6, TTL 60 s): shared `~/.claude`
 *    dirs, trust seed, two-way mount markers, tunnels, provider CLIs;
 *  - the orphan kill before a resume.
 *
 * Everything here is ASYNC and runs BEFORE the (synchronous) `Session`
 * construction: callers `await ensureReady(host)` and only then build the
 * session, which itself only checks the cached health (`assertUsable`). That
 * split is what keeps the spawn path free of blocking I/O on a host that may be
 * gone.
 *
 * The built-in host never reaches this file.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Config } from '../../config.js';
import { withModule } from '../../logger.js';
import { hostExec, type HostExecResult } from '../orchestrator/ssh-exec.js';
import { CLAUDE_SHARED_ENTRIES } from '../providers/claude.js';
import {
  ExecHostUnavailableError,
  isRemoteExecHost,
  sshEndpointOf,
  type ExecHost,
  type ExecHostHealthState,
  type ExecHostRegistry,
  type RemoteExecHost,
} from './index.js';
import {
  buildHostCheckScript,
  CHECK_OK,
  HEALTH_DIR,
  parseHostCheckOutput,
  buildMasterArgs,
  buildMasterControlArgs,
  buildOrphanKillScript,
  claudeSharedDirs,
  parseOrphanKillOutput,
  remotePidFile,
} from './ssh.js';
import {
  checkExportTopDirs,
  checkMountOptions,
  readProcMountInfo,
  withDeadline,
  type MountInfoReader,
} from './mount-safety.js';
import { evaluateHostCheck, type HostCheckVerdict } from './health.js';

/** Budget of each server-side I/O on a host mount during the check. */
const MOUNT_IO_TIMEOUT_MS = 5_000;
/** Binaries checked when the caller does not say (the built-in providers that can run remotely). */
const DEFAULT_CHECK_BINARIES = ['claude', 'codex', 'gemini'];

const log = withModule('exec-hosts.tunnels');

/** How long a full host check is trusted before the next spawn redoes it (§4.6). */
export const CHECK_TTL_MS = 60_000;
/** A host found down this recently fails a spawn at once, without a new ssh attempt. */
export const DOWN_RETRY_MS = 10_000;
/** Supervision poll of each started master (`ssh -O check`, a local socket call). */
export const MASTER_POLL_MS = 15_000;
/**
 * Backoff between master attempts while the host still holds the OLD forwards
 * (after a blip sshd keeps them until it notices the dead connection — ~80 s
 * with `ClientAliveInterval 15`, Lot 0). "Port in use" is the normal state
 * there, not an error to surface at once.
 */
const PORT_IN_USE_BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 20_000, 30_000];

/** Something that serves the hook-only loopback listener and knows its port. */
export interface HookListenerPort {
  ensureStarted(): Promise<number>;
}

export type MasterSpawn = (args: string[], stderrFd: number) => ChildProcess;
export type TunnelHostExec = (
  host: ExecHost,
  input: { argv: string[]; timeoutMs?: number; maxOutputBytes?: number },
) => Promise<HostExecResult>;

export interface HostTunnelsDeps {
  /** Lazily-bound hook listener (`http/hook-listener.ts`). */
  hookListener?: HookListenerPort;
  /** Test seams. */
  spawnMaster?: MasterSpawn;
  runSsh?: (args: string[], timeoutMs: number) => Promise<{ code: number | null; stderr: string }>;
  hostExec?: TunnelHostExec;
  sleep?: (ms: number) => Promise<void>;
  /** `/proc/self/mountinfo` reader (`mount-safety.ts`). */
  mountInfo?: MountInfoReader;
  /** Provider binaries the check resolves on the host (live: plugins add providers). */
  binaries?: () => readonly string[];
}

interface HostState {
  /** A master THIS process started and has not seen die. */
  masterUp: boolean;
  /** At least one master attempt made by this process (stale-socket policy). */
  touched: boolean;
  preparedAt: number;
  inflight: Promise<void> | null;
  /** Verdict of the last full check while it is fresh. */
  lastCheck: { state: 'ok' | 'degraded' | 'down'; reason: string | null } | null;
  /** Health before `noteTransportLost`, restored when the loss is disproved. */
  beforeLoss: { state: ExecHostHealthState; reason: string | null } | null;
}

/** Classify a failed master start from its stderr. */
export function classifyMasterFailure(stderr: string): 'port-in-use' | 'auth' | 'unreachable' {
  if (/remote port forwarding failed|port forwarding failed/i.test(stderr)) return 'port-in-use';
  if (/permission denied|host key verification failed/i.test(stderr)) return 'auth';
  return 'unreachable';
}

function defaultRunSsh(args: string[], timeoutMs: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    let stderr = '';
    let done = false;
    const p = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const t = setTimeout(() => {
      try {
        p.kill('SIGKILL');
      } catch {
        /* gone */
      }
    }, timeoutMs);
    t.unref?.();
    p.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 4096) stderr += d.toString('utf8');
    });
    const finish = (code: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve({ code, stderr });
    };
    p.on('error', (err) => {
      stderr += err.message;
      finish(null);
    });
    p.on('close', (code) => finish(code));
  });
}

export class HostTunnels {
  private readonly _state = new Map<string, HostState>();
  private _poll: NodeJS.Timeout | null = null;
  private readonly _spawnMaster: MasterSpawn;
  private readonly _runSsh: NonNullable<HostTunnelsDeps['runSsh']>;
  private readonly _hostExec: TunnelHostExec;
  private readonly _sleep: (ms: number) => Promise<void>;
  private readonly _mountInfo: MountInfoReader;
  private readonly _binaries: () => readonly string[];
  private _hookListener: HookListenerPort | null;

  constructor(
    private readonly registry: ExecHostRegistry,
    private readonly config: Config,
    deps: HostTunnelsDeps = {},
  ) {
    this._hookListener = deps.hookListener ?? null;
    // `-f` forks once both forwards are confirmed; the PARENT exits, the daemon
    // keeps the inherited stderr fd. A file (not a pipe) as stderr is what
    // makes `exit` meaningful and keeps the daemon from blocking on a pipe
    // nobody reads.
    this._spawnMaster =
      deps.spawnMaster ??
      ((args, fd) => spawn('ssh', args, { stdio: ['ignore', 'ignore', fd], detached: false }));
    this._runSsh = deps.runSsh ?? defaultRunSsh;
    this._hostExec = deps.hostExec ?? ((h, i) => hostExec(h, i));
    this._sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms).unref?.()));
    this._mountInfo = deps.mountInfo ?? readProcMountInfo;
    this._binaries = deps.binaries ?? (() => DEFAULT_CHECK_BINARIES);
  }

  /** Wire the hook listener once the HTTP layer has built its handler. */
  setHookListener(l: HookListenerPort): void {
    this._hookListener = l;
  }

  private _st(id: string): HostState {
    let s = this._state.get(id);
    if (!s) {
      s = { masterUp: false, touched: false, preparedAt: 0, inflight: null, lastCheck: null, beforeLoss: null };
      this._state.set(id, s);
    }
    return s;
  }

  /**
   * Make `host` usable for a spawn: master up (re-created if it died), and the
   * full host check (§4.6) done within the last `CHECK_TTL_MS`. Sets the host's
   * health to `ok` / `degraded`, or to `down` with a reason and throws
   * `ExecHostUnavailableError`. No-op for the built-in host.
   *
   * Fail fast: a host found `down` less than `DOWN_RETRY_MS` ago is not
   * re-tried by an ordinary caller (a spawn request) — it gets the cached
   * reason at once instead of waiting on another ssh connect timeout. `force`
   * (the on-demand check) and `retry` (the resume loops, which have their own
   * backoff) always try again.
   *
   * Concurrent callers for one host share one attempt.
   */
  async ensureReady(
    host: ExecHost,
    opts: { budgetMs?: number; force?: boolean; retry?: boolean } = {},
  ): Promise<void> {
    if (!isRemoteExecHost(host)) return;
    if (!host.enabled) throw new ExecHostUnavailableError(host.id, 'exec host is disabled');
    const st = this._st(host.id);
    if (st.inflight) return st.inflight;
    const h = this.registry.health(host.id);
    if (!opts.force && !opts.retry && h.state === 'down' && Date.now() - h.at < DOWN_RETRY_MS) {
      throw new ExecHostUnavailableError(host.id, h.reason ?? 'down');
    }
    const run = this._ensureReady(host, st, opts).finally(() => {
      st.inflight = null;
    });
    st.inflight = run;
    return run;
  }

  private async _ensureReady(
    host: RemoteExecHost,
    st: HostState,
    opts: { budgetMs?: number; force?: boolean },
  ): Promise<void> {
    try {
      await this._ensureMaster(host, st, opts.budgetMs ?? 20_000);
      const fresh = st.lastCheck !== null && Date.now() - st.preparedAt < CHECK_TTL_MS;
      if (!fresh || opts.force) {
        // Order matters (§4.2): ssh first — it answered above, so the host is
        // up — then the mount checks, all of them local or asynchronous.
        await this._assertMountSafe(host);
        const verdict = await this._check(host);
        st.preparedAt = Date.now();
        st.lastCheck = { state: verdict.state, reason: verdict.reason };
        this.registry.setHealth(host.id, verdict.state, verdict.reason, verdict.details);
        if (verdict.state === 'down') {
          throw new ExecHostUnavailableError(host.id, verdict.reason ?? 'down');
        }
      } else {
        const last = st.lastCheck as NonNullable<HostState['lastCheck']>;
        this.registry.setHealth(host.id, last.state, last.reason);
      }
      st.beforeLoss = null;
      this._armPoll();
    } catch (err) {
      const reason =
        err instanceof ExecHostUnavailableError
          ? err.reason
          : err instanceof Error
            ? err.message
            : String(err);
      this.registry.setHealth(host.id, 'down', reason);
      st.preparedAt = 0;
      st.lastCheck = null;
      throw err instanceof ExecHostUnavailableError ? err : new ExecHostUnavailableError(host.id, reason);
    }
  }

  /** `ssh -O check` — true iff a master answers on the host's socket. */
  async checkMaster(host: RemoteExecHost): Promise<boolean> {
    const r = await this._runSsh(buildMasterControlArgs(sshEndpointOf(host), 'check'), 5_000);
    return r.code === 0;
  }

  private async _ensureMaster(host: RemoteExecHost, st: HostState, budgetMs: number): Promise<void> {
    const ep = sshEndpointOf(host);
    // ALWAYS ask the socket before replacing anything, whatever `masterUp`
    // says: a session's ssh also exits 255 when the remote command dies of a
    // signal (OOM, SIGSEGV) while the master is perfectly healthy. Deleting
    // that live master's socket would orphan it — still holding both remote
    // forwards, now uncontrollable — and every new master would then fail with
    // "port in use" until the give-up.
    if (st.touched) {
      if (await this.checkMaster(host)) {
        st.masterUp = true;
        return;
      }
    } else {
      // A master this process did not start (a previous server run, a
      // hand-made one) may carry forwards to ports we no longer listen on:
      // replace it, once.
      await this._runSsh(buildMasterControlArgs(ep, 'exit'), 5_000);
    }
    st.masterUp = false;
    st.touched = true;
    // Nobody answers on the socket: it is stale (master killed) and would make
    // the new master print "already exists, disabling multiplexing" and run as
    // a plain connection — unlink it (Lot 0).
    try {
      fs.rmSync(ep.controlPath, { force: true });
    } catch {
      /* not there */
    }
    fs.mkdirSync(path.dirname(ep.controlPath), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(ep.knownHostsPath), { recursive: true, mode: 0o700 });

    const listener = this._hookListener;
    if (!listener) {
      throw new ExecHostUnavailableError(host.id, 'tunnel-down: hook listener not wired');
    }
    const localHook = await listener.ensureStarted();
    const args = buildMasterArgs(ep, {
      remoteMcp: host.remote.remotePorts.mcp,
      localMcp: this.config.mcpPort,
      remoteHook: host.remote.remotePorts.hook,
      localHook,
    });

    const deadline = Date.now() + budgetMs;
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      const res = await this._startMasterOnce(host, args);
      if (res.code === 0) {
        st.masterUp = true;
        log.info({
          event: 'exec_host.master_up',
          hostId: host.id,
          attempt,
          ms: Date.now() - started,
          remotePorts: host.remote.remotePorts,
        });
        return;
      }
      const kind = classifyMasterFailure(res.stderr);
      log.warn({
        event: 'exec_host.master_failed',
        hostId: host.id,
        attempt,
        kind,
        code: res.code,
        stderr: res.stderr.trim().slice(0, 300),
      });
      if (kind !== 'port-in-use') {
        throw new ExecHostUnavailableError(
          host.id,
          `${kind === 'auth' ? 'auth' : 'unreachable'}: ${res.stderr.trim().split('\n').pop() ?? `ssh exit ${res.code}`}`,
        );
      }
      const wait = PORT_IN_USE_BACKOFF_MS[Math.min(attempt, PORT_IN_USE_BACKOFF_MS.length - 1)] as number;
      if (Date.now() + wait > deadline) {
        throw new ExecHostUnavailableError(host.id, 'tunnel-down: port in use');
      }
      await this._sleep(wait);
    }
  }

  private _startMasterOnce(host: RemoteExecHost, args: string[]): Promise<{ code: number | null; stderr: string }> {
    const logFile = `${host.remote.controlPath}.log`;
    let fd: number;
    try {
      fd = fs.openSync(logFile, 'w', 0o600);
    } catch (err) {
      return Promise.resolve({ code: null, stderr: `cannot open ${logFile}: ${(err as Error).message}` });
    }
    return new Promise((resolve) => {
      let child: ChildProcess;
      const finish = (code: number | null, extra = ''): void => {
        try {
          fs.closeSync(fd);
        } catch {
          /* closed */
        }
        let stderr = extra;
        try {
          stderr += fs.readFileSync(logFile, 'utf8').slice(0, 4096);
        } catch {
          /* best-effort */
        }
        resolve({ code, stderr });
      };
      try {
        child = this._spawnMaster(args, fd);
      } catch (err) {
        finish(null, err instanceof Error ? err.message : String(err));
        return;
      }
      // Bounded: ConnectTimeout=10 covers the TCP connect, not a stalled auth.
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* gone */
        }
      }, 30_000);
      t.unref?.();
      child.on('error', (err) => {
        clearTimeout(t);
        finish(null, err.message);
      });
      // `exit`, not `close`: the forked daemon still holds the fd.
      child.on('exit', (code) => {
        clearTimeout(t);
        finish(code);
      });
    });
  }

  /**
   * The export must be mounted with `nosymfollow` and its top-level dirs must
   * be real directories (`mount-safety.ts`); otherwise the host is `down`.
   */
  private async _assertMountSafe(host: RemoteExecHost): Promise<void> {
    let info: string;
    try {
      info = this._mountInfo();
    } catch (err) {
      throw new ExecHostUnavailableError(
        host.id,
        `mount-unsafe: cannot read the mount table (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    const why = checkMountOptions(host.remote.mount, info) ?? (await checkExportTopDirs(host.remote.mount));
    if (why) throw new ExecHostUnavailableError(host.id, why);
  }

  /**
   * The full host check (§4.6) — the prepare work (§4.3: shared `~/.claude`
   * dirs, pid dir, trust seed with `hasCompletedOnboarding` FORCED) plus the
   * health facts, in ONE ssh round trip:
   *
   *  1. the server writes `runtime/.health/server-<nonce>` through its mount
   *     (async and bounded: a stalled export costs a libuv worker, never the
   *     event loop — and only now that ssh proved the host up);
   *  2. the script (`buildHostCheckScript`) reports what the host sees,
   *     writes `host-<nonce>`, probes both forwards and the CLIs, prints the
   *     seed;
   *  3. the server reads `host-<nonce>` back through the mount, then writes
   *     the seed — only when the mount proved sound.
   */
  private async _check(host: RemoteExecHost): Promise<HostCheckVerdict> {
    const started = Date.now();
    const nonce = randomUUID();
    const healthDir = path.join(host.remote.mount, 'runtime', HEALTH_DIR);
    let serverWriteError: string | null = null;
    try {
      await withDeadline(
        (async () => {
          await fs.promises.mkdir(healthDir, { recursive: true, mode: 0o700 });
          await fs.promises.writeFile(path.join(healthDir, `server-${nonce}`), nonce, {
            mode: 0o600,
            flag: 'wx',
          });
        })(),
        MOUNT_IO_TIMEOUT_MS,
        'server marker write',
      );
    } catch (err) {
      serverWriteError = err instanceof Error ? err.message : String(err);
    }

    const claudeDir = host.dirs.claude ?? path.posix.join(host.remote.home, '.claude');
    const script = buildHostCheckScript({
      claudeDir,
      sharedDirs: claudeSharedDirs(CLAUDE_SHARED_ENTRIES),
      hostRoot: host.remote.hostRoot,
      geminiDir: host.dirs.gemini ?? null,
      binaries: this._binaries(),
      nonce,
      ports: host.remote.remotePorts,
    });
    const res = await this._hostExec(host, {
      argv: ['bash', '-c', script],
      timeoutMs: 40_000,
      maxOutputBytes: 2 * 1024 * 1024,
    });
    if (res.timedOut || (res.code !== 0 && !res.stdout.includes(CHECK_OK))) {
      const why = res.timedOut ? 'timed out' : `exit ${res.code}: ${res.stderr.trim().slice(0, 200)}`;
      throw new ExecHostUnavailableError(host.id, `unreachable: host check ${why}`);
    }
    const output = parseHostCheckOutput(res.stdout);

    let hostMarker: true | string = 'not checked';
    if (output.facts.hostWrite === 'ok' && serverWriteError === null) {
      const marker = path.join(healthDir, `host-${nonce}`);
      try {
        const got = await withDeadline(fs.promises.readFile(marker, 'utf8'), MOUNT_IO_TIMEOUT_MS, 'host marker read');
        hostMarker = got.trim() === nonce ? true : 'wrong content';
        await withDeadline(fs.promises.rm(marker, { force: true }), MOUNT_IO_TIMEOUT_MS, 'host marker rm');
      } catch (err) {
        if (hostMarker !== true) hostMarker = err instanceof Error ? err.message : String(err);
      }
    }

    const verdict = evaluateHostCheck({
      output,
      serverWriteError,
      hostMarker,
      latencyMs: Date.now() - started,
      now: Date.now(),
    });
    if (verdict.state !== 'down') {
      const seed = { ...(output.seed ?? {}), hasCompletedOnboarding: true };
      const seedPath = host.runtime.claudeJsonSource;
      if (seedPath) await writeSeed(host.id, seedPath, JSON.stringify(seed, null, 2));
    }
    log.info({
      event: 'exec_host.checked',
      hostId: host.id,
      state: verdict.state,
      reason: verdict.reason,
      ms: verdict.details.latencyMs,
      binaries: Object.fromEntries(
        Object.entries(verdict.details.binaries).map(([b, v]) => [b, v.version ?? (v.path ? 'found' : null)]),
      ),
    });
    return verdict;
  }

  /**
   * Kill whatever survives of session `sessionId` on `host` (§4.7) — run before
   * resuming it there. Resolves with the number of marked processes left
   * (`0` = clean), or `null` when the script could not report.
   */
  async killOrphans(host: ExecHost, sessionId: string): Promise<number | null> {
    if (!isRemoteExecHost(host)) return 0;
    const script = buildOrphanKillScript({
      pidFile: remotePidFile(host.remote.hostRoot, sessionId),
      sessionId,
    });
    const res = await this._hostExec(host, { argv: ['bash', '-c', script], timeoutMs: 20_000 });
    const remaining = parseOrphanKillOutput(res.stdout);
    log.info({
      event: 'exec_host.orphan_kill',
      hostId: host.id,
      sessionId,
      code: res.code,
      remaining,
    });
    return remaining;
  }

  /**
   * The host-health signal of a session that lost its transport (ssh exit 255):
   * mark the host `down` at once, BEFORE the session's exit path touches the
   * mount (cleanup of its env file / mcp.json), and drop the master flag so
   * the next `ensureReady` re-checks it.
   */
  noteTransportLost(hostId: string): void {
    const st = this._st(hostId);
    const prev = this.registry.health(hostId);
    if (prev.state !== 'down') st.beforeLoss = { state: prev.state, reason: prev.reason };
    st.masterUp = false;
    st.preparedAt = 0;
    this.registry.setHealth(hostId, 'down', 'transport-lost');
  }

  /**
   * Was that ssh exit 255 really the LINK? OpenSSH also exits 255 when the
   * remote command dies of a signal (OOM, SIGSEGV) under a healthy master. A
   * real loss takes the master down with it (or the master noticed first —
   * that is what kills its clients), so `ssh -O check` tells the two apart.
   * When the master still answers, the host's previous health is restored and
   * `false` is returned: an agent crash, not a transport loss.
   */
  async confirmTransportLoss(host: ExecHost): Promise<boolean> {
    if (!isRemoteExecHost(host)) return false;
    let alive = false;
    try {
      alive = await this.checkMaster(host);
    } catch {
      alive = false;
    }
    if (!alive) return true;
    const st = this._st(host.id);
    st.masterUp = true;
    const prev = st.beforeLoss;
    st.beforeLoss = null;
    const cur = this.registry.health(host.id);
    if (cur.state === 'down' && cur.reason === 'transport-lost') {
      this.registry.setHealth(host.id, prev?.state ?? 'ok', prev?.reason ?? null);
    }
    log.info({ event: 'exec_host.exit_255_master_alive', hostId: host.id });
    return false;
  }

  private _armPoll(): void {
    if (this._poll) return;
    this._poll = setInterval(() => {
      void this._pollOnce();
    }, MASTER_POLL_MS);
    this._poll.unref?.();
  }

  /** Supervision: a started master that stopped answering marks its host `down`. */
  async _pollOnce(): Promise<void> {
    for (const host of this.registry.listRemote()) {
      const st = this._state.get(host.id);
      if (!st?.masterUp || st.inflight) continue;
      let alive = false;
      try {
        alive = await this.checkMaster(host);
      } catch {
        alive = false;
      }
      if (!alive) {
        st.masterUp = false;
        st.preparedAt = 0;
        this.registry.setHealth(host.id, 'down', 'tunnel-down: master exited');
        log.warn({ event: 'exec_host.master_lost', hostId: host.id });
      }
    }
  }

  /** Shutdown: close every master this process started. Best-effort. */
  async stopAll(): Promise<void> {
    if (this._poll) {
      clearInterval(this._poll);
      this._poll = null;
    }
    await Promise.all(
      this.registry.listRemote().map(async (host) => {
        const st = this._state.get(host.id);
        if (!st?.touched) return;
        st.masterUp = false;
        await this._runSsh(buildMasterControlArgs(sshEndpointOf(host), 'exit'), 5_000);
      }),
    );
  }
}

/**
 * Write the trust seed under the mount: asynchronously and bounded (a stalled
 * export must not block the event loop, §4.2), and never through a link the
 * host may have planted there — the old file is removed (`rm` does not follow)
 * and the new one created with `O_EXCL`, which refuses an existing path,
 * symlink included.
 */
async function writeSeed(hostId: string, seedPath: string, body: string): Promise<void> {
  const fsp = fs.promises;
  try {
    await withDeadline(
      (async () => {
        await fsp.mkdir(path.dirname(seedPath), { recursive: true, mode: 0o700 });
        await fsp.rm(seedPath, { force: true });
        await fsp.writeFile(seedPath, body, { mode: 0o600, flag: 'wx' });
      })(),
      10_000,
      `write ${seedPath}`,
    );
  } catch (err) {
    throw new ExecHostUnavailableError(
      hostId,
      `mount-unavailable: trust seed not written (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}
