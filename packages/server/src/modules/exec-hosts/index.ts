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
 * Lot 1 (this file): the registry holds exactly ONE host, `builtin`, synthesised
 * from the env config — kind `local` or `ssh` exactly as `SWARM_OS_AGENT_TRANSPORT`
 * says. Every value below is the value the old code read from `Config` at the
 * same place, so an existing deployment sees no change (frozen byte for byte by
 * `builtin-freeze.test.ts`). Extra hosts (a file, `<dataDir>/exec-hosts.json`)
 * arrive in Lot 2.
 *
 * Instance-level work that is NOT about an agent (the update runner, boot
 * `initRuntime`, `improve-via-ssh`, plugin `host-exec` jobs) stays on the
 * built-in host and says so explicitly with `builtinExecHost(config)`.
 */

import * as path from 'node:path';
import type { AgentTransport, Config } from '../../config.js';
import { toHostPath } from '../orchestrator/path-translate.js';
import { IDENTITY_PATH_MAPPER, type AgentPathMapper } from '../providers/types.js';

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
 * Every exec host this instance knows. Lot 1: only `builtin`.
 *
 * The built-in host is synthesised LAZILY, on first use, not in the
 * constructor: an incomplete ssh config must fail the spawn that needs it (with
 * `ExecHostConfigError`), not the construction of every object that merely
 * holds a registry.
 */
export class ExecHostRegistry {
  private _builtin: ExecHost | null = null;

  constructor(private readonly config: Config) {}

  /** The built-in host. Throws `ExecHostConfigError` when its ssh target is missing. */
  get builtin(): ExecHost {
    if (this._builtin === null) this._builtin = builtinExecHost(this.config);
    return this._builtin;
  }

  /** `undefined` for an unknown id. */
  get(id: string): ExecHost | undefined {
    return id === BUILTIN_EXEC_HOST_ID ? this.builtin : undefined;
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
    return [this.builtin];
  }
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
