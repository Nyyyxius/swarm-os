// packages/web/src/components/ExecHostFields.tsx
//
// Exec hosts (docs/internal/plans/plan_exec_hosts.md §6) — the HOST controls,
// shared by every surface that configures where an agent runs:
// `NewOrchestratorDialog`, `SpawnWorkerDialog`, `RoleDialog`, `RolesPage`
// and the team's CONFIG tab. The twin of `ProviderFields.tsx`, and built on
// the same two rules:
//
//  1. **A host that cannot take an agent stays listed, with why.** `down`,
//     `degraded`, `full` and `disabled` are marked in the option label; only a
//     disabled host is unselectable. A down verdict may be stale — the server
//     re-checks on spawn and answers a readable `HOST_UNAVAILABLE` otherwise.
//  2. **Invisible on an instance without remote hosts.** Every caller gates on
//     `hasRemoteHosts`; this file never renders a lone "builtin" choice.
//
// Styling is passed in (`className`) like `ProviderSelect`: the v2 dialogs use
// the warm-black `.field` chrome while `RoleDialog` is still Tailwind.

import type { CSSProperties } from 'react';
import type { ExecHostView } from '../api/client';
import { hostBadgeLabel, hostOptionLabel, toggleAllow } from '../lib/execHosts';

interface ExecHostSelectProps {
  id?: string;
  /** Selected host id, or `''` for "inherit" (the `inheritLabel` entry). */
  value: string;
  hosts: readonly ExecHostView[];
  onChange: (id: string) => void;
  /** Label of the `''` entry — what the agent gets when nothing is picked. */
  inheritLabel: string;
  className?: string;
  disabled?: boolean;
}

/**
 * HOST `<select>`. A stored value the server no longer declares (host removed
 * from `exec-hosts.json`) is kept visible rather than silently replaced.
 */
export function ExecHostSelect({
  id,
  value,
  hosts,
  onChange,
  inheritLabel,
  className,
  disabled,
}: ExecHostSelectProps) {
  const known = value === '' || hosts.some((h) => h.id === value);
  return (
    <select
      id={id}
      className={className}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">{inheritLabel}</option>
      {!known && <option value={value}>{`${value} · unknown to this server`}</option>}
      {hosts.map((h) => (
        <option key={h.id} value={h.id} disabled={!h.enabled} title={h.health.reason ?? undefined}>
          {hostOptionLabel(h)}
        </option>
      ))}
    </select>
  );
}

interface ExecHostAllowPickerProps {
  /** `null` = inherit (team → role's list; role → none). */
  value: readonly string[] | null;
  hosts: readonly ExecHostView[];
  onChange: (next: string[] | null) => void;
  /**
   * Offer an INHERIT pill that sets `null` — teams only. A role is the last
   * layer, so there `null` and `[]` mean the same thing.
   */
  inheritLabel?: string;
  /** Pill colours for the Tailwind dialog, which has no v2 tokens. */
  tone?: 'v2' | 'slate';
}

/**
 * v2: the `.tag-pill` chrome of SpawnWorkerDialog's SKILLS pills (same inline
 * overrides). slate: RoleDialog's Tailwind skills buttons.
 */
function pillProps(
  active: boolean,
  tone: 'v2' | 'slate',
): { className: string; style: CSSProperties } {
  if (tone === 'slate') {
    return {
      className: 'px-2 py-1 text-xs rounded border transition-colors',
      style: active
        ? {
            borderColor: 'var(--amber, #f59e0b)',
            color: 'var(--amber, #f59e0b)',
            background: 'rgba(245,158,11,0.08)',
          }
        : { borderColor: '#475569', color: '#94a3b8', background: 'transparent' },
    };
  }
  return {
    className: 'tag-pill',
    style: {
      cursor: 'pointer',
      padding: '2px 8px',
      color: active ? 'var(--amber)' : 'var(--text-dim)',
      borderColor: active ? 'var(--amber)' : 'var(--border)',
      background: active ? 'rgba(255,180,0,0.08)' : 'transparent',
    },
  };
}

/**
 * `team.spawn_worker` host allow-list (plan §4.5): one toggle pill per host.
 * A lead may always spawn on its own host; the pills add the others.
 */
export function ExecHostAllowPicker({
  value,
  hosts,
  onChange,
  inheritLabel,
  tone = 'v2',
}: ExecHostAllowPickerProps) {
  return (
    <div
      role="group"
      aria-label="spawn hosts"
      style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}
    >
      {inheritLabel !== undefined && (
        <button
          type="button"
          aria-pressed={value === null}
          {...pillProps(value === null, tone)}
          onClick={() => onChange(null)}
        >
          {value === null ? '✓ ' : ''}
          {inheritLabel}
        </button>
      )}
      {hosts.map((h) => {
        const active = value?.includes(h.id) ?? false;
        return (
          <button
            key={h.id}
            type="button"
            aria-pressed={active}
            {...pillProps(active, tone)}
            onClick={() => onChange(toggleAllow(value, h.id))}
          >
            {active ? '✓ ' : ''}
            {h.id}
          </button>
        );
      })}
    </div>
  );
}

/** Read-only text of an allow-list, for the non-editing views. */
export function allowListText(list: readonly string[] | null | undefined, inherit: string): string {
  if (list == null) return inherit;
  return list.length > 0 ? list.join(', ') : 'own host only';
}

/**
 * The agent's host, as a chip in the agent header (desktop `pr-role`, mobile
 * `m-as-role`). Renders nothing on `builtin`, so local agents look unchanged.
 */
export function HostBadge({ execHost }: { execHost: string | null | undefined }) {
  const label = hostBadgeLabel(execHost);
  if (!label) return null;
  return (
    <span className="discord-chip" title={`agent runs on exec host ${execHost}`}>
      ⇄ {label}
    </span>
  );
}
