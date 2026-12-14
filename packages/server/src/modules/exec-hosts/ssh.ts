/**
 * Pure builders for everything swarm-os runs over ssh against a USER-DEFINED
 * exec host (docs/internal/plans/plan_exec_hosts.md §4.4, §4.7, §11).
 *
 * Every function here returns a string or an argv and touches nothing: these
 * strings are executed by ssh or by bash on another machine, so a quoting slip
 * is not a type error — it is an agent that silently fails over there. Each one
 * is frozen by a unit test (`ssh.test.ts`), like `buildRemoteCommand`.
 *
 * The BUILT-IN host never goes through this file: its argv is frozen by
 * `builtin-freeze.test.ts` and keeps the historical `ControlMaster=auto` shape.
 */

import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { shellQuote } from '../orchestrator/agent-process.js';

/**
 * The mux socket path for a host. Keyed by HOST ID, not by target: two hosts
 * with the same target but different keys must not share a master (§4.4).
 *
 * A Unix socket path is limited to ~104–108 bytes (Lot 0). `<dataDir>/s/<id>.sock`
 * is used when it fits in 100; otherwise a per-instance dir under the OS tmp
 * dir, named after a hash of `dataDir` so two instances never share it.
 */
export function controlPathFor(dataDir: string, hostId: string): string {
  const preferred = path.join(dataDir, 's', `${hostId}.sock`);
  if (Buffer.byteLength(preferred) <= 100) return preferred;
  const tag = createHash('sha256').update(dataDir).digest('hex').slice(0, 10);
  return path.join(os.tmpdir(), `swarm-os-${tag}`, `${hostId}.sock`);
}

/**
 * Per-host `known_hosts` under `<dataDir>/ssh/` (§4.1): persisted across
 * container recreates (it is under the data volume), and one file per host so
 * a host's key change never touches the others.
 */
export function knownHostsPathFor(dataDir: string, hostId: string): string {
  return path.join(dataDir, 'ssh', `known_hosts.${hostId}`);
}

/**
 * Default remote ports of the two reverse forwards: a stable pair derived from
 * the instance name and the host id, in [20000, 39999]. Two instances using the
 * same host account get different ports by default — without it the second
 * master would fail with "remote port forwarding failed" forever. Even, odd:
 * `mcp`, `hook`.
 */
export function deriveRemotePorts(instanceName: string, hostId: string): { mcp: number; hook: number } {
  const h = createHash('sha256').update(`${instanceName}\0${hostId}`).digest();
  const slot = h.readUInt32BE(0) % 10_000;
  const mcp = 20_000 + slot * 2;
  return { mcp, hook: mcp + 1 };
}

/** What the ssh builders need to know about a user-defined host. */
export interface SshEndpoint {
  target: string;
  keyPath: string;
  port: number;
  controlPath: string;
  knownHostsPath: string;
}

/** Options common to the master and its clients. */
function commonOpts(ep: SshEndpoint): string[] {
  return [
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile=${ep.knownHostsPath}`,
    // Never prompt: a password / passphrase prompt inside a server process
    // waits forever on a stdin nobody writes to.
    '-o', 'BatchMode=yes',
    '-i', ep.keyPath,
    '-p', String(ep.port),
  ];
}

/**
 * The explicit, supervised mux master (§4.4, Lot 0 item 2):
 *
 *  - `-M -N -f`: master, no remote command, background once connected. With
 *    `ExitOnForwardFailure=yes`, `-f` waits for EVERY remote forward to be
 *    confirmed before forking — so "the command exited 0" means "both tunnels
 *    are bound by us". Without it (today's built-in `ExitOnForwardFailure=no`)
 *    a collision leaves a master with no forward and exit 0: the silent bug.
 *  - two `-R` bound to the host's LOOPBACK only: MCP and the hook-only listener.
 *    The main API port is never forwarded.
 *  - `ServerAliveInterval=15` × 3: the server notices a dead link in ~45 s.
 */
export function buildMasterArgs(
  ep: SshEndpoint,
  forwards: { remoteMcp: number; localMcp: number; remoteHook: number; localHook: number },
): string[] {
  return [
    '-M', '-N', '-f',
    '-o', 'ControlMaster=yes',
    '-o', `ControlPath=${ep.controlPath}`,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=10',
    ...commonOpts(ep),
    '-R', `127.0.0.1:${forwards.remoteMcp}:127.0.0.1:${forwards.localMcp}`,
    '-R', `127.0.0.1:${forwards.remoteHook}:127.0.0.1:${forwards.localHook}`,
    ep.target,
  ];
}

/** `ssh -O <op>` against the master socket (`check` | `exit`). */
export function buildMasterControlArgs(ep: SshEndpoint, op: 'check' | 'exit'): string[] {
  return ['-o', `ControlPath=${ep.controlPath}`, '-O', op, ep.target];
}

/**
 * Prefix of every CLIENT of the master — agent PTYs, transcript readers, the
 * host prepare / kill scripts. Ends with `<target> --`; the caller appends the
 * remote command.
 *
 *  - `ControlMaster=no`: a client never becomes a master by accident (with
 *    `auto`, whichever ssh connected first owned the tunnel — and took it down
 *    when it exited).
 *  - NO `-R`, ever: a client's forward lands on the master and outlives the
 *    client (Lot 0).
 *  - `ProxyCommand=false`: when the master is gone, ssh would otherwise fall
 *    back to a DIRECT connection — an agent that runs, but with no tunnel, so
 *    no MCP and no hooks, and nothing says so. With a proxy that fails, the
 *    mux socket is the only way in: no master ⇒ exit 255 ⇒ `transport-lost`.
 *    The mux client is tried before any proxy is spawned, so a live master is
 *    unaffected.
 */
export function buildMuxClientArgs(ep: SshEndpoint, opts: { tty?: boolean } = {}): string[] {
  return [
    ...(opts.tty ? ['-tt'] : []),
    '-o', 'ControlMaster=no',
    '-o', `ControlPath=${ep.controlPath}`,
    '-o', 'ProxyCommand=false',
    ...commonOpts(ep),
    ep.target,
    '--',
  ];
}

/**
 * Host-side path of a session's pid file (§4.7). Under `runtime/pids/` of the
 * export, NOT in the per-session config dir: codex and gemini homes are deleted
 * on exit, and the kill script must still find the pid of a session whose
 * server-side state is already gone.
 */
export function remotePidFile(hostRoot: string, sessionId: string): string {
  return path.posix.join(hostRoot, 'runtime', 'pids', sessionId);
}

/** Env var every agent on a remote host carries; its value is the session id (§4.7). */
export const SESSION_MARKER_ENV = 'SWARM_OS_SESSION_ID';

/**
 * Shared `~/.claude` entries that are DIRECTORIES — the ones a fresh account
 * lacks. The per-session config dir symlinks to them; a dangling `projects`
 * link makes the `SessionStart` hook fail and claude writes NO transcript,
 * silently (Lot 0 item 3).
 */
export function claudeSharedDirs(entries: readonly string[]): string[] {
  return entries.filter((e) => !e.includes('.'));
}

/** Markers framing the seed in the check script's stdout. */
export const SEED_BEGIN = '__SWARM_OS_SEED_BEGIN__';
export const SEED_END = '__SWARM_OS_SEED_END__';

/** The seed JSON between the markers, or `null` when absent/invalid. */
export function parseSeed(stdout: string): Record<string, unknown> | null {
  const b = stdout.indexOf(SEED_BEGIN);
  const e = stdout.indexOf(SEED_END);
  if (b < 0 || e < 0 || e < b) return null;
  const body = stdout.slice(b + SEED_BEGIN.length, e).trim();
  if (body.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fall through */
  }
  return null;
}

/**
 * The orphan kill run on the host before a session is resumed there (§4.7).
 *
 * After a network blip the remote CLI and its tool subprocesses keep running;
 * resuming without this would put a SECOND agent on the same cwd and
 * transcript. A session kill is not enough (Lot 0): claude's Bash tool runs each
 * command in its own session and detached children are reparented to pid 1.
 * What every descendant does share is the per-session env marker
 * (`SWARM_OS_SESSION_ID=<id>`), so:
 *
 *  1. SIGTERM the recorded pid — only if its start time (field 22 of
 *     `/proc/<pid>/stat`) still matches the pid file: a reused pid is someone
 *     else's process;
 *  2. after a grace, SIGKILL every process of this user whose environ holds
 *     the EXACT marker entry (`grep -qxF` on the NUL-split environ);
 *  3. print how many remain, and drop the pid file.
 *
 * The script's own processes do not carry the marker (it arrives on a fresh ssh
 * channel), so it never kills itself. Returns the script body, run as
 * `hostExec(host, ['bash', '-c', script])`.
 */
export function buildOrphanKillScript(opts: {
  pidFile: string;
  sessionId: string;
  graceS?: number;
}): string {
  const grace = opts.graceS ?? 3;
  const marker = `${SESSION_MARKER_ENV}=${opts.sessionId}`;
  return [
    `F=${shellQuote(opts.pidFile)}`,
    `M=${shellQuote(marker)}`,
    `if [ -r "$F" ]; then read P S < "$F"; ` +
      `C=$(cut -d" " -f22 /proc/$P/stat 2>/dev/null); ` +
      `if [ -n "$P" ] && [ -n "$C" ] && [ "$C" = "$S" ]; then kill -TERM "$P" 2>/dev/null; fi; fi`,
    `mark() { for p in $(pgrep -u "$(id -u)"); do ` +
      `tr "\\0" "\\n" < /proc/$p/environ 2>/dev/null | grep -qxF "$M" && echo "$p"; done; }`,
    `L=$(mark); if [ -n "$L" ]; then sleep ${grace}; L=$(mark); [ -n "$L" ] && kill -KILL $L 2>/dev/null; sleep 0.5; fi`,
    `echo "remaining=$(mark | wc -l)"`,
    `rm -f "$F"`,
  ].join('; ');
}

/** `remaining=<n>` out of the kill script's stdout, or `null`. */
export function parseOrphanKillOutput(stdout: string): number | null {
  const m = /remaining=(\d+)/.exec(stdout);
  return m ? Number(m[1]) : null;
}

/** Last line of the health-check script: a truncated output never reads as a good one. */
export const CHECK_OK = '__SWARM_OS_CHECK_OK__';

/** Sub-directory of `<root>/runtime` holding the two-way mount markers (§4.6). */
export const HEALTH_DIR = '.health';

/**
 * The FULL host check (§4.6) — still ONE round trip through the master, run as
 * the agent account under the login shell (`hostExec` wraps it in `bash -lc`,
 * so a CLI under `~/.local/bin` or a version manager resolves exactly as it
 * will for the agent). It does the prepare work (§4.3: `mkdir -p` of the
 * shared `~/.claude` subdirs and `runtime/pids` ON THE HOST, never through the
 * mount; the account's `~/.claude.json` between markers) and reports, one tab-separated `chk`/`bin` line per fact:
 *
 *  - `hostWrite`   — `runtime/.health` is writable on the host;
 *  - `serverMarker` — the marker the SERVER wrote through its mount just
 *    before this round trip is visible here with the right content, i.e. the
 *    mount and `hostRoot` are the same tree (the reverse direction is checked
 *    by the server reading `host-<nonce>` back through the mount);
 *  - `tunnel.mcp` / `tunnel.hook` — HTTP status of a request sent to each
 *    reverse forward (`000` = nothing answered); `curl missing` otherwise;
 *  - `geminiOAuth` — the host account holds gemini OAuth credentials (the
 *    server cannot see that file: it picks the auth type from this);
 *  - one `bin` line per provider binary: resolved path and first line of
 *    `--version` (in parallel; gemini with a throwaway home so a probe never
 *    writes the account's state or triggers its auto-update);
 *  - the `~/.claude.json` trust seed between markers, then `CHECK_OK`.
 */
export function buildHostCheckScript(opts: {
  claudeDir: string;
  sharedDirs: readonly string[];
  hostRoot: string;
  geminiDir: string | null;
  binaries: readonly string[];
  nonce: string;
  ports: { mcp: number; hook: number };
}): string {
  const rt = path.posix.join(opts.hostRoot, 'runtime');
  const h = path.posix.join(rt, HEALTH_DIR);
  const dirs = [
    ...opts.sharedDirs.map((d) => path.posix.join(opts.claudeDir, d)),
    path.posix.join(rt, 'pids'),
    h,
  ];
  const nonce = opts.nonce.replace(/[^a-zA-Z0-9-]/g, '');
  const seed = `${opts.claudeDir}.json`;
  const bins = opts.binaries.filter((b) => /^[A-Za-z0-9._-]+$/.test(b));
  const T = '\t';
  return [
    `mkdir -p ${dirs.map(shellQuote).join(' ')} 2>/dev/null`,
    `H=${shellQuote(h)}`,
    `if printf %s ${nonce} > "$H/host-${nonce}" 2>/dev/null; then echo "chk${T}hostWrite${T}ok"; else echo "chk${T}hostWrite${T}fail"; fi`,
    `if [ "$(cat "$H/server-${nonce}" 2>/dev/null)" = ${nonce} ]; then echo "chk${T}serverMarker${T}ok"; else echo "chk${T}serverMarker${T}missing"; fi`,
    `rm -f "$H/server-${nonce}"`,
    // Markers a crashed check left behind.
    `find "$H" -maxdepth 1 -type f -mmin +10 -delete 2>/dev/null`,
    `if command -v curl >/dev/null 2>&1; then ` +
      `c=$(curl -s -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:${opts.ports.mcp}/ 2>/dev/null); echo "chk${T}tunnel.mcp${T}\${c:-000}"; ` +
      `c=$(curl -s -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:${opts.ports.hook}/ 2>/dev/null); echo "chk${T}tunnel.hook${T}\${c:-000}"; ` +
      `else echo "chk${T}curl${T}missing"; fi`,
    opts.geminiDir
      ? `if [ -f ${shellQuote(path.posix.join(opts.geminiDir, 'oauth_creds.json'))} ]; then echo "chk${T}geminiOAuth${T}1"; fi`
      : 'true',
    `T=$(mktemp -d)`,
    `for b in ${bins.length > 0 ? bins.join(' ') : '__none__'}; do ( ` +
      `p=$(command -v "$b" 2>/dev/null); v=; ` +
      `if [ -n "$p" ]; then mkdir -p "$T/home-$b"; v=$(GEMINI_CLI_HOME="$T/home-$b" timeout 15 "$b" --version </dev/null 2>&1 | head -n1 | tr -d '\\t\\r'); fi; ` +
      `printf 'bin\\t%s\\t%s\\t%s\\n' "$b" "$p" "$v" > "$T/out-$b" ) & done; wait`,
    `cat "$T"/out-* 2>/dev/null; rm -rf "$T"`,
    `echo ${SEED_BEGIN}; cat ${shellQuote(seed)} 2>/dev/null; echo; echo ${SEED_END}`,
    `echo ${CHECK_OK}`,
  ].join('\n');
}

/** What the check script printed, parsed. Pure. */
export interface HostCheckOutput {
  complete: boolean;
  facts: Record<string, string>;
  binaries: Record<string, { path: string | null; version: string | null }>;
  seed: Record<string, unknown> | null;
}

export function parseHostCheckOutput(stdout: string): HostCheckOutput {
  const facts: Record<string, string> = {};
  const binaries: HostCheckOutput['binaries'] = {};
  for (const line of stdout.split('\n')) {
    const f = line.split('\t');
    if (f[0] === 'chk' && f.length >= 3) facts[f[1] as string] = (f[2] as string).trim();
    if (f[0] === 'bin' && f.length >= 3) {
      const p = (f[2] ?? '').trim();
      const v = (f[3] ?? '').trim();
      binaries[f[1] as string] = { path: p || null, version: p && v ? v.slice(0, 120) : null };
    }
  }
  return { complete: stdout.includes(CHECK_OK), facts, binaries, seed: parseSeed(stdout) };
}
