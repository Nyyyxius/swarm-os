/**
 * Execution hosts — WHERE an agent process runs (docs/internal/plans/plan_exec_hosts.md).
 *
 * Before this module, "where" was a single global decision: `Config.agentTransport`
 * plus `sshTarget`, `hostDataDir`, `hostWorkspaceRoot`, the host-side state dirs
 * and the runtime roots, read directly at ~40 sites. That shape cannot express
 * "this team runs on another machine", because every one of those sites would
 * have to learn about a second machine on its own.
 *
 * An `ExecHost` gathers everything a per-session decision needs to know about the
 * machine the agent runs on — how to reach it (ssh endpoint), how a server-side
 * path looks from there (path roots), where the CLIs keep their state there
 * (`dirs`), where the server writes the session's runtime files for it
 * (`runtime`), and the URLs the agent calls back on (hook, MCP). A `Session`
 * carries ITS host; nothing per-session reads the global transport any more.
 *
 * The built-in host, `builtin`, is synthesised from the env config — kind
 * `local` or `ssh` exactly as `SWARM_OS_AGENT_TRANSPORT` says. Every value is
 * the value the old code read from `Config` at the same place, so an existing
 * deployment sees no change (frozen byte for byte by `builtin-freeze.test.ts`).
 *
 * Lot 2: USER-DEFINED hosts come from `<dataDir>/exec-hosts.json` (`file.ts`),
 * always kind `ssh`, each with its own export mounted on the server (`remote`),
 * an explicit mux master (`tunnels.ts`) and its own hook token.
 *
 * Instance-level work that is NOT about an agent (the update runner, boot
 * `initRuntime`, `improve-via-ssh`, plugin `host-exec` jobs) stays on the
 * built-in host and says so explicitly with `builtinExecHost(config)`.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import * as path from 'node:path';
import type { AgentTransport, Config } from '../../config.js';
import type { HostOs } from '../orchestrator/host-shell.js';
import { withModule } from '../../logger.js';
import { ExecHostsFile, EXEC_HOSTS_FILENAME, type ExecHostDefinition } from './file.js';
import {
  controlPathFor,
  deriveRemotePorts,
  knownHostsPathFor,
  type SshEndpoint,
} from './ssh.js';
import { toHostPath } from '../orchestrator/path-translate.js';
import { IDENTITY_PATH_MAPPER, type AgentPathMapper } from '../providers/types.js';

const log = withModule('exec-hosts');

/** Id of the host synthesised from the env config. Persisted rows with no host mean this one. */
export const BUILTIN_EXEC_HOST_ID = 'builtin';

/**
 * `local`: the agent shares this process' filesystem and network namespace
 * (`node-pty` spawn). `ssh`: the agent runs in another namespace reached over
 * `ssh -tt` — for the built-in host, the container's own host OS.
 */
export type ExecHostKind = AgentTransport;

/** How to reach an `ssh` host. Mirrors `SWARM_OS_SSH_TARGET` / `_KEY` / `_PORT`. */
export interface ExecHostSsh {
  /** ssh destination, e.g. `ubuntu@host.docker.internal`. */
  target: string;
  /** Private key path in THIS process' filesystem. */
  keyPath: string;
  port: number;
}

/**
 * Server-side roots and what they are called on the host. Two roots, not one,
 * for the same reason as `AgentPathMapper`: `dataDir` and `workspaceRoot` are
 * independent mounts and a path under one is meaningless to the other.
 *
 * Each host side may be `null` on an `ssh` host built from an incomplete config:
 * such a host can still run a one-shot command (a probe only needs the
 * endpoint), but it cannot host an AGENT — `requireAgentExecHost` refuses it.
 */
export interface ExecHostPathRoots {
  dataDir: string;
  hostDataDir: string | null;
  workspaceRoot: string;
  hostWorkspaceRoot: string | null;
}

/**
 * Host-side state dirs of each built-in CLI (`~/.claude`, `~/.codex`, …), i.e.
 * the targets of the per-session credential symlinks.
 *
 * `undefined` = "this host does not say": the adapter falls back to the value
 * it was constructed with. That only happens with a hand-built partial `Config`
 * (tests, embedders), where the adapter was built from that same partial
 * config anyway; `loadConfig` always fills every entry.
 */
export interface ExecHostDirs {
  claude?: string | null | undefined;
  codex?: string | null | undefined;
  gemini?: string | null | undefined;
  opencode?: string | null | undefined;
}

/**
 * Where the SERVER writes the per-session files of a session running on this
 * host: claude's `<claudeRuntimeDir>/sessions/<id>` (and the codex / gemini /
 * opencode homes derived from that root by their adapters), the
 * `<mcpRuntimeDir>/orch-X/session-Y/mcp.json`, the secret env file. For the
 * built-in host these are today's global values. A remote host (Lot 2) will
 * point them under its export, so they travel per session rather than being
 * read from `Config` — see `sessionRuntimeFor`.
 */
export interface ExecHostRuntime {
  /** Root of the per-session config dirs (`config.claudeRuntimeDir`). */
  claudeRuntimeDir: string;
  /** Root of the per-session `mcp.json` files (`config.mcpRuntimeDir`). */
  mcpRuntimeDir: string;
  /** RO mount of the host's `~/.claude` (`config.claudeSourceDir`). */
  claudeSourceDir: string;
  /** RO mount of the host's `~/.claude.json` (`config.claudeJsonSource`). */
  claudeJsonSource: string | null;
}

export interface ExecHost {
  readonly id: string;
  readonly kind: ExecHostKind;
  /**
   * The host's shell family. `windows` only for the BUILT-IN host under the
   * `ssh` transport with `SWARM_OS_HOST_OS=windows` (a PowerShell launcher
   * instead of `bash -lc`); user-defined hosts are always `posix`.
   */
  readonly os: HostOs;
  /** Non-null iff `kind === 'ssh'`. */
  readonly ssh: ExecHostSsh | null;
  /** Non-null iff `kind === 'ssh'`; a `local` host sees our paths unchanged. */
  readonly paths: ExecHostPathRoots | null;
  readonly dirs: ExecHostDirs;
  /**
   * `security.auth.selectedType` for gemini sessions on this host; `null` = let
   * the adapter decide; `undefined` = this host does not say (partial config —
   * see `ExecHostDirs`).
   */
  readonly geminiAuthType: string | null | undefined;
  readonly runtime: ExecHostRuntime;
  /**
   * Base URL an agent on this host POSTs its hooks to (`<hookUrl>/hooks/notification`).
   * Built-in: `config.hookUrl`. Read through `hookUrlFor`.
   */
  readonly hookUrl: string;
  /**
   * MCP endpoint as the AGENT dials it. Always loopback (plan §14); under ssh
   * the reverse forward carries it to our listener. Built-in: `127.0.0.1:<mcpPort>`
   * — the same port number on both sides of the forward.
   */
  readonly mcp: { host: string; port: number };
  readonly enabled: boolean;
  /** Cap on live sessions on this host; `null` = no cap (Lot 3). */
  readonly maxAgents: number | null;
  /**
   * Present iff this is a USER-DEFINED host (`exec-hosts.json`, Lot 2): the
   * export it shares with the server, its explicit mux master and its own hook
   * token. Absent on the built-in host, whose argv and files stay frozen.
   */
  readonly remote?: ExecHostRemote;
}

/**
 * What a user-defined host has and the built-in one does not (plan §4.2–§4.5).
 */
export interface ExecHostRemote {
  /** Server-side mount point of the host's export. */
  readonly mount: string;
  /** The same directory on the host. */
  readonly hostRoot: string;
  /** Home of the agent account on the host. */
  readonly home: string;
  /** Explicit mux master socket, keyed by host id (§4.4). */
  readonly controlPath: string;
  /** Per-host `known_hosts` under `<dataDir>/ssh/` (§4.1). */
  readonly knownHostsPath: string;
  /** Host-side ports of the MCP and hook reverse forwards. */
  readonly remotePorts: { readonly mcp: number; readonly hook: number };
  /**
   * Bearer the agents of THIS host put in their hook commands (§4.5). The hook
   * handler accepts an event only for a session that runs on the token's host,
   * so a compromised host account cannot act on sessions elsewhere.
   */
  readonly hookToken: string;
}

/** A user-defined (remote) host — `remote` and the ssh endpoint guaranteed. */
export type RemoteExecHost = SshExecHost & { readonly remote: ExecHostRemote };

export function isRemoteExecHost(host: ExecHost | null | undefined): host is RemoteExecHost {
  return isSshExecHost(host) && host.remote !== undefined;
}

/** The ssh endpoint of a remote host, in the shape the pure builders take. */
export function sshEndpointOf(host: RemoteExecHost): SshEndpoint {
  return {
    target: host.ssh.target,
    keyPath: host.ssh.keyPath,
    port: host.ssh.port,
    controlPath: host.remote.controlPath,
    knownHostsPath: host.remote.knownHostsPath,
  };
}

/**
 * The hook token of a user-defined host: an HMAC of the instance hook token
 * over the host id. Derived rather than stored so it needs no file of its own,
 * is stable across restarts (a resumed session's settings are rewritten anyway)
 * and is different per host — a host that leaks its token cannot impersonate
 * another host, and cannot compute the instance token back from it.
 */
export function deriveHostHookToken(instanceHookToken: string, hostId: string): string {
  return createHmac('sha256', instanceHookToken).update(`exec-host:${hostId}`).digest('hex');
}

/** The hook bearer the agents of `host` authenticate with. */
export function hookTokenFor(host: ExecHost, config: Pick<Config, 'hookToken'>): string {
  return host.remote?.hookToken ?? config.hookToken;
}

/**
 * Build a user-defined host from its file definition. Pure.
 *
 * The export is laid out as `<root>/workspace` (the teams' trees) and
 * `<root>/runtime` (per-session files, §4.2); both path roots map
 * `mount/X → hostRoot/X`, so the existing ssh code path (write locally, the
 * agent reads through the mount) serves it unchanged. The callback endpoints
 * are the HOST-side ends of the two reverse forwards.
 */
export function userExecHost(def: ExecHostDefinition, config: Config): RemoteExecHost {
  const mount = def.mount;
  const hostRoot = def.hostRoot;
  const ports = def.remotePorts ?? deriveRemotePorts(config.projectName ?? 'swarm-os', def.id);
  const runtime = path.join(mount, 'runtime');
  const host: RemoteExecHost = {
    id: def.id,
    kind: 'ssh',
    os: 'posix',
    ssh: { target: def.ssh.target, keyPath: def.ssh.keyPath, port: def.ssh.port ?? 22 },
    paths: {
      dataDir: runtime,
      hostDataDir: path.posix.join(hostRoot, 'runtime'),
      workspaceRoot: path.join(mount, 'workspace'),
      hostWorkspaceRoot: path.posix.join(hostRoot, 'workspace'),
    },
    dirs: {
      claude: def.dirs?.claude ?? path.posix.join(def.home, '.claude'),
      codex: def.dirs?.codex ?? path.posix.join(def.home, '.codex'),
      gemini: def.dirs?.gemini ?? path.posix.join(def.home, '.gemini'),
      // opencode is not supported on a remote host (plan §1 non-goals): no dir.
      opencode: null,
    },
    geminiAuthType: def.geminiAuthType ?? null,
    runtime: {
      // codex derives its homes from `dirname(claudeRuntimeDir)/.codex-runtime`,
      // gemini from `<claudeRuntimeDir>/gemini-sessions`: with this root both
      // land under `runtime/` of the export too.
      claudeRuntimeDir: path.join(runtime, 'claude'),
      mcpRuntimeDir: path.join(runtime, 'mcp'),
      // The source dir is only read under the `local` transport; a remote
      // session never copies host credentials (its symlinks point at the host's
      // own `~/.claude`). Named for completeness, never read.
      claudeSourceDir: path.join(runtime, 'seed', 'claude'),
      // The trust seed fetched from the host over ssh (§4.3).
      claudeJsonSource: path.join(runtime, 'seed', 'claude.json'),
    },
    hookUrl: `http://127.0.0.1:${ports.hook}`,
    mcp: { host: '127.0.0.1', port: ports.mcp },
    enabled: def.enabled !== false,
    maxAgents: def.maxAgents ?? null,
    remote: {
      mount,
      hostRoot,
      home: def.home,
      controlPath: controlPathFor(config.dataDir, def.id),
      knownHostsPath: knownHostsPathFor(config.dataDir, def.id),
      remotePorts: { mcp: ports.mcp, hook: ports.hook },
      hookToken: deriveHostHookToken(config.hookToken, def.id),
    },
  };
  return host;
}

/** An `ssh` host with its endpoint guaranteed present. */
export type SshExecHost = ExecHost & {
  readonly kind: 'ssh';
  readonly ssh: ExecHostSsh;
  readonly paths: ExecHostPathRoots;
};

export function isSshExecHost(host: ExecHost | null | undefined): host is SshExecHost {
  return host != null && host.kind === 'ssh' && host.ssh !== null && host.paths !== null;
}

/**
 * The host, if it can run an AGENT session; otherwise an `ExecHostConfigError`.
 *
 * An `ssh` agent needs both path mappings: its cwd is a workspace path and its
 * config dir / `mcp.json` are data paths, all handed to a process in another
 * namespace. Without them the agent would be pointed at container paths that do
 * not exist over there. This check replaces the orchestrator's old
 * `_sshTransportBundle`, which answered `null` — "spawn it locally instead" —
 * when one was missing: a misconfigured ssh deployment silently ran its agents
 * in the container. It is an error now, never a different execution location.
 */
export function requireAgentExecHost(host: ExecHost): ExecHost {
  if (host.kind !== 'ssh') return host;
  const missing: string[] = [];
  if (!host.ssh) missing.push('sshTarget (SWARM_OS_SSH_TARGET)');
  if (!host.paths?.hostDataDir) missing.push('hostDataDir (SWARM_OS_HOST_DATA_DIR)');
  if (!host.paths?.hostWorkspaceRoot) {
    missing.push('hostWorkspaceRoot (SWARM_OS_HOST_WORKSPACE_ROOT)');
  }
  if (missing.length > 0) {
    throw new ExecHostConfigError(
      host.id,
      `an ssh agent needs ${missing.join(', ')} — refusing to fall back to a local spawn`,
    );
  }
  return host;
}

/** Thrown when an exec host cannot be built from its configuration. Never a silent fallback. */
export class ExecHostConfigError extends Error {
  constructor(
    readonly hostId: string,
    message: string,
  ) {
    super(`exec host '${hostId}' is misconfigured: ${message}`);
    this.name = 'ExecHostConfigError';
  }
}

/**
 * The built-in host, from the env config. Pure: same `Config` in, same host out.
 *
 * Under `ssh` a missing TARGET throws (`ExecHostConfigError`): there is no ssh
 * host without one. Missing path mappings do NOT throw here — a one-shot probe
 * or host exec only needs the endpoint, exactly as before exec hosts — but they
 * make the host unable to run an agent (`requireAgentExecHost`). `loadConfig`
 * refuses to boot without all three variables, so both cases are only
 * reachable from a hand-built `Config`.
 *
 * Deliberately tolerant of the OTHER missing fields of a partial `Config`
 * (tests and embedders build those): a missing state dir stays `undefined`,
 * which makes the adapters keep the value they were constructed with.
 */
export function builtinExecHost(config: Config): ExecHost {
  const isSsh = config.agentTransport === 'ssh';
  let ssh: ExecHostSsh | null = null;
  let paths: ExecHostPathRoots | null = null;
  if (isSsh) {
    if (!config.sshTarget) {
      throw new ExecHostConfigError(
        BUILTIN_EXEC_HOST_ID,
        'SWARM_OS_AGENT_TRANSPORT=ssh but sshTarget (SWARM_OS_SSH_TARGET) is not set',
      );
    }
    ssh = { target: config.sshTarget, keyPath: config.sshKey, port: config.sshPort };
    paths = {
      dataDir: config.dataDir,
      hostDataDir: config.hostDataDir ?? null,
      workspaceRoot: config.workspaceRoot,
      hostWorkspaceRoot: config.hostWorkspaceRoot ?? null,
    };
  }
  return {
    id: BUILTIN_EXEC_HOST_ID,
    kind: isSsh ? 'ssh' : 'local',
    // A partial `Config` (tests, embedders) may not carry it: POSIX.
    os: isSsh && config.hostOs === 'windows' ? 'windows' : 'posix',
    ssh,
    paths,
    // Copied AS IS, `undefined` included: see `ExecHostDirs` for why a partial
    // config must not turn "unset" into an explicit `null` that would override
    // the adapter's own value.
    dirs: {
      claude: config.hostClaudeDir,
      codex: config.hostCodexDir,
      gemini: config.hostGeminiDir,
      opencode: config.hostOpencodeDir,
    },
    geminiAuthType: config.geminiAuthType,
    runtime: {
      claudeRuntimeDir: config.claudeRuntimeDir,
      mcpRuntimeDir: config.mcpRuntimeDir,
      claudeSourceDir: config.claudeSourceDir,
      claudeJsonSource: config.claudeJsonSource ?? null,
    },
    hookUrl: config.hookUrl,
    // The MCP listener binds loopback only and its host is not configurable
    // (plan §14); only the port is.
    mcp: { host: '127.0.0.1', port: config.mcpPort },
    enabled: true,
    maxAgents: null,
  };
}

/**
 * Like `builtinExecHost`, but `null` instead of a throw. For the probe paths,
 * whose contract is "never throw, return a reason" — they keep their historical
 * "ssh transport requested but … not configured" verdict.
 */
export function tryBuiltinExecHost(config: Config): ExecHost | null {
  try {
    return builtinExecHost(config);
  } catch {
    return null;
  }
}

/**
 * Which exec host a NEW session runs on: `session > team > role > builtin`
 * (plan §3), the same precedence as the provider. Pure; validation (unknown,
 * disabled) is `ExecHostRegistry.require`'s job. A resumed session does NOT go
 * through this: it reuses the id persisted on its row.
 */
export function resolveExecHostId(layers: {
  session?: string | null | undefined;
  team?: string | null | undefined;
  role?: string | null | undefined;
}): string {
  const pick = (v: string | null | undefined): string | null =>
    typeof v === 'string' && v.length > 0 ? v : null;
  return pick(layers.session) ?? pick(layers.team) ?? pick(layers.role) ?? BUILTIN_EXEC_HOST_ID;
}

/**
 * Health of a host as far as THIS process knows (in memory, no I/O to read).
 *
 *  - `ok`: the last full check passed;
 *  - `degraded`: usable — agents can be spawned and the mount touched — but
 *    something an operator should fix was seen (no provider CLI at all, no
 *    `curl` for the hooks, no `~/.claude.json`); `reason` says what;
 *  - `down`: not usable; every spawn and every server-side access to the
 *    mount fails fast with `reason`;
 *  - `unknown`: never checked by this process.
 */
export type ExecHostHealthState = 'unknown' | 'ok' | 'degraded' | 'down';

/** One provider binary as the host's login shell resolves it. */
export interface ExecHostBinary {
  path: string | null;
  version: string | null;
}

/** What the last full check (§4.6) saw. Shown by `GET /exec-hosts`. */
export interface ExecHostCheckDetails {
  /** Epoch ms the check completed. */
  checkedAt: number;
  /** Wall time of the whole check (ssh round trip + mount markers). */
  latencyMs: number;
  /** Provider binaries, keyed by binary name. */
  binaries: Record<string, ExecHostBinary>;
  mount: {
    /** `runtime/.health` writable on the host. */
    hostWritable: boolean;
    /** The server's marker, written through the mount, seen by the host. */
    serverToHost: boolean;
    /** The host's marker seen by the server through the mount. */
    hostToServer: boolean;
  };
  /** HTTP status each reverse forward answered with; `null` = not proven (no curl). */
  tunnel: { mcp: string | null; hook: string | null };
  /** The host account has a `~/.claude.json` (trust seed source). */
  seed: boolean;
  /** The host account holds gemini OAuth credentials. */
  geminiOAuth: boolean;
  /** Every problem seen, most severe first. Empty when `ok`. */
  issues: string[];
}

export interface ExecHostHealth {
  state: ExecHostHealthState;
  /** Why it is not `ok` (`tunnel-down: port in use`, `unreachable: …`). */
  reason: string | null;
  /** Epoch ms of the last transition / check. */
  at: number;
  /** The last full check, kept across later transitions; `null` = never checked. */
  details?: ExecHostCheckDetails | null;
}

/** The states in which agents may be spawned and the mount touched. */
export function isUsableHealth(state: ExecHostHealthState): boolean {
  return state === 'ok' || state === 'degraded';
}

/** Thrown when a host already runs `maxAgents` live sessions. */
export class ExecHostCapacityError extends Error {
  readonly code = 'HOST_AT_CAPACITY';
  constructor(
    readonly hostId: string,
    readonly maxAgents: number,
  ) {
    super(`exec host '${hostId}' is at capacity (maxAgents=${maxAgents})`);
    this.name = 'ExecHostCapacityError';
  }
}

/**
 * A session's tree is not on the host it would run on (§4.2: all sessions of a
 * team see one tree). Not a configuration problem — the host is fine; the cwd
 * (often inherited from the lead) is elsewhere.
 */
export class ExecHostCwdError extends Error {
  readonly code = 'CWD_NOT_ON_HOST';
  constructor(
    readonly hostId: string,
    readonly cwd: string,
    hint: string,
  ) {
    super(`cwd ${cwd} is not on exec host '${hostId}': ${hint}`);
    this.name = 'ExecHostCwdError';
  }
}

/** A host is not usable right now: fail fast instead of touching its mount (§4.2). */
export class ExecHostUnavailableError extends Error {
  readonly code = 'HOST_UNAVAILABLE';
  constructor(
    readonly hostId: string,
    readonly reason: string,
  ) {
    super(`exec host '${hostId}' is unavailable: ${reason}`);
    this.name = 'ExecHostUnavailableError';
  }
}

/**
 * Every exec host this instance knows: the built-in one plus the user-defined
 * ones of `<dataDir>/exec-hosts.json` (re-read lazily on mtime change).
 *
 * The built-in host is synthesised LAZILY, on first use, not in the
 * constructor: an incomplete ssh config must fail the spawn that needs it (with
 * `ExecHostConfigError`), not the construction of every object that merely
 * holds a registry.
 *
 * Also the keeper of each host's in-memory HEALTH, which the fail-fast guard
 * (`assertUsable`, `guardPath`) reads without any I/O: on a vanished soft NFS
 * export every sync `fs` call blocks the event loop ~15 s before EIO (Lot 0),
 * so the decision "may I touch this mount" must never itself touch it.
 */
export class ExecHostRegistry {
  private _builtin: ExecHost | null = null;
  private readonly _file: ExecHostsFile | null;
  /** Built hosts, keyed by id, rebuilt when the definition object changes. */
  private readonly _built = new Map<string, { def: ExecHostDefinition; host: RemoteExecHost }>();
  private readonly _health = new Map<string, ExecHostHealth>();
  private readonly _defListeners = new Set<() => void>();
  private readonly _healthListeners = new Set<(id: string) => void>();

  constructor(
    private readonly config: Config,
    opts: { file?: ExecHostsFile | null } = {},
  ) {
    // A partial test `Config` may have no dataDir: no file then, builtin only.
    this._file =
      opts.file !== undefined
        ? opts.file
        : config.dataDir
          ? new ExecHostsFile(path.join(config.dataDir, EXEC_HOSTS_FILENAME), {
              dataDir: config.dataDir,
              workspaceRoot: config.workspaceRoot,
            })
          : null;
  }

  /** The built-in host. Throws `ExecHostConfigError` when its ssh target is missing. */
  get builtin(): ExecHost {
    if (this._builtin === null) this._builtin = builtinExecHost(this.config);
    return this._builtin;
  }

  /** The user-defined hosts, freshly read (lazy mtime check). */
  private _userHosts(): RemoteExecHost[] {
    if (!this._file) return [];
    const { hosts } = this._file.read();
    const out: RemoteExecHost[] = [];
    const live = new Set<string>();
    let changed = false;
    for (const def of hosts) {
      live.add(def.id);
      const cached = this._built.get(def.id);
      if (cached && cached.def === def) {
        out.push(cached.host);
        continue;
      }
      const host = userExecHost(def, this.config);
      this._built.set(def.id, { def, host });
      out.push(host);
      changed = true;
    }
    for (const id of [...this._built.keys()]) {
      if (!live.has(id)) {
        this._built.delete(id);
        changed = true;
      }
    }
    if (changed) this._emit(this._defListeners, undefined);
    return out;
  }

  /**
   * Called (synchronously, after the new definitions are in place) whenever a
   * read of the file finds hosts added, removed or redefined. The file is read
   * lazily, so this fires at the first use after an edit — the tunnels'
   * supervision poll is such a use, every 15 s. Returns an unsubscribe.
   */
  onDefinitionsChanged(fn: () => void): () => void {
    this._defListeners.add(fn);
    return () => this._defListeners.delete(fn);
  }

  /**
   * Called after `setHealth` records a transition (state or reason changed) or
   * a fresh check's details. Returns an unsubscribe.
   */
  onHealthChanged(fn: (id: string) => void): () => void {
    this._healthListeners.add(fn);
    return () => this._healthListeners.delete(fn);
  }

  private _emit<A>(set: Set<(a: A) => void>, arg: A): void {
    for (const fn of [...set]) {
      try {
        fn(arg);
      } catch (err) {
        log.warn({ event: 'exec_hosts.listener_failed', error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /** The last error of the hosts file, or `null` (absent or valid). */
  fileError(): string | null {
    return this._file?.read().error ?? null;
  }

  /** `undefined` for an unknown id. */
  get(id: string): ExecHost | undefined {
    if (id === BUILTIN_EXEC_HOST_ID) return this.builtin;
    return this._userHosts().find((h) => h.id === id);
  }

  /**
   * The host for `id` (`null`/absent ⇒ built-in), or a THROW. An unknown or
   * disabled host is an error, never a silent fallback to another location
   * (plan §3).
   */
  require(id: string | null | undefined): ExecHost {
    const wanted = id ?? BUILTIN_EXEC_HOST_ID;
    const host = this.get(wanted);
    if (!host) throw new ExecHostConfigError(wanted, 'unknown exec host');
    if (!host.enabled) throw new ExecHostConfigError(wanted, 'exec host is disabled');
    return host;
  }

  list(): ExecHost[] {
    return [this.builtin, ...this._userHosts()];
  }

  /** Only the user-defined hosts (no throw from an incomplete built-in config). */
  listRemote(): RemoteExecHost[] {
    return this._userHosts();
  }

  /** The id of the host whose hook token is `bearer`, or `null`. Constant-time compares. */
  hostIdForHookToken(bearer: string): string | null {
    if (safeEqual(bearer, this.config.hookToken)) return BUILTIN_EXEC_HOST_ID;
    for (const h of this._userHosts()) {
      if (safeEqual(bearer, h.remote.hookToken)) return h.id;
    }
    return null;
  }

  // ---- health (in memory) ------------------------------------------------

  health(id: string): ExecHostHealth {
    if (id === BUILTIN_EXEC_HOST_ID) return { state: 'ok', reason: null, at: 0, details: null };
    return this._health.get(id) ?? { state: 'unknown', reason: null, at: 0, details: null };
  }

  /**
   * Record a transition. `details` replaces the last check's when given;
   * otherwise the previous details are kept (a `transport-lost` does not erase
   * what the last check saw).
   */
  setHealth(
    id: string,
    state: ExecHostHealthState,
    reason: string | null = null,
    details?: ExecHostCheckDetails,
  ): void {
    const prev = this._health.get(id);
    const keep = details ?? prev?.details ?? null;
    if (prev && prev.state === state && prev.reason === reason) {
      prev.at = Date.now();
      prev.details = keep;
      if (details) this._emit(this._healthListeners, id);
      return;
    }
    this._health.set(id, { state, reason, at: Date.now(), details: keep });
    this._emit(this._healthListeners, id);
  }

  /**
   * The fail-fast gate before anything that touches a remote host's mount or
   * spawns on it. Throws `ExecHostUnavailableError` unless its cached health is
   * `ok` or `degraded`. The built-in host is always usable here: it is this
   * machine (or its own host OS), checked by the probes, never by a mount.
   */
  assertUsable(host: ExecHost): void {
    if (!isRemoteExecHost(host)) return;
    const h = this.health(host.id);
    if (!isUsableHealth(h.state)) {
      throw new ExecHostUnavailableError(host.id, h.reason ?? `health is ${h.state}`);
    }
  }

  /** The remote host whose mount contains `p`, if any. */
  hostOwningPath(p: string): RemoteExecHost | null {
    for (const h of this._userHosts()) {
      const m = h.remote.mount;
      if (p === m || p.startsWith(m + path.sep)) return h;
    }
    return null;
  }

  /**
   * The ONE helper consulted before a server-side `fs` access to a path that may
   * sit under a host mount (§4.2). A path under no mount passes; a path under
   * the mount of a host that is not `ok` throws at once instead of blocking the
   * event loop on a dead export.
   */
  guardPath(p: string): void {
    const owner = this.hostOwningPath(path.resolve(p));
    if (owner) this.assertUsable(owner);
  }

  /** Every remote host's mount point (codegraph skips them, §4.2). */
  mountRoots(): string[] {
    return this._userHosts().map((h) => h.remote.mount);
  }
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

// ---------------------------------------------------------------------------
// Per-host derivations. Each one is the single place its decision is made, so
// Lot 2 changes it here rather than at every caller.
// ---------------------------------------------------------------------------

/** Base URL of the notification hook POST for agents on `host`. */
export function hookUrlFor(host: ExecHost): string {
  return host.hookUrl;
}

/** MCP endpoint (`{host, port}`) the agents on `host` put in their MCP config. */
export function mcpEndpointFor(host: ExecHost): { host: string; port: number } {
  return host.mcp;
}

/**
 * The per-session runtime roots for a session on `host`.
 *
 * Every server-side write of a per-session file goes through a root returned
 * here. That makes this the natural place for the Lot 2 fail-fast guard: on a
 * remote host these roots live on a mounted export, and a sync `fs` call on an
 * unreachable soft NFS mount blocks the event loop for the whole `timeo` window
 * before failing with EIO — so the host's cached health must be checked BEFORE
 * any such call, and callers must not cache the roots past a spawn.
 */
export function sessionRuntimeFor(host: ExecHost): ExecHostRuntime {
  return host.runtime;
}

/**
 * Container path → agent-visible path for agents on `host`. Identity for a
 * `local` host; prefix rewrite over the two roots for an `ssh` host.
 */
export function pathMapperFor(host: ExecHost | null | undefined): AgentPathMapper {
  if (!host || host.kind !== 'ssh') return IDENTITY_PATH_MAPPER;
  requireAgentExecHost(host);
  const p = host.paths as ExecHostPathRoots;
  const hostDataDir = p.hostDataDir as string;
  const hostWorkspaceRoot = p.hostWorkspaceRoot as string;
  return {
    data: (containerPath) => toHostPath({ containerPath, dataDir: p.dataDir, hostDataDir }),
    workspace: (containerPath) =>
      toHostPath({ containerPath, dataDir: p.workspaceRoot, hostDataDir: hostWorkspaceRoot }),
  };
}

/**
 * Translate a path a caller thinks of in container terms (a plugin-supplied
 * cwd, a job dir, a script path) into what `host`'s shell resolves: under
 * `workspaceRoot` → workspace root, under `dataDir` → data root, anything else
 * is assumed host-native and passed through. Unlike `pathMapperFor`, the caller
 * does not have to know which root the path belongs to.
 */
export function translatePathForHost(host: ExecHost, p: string): string {
  const r = host.paths;
  if (!r) return p;
  // Each root only when its host side is known — an unmapped root passes
  // through, as the pre-exec-hosts `translateCwdForHost` did.
  if (r.hostWorkspaceRoot && (p === r.workspaceRoot || p.startsWith(r.workspaceRoot + path.sep))) {
    return toHostPath({ containerPath: p, dataDir: r.workspaceRoot, hostDataDir: r.hostWorkspaceRoot });
  }
  if (r.hostDataDir && (p === r.dataDir || p.startsWith(r.dataDir + path.sep))) {
    return toHostPath({ containerPath: p, dataDir: r.dataDir, hostDataDir: r.hostDataDir });
  }
  return p;
}
