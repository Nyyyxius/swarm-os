// packages/web/src/lib/execHosts.ts
//
// Exec hosts (docs/internal/plans/plan_exec_hosts.md §6) — pure helpers shared
// by the host selectors, the agent host badge and the SETTINGS ▸ HOSTS panel.
//
// The rule every surface follows: an instance with only the built-in host must
// look exactly as it did before exec hosts existed. `hasRemoteHosts` is the
// switch; nothing host-related renders when it is false.

import type { ExecHostHealthState, ExecHostView } from '../api/client';

/** Id of the host synthesised from the env configuration. */
export const BUILTIN_EXEC_HOST = 'builtin';

/** Does this instance declare at least one host besides `builtin`? */
export function hasRemoteHosts(hosts: readonly ExecHostView[]): boolean {
  return hosts.some((h) => !h.builtin);
}

/**
 * The host a new agent resolves to — `session > team > role > builtin`, the
 * server's rule (`resolveExecHostId`). Used to ask `GET /providers` about the
 * right machine before the agent exists.
 */
export function resolveHostId(...layers: ReadonlyArray<string | null | undefined>): string {
  for (const l of layers) if (typeof l === 'string' && l.length > 0) return l;
  return BUILTIN_EXEC_HOST;
}

/** The badge text for an agent's host, or `null` when it runs on `builtin`. */
export function hostBadgeLabel(execHost: string | null | undefined): string | null {
  if (!execHost || execHost === BUILTIN_EXEC_HOST) return null;
  return execHost.toUpperCase();
}

/** Is the host at its `maxAgents` cap (a new spawn would be refused with 409)? */
export function isAtCapacity(h: ExecHostView): boolean {
  return h.maxAgents != null && h.liveAgents >= h.maxAgents;
}

/** `3 / 4` live agents over the cap, `3` when the host has none. */
export function capacityLabel(h: ExecHostView): string {
  return h.maxAgents != null ? `${h.liveAgents} / ${h.maxAgents}` : `${h.liveAgents}`;
}

/**
 * Option label for a host `<select>`. A host that cannot take an agent right
 * now stays listed — like an unavailable provider — but says why. `down` is
 * NOT disabled: the server re-checks a stale verdict on spawn, and a refusal
 * comes back as a readable `HOST_UNAVAILABLE`.
 */
export function hostOptionLabel(h: ExecHostView): string {
  const base = h.builtin ? `${h.id} (this server)` : h.target ? `${h.id} · ${h.target}` : h.id;
  const marks: string[] = [];
  if (!h.enabled) marks.push('disabled');
  else if (h.health.state === 'unknown') marks.push('unchecked');
  else if (h.health.state !== 'ok') marks.push(h.health.state);
  if (isAtCapacity(h)) marks.push('full');
  return marks.length > 0 ? `${base} · ${marks.join(', ')}` : base;
}

/** `dot` / chip class for a health state, in the theme's ok/warn/bad scale. */
export function healthTone(
  state: ExecHostHealthState,
  enabled = true,
): 'ok' | 'warn' | 'bad' | 'stopped' {
  if (!enabled) return 'stopped';
  if (state === 'ok') return 'ok';
  if (state === 'unknown') return 'stopped';
  if (state === 'degraded') return 'warn';
  return 'bad';
}

/**
 * Toggle one id in an allow-list. `null` (inherit the role's list) starts from
 * an empty one. The result may be `[]`: on a TEAM that is meaningful — "own
 * host only", overriding the role (`Orchestrator.mayLeadSpawnOn`) — so the
 * caller decides whether an empty list collapses to `null` (roles) or not.
 */
export function toggleAllow(list: readonly string[] | null | undefined, id: string): string[] {
  const cur = list ?? [];
  return cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
}

/**
 * Same allow-list, order aside — so an untouched one is not re-saved. `null`
 * (inherit) and `[]` (own host only) are different settings on a team.
 */
export function sameAllow(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  if (a == null || b == null) return (a == null) === (b == null);
  return a.length === b.length && a.every((v) => b.includes(v));
}

/** Short human list of binaries found on the host (`claude 2.1.3 · codex —`). */
export function binariesSummary(
  binaries: Record<string, { path: string | null; version: string | null }> | undefined,
): Array<{ name: string; found: boolean; version: string | null }> {
  if (!binaries) return [];
  return Object.entries(binaries)
    .map(([name, b]) => ({ name, found: b.path != null, version: b.version }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
