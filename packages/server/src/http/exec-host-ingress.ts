/**
 * Shared ingress rules for the `exec_host` field of the REST surfaces
 * (team creation, add-worker, session restart) and the MCP `team.spawn_worker`
 * tool — docs/internal/plans/plan_exec_hosts.md §3, §4.2, §6.
 *
 * Kept in one file so every door answers an unknown host, a down host and a cwd
 * outside the host's tree the same way.
 */

import * as path from 'node:path';
import {
  ExecHostConfigError,
  ExecHostUnavailableError,
  isRemoteExecHost,
  type ExecHost,
  type ExecHostRegistry,
} from '../modules/exec-hosts/index.js';
import { resolveUnderRoots } from './validation.js';

/** An `exec_host` body field: absent ⇒ `undefined`, `null`/'' ⇒ `null`, else the id. */
export function parseExecHostField(
  x: unknown,
  field: string,
): { ok: true; value: string | null | undefined } | { ok: false; error: string } {
  if (x === undefined) return { ok: true, value: undefined };
  if (x === null || x === '') return { ok: true, value: null };
  if (typeof x !== 'string') return { ok: false, error: `${field} must be a string or null` };
  return { ok: true, value: x };
}

/** HTTP shape of an exec-host error, or `null` for anything else. */
export function execHostHttpError(err: unknown): { status: number; body: object } | null {
  if (err instanceof ExecHostUnavailableError) {
    return {
      status: 503,
      body: { error: err.message, code: 'HOST_UNAVAILABLE', hostId: err.hostId, reason: err.reason },
    };
  }
  if (err instanceof ExecHostConfigError) {
    return { status: 400, body: { error: err.message, code: 'INVALID_EXEC_HOST', hostId: err.hostId } };
  }
  return null;
}

/**
 * A user-supplied cwd for a session on `host`: for a REMOTE host, interpreted
 * under the host's workspace (`<mount>/workspace`) — relative to it when it is
 * not already inside, like `normalizeWorkspaceRelativeCwd` does for the built-in
 * workspace — and also accepted as the HOST-side spelling (`<hostRoot>/
 * workspace/…`), which is what a lead running on that host sees and passes.
 *
 * The containment check `realpath`s through the mount, so it runs only after
 * the fail-fast guard said the host is usable (§4.2). Returns the server-side
 * realpath.
 */
export async function resolveCwdForHost(
  registry: ExecHostRegistry,
  host: ExecHost,
  cwd: string,
): Promise<string> {
  if (!isRemoteExecHost(host)) throw new Error('resolveCwdForHost: not a remote host');
  const ws = host.paths.workspaceRoot;
  const hostWs = host.paths.hostWorkspaceRoot ?? ws;
  let p = cwd;
  if (p === hostWs || p.startsWith(hostWs + '/')) {
    p = ws + p.slice(hostWs.length);
  } else if (p !== ws && !p.startsWith(ws + path.sep)) {
    const trimmed = p.replace(/^\/+/, '');
    p = trimmed.length === 0 ? ws : path.join(ws, trimmed);
  }
  registry.assertUsable(host);
  return resolveUnderRoots(p, [ws], { label: 'cwd', rootLabel: `workspace of exec host '${host.id}'` });
}
