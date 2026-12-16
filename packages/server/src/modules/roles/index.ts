/**
 * Roles — reusable orchestrator templates.
 *
 * A role lets the operator pre-fill an orchestrator's lead prompt, preambles,
 * default model/effort/permission-mode, the number of workers to spawn at
 * boot, and a per-orchestrator set of connectors (Discord webhook URL today).
 * Every field except `label` is optional — the role can also be used purely
 * as a descriptive tag.
 *
 * Storage: rows in the `roles` SQLite table. Connectors are JSON-serialized
 * in a single `connectors_json` column to stay future-proof for new
 * connector types without further schema churn.
 */

import * as crypto from 'node:crypto';
import { withModule } from '../../logger.js';
import type { SwarmDb, RoleRow } from '../db/index.js';
import type { EffortLevel, PermissionMode } from '../../config.js';

const log = withModule('roles');

/**
 * Connector type discriminant. `'discord'` is the built-in; any other string
 * is a plugin-provided connector type (J4) whose provider lives in the
 * `ConnectorRegistry`. The `(string & {})` keeps `'discord'` autocompletion
 * while still accepting arbitrary plugin types.
 */
export type ConnectorType = 'discord' | (string & {});

/**
 * System-notification kinds a connection can opt into (connectors v2, §4.6).
 * Mirrors `notify/index.ts` `NotificationKind` — duplicated as a plain string
 * union here so the roles module does not import the notifier layer.
 */
export type ConnectorNotifyKind =
  | 'session.waiting'
  | 'session.approval_requested'
  | 'orchestrator.ended'
  | 'session.exit_anomaly'
  | 'session.budget_exceeded';

/**
 * Author allow-list of one connection, ENFORCED BY THE HOST (connectors v2,
 * decision 2). Fail-closed: an absent/empty list with `allowAll !== true` lets
 * NOTHING in — no inbox delivery, no approval decision. `allowedUserIds` is a
 * comma-separated string (the config schema stays flat), matched verbatim
 * against the platform author id the provider reports.
 */
export interface ConnectorAccess {
  allowedUserIds?: string;
  allowAll?: boolean;
}

/**
 * One connection of a role (connectors v2, docs/internal/analyses/connecteurs/
 * 00-architecture.md §4.1). The SAME envelope for every type — the built-in
 * Discord included: provider-specific fields live under `config` (validated at
 * the route layer against the type's declared schema), the common knobs sit
 * beside it.
 *
 * `id` is minted by the server (`cn_…`), stable for the life of the connection
 * and never reused; it is the subscription key `(orchId, connectorId)`
 * everywhere downstream (spawner, registry, providers, approvals, MCP tools).
 *
 * Legacy rows (flat Discord `{type, webhookUrl, channelId, botToken}`, or
 * entries without `id`) are normalised on read (`normalizeConnectors`) and
 * rewritten once at boot (`RoleStore.migrateConnectorsV2`).
 */
export interface Connector {
  id: string;
  type: ConnectorType;
  /** Operator label shown in the UI and to the lead (« Slack #ops »). */
  label?: string;
  /** Default true. `false` keeps the connection (and its secrets) but never wires it. */
  enabled?: boolean;
  config: Record<string, unknown>;
  /** Default true. `false` = outbound only: inbound messages are dropped by the host. */
  inbound?: boolean;
  /** Which system notifications this connection receives. Default `'all'`. */
  notify?: 'all' | 'none' | ConnectorNotifyKind[];
  /** Default true. Post approval cards on this connection. */
  approvals?: boolean;
  /** Author allow-list (fail-closed). See `ConnectorAccess`. */
  access?: ConnectorAccess;
}

/** Common (non-config) fields of a connection, in a stable order. */
export const CONNECTOR_COMMON_FIELDS = [
  'label',
  'enabled',
  'inbound',
  'notify',
  'approvals',
  'access',
] as const;

/** `cn_` + 10 url-safe chars. Random for new connections. */
export function mintConnectorId(): string {
  return `cn_${crypto.randomBytes(8).toString('base64url').slice(0, 10)}`;
}

/**
 * DETERMINISTIC id for a legacy connection that predates ids, derived from its
 * role, position and type. Deterministic on purpose: a row read before the boot
 * migration rewrote it (or by a downgraded/upgraded process) yields the SAME id
 * every time, so the id is stable from one boot to the next even if the
 * migration never persisted it.
 */
export function legacyConnectorId(roleId: string, index: number, type: string): string {
  const h = crypto.createHash('sha256').update(`${roleId}\u0000${index}\u0000${type}`).digest();
  return `cn_${h.toString('base64url').slice(0, 10)}`;
}

const NOTIFY_KINDS: ReadonlySet<string> = new Set<ConnectorNotifyKind>([
  'session.waiting',
  'session.approval_requested',
  'orchestrator.ended',
  'session.exit_anomaly',
  'session.budget_exceeded',
]);

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return x != null && typeof x === 'object' && !Array.isArray(x);
}

/** Narrow a stored `notify` value; anything unrecognised is dropped (= default). */
function normalizeNotify(x: unknown): Connector['notify'] | undefined {
  if (x === 'all' || x === 'none') return x;
  if (Array.isArray(x)) {
    return x.filter((k): k is ConnectorNotifyKind => typeof k === 'string' && NOTIFY_KINDS.has(k));
  }
  return undefined;
}

/** Narrow a stored `access` value. */
function normalizeAccess(x: unknown): ConnectorAccess | undefined {
  if (!isPlainObject(x)) return undefined;
  const out: ConnectorAccess = {};
  if (typeof x.allowedUserIds === 'string') out.allowedUserIds = x.allowedUserIds;
  if (typeof x.allowAll === 'boolean') out.allowAll = x.allowAll;
  return out;
}

export interface NormalizeResult {
  connectors: Connector[];
  /** True when at least one entry was legacy (flat Discord / no id / bad shape). */
  changed: boolean;
}

/**
 * Normalise a persisted (or plugin-supplied) connectors array to the v2
 * envelope. Pure + total: never throws, drops entries that are not objects or
 * carry no type.
 *
 *  - flat Discord (`webhookUrl/channelId/botToken` at top level) → `config`;
 *  - missing `id` → `legacyConnectorId(roleId, index, type)` (deterministic);
 *  - a LEGACY connection (no id) keeps today's behaviour, which is "everyone in
 *    the channel may talk to the lead": it is migrated with
 *    `access.allowAll = true` (decision 2 — the UI shows a warning). A
 *    Discord connection without a webhook gets `notify: 'none'` so its system
 *    notifications keep flowing to the instance notifier exactly as before
 *    (pre-v2 a bot-only Discord role never posted them in its channel);
 *  - duplicate ids within the role → the later ones get a fresh deterministic
 *    id (defence against a hand-edited row).
 */
/**
 * `PRAGMA user_version` bit of the ONE-SHOT connectors v2 migration (bit 0 is
 * the model-aliases migration). Once set, an id-less entry is no longer
 * "legacy, open" but an anomaly, read and repaired fail-closed (review F3).
 */
export const CONNECTORS_V2_MIGRATION_BIT = 2;

export function normalizeConnectors(
  roleId: string,
  raw: unknown,
  opts: { legacyOpen?: boolean } = {},
): NormalizeResult {
  const legacyOpen = opts.legacyOpen ?? true;
  if (!Array.isArray(raw)) return { connectors: [], changed: raw != null };
  const out: Connector[] = [];
  const seen = new Set<string>();
  let changed = false;
  raw.forEach((entry, index) => {
    if (!isPlainObject(entry) || typeof entry.type !== 'string' || entry.type.length === 0) {
      changed = true;
      return;
    }
    const type = entry.type;
    let config: Record<string, unknown>;
    if (isPlainObject(entry.config)) {
      config = { ...entry.config };
    } else {
      // Flat legacy shape (Discord pre-v2, or a config-less generic entry).
      changed = true;
      config = {};
      for (const k of ['webhookUrl', 'channelId', 'botToken'] as const) {
        if (typeof entry[k] === 'string' && entry[k] !== '') config[k] = entry[k];
      }
    }
    const legacy = typeof entry.id !== 'string' || entry.id.length === 0;
    let id = legacy ? legacyConnectorId(roleId, index, type) : (entry.id as string);
    if (seen.has(id)) {
      changed = true;
      id = legacyConnectorId(roleId, index, `${type}#dup`);
    }
    if (legacy) changed = true;
    seen.add(id);
    const c: Connector = { id, type, config };
    if (typeof entry.label === 'string' && entry.label.trim() !== '') c.label = entry.label.trim();
    if (typeof entry.enabled === 'boolean') c.enabled = entry.enabled;
    if (typeof entry.inbound === 'boolean') c.inbound = entry.inbound;
    const notify = normalizeNotify(entry.notify);
    if (notify !== undefined) c.notify = notify;
    if (typeof entry.approvals === 'boolean') c.approvals = entry.approvals;
    const access = normalizeAccess(entry.access);
    if (access !== undefined) c.access = access;
    if (legacy && !legacyOpen) {
      // After the one-shot migration an id-less entry is NOT a pre-v2
      // connection (e.g. written back by a downgraded server that dropped ids
      // and allow-lists): fail-closed (F3).
      if (c.access === undefined) c.access = {};
    } else if (legacy) {
      // Pre-v2 behaviour preserved (see the doc comment above).
      if (c.access === undefined) c.access = { allowAll: true };
      if (type === 'discord' && c.notify === undefined && typeof config.webhookUrl !== 'string') {
        c.notify = 'none';
      }
    }
    out.push(c);
  });
  return { connectors: out, changed };
}

/** Is this connection enabled? (default true) */
export function isConnectorEnabled(c: Connector): boolean {
  return c.enabled !== false;
}

/** Does this connection accept inbound messages? (default true) */
export function isConnectorInbound(c: Connector): boolean {
  return c.inbound !== false;
}

/** Does this connection receive approval cards? (default true) */
export function connectorWantsApprovals(c: Connector): boolean {
  return c.approvals !== false;
}

/** Does this connection receive the system notification `kind`? (default all) */
export function connectorWantsNotification(c: Connector, kind: string): boolean {
  const n = c.notify ?? 'all';
  if (n === 'all') return true;
  if (n === 'none') return false;
  return (n as string[]).includes(kind);
}

/** Parse the comma-separated allow-list into a set of trimmed, non-empty ids. */
export function parseAllowedUserIds(csv: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!csv) return out;
  for (const part of csv.split(',')) {
    const t = part.trim();
    if (t) out.add(t);
  }
  return out;
}

/**
 * Host-side allow-list verdict (decision 2). Fail-closed: `allowAll` lets
 * everyone in; otherwise the author id must be listed. An absent author id is
 * refused unless `allowAll` — a v1 provider that does not report author ids
 * therefore needs an explicit `allowAll`.
 */
export function isAuthorAllowed(c: Connector, authorId: string | null | undefined): boolean {
  if (c.access?.allowAll === true) return true;
  if (!authorId) return false;
  return parseAllowedUserIds(c.access?.allowedUserIds).has(authorId);
}

/**
 * OPTIONAL per-role override of the approval gate (human-in-the-loop guard,
 * docs/garde-fous-approbation.md §9, P5). Absent (`null`) on a role → the guard
 * behaves EXACTLY as the built-in default: it arms for the modes
 * `isPromptingMode` selects (claude default/plan/acceptEdits), and the Discord
 * approval notification is ON. Every field is independently optional, so a role
 * can override one aspect and inherit the rest.
 */
export interface RoleApprovalSettings {
  /**
   * Master switch for the guard on teams of this role. `false` = never create
   * an approval — the session runs as if the gate did not exist (identical to a
   * bypass session for this purpose). `true`/`undefined` = the guard is active
   * (which modes arm it is still governed by `armingModes` / the default).
   */
  enabled?: boolean;
  /**
   * Explicit allowlist of permission modes that ARM the guard, overriding the
   * built-in per-provider default (`isPromptingMode`). Matched verbatim against
   * `session.permissionMode`. An empty array arms for NO mode. `undefined` =
   * inherit the default.
   */
  armingModes?: string[];
  /**
   * Whether the Discord approval embed/message is posted for this role. `false`
   * = suppress it (the web toast/page, REST API and console remain the actionable
   * controls). `undefined`/`true` = ON.
   */
  discordNotify?: boolean;
}

/**
 * Defensively parse the persisted `approval_json`. Any malformed / unexpected
 * shape degrades to `null` (no override) rather than throwing — this is read on
 * the hook path indirectly and must never break arming. Only recognised,
 * correctly-typed fields survive.
 */
export function parseApprovalSettings(json: string | null | undefined): RoleApprovalSettings | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const out: RoleApprovalSettings = {};
    if (typeof obj.enabled === 'boolean') out.enabled = obj.enabled;
    if (Array.isArray(obj.armingModes)) {
      out.armingModes = obj.armingModes.filter((m): m is string => typeof m === 'string');
    }
    if (typeof obj.discordNotify === 'boolean') out.discordNotify = obj.discordNotify;
    return Object.keys(out).length > 0 ? out : null;
  } catch (err) {
    log.warn({
      event: 'roles.approval_parse_failed',
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Serialize approval settings for storage. `null`/empty → `null` (no override). */
function serializeApprovalSettings(approval: RoleApprovalSettings | null | undefined): string | null {
  if (!approval) return null;
  const out: RoleApprovalSettings = {};
  if (typeof approval.enabled === 'boolean') out.enabled = approval.enabled;
  if (Array.isArray(approval.armingModes)) {
    out.armingModes = approval.armingModes.filter((m): m is string => typeof m === 'string');
  }
  if (typeof approval.discordNotify === 'boolean') out.discordNotify = approval.discordNotify;
  return Object.keys(out).length > 0 ? JSON.stringify(out) : null;
}

/** Is this the built-in Discord connector type? */
export function isDiscordConnector(c: Pick<Connector, 'type'>): boolean {
  return c.type === 'discord';
}

/**
 * The provider-specific config of a connection — what a provider's
 * `subscribe`/`subscribeOrch` receives. Kept as a helper (pre-v2 it flattened
 * the Discord shape) so call sites stay shape-agnostic.
 */
export function connectorConfig(c: Connector): Record<string, unknown> {
  return c.config ?? {};
}

/** Typed string read of a connection's config field (`undefined` when absent/non-string). */
export function connectorString(c: Connector, key: string): string | undefined {
  const v = c.config?.[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * A skill activated on a role (docs/internal/skills/plan-skills-importables.md §3.2). Persisted
 * JSON-serialized in `roles.skills_json`, same convention as `connectors_json`.
 */
export type SkillActivationMode = 'inject';
export interface RoleSkillRef {
  /** Installed skill name (`skills.name`). */
  name: string;
  /** Injection mode. Only `'inject'` at MVP (native materialization is later). */
  mode: SkillActivationMode;
}

/** Defensively parse the persisted `skills_json`; any malformed shape → `[]`. */
export function parseRoleSkills(json: string | null | undefined): RoleSkillRef[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: RoleSkillRef[] = [];
    for (const e of parsed) {
      if (e && typeof e === 'object' && typeof (e as { name?: unknown }).name === 'string') {
        out.push({ name: (e as { name: string }).name, mode: 'inject' });
      }
    }
    return out;
  } catch (err) {
    log.warn({
      event: 'roles.skills_parse_failed',
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/**
 * What the budget janitor (modules/orchestrator/budget-watch) does the first
 * time a team of this role crosses `costBudgetUsd`:
 *
 *   - `notify` — emit `session.budget_exceeded` (toast on the web, Discord when
 *     the role carries a webhook) and let the team keep running;
 *   - `pause` — all of the above, then SIGSTOP every running session of the
 *     team, LEAD INCLUDED. Nothing is killed: the operator resumes by hand.
 *
 * `notify` is the default everywhere — the destructive outcome is never the one
 * you get by omission.
 */
export type BudgetAction = 'notify' | 'pause';

/** The two accepted budget actions, single source of truth for the whitelist. */
export const BUDGET_ACTIONS: readonly BudgetAction[] = ['notify', 'pause'];

/** The action used when none is stored (or when a stored value is unknown). */
export const DEFAULT_BUDGET_ACTION: BudgetAction = 'notify';

/**
 * Narrow a persisted `budget_action` to the union. Anything unrecognised — a
 * value from a newer server, a hand-edited row — degrades to `notify`. Failing
 * OPEN here would mean pausing a team on a typo, so the fallback is always the
 * harmless outcome.
 */
export function toBudgetAction(raw: string | null | undefined): BudgetAction {
  return raw === 'pause' ? 'pause' : DEFAULT_BUDGET_ACTION;
}

/**
 * Narrow a persisted `auto_compact_pct` to `null | 0..100`.
 *
 * Anything that is not an integer in range — a `250` or a `35.5` from a
 * hand-edited row or a downgrade, a NaN out of a corrupted file — reads as
 * `null`, i.e. "inherit the instance default". Never as an arbitrary
 * threshold: a stored `250` would silently mean "never compact" and a stored
 * `-5` "compact on every boundary", and in both cases the operator would be
 * looking at a role that ignores the only number they can see. Degrading to
 * the documented instance default is the one outcome that is explainable.
 *
 * The route (`http/routes/roles.ts parseAutoCompactPct`) rejects those values
 * at the door with a 400; this is the read-side half of the same rule, for
 * rows that never came through the route.
 */
export function toAutoCompactPct(raw: number | null | undefined): number | null {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 100) return null;
  return raw;
}

export interface Role {
  id: string;
  label: string;
  leadPrompt: string | null;
  leadPreamble: string | null;
  workerPreamble: string | null;
  workerCount: number | null;
  defaultModel: string | null;
  defaultEffort: EffortLevel | null;
  defaultPermissionMode: PermissionMode | null;
  /**
   * Agent provider a team of this role starts on. NULL = inherit the instance
   * default (`config.defaultProvider`). Same nullable shape as `defaultModel`.
   */
  defaultProvider: string | null;
  /**
   * Exec host the sessions of a team of this role run on, unless the team or
   * the session names its own (docs/internal/plans/plan_exec_hosts.md §3).
   * Absent/NULL = inherit (the built-in host). Optional: additive field.
   */
  defaultExecHost?: string | null;
  /**
   * Extra exec hosts a lead of this role may target with `team.spawn_worker`
   * (plan §4.5), beyond its own host. Absent/NULL = own host only. A team's
   * own list, when set, wins.
   */
  execHostAllow?: string[] | null;
  connectors: Connector[];
  /**
   * Set (true) when the stored connections could not be read (corrupt
   * `connectors_json`): the role then runs WITHOUT connections and the UI warns.
   * Read-only, never persisted; saving the role's connections replaces the data.
   */
  connectorsUnreadable?: true;
  /**
   * @deprecated Cadence moved to the `crons` entity (docs/crons-agents.md).
   * ALWAYS `null`: existing values were migrated into `crons` at the boot that
   * shipped Lot 1, and `create`/`update` below force the column back to NULL.
   * Kept on the type (and in the table) so a downgrade still reads, and so the
   * plugin SDK's `Role` shape does not break.
   */
  schedule: string | null;
  /**
   * @deprecated Moved to `crons.message` — see `schedule` above. Always `null`.
   */
  scheduleMessage: string | null;
  /**
   * OPTIONAL approval-gate override (P5). NULL = no override → the built-in
   * default arming (`isPromptingMode`) and Discord notification ON.
   */
  approval: RoleApprovalSettings | null;
  /** Skills activated on this role (docs/internal/skills/plan-skills-importables.md §3.2). */
  skills: RoleSkillRef[];
  /**
   * Dead-worker reaper toggle. When `true`, the in-process session reaper
   * (modules/orchestrator/reaper) soft-deletes (hideSession) terminal workers
   * — statuses `killed`/`exited`/`failed` — of teams of this role once they
   * have been terminal for longer than `autoRemoveDeadWorkersDelayMs`. Default
   * `false` everywhere (no surprise behaviour change). Never touches leads or
   * non-terminal sessions.
   */
  autoRemoveDeadWorkers: boolean;
  /**
   * Grace period (ms) a terminal worker stays visible before the reaper hides
   * it. Only consulted when `autoRemoveDeadWorkers` is `true`. Default 600000
   * (10 min).
   */
  autoRemoveDeadWorkersDelayMs: number;
  /**
   * Cost budget (docs/monitoring-agents.md, Lot 14): the ceiling in USD on the
   * CUMULATIVE spend of one team of this role — removed/reaped workers
   * included, since the bill is read from the Lot 12 DB aggregate. `null` = no
   * budget (the default), which is NOT the same as `0`.
   *
   * The figure compared against it is a LOWER BOUND: a model with no published
   * rate contributes 0 rather than a guess, so a team can only ever cross its
   * budget LATE, never early.
   */
  costBudgetUsd: number | null;
  /** What happens at the crossing. Always set; `notify` unless stored otherwise. */
  budgetAction: BudgetAction;
  /**
   * Auto-compact threshold (docs/auto-compact.md D6): the percentage of its
   * context window an agent of this role may reach before the server arms a
   * `/compact` at its next idle boundary (idle AND inbox empty — never mid-turn).
   *
   * Three distinct states, and the difference between the first two is the
   * whole point of the field:
   *
   *   - `null` — INHERIT the instance default (`config.autoCompactPct`, 35 by
   *     default). This is what every role reads until someone sets a number,
   *     and what a role goes back to when the form is cleared;
   *   - `0` — auto-compact DISABLED for this role, whatever the instance says.
   *     An explicit opt-out, not an absence of setting;
   *   - `1..100` — this role's own threshold, which wins over the instance.
   *
   * Resolved live at every boundary (`role.autoCompactPct ?? config.autoCompactPct`),
   * never cached: editing a role takes effect on its running agents without a
   * restart, which is the only acceptable behaviour on a fleet that never stops.
   *
   * Since v0.10.1 (docs/auto-compact.md §8.2) this is the team's LEAD
   * threshold only — workers read `workerAutoCompactPct`.
   */
  autoCompactPct: number | null;
  /**
   * Auto-compact threshold for this role's WORKERS (docs/auto-compact.md §8.2,
   * v0.10.1). Same three states as `autoCompactPct`, but a `null` inherits
   * `config.workerAutoCompactPct` (`SWARM_OS_WORKER_AUTO_COMPACT_PCT`), which
   * is `0` = OFF by default: workers run short, linear tasks and their reset
   * is their lead's call. Resolved live, like the lead's
   * (`role.workerAutoCompactPct ?? config.workerAutoCompactPct`).
   */
  workerAutoCompactPct: number | null;
  /**
   * Tool allow-lists (docs/outils-par-role.md, v0.10.2). `null` = every tool,
   * the pre-0.10.2 behaviour; otherwise the EXACT list, applied at spawn.
   *
   *   - `leadTools` / `workerTools` — the provider's BUILT-IN tools (claude:
   *     `--tools Bash,Read,…`; the others are dropped from the model's context,
   *     not merely denied). MCP tools are NOT affected by this list.
   *   - `leadMcpTools` / `workerMcpTools` — team-comms tools by canonical
   *     dotted name (`team.send_message`, `memory.search`, `discord-agent.reply`),
   *     filtered per request by the MCP server. `MCP_CORE_TOOLS` are always kept
   *     and lead-only tools are always hidden from workers, whatever the list.
   *
   * Read when a session is spawned: a new worker picks an edit up at once, a
   * running lead at its next (re)start.
   */
  leadTools: string[] | null;
  workerTools: string[] | null;
  leadMcpTools: string[] | null;
  workerMcpTools: string[] | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * team-comms tools no allow-list can remove (docs/outils-par-role.md): without
 * them an agent cannot find its lead, read its mailbox, report, or compact
 * itself while it waits — a misconfigured list must never cost the team its
 * coordination channel.
 */
export const MCP_CORE_TOOLS: readonly string[] = [
  'team.whoami',
  'team.list',
  'team.send_message',
  'team.read_inbox',
  'team.context_compact',
  'team.context_clear',
];

/**
 * Read-side sanitising of a `*_tools_json` column: anything that is not a JSON
 * array of non-empty strings (corrupt, hand-edited, `undefined` from a fixture
 * predating the column) reads as `null` = every tool — never as "no tools".
 */
function toToolList(raw: string | null | undefined): string[] | null {
  if (raw == null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    if (!parsed.every((x) => typeof x === 'string' && x.trim() !== '')) return null;
    return parsed as string[];
  } catch {
    return null;
  }
}

/** Default grace period (ms) before a dead worker is reaped. 10 minutes. */
export const DEFAULT_AUTO_REMOVE_DEAD_WORKERS_DELAY_MS = 600_000;

export interface RoleInit {
  label: string;
  leadPrompt?: string | null;
  leadPreamble?: string | null;
  workerPreamble?: string | null;
  workerCount?: number | null;
  defaultModel?: string | null;
  defaultEffort?: EffortLevel | null;
  defaultPermissionMode?: PermissionMode | null;
  defaultProvider?: string | null;
  defaultExecHost?: string | null;
  execHostAllow?: string[] | null;
  connectors?: Connector[];
  /** @deprecated Ignored — forced to NULL by the store (docs/crons-agents.md §2.1.1). */
  schedule?: string | null;
  /** @deprecated Ignored — forced to NULL by the store (docs/crons-agents.md §2.1.1). */
  scheduleMessage?: string | null;
  approval?: RoleApprovalSettings | null;
  skills?: RoleSkillRef[];
  autoRemoveDeadWorkers?: boolean;
  autoRemoveDeadWorkersDelayMs?: number;
  costBudgetUsd?: number | null;
  budgetAction?: BudgetAction;
  /**
   * Omitted = the store's default (`null` = inherit the instance threshold).
   * An explicit `null` on a PATCH means "go back to inheriting" — see
   * `RoleStore.update`, where `undefined` and `null` are NOT interchangeable.
   */
  autoCompactPct?: number | null;
  /** Same contract as `autoCompactPct`, for the workers (docs/auto-compact.md §8.2). */
  workerAutoCompactPct?: number | null;
  /** Tool allow-lists (docs/outils-par-role.md). `null` = every tool. */
  leadTools?: string[] | null;
  workerTools?: string[] | null;
  leadMcpTools?: string[] | null;
  workerMcpTools?: string[] | null;
}

export type RolePatch = Partial<RoleInit>;

function rowToRole(row: RoleRow, legacyOpen = true): Role {
  let connectors: Connector[] = [];
  let connectorsUnreadable = false;
  if (row.connectors_json) {
    try {
      const parsed = JSON.parse(row.connectors_json) as unknown;
      // Read-side normalisation (connectors v2): a legacy row (flat Discord /
      // no ids) reads as the v2 envelope with DETERMINISTIC ids, so every
      // consumer sees one shape even before the boot migration rewrote it.
      connectors = normalizeConnectors(row.id, parsed, { legacyOpen }).connectors;
    } catch (err) {
      connectorsUnreadable = true;
      log.warn({
        event: 'roles.connectors_parse_failed',
        roleId: row.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return {
    ...(connectorsUnreadable ? { connectorsUnreadable: true as const } : {}),
    id: row.id,
    label: row.label,
    leadPrompt: row.lead_prompt,
    leadPreamble: row.lead_preamble,
    workerPreamble: row.worker_preamble,
    workerCount: row.worker_count,
    defaultModel: row.default_model,
    defaultEffort: row.default_effort as EffortLevel | null,
    defaultPermissionMode: row.default_permission_mode as PermissionMode | null,
    defaultProvider: row.default_provider,
    ...(row.default_exec_host ? { defaultExecHost: row.default_exec_host } : {}),
    ...(parseHostList(row.exec_host_allow) ? { execHostAllow: parseHostList(row.exec_host_allow) } : {}),
    connectors,
    schedule: row.schedule,
    scheduleMessage: row.schedule_message,
    approval: parseApprovalSettings(row.approval_json),
    skills: parseRoleSkills(row.skills_json),
    // SQLite stores the flag as 0/1; anything but 1 reads as OFF. Delay is a
    // plain INTEGER (NOT NULL DEFAULT 600000) — the `?? default` guards test
    // fixtures / rows read before the column existed.
    autoRemoveDeadWorkers: row.auto_remove_dead_workers === 1,
    autoRemoveDeadWorkersDelayMs:
      typeof row.auto_remove_dead_workers_delay_ms === 'number'
        ? row.auto_remove_dead_workers_delay_ms
        : DEFAULT_AUTO_REMOVE_DEAD_WORKERS_DELAY_MS,
    // A budget is a positive finite REAL or nothing. A stored 0, a NaN out of
    // a corrupted row, or a negative amount all read as "no budget" rather than
    // as a ceiling every team is instantly over — the janitor must never pause
    // a fleet because of a bad row.
    costBudgetUsd:
      typeof row.cost_budget_usd === 'number' &&
      Number.isFinite(row.cost_budget_usd) &&
      row.cost_budget_usd > 0
        ? row.cost_budget_usd
        : null,
    budgetAction: toBudgetAction(row.budget_action),
    autoCompactPct: toAutoCompactPct(row.auto_compact_pct),
    // Same read-side sanitising: a corrupt or hand-edited value inherits, it
    // never becomes an arbitrary threshold (and `undefined` — a row read
    // through a fixture predating the column — inherits too).
    workerAutoCompactPct: toAutoCompactPct(row.worker_auto_compact_pct),
    leadTools: toToolList(row.lead_tools_json),
    workerTools: toToolList(row.worker_tools_json),
    leadMcpTools: toToolList(row.lead_mcp_tools_json),
    workerMcpTools: toToolList(row.worker_mcp_tools_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function roleToRow(r: Role): RoleRow {
  return {
    id: r.id,
    label: r.label,
    lead_prompt: r.leadPrompt,
    lead_preamble: r.leadPreamble,
    worker_preamble: r.workerPreamble,
    worker_count: r.workerCount,
    default_model: r.defaultModel,
    default_effort: r.defaultEffort,
    default_permission_mode: r.defaultPermissionMode,
    default_provider: r.defaultProvider,
    default_exec_host: r.defaultExecHost ?? null,
    exec_host_allow: r.execHostAllow ? JSON.stringify(r.execHostAllow) : null,
    connectors_json: r.connectors.length ? JSON.stringify(r.connectors) : null,
    schedule: r.schedule,
    schedule_message: r.scheduleMessage,
    approval_json: serializeApprovalSettings(r.approval),
    skills_json: r.skills.length ? JSON.stringify(r.skills) : null,
    auto_remove_dead_workers: r.autoRemoveDeadWorkers ? 1 : 0,
    auto_remove_dead_workers_delay_ms: r.autoRemoveDeadWorkersDelayMs,
    cost_budget_usd: r.costBudgetUsd,
    budget_action: r.budgetAction,
    auto_compact_pct: r.autoCompactPct,
    worker_auto_compact_pct: r.workerAutoCompactPct,
    lead_tools_json: r.leadTools ? JSON.stringify(r.leadTools) : null,
    worker_tools_json: r.workerTools ? JSON.stringify(r.workerTools) : null,
    lead_mcp_tools_json: r.leadMcpTools ? JSON.stringify(r.leadMcpTools) : null,
    worker_mcp_tools_json: r.workerMcpTools ? JSON.stringify(r.workerMcpTools) : null,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
  };
}

/**
 * Give every connection of a role-write a v2 envelope and an id. Entries that
 * already carry an id keep it; id-less entries (a plugin façade or a legacy API
 * client writing the old shape) get a FRESH random id — unlike the read-side
 * normalisation, a write is a new connection, and new connections are
 * fail-closed (no implicit `allowAll`).
 */
function prepareConnectorsForWrite(roleId: string, input: Connector[]): Connector[] {
  const withIds = input.map((c) => {
    const raw = c as unknown as Record<string, unknown>;
    if (typeof raw.id === 'string' && raw.id.length > 0) return raw;
    return { ...raw, id: mintConnectorId(), access: raw.access ?? {} };
  });
  return normalizeConnectors(roleId, withIds).connectors;
}

/** Listener fired after a role's connectors changed (create excluded). */
export type RoleConnectorsListener = (roleId: string) => void;

/**
 * Listeners are shared by every `RoleStore` over the SAME database handle: a
 * second store instance (a test, a future module) writing a role must still
 * reach the Spawner's re-wire hook registered on the first one.
 */
const listenersByDb = new WeakMap<SwarmDb, Set<RoleConnectorsListener>>();

export class RoleStore {
  private readonly connectorListeners: Set<RoleConnectorsListener>;

  constructor(private readonly db: SwarmDb) {
    let set = listenersByDb.get(db);
    if (!set) {
      set = new Set();
      listenersByDb.set(db, set);
    }
    this.connectorListeners = set;
  }

  /**
   * Subscribe to connector changes of ANY role (update only — a delete leaves
   * live teams untouched). The Spawner
   * uses it for the differential hot re-wire of live teams (decision 4). The
   * listener runs synchronously after the write; a throw is logged and
   * swallowed so a listener can never fail the write.
   */
  onConnectorsChanged(cb: RoleConnectorsListener): () => void {
    this.connectorListeners.add(cb);
    return () => this.connectorListeners.delete(cb);
  }

  private fireConnectorsChanged(roleId: string): void {
    for (const cb of this.connectorListeners) {
      try {
        cb(roleId);
      } catch (err) {
        log.warn({
          event: 'roles.connectors_listener_failed',
          roleId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Boot migration (connectors v2 §4.2), idempotent: rewrite every role whose
   * stored `connectors_json` is legacy (flat Discord, missing ids) into the v2
   * envelope, persisting the DETERMINISTIC ids the read path already exposes,
   * and fold a role-level `approval.discordNotify === false` into
   * `approvals: false` on each connection (the role-level flag is then
   * dropped: per-connection is the control from now on). A second run finds
   * nothing to do. Never throws — a failing role is logged and skipped (the
   * read-side normalisation keeps serving it). Returns how many roles changed.
   */
  migrateConnectorsV2(): number {
    let migrated = 0;
    let rows: RoleRow[] = [];
    try {
      rows = this.db.listRoles();
    } catch (err) {
      log.warn({ event: 'roles.connectors_migrate_list_failed', error: String(err) });
      return 0;
    }
    // ONE-SHOT (F3): the legacy rules (id-less = pre-v2 = `allowAll`, the
    // `discordNotify` fold) apply exactly once, on the first boot of v2. Later
    // boots only REPAIR an id-less entry fail-closed (id + `access: {}`).
    const firstRun = this.legacyOpen();
    let failures = 0;
    let quarantined = 0;
    for (const row of rows) {
      // Third review N8: an UNREADABLE row (corrupt JSON — it would throw at
      // every boot) is quarantined: left untouched, logged as an error, read
      // as "no connections" (`connectorsUnreadable` for the UI), and counted as
      // handled so it never holds the one-shot bit back.
      let connectors: Connector[];
      let changed: boolean;
      let approval: ReturnType<typeof parseApprovalSettings>;
      try {
        let parsed: unknown = null;
        if (row.connectors_json) parsed = JSON.parse(row.connectors_json) as unknown;
        ({ connectors, changed } = normalizeConnectors(row.id, parsed ?? [], { legacyOpen: firstRun }));
        approval = parseApprovalSettings(row.approval_json);
      } catch (err) {
        quarantined++;
        log.error({
          event: 'roles.connectors_migration_quarantined',
          roleId: row.id,
          error: err instanceof Error ? err.message : String(err),
          note: 'stored connections unreadable — row left as is, the role runs without connections; re-save its connections to repair',
        });
        continue;
      }
      try {
        // M2: fold only on the first run, only for a role that HAS connections
        // (a connection-less role keeps its `discordNotify:false`, which still
        // gates the instance-notifier fallback as pre-v2) — and only for a
        // LEGACY row (N8): a role whose connections already have ids was saved
        // by v2, so a `discordNotify:false` on it was never folded by design.
        const foldDiscordNotify =
          firstRun && changed && approval?.discordNotify === false && connectors.length > 0;
        if (!changed && !foldDiscordNotify) continue;
        if (!firstRun) {
          log.warn({
            event: 'roles.connectors_unidentified_repaired',
            roleId: row.id,
            note: 'connection(s) without id after the v2 migration — given an id and a CLOSED allow-list',
          });
        }
        const nextConnectors = foldDiscordNotify
          ? connectors.map((c) => ({ ...c, approvals: false }))
          : connectors;
        let nextApproval = approval;
        if (foldDiscordNotify && approval) {
          const { discordNotify: _dropped, ...rest } = approval;
          nextApproval = Object.keys(rest).length > 0 ? rest : null;
        }
        const role = rowToRole(row, firstRun);
        this.db.updateRole(
          roleToRow({ ...role, connectors: nextConnectors, approval: nextApproval }),
        );
        migrated++;
        log.info({
          event: 'roles.connectors_migrated_v2',
          roleId: row.id,
          connectors: nextConnectors.length,
          foldedDiscordNotify: foldDiscordNotify,
          firstRun,
        });
      } catch (err) {
        failures++;
        log.warn({
          event: 'roles.connectors_migrate_failed',
          roleId: row.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (firstRun && typeof this.db.setMigrationBit === 'function') {
      if (failures === 0) {
        this.db.setMigrationBit(CONNECTORS_V2_MIGRATION_BIT);
        if (quarantined > 0) {
          log.error({ event: 'roles.connectors_migration_done_with_quarantine', quarantined });
        }
      } else {
        // Second review: the one-shot bit is set ONLY when every readable row
        // was WRITTEN (a failed write is transient — locked / full disk). The
        // migration is idempotent, so it runs again next boot; the legacy
        // fold no longer replays on rows already saved by v2 (N8).
        log.error({
          event: 'roles.connectors_migration_incomplete',
          failed: failures,
          note: 'connectors v2 migration bit NOT set — the migration retries at the next boot',
        });
      }
    }
    return migrated;
  }

  create(init: RoleInit): Role {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const role: Role = {
      id,
      label: init.label,
      leadPrompt: init.leadPrompt ?? null,
      leadPreamble: init.leadPreamble ?? null,
      workerPreamble: init.workerPreamble ?? null,
      workerCount: init.workerCount ?? null,
      defaultModel: init.defaultModel ?? null,
      defaultEffort: init.defaultEffort ?? null,
      defaultPermissionMode: init.defaultPermissionMode ?? null,
      defaultProvider: init.defaultProvider ?? null,
      ...(init.defaultExecHost ? { defaultExecHost: init.defaultExecHost } : {}),
      ...(init.execHostAllow ? { execHostAllow: init.execHostAllow } : {}),
      connectors: prepareConnectorsForWrite(id, init.connectors ?? []),
      // NEUTRALISED (docs/crons-agents.md §2.1.1). The 400 on the roles route
      // is not enough: the plugin façade hands its `RoleInit` straight to this
      // store (`plugins/api.ts`), so a plugin writing a `schedule` would
      // re-feed the legacy-migration source at every boot — a cadence that
      // keeps resurrecting as a duplicate cron. The column is dead here, in the
      // one place every writer goes through.
      schedule: null,
      scheduleMessage: null,
      approval: init.approval ?? null,
      skills: init.skills ?? [],
      autoRemoveDeadWorkers: init.autoRemoveDeadWorkers ?? false,
      autoRemoveDeadWorkersDelayMs:
        init.autoRemoveDeadWorkersDelayMs ?? DEFAULT_AUTO_REMOVE_DEAD_WORKERS_DELAY_MS,
      costBudgetUsd: init.costBudgetUsd ?? null,
      budgetAction: init.budgetAction ?? DEFAULT_BUDGET_ACTION,
      // `??` is correct HERE (unlike in `update`): on a create there is no
      // previous value, so "omitted" and "explicitly null" both mean inherit.
      autoCompactPct: init.autoCompactPct ?? null,
      workerAutoCompactPct: init.workerAutoCompactPct ?? null,
      leadTools: init.leadTools ?? null,
      workerTools: init.workerTools ?? null,
      leadMcpTools: init.leadMcpTools ?? null,
      workerMcpTools: init.workerMcpTools ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.insertRole(roleToRow(role));
    return role;
  }

  /** True until the one-shot connectors v2 migration has run on this database. */
  private legacyOpen(): boolean {
    return typeof this.db.hasMigrationBit === 'function'
      ? !this.db.hasMigrationBit(CONNECTORS_V2_MIGRATION_BIT)
      : true;
  }

  get(id: string): Role | null {
    const row = this.db.getRole(id);
    return row ? rowToRole(row, this.legacyOpen()) : null;
  }

  list(): Role[] {
    const open = this.legacyOpen();
    return this.db.listRoles().map((r) => rowToRole(r, open));
  }

  update(id: string, patch: RolePatch): Role | null {
    const existing = this.get(id);
    if (!existing) return null;
    const updated: Role = {
      ...existing,
      label: patch.label ?? existing.label,
      leadPrompt: patch.leadPrompt !== undefined ? patch.leadPrompt : existing.leadPrompt,
      leadPreamble: patch.leadPreamble !== undefined ? patch.leadPreamble : existing.leadPreamble,
      workerPreamble: patch.workerPreamble !== undefined ? patch.workerPreamble : existing.workerPreamble,
      workerCount: patch.workerCount !== undefined ? patch.workerCount : existing.workerCount,
      defaultModel: patch.defaultModel !== undefined ? patch.defaultModel : existing.defaultModel,
      defaultEffort: patch.defaultEffort !== undefined ? patch.defaultEffort : existing.defaultEffort,
      defaultPermissionMode:
        patch.defaultPermissionMode !== undefined
          ? patch.defaultPermissionMode
          : existing.defaultPermissionMode,
      defaultProvider:
        patch.defaultProvider !== undefined ? patch.defaultProvider : existing.defaultProvider,
      defaultExecHost:
        patch.defaultExecHost !== undefined ? patch.defaultExecHost : (existing.defaultExecHost ?? null),
      execHostAllow:
        patch.execHostAllow !== undefined ? patch.execHostAllow : (existing.execHostAllow ?? null),
      connectors:
        patch.connectors !== undefined
          ? prepareConnectorsForWrite(id, patch.connectors)
          : existing.connectors,
      // NEUTRALISED — see `create`. A patch can never set a cadence back on a
      // role, whichever door it came through (route, plugin façade, test).
      schedule: null,
      scheduleMessage: null,
      approval: patch.approval !== undefined ? patch.approval : existing.approval,
      skills: patch.skills !== undefined ? patch.skills : existing.skills,
      autoRemoveDeadWorkers:
        patch.autoRemoveDeadWorkers !== undefined
          ? patch.autoRemoveDeadWorkers
          : existing.autoRemoveDeadWorkers,
      autoRemoveDeadWorkersDelayMs:
        patch.autoRemoveDeadWorkersDelayMs !== undefined
          ? patch.autoRemoveDeadWorkersDelayMs
          : existing.autoRemoveDeadWorkersDelayMs,
      // `null` is a MEANINGFUL patch value here (clear the budget), so the
      // `!== undefined` guard is load-bearing — `??` would make a clear a no-op.
      costBudgetUsd:
        patch.costBudgetUsd !== undefined ? patch.costBudgetUsd : existing.costBudgetUsd,
      budgetAction: patch.budgetAction !== undefined ? patch.budgetAction : existing.budgetAction,
      // Same load-bearing `!== undefined` as the budget above: `null` is a
      // MEANINGFUL patch value (back to inheriting the instance threshold), so
      // a `??` here would make "clear the field" a silent no-op and leave the
      // role pinned to a number the operator just erased.
      autoCompactPct:
        patch.autoCompactPct !== undefined ? patch.autoCompactPct : existing.autoCompactPct,
      // Same load-bearing `!== undefined`: `null` sends the workers back to
      // the instance default (off unless the operator moved it).
      workerAutoCompactPct:
        patch.workerAutoCompactPct !== undefined
          ? patch.workerAutoCompactPct
          : existing.workerAutoCompactPct,
      // Same `!== undefined` contract: `null` = back to "every tool".
      leadTools: patch.leadTools !== undefined ? patch.leadTools : existing.leadTools,
      workerTools: patch.workerTools !== undefined ? patch.workerTools : existing.workerTools,
      leadMcpTools:
        patch.leadMcpTools !== undefined ? patch.leadMcpTools : existing.leadMcpTools,
      workerMcpTools:
        patch.workerMcpTools !== undefined ? patch.workerMcpTools : existing.workerMcpTools,
      updatedAt: new Date().toISOString(),
    };
    const nextRow = roleToRow(updated);
    if (existing.connectorsUnreadable) {
      if (patch.connectors === undefined) {
        // Fourth review R1: a QUARANTINED `connectors_json` (unreadable — the
        // only copy an operator could repair by hand) is written back verbatim
        // by any edit that does not explicitly replace the connections.
        nextRow.connectors_json = this.db.getRole(id)?.connectors_json ?? nextRow.connectors_json;
      } else {
        log.warn({
          event: 'roles.connectors_unreadable_replaced',
          roleId: id,
          connectors: updated.connectors.length,
          note: 'unreadable stored connections replaced by an explicit connections update',
        });
      }
    }
    this.db.updateRole(nextRow);
    if (existing.connectorsUnreadable && patch.connectors === undefined) {
      updated.connectorsUnreadable = true;
    } else {
      delete updated.connectorsUnreadable;
    }
    // Hot re-wire hook (decision 4): only when the connectors actually changed,
    // so an unrelated edit (label, prompt…) never touches live subscriptions.
    if (
      patch.connectors !== undefined &&
      JSON.stringify(existing.connectors) !== JSON.stringify(updated.connectors)
    ) {
      this.fireConnectorsChanged(id);
    }
    return updated;
  }

  delete(id: string): boolean {
    // No re-wire on delete: live teams keep their connections until they end
    // (the UI promises "existing orchestrators are not affected" — M4).
    return this.db.deleteRole(id);
  }

  /**
   * Clear the approval-gate override on EVERY role (`roles.approval_json = NULL`),
   * so a role falls back to the built-in default arming. Called by the `approvals`
   * feature descriptor's purge() when the feature is UNINSTALLED
   * (docs/builtin-features.md D7): the per-role override is approval-subsystem
   * data and must not survive its data purge. A clean store method rather than a
   * raw UPDATE from the descriptor. Returns the number of roles touched. Budget
   * config (`costBudgetUsd`/`budgetAction`) is deliberately left intact (D7).
   */
  clearApprovalSettings(): number {
    return this.db.clearAllRoleApprovalSettings();
  }
}

/** A stored host-id list (JSON array of strings), or `null` when absent/invalid. */
export function parseHostList(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v as string[];
  } catch {
    /* invalid */
  }
  return null;
}
