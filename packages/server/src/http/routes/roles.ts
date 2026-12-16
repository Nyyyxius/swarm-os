import { parseExecHostAllowField } from '../exec-host-ingress.js';
import { Router, type Request, type Response } from 'express';
import type {
  RoleStore,
  Connector,
  Role,
  RoleInit,
  RolePatch,
  RoleApprovalSettings,
  RoleSkillRef,
} from '../../modules/roles/index.js';
import { BUDGET_ACTIONS, mintConnectorId } from '../../modules/roles/index.js';
import type { BudgetAction } from '../../modules/roles/index.js';
import type { Config, EffortLevel, PermissionMode } from '../../config.js';
import { DEFAULT_AUTO_COMPACT_PCT, DEFAULT_WORKER_AUTO_COMPACT_PCT } from '../../config.js';
import {
  PASSWORD_SENTINEL,
  redactConfigForRead,
  mergeConfigForWrite,
  validateConfig,
  type PluginConfigSchema,
} from '../../modules/plugins/config-schema.js';
import type { ConnectorTypeInfo } from '../../modules/plugins/connector-registry.js';
import type { ConnectorValidateResult } from '../../modules/plugins/api-types.js';
import { DISCORD_CONNECTOR_SCHEMA } from '../../modules/plugins/connector-registry.js';

/**
 * Narrow view of the `ConnectorRegistry` the roles layer needs (J4): which
 * connector types have a provider, their declared schema (for form generation +
 * password masking), and the full list for `GET /connector-types`. Kept as an
 * interface so the roles route stays decoupled from the concrete registry class.
 */
export interface ConnectorTypeLookup {
  has(type: string): boolean;
  schemaFor(type: string): PluginConfigSchema | null;
  types(): ConnectorTypeInfo[];
  /** Connectors v2 — the type's provider, for the « Tester » button (optional). */
  get?(type: string): { validate?(config: Record<string, unknown>): Promise<ConnectorValidateResult> } | null;
}

/**
 * Connectors v2 — live status of a role's connections across its running
 * teams (`GET /roles/:id/connectors/status`). Supplied by the Spawner.
 */
export type ConnectorStatusLookup = (
  roleId: string,
) => Record<string, { teams: number; statuses: Record<string, number>; errors?: string[] }>;

/**
 * Narrow view of the `ProviderRegistry` this route needs: "is this a provider id
 * we have an adapter for?", plus the list to hand back on a rejection so the
 * caller learns what it COULD have asked for.
 *
 * Kept as an interface (like `ConnectorTypeLookup`) so the roles route does not
 * depend on the concrete registry class, and optional at construction so tests
 * can mount the router without one.
 */
export interface ProviderIdLookup {
  has(id: string): boolean;
  types(): Array<{ id: string }>;
}

const VALID_EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const VALID_PERMS: ReadonlySet<string> = new Set([
  'auto',
  'acceptEdits',
  'bypassPermissions',
  'default',
  'dontAsk',
  'plan',
]);

const DISCORD_SNOWFLAKE_RE = /^\d{17,20}$/;
// Discord bot tokens encode the application id in base64 + a timestamp +
// HMAC, separated by dots; the canonical length is ~60–80 chars. We
// keep the bound generous because Discord has tweaked the format twice
// in five years and might do it again.
const DISCORD_BOT_TOKEN_MAX = 256;

interface RoleBody {
  label?: unknown;
  leadPrompt?: unknown;
  leadPreamble?: unknown;
  workerPreamble?: unknown;
  workerCount?: unknown;
  defaultModel?: unknown;
  defaultEffort?: unknown;
  defaultPermissionMode?: unknown;
  defaultProvider?: unknown;
  /** Exec host id (docs/internal/plans/plan_exec_hosts.md §6). NULL = inherit. */
  defaultExecHost?: unknown;
  /** `team.spawn_worker` host allow-list (plan §4.5): host ids, or null. */
  execHostAllow?: unknown;
  connectors?: unknown;
  schedule?: unknown;
  scheduleMessage?: unknown;
  approval?: unknown;
  /** Duplication: copy the connections (secrets included) of this role, with new ids. */
  copyConnectorsFrom?: unknown;
  skills?: unknown;
  autoRemoveDeadWorkers?: unknown;
  autoRemoveDeadWorkersDelayMs?: unknown;
  costBudgetUsd?: unknown;
  budgetAction?: unknown;
  autoCompactPct?: unknown;
  workerAutoCompactPct?: unknown;
  leadTools?: unknown;
  workerTools?: unknown;
  leadMcpTools?: unknown;
  workerMcpTools?: unknown;
}

/** The four tool allow-list fields of a role (docs/outils-par-role.md). */
const TOOL_LIST_FIELDS = ['leadTools', 'workerTools', 'leadMcpTools', 'workerMcpTools'] as const;
type ToolListField = (typeof TOOL_LIST_FIELDS)[number];

/** Upper bound on one list — far above any real tool set, well below abuse. */
const MAX_TOOL_LIST_LENGTH = 200;

/**
 * Validate one OPTIONAL tool allow-list (docs/outils-par-role.md). `null` =
 * clear the list and go back to "every tool". Otherwise a NON-EMPTY array of
 * non-empty strings, trimmed and de-duplicated in order. An empty array is
 * refused rather than read as "no tool at all": the null/array split already
 * says "all" vs "these", and a team silently stripped of every tool by a
 * cleared text field is exactly the footgun this avoids.
 */
function parseToolList(
  x: unknown,
  field: ToolListField,
): { ok: true; value: string[] | null } | { ok: false; error: string } {
  if (x === null) return { ok: true, value: null };
  const bad = {
    ok: false as const,
    error: `${field} must be null or a non-empty array of tool names (at most ${MAX_TOOL_LIST_LENGTH})`,
  };
  if (!Array.isArray(x) || x.length === 0 || x.length > MAX_TOOL_LIST_LENGTH) return bad;
  const out: string[] = [];
  for (const item of x) {
    if (typeof item !== 'string') return bad;
    const name = item.trim();
    if (name === '' || name.length > 200 || /[\s,]/.test(name)) return bad;
    if (!out.includes(name)) out.push(name);
  }
  return { ok: true, value: out };
}

/** Parse every tool-list field PRESENT on `body`; `undefined` ones are skipped. */
function parseToolLists(
  body: RoleBody,
): { ok: true; value: Partial<Record<ToolListField, string[] | null>> } | { ok: false; error: string } {
  const value: Partial<Record<ToolListField, string[] | null>> = {};
  for (const f of TOOL_LIST_FIELDS) {
    if (body[f] === undefined) continue;
    const r = parseToolList(body[f], f);
    if (!r.ok) return r;
    value[f] = r.value;
  }
  return { ok: true, value };
}

/**
 * Lenient coercion of the `skills` body field into role skill refs. Unknown /
 * malformed entries are dropped (activation later resolves only installed
 * skills, so a stale name is harmless).
 */
function coerceSkills(v: unknown): RoleSkillRef[] {
  if (!Array.isArray(v)) return [];
  const out: RoleSkillRef[] = [];
  for (const e of v) {
    if (e && typeof e === 'object' && typeof (e as { name?: unknown }).name === 'string') {
      out.push({ name: (e as { name: string }).name, mode: 'inject' });
    }
  }
  return out;
}

function isNonEmptyString(x: unknown): x is string {
  return typeof x === 'string' && x.length > 0;
}

/**
 * Allow `null` or omitted (= unchanged) for nullable text fields on patch,
 * non-empty string for create. Returns `{ ok: true, value }` where value is
 * the normalized string-or-null, or `{ ok: false, error }`.
 */
function parseNullableString(
  x: unknown,
  field: string,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (x == null) return { ok: true, value: null };
  if (typeof x !== 'string') return { ok: false, error: `${field} must be a string or null` };
  return { ok: true, value: x.length === 0 ? null : x };
}

/**
 * The per-role cadence is GONE — it lives in the `crons` entity now
 * (docs/crons-agents.md). A caller that still sends `schedule` /
 * `scheduleMessage` gets a 400 pointing at the new route.
 *
 * The check is on the VALUE, not on the key's presence: every existing web
 * call-site (role duplication, the role dialog) still posts both keys as
 * `null`, and rejecting those would break role creation from an un-upgraded
 * bundle for nothing. `null` / `''` = "no cadence" = exactly what the server
 * now stores anyway, so it passes; a real value is a request the server can no
 * longer honour, and silence would be worse than a 400.
 */
function rejectLegacySchedule(
  x: unknown,
  field: string,
): { ok: true } | { ok: false; error: string } {
  if (x == null) return { ok: true };
  if (typeof x === 'string' && x.trim() === '') return { ok: true };
  return {
    ok: false,
    error: `${field} moved to /crons — create a cron targeting this role instead (docs/crons-agents.md)`,
  };
}

/**
 * Validate the OPTIONAL per-role approval override (P5). `null`/omitted → clear
 * the override (= role reverts to the built-in default). An object may carry any
 * of `enabled` (bool), `armingModes` (array of valid permission modes), and
 * `discordNotify` (bool). An object that ends up carrying no recognised field
 * normalizes to `null` (no override). Unknown/mistyped fields are rejected so a
 * typo surfaces at the form rather than silently doing nothing.
 */
function parseApprovalBody(
  x: unknown,
): { ok: true; value: RoleApprovalSettings | null } | { ok: false; error: string } {
  if (x == null) return { ok: true, value: null };
  if (typeof x !== 'object' || Array.isArray(x)) {
    return { ok: false, error: 'approval must be an object or null' };
  }
  const obj = x as Record<string, unknown>;
  const out: RoleApprovalSettings = {};
  if (obj.enabled !== undefined && obj.enabled !== null) {
    if (typeof obj.enabled !== 'boolean') {
      return { ok: false, error: 'approval.enabled must be a boolean' };
    }
    out.enabled = obj.enabled;
  }
  if (obj.armingModes !== undefined && obj.armingModes !== null) {
    if (!Array.isArray(obj.armingModes)) {
      return { ok: false, error: 'approval.armingModes must be an array of permission modes' };
    }
    const modes: string[] = [];
    for (const m of obj.armingModes) {
      if (typeof m !== 'string' || !VALID_PERMS.has(m)) {
        return {
          ok: false,
          error:
            'approval.armingModes must be permission modes (auto|acceptEdits|bypassPermissions|default|dontAsk|plan)',
        };
      }
      if (!modes.includes(m)) modes.push(m);
    }
    out.armingModes = modes;
  }
  if (obj.discordNotify !== undefined && obj.discordNotify !== null) {
    if (typeof obj.discordNotify !== 'boolean') {
      return { ok: false, error: 'approval.discordNotify must be a boolean' };
    }
    out.discordNotify = obj.discordNotify;
  }
  return { ok: true, value: Object.keys(out).length > 0 ? out : null };
}

function parseWorkerCount(
  x: unknown,
  cap: number,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (x == null) return { ok: true, value: null };
  if (typeof x !== 'number' || !Number.isInteger(x)) {
    return { ok: false, error: 'workerCount must be an integer or null' };
  }
  if (x < 0 || x > cap) {
    return { ok: false, error: `workerCount must be between 0 and ${cap}` };
  }
  return { ok: true, value: x };
}

/** Cap on the dead-worker reap delay: 30 days in ms. Guards a fat-fingered value. */
const AUTO_REMOVE_DELAY_MAX_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Validate the OPTIONAL `autoRemoveDeadWorkersDelayMs`. A non-negative integer
 * number of milliseconds, capped at 30 days. `undefined`/omitted is handled by
 * the caller (the field keeps its stored value / default).
 */
function parseAutoRemoveDelayMs(
  x: unknown,
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof x !== 'number' || !Number.isInteger(x)) {
    return { ok: false, error: 'autoRemoveDeadWorkersDelayMs must be a non-negative integer (ms)' };
  }
  if (x < 0 || x > AUTO_REMOVE_DELAY_MAX_MS) {
    return {
      ok: false,
      error: `autoRemoveDeadWorkersDelayMs must be between 0 and ${AUTO_REMOVE_DELAY_MAX_MS} ms`,
    };
  }
  return { ok: true, value: x };
}

/**
 * Cap on a role's cost budget: $1M. Not a policy, a fat-finger guard — a
 * budget nobody could reach is indistinguishable from no budget, and a value
 * that large is a stray keystroke or a cents/dollars mix-up.
 */
const COST_BUDGET_MAX_USD = 1_000_000;

/**
 * Validate the OPTIONAL `costBudgetUsd` (Lot 14). `null` = clear the budget.
 * Otherwise a FINITE number strictly greater than 0.
 *
 * `0` is rejected rather than stored, and that is the whole subtlety of this
 * field: a zero budget would be crossed by every team on its first tick, so an
 * operator who meant "no budget" and typed `0` would pause their fleet. The web
 * half rejects it identically (`lib/budget.parseCostBudget`) — this is the
 * server-side half of the same rule, because the dialog is not the only caller.
 */
function parseCostBudget(
  x: unknown,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (x === null) return { ok: true, value: null };
  if (typeof x !== 'number' || !Number.isFinite(x)) {
    return { ok: false, error: 'costBudgetUsd must be a finite number > 0, or null' };
  }
  if (x <= 0) {
    return {
      ok: false,
      error: 'costBudgetUsd must be > 0 (use null for "no budget"; 0 would pause the team at once)',
    };
  }
  if (x > COST_BUDGET_MAX_USD) {
    return { ok: false, error: `costBudgetUsd must be at most ${COST_BUDGET_MAX_USD}` };
  }
  return { ok: true, value: x };
}

/**
 * Validate the OPTIONAL `budgetAction` — a STRICT whitelist, no coercion. An
 * unknown action must 400 at the form rather than be stored and later degraded
 * to `notify` on read: a typo'd `"Pause"` that silently never pauses is the
 * kind of guard-rail failure only discovered by the bill.
 */
function parseBudgetAction(
  x: unknown,
): { ok: true; value: BudgetAction } | { ok: false; error: string } {
  if (typeof x !== 'string' || !(BUDGET_ACTIONS as readonly string[]).includes(x)) {
    return { ok: false, error: `budgetAction must be one of ${BUDGET_ACTIONS.join('|')}` };
  }
  return { ok: true, value: x as BudgetAction };
}

/**
 * Validate the OPTIONAL `autoCompactPct` (docs/auto-compact.md §3.3) — and,
 * since v0.10.1, its workers' twin `workerAutoCompactPct` (§8.2), which obeys
 * the very same rules; `field` only names the offender in the 400. `null` =
 * clear the override and go back to inheriting `config.autoCompactPct` (resp.
 * `config.workerAutoCompactPct`).
 * Otherwise an INTEGER in 0..100, where `0` means "never auto-compact this
 * role".
 *
 * Strict on both counts, and deliberately so:
 *
 *  - the string `"35"` is REJECTED rather than coerced. A field the UI sends
 *    from an `<input type="number">` is the classic place for a string to slip
 *    through, and a value stored as text would come back out of SQLite as
 *    something `toAutoCompactPct` refuses — i.e. the role would silently revert
 *    to inheriting, with the form still showing 35;
 *  - `3.5` is REJECTED rather than rounded. The threshold is compared against
 *    a rounded percentage, so a fractional one is meaningless — and rounding it
 *    for the operator would store a number they never typed.
 *
 * Unlike `costBudgetUsd`, `0` is a LEGAL value here: the destructive reading of
 * zero ("act immediately") is the budget's problem, not this field's, where
 * zero simply switches the feature off.
 */
function parseAutoCompactPct(
  x: unknown,
  field: 'autoCompactPct' | 'workerAutoCompactPct' = 'autoCompactPct',
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (x === null) return { ok: true, value: null };
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > 100) {
    return { ok: false, error: `${field} must be null or an integer between 0 and 100` };
  }
  return { ok: true, value: x };
}

/** Parse result — `status` lets a caller map an unknown type to 422 vs 400. */
type ParseConnectorsResult =
  | { ok: true; value: Connector[] }
  | { ok: false; error: string; status?: number; code?: string };

interface ParseConnectorsOpts {
  /** Registry of provider-backed connector types (J4). Absent → discord-only. */
  registry?: ConnectorTypeLookup;
  /**
   * Prior connectors of the role (PATCH). Secrets left as the masking sentinel
   * are restored from the connection with the SAME `id` — never from "the first
   * connection of the same type" (bug fixed in connectors v2: a second Slack
   * connection used to inherit the first one's token).
   */
  previous?: Connector[];
  /**
   * Duplication (review I2): `previous` is the SOURCE role's connections. An
   * entry naming a source id reuses that connection's stored secrets, but the
   * copy always gets a FRESH id.
   */
  copy?: boolean;
}

type ParseOne = { ok: true; value: Connector } | { ok: false; error: string; status?: number; code?: string };

/** Max length of a connection label. */
const CONNECTOR_LABEL_MAX = 80;
/** Max length of the comma-separated allow-list. */
const CONNECTOR_ALLOWLIST_MAX = 4000;
const NOTIFY_KIND_SET: ReadonlySet<string> = new Set([
  'session.waiting',
  'session.approval_requested',
  'orchestrator.ended',
  'session.exit_anomaly',
  'session.budget_exceeded',
]);

/**
 * Validate the COMMON fields of one connection (label, enabled, inbound,
 * notify, approvals, access) onto `out`. Absent fields fall back to `prev`
 * (the stored connection with the same id) so an API client that only sends
 * `{id, type, config}` does not silently reset an allow-list.
 */
function parseCommonFields(
  c: Record<string, unknown>,
  i: number,
  prev: Connector | undefined,
  out: Connector,
): { ok: true } | { ok: false; error: string } {
  const label = c.label !== undefined ? c.label : prev?.label;
  if (label != null && label !== '') {
    if (typeof label !== 'string') return { ok: false, error: `connectors[${i}].label must be a string` };
    const t = label.trim();
    if (t.length > CONNECTOR_LABEL_MAX) {
      return { ok: false, error: `connectors[${i}].label is too long (max ${CONNECTOR_LABEL_MAX})` };
    }
    if (t) out.label = t;
  }
  for (const k of ['enabled', 'inbound', 'approvals'] as const) {
    const v = c[k] !== undefined ? c[k] : prev?.[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'boolean') return { ok: false, error: `connectors[${i}].${k} must be a boolean` };
    out[k] = v;
  }
  const notify = c.notify !== undefined ? c.notify : prev?.notify;
  if (notify !== undefined && notify !== null) {
    if (notify === 'all' || notify === 'none') {
      out.notify = notify;
    } else if (Array.isArray(notify)) {
      const kinds: Array<Exclude<Connector['notify'], 'all' | 'none' | undefined>[number]> = [];
      for (const k of notify) {
        if (typeof k !== 'string' || !NOTIFY_KIND_SET.has(k)) {
          return { ok: false, error: `connectors[${i}].notify has an unknown notification kind` };
        }
        if (!kinds.includes(k as never)) kinds.push(k as never);
      }
      out.notify = kinds;
    } else {
      return { ok: false, error: `connectors[${i}].notify must be 'all', 'none' or an array of kinds` };
    }
  }
  const access = c.access !== undefined ? c.access : prev?.access;
  if (access !== undefined && access !== null) {
    if (typeof access !== 'object' || Array.isArray(access)) {
      return { ok: false, error: `connectors[${i}].access must be an object` };
    }
    const a = access as Record<string, unknown>;
    const acc: NonNullable<Connector['access']> = {};
    if (a.allowedUserIds !== undefined && a.allowedUserIds !== null) {
      if (typeof a.allowedUserIds !== 'string') {
        return { ok: false, error: `connectors[${i}].access.allowedUserIds must be a comma-separated string` };
      }
      if (a.allowedUserIds.length > CONNECTOR_ALLOWLIST_MAX) {
        return { ok: false, error: `connectors[${i}].access.allowedUserIds is too long` };
      }
      // Normalise: trimmed, de-duplicated, comma-joined.
      const ids = [...new Set(a.allowedUserIds.split(',').map((x) => x.trim()).filter(Boolean))];
      if (ids.length > 0) acc.allowedUserIds = ids.join(',');
    }
    if (a.allowAll !== undefined && a.allowAll !== null) {
      if (typeof a.allowAll !== 'boolean') {
        return { ok: false, error: `connectors[${i}].access.allowAll must be a boolean` };
      }
      acc.allowAll = a.allowAll;
    }
    out.access = acc;
  } else {
    // A NEW connection with no access block is fail-closed (decision 2).
    out.access = {};
  }
  return { ok: true };
}

/**
 * Validate + preserve the built-in Discord config. Accepts the v2 shape
 * (`config: {webhookUrl, channelId, botToken}`) and, for legacy API clients,
 * the pre-v2 flat shape (same three fields at top level).
 */
function parseDiscordConfig(
  c: Record<string, unknown>,
  i: number,
  prev: Connector | undefined,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const src =
    c.config != null && typeof c.config === 'object' && !Array.isArray(c.config)
      ? (c.config as Record<string, unknown>)
      : c;
  let webhookUrl: string | undefined;
  if (src.webhookUrl === PASSWORD_SENTINEL) {
    // The webhook URL is a credential (anyone holding it can post): masked on
    // read like the token, restored from THIS connection on write (F7).
    const prevUrl = prev?.config.webhookUrl;
    if (typeof prevUrl !== 'string' || prevUrl.length === 0) {
      return {
        ok: false,
        error: `connectors[${i}].webhookUrl is the masking sentinel but no stored webhook exists for this connection`,
      };
    }
    webhookUrl = prevUrl;
  } else if (src.webhookUrl != null && src.webhookUrl !== '') {
    if (!isNonEmptyString(src.webhookUrl)) {
      return { ok: false, error: `connectors[${i}].webhookUrl must be a non-empty string` };
    }
    if (!/^https?:\/\//i.test(src.webhookUrl)) {
      return { ok: false, error: `connectors[${i}].webhookUrl must be a http(s) URL` };
    }
    webhookUrl = src.webhookUrl;
  }
  let channelId: string | undefined;
  if (src.channelId != null && src.channelId !== '') {
    if (typeof src.channelId !== 'string') {
      return { ok: false, error: `connectors[${i}].channelId must be a string` };
    }
    if (!DISCORD_SNOWFLAKE_RE.test(src.channelId)) {
      return {
        ok: false,
        error: `connectors[${i}].channelId must be a Discord snowflake (17–20 digits)`,
      };
    }
    channelId = src.channelId;
  }
  // Password preservation BY ID: a botToken echoed back as the masking sentinel
  // means the operator didn't retype it — keep THIS connection's stored token.
  let botToken: string | undefined;
  if (src.botToken === PASSWORD_SENTINEL) {
    const prevTok = prev?.config.botToken;
    if (typeof prevTok !== 'string' || prevTok.length === 0) {
      return {
        ok: false,
        error: `connectors[${i}].botToken is the masking sentinel but no stored token exists for this connection`,
      };
    }
    botToken = prevTok;
  } else if (src.botToken != null && src.botToken !== '') {
    if (typeof src.botToken !== 'string') {
      return { ok: false, error: `connectors[${i}].botToken must be a string` };
    }
    if (src.botToken.length > DISCORD_BOT_TOKEN_MAX) {
      return { ok: false, error: `connectors[${i}].botToken is too long` };
    }
    botToken = src.botToken;
  }
  // The bot needs a channel to listen on — without one the token is useless.
  if (botToken && !channelId) {
    return {
      ok: false,
      error: `connectors[${i}].botToken requires connectors[${i}].channelId to be set`,
    };
  }
  // Empty connector — neither outbound webhook nor inbound bot — has no effect
  // and is almost certainly a UI mistake. Reject loudly.
  if (!webhookUrl && !(botToken && channelId)) {
    return {
      ok: false,
      error: `connectors[${i}] must set webhookUrl, or both botToken and channelId`,
    };
  }
  return {
    ok: true,
    value: {
      ...(webhookUrl ? { webhookUrl } : {}),
      ...(channelId ? { channelId } : {}),
      ...(botToken ? { botToken } : {}),
    },
  };
}

/**
 * Is `key` a field that decides WHERE a stored secret is sent — a URL / host
 * (schema `format: 'url'`, or a name ending in Url / Host / Endpoint)?
 */
function isDestinationField(schema: PluginConfigSchema, key: string): boolean {
  const prop = schema.properties[key];
  if (prop?.format === 'password') return false;
  return prop?.format === 'url' || /(url|host|endpoint)$/i.test(key);
}

/**
 * Review F4: the destination fields (URL / host) of `incoming` that differ from
 * the stored config. A stored secret echoed as the sentinel may only be reused
 * when none changed — otherwise TEST, a PATCH or a duplication could send the
 * stored token to a server the caller just typed. Other fields stay free.
 */
function changedDestinationFields(
  schema: PluginConfigSchema,
  incoming: Record<string, unknown>,
  stored: Record<string, unknown>,
): string[] {
  const norm = (v: unknown): string => (v === undefined || v === null || v === '' ? '' : JSON.stringify(v));
  const keys = new Set([...Object.keys(incoming), ...Object.keys(stored), ...Object.keys(schema.properties)]);
  return [...keys].filter((k) => isDestinationField(schema, k) && norm(incoming[k]) !== norm(stored[k]));
}

/** True when any password field of `schema` is still the sentinel in `config`. */
function hasSentinel(schema: PluginConfigSchema, config: Record<string, unknown>): string | null {
  for (const [k, p] of Object.entries(schema.properties)) {
    if (p.format === 'password' && config[k] === PASSWORD_SENTINEL) return k;
  }
  return null;
}

function parseOneConnector(
  c: Record<string, unknown>,
  i: number,
  opts: ParseConnectorsOpts,
  prev: Connector | undefined,
  id: string,
): ParseOne {
  const type = c.type as string;
  const out: Connector = { id, type, config: {} };
  const common = parseCommonFields(c, i, prev, out);
  if (!common.ok) return common;

  if (type === 'discord') {
    const r = parseDiscordConfig(c, i, prev);
    if (!r.ok) return r;
    out.config = r.value;
    return { ok: true, value: out };
  }

  // Generic (plugin-provided) connector type.
  if (!opts.registry || !opts.registry.has(type)) {
    // Provider absent (plugin disabled / uninstalled): an EXISTING connection
    // is kept verbatim — its stored config, which the UI only ever saw masked —
    // so saving the section never silently deletes it (bug fixed in v2). Only
    // the common fields may change. A NEW connection of an unknown type is
    // still refused.
    if (prev) {
      out.config = { ...prev.config };
      return { ok: true, value: out };
    }
    return {
      ok: false,
      status: 422,
      code: 'UNKNOWN_CONNECTOR_TYPE',
      error: `connectors[${i}].type '${type}' has no registered provider`,
    };
  }
  const rawConfig = c.config;
  if (rawConfig != null && (typeof rawConfig !== 'object' || Array.isArray(rawConfig))) {
    return { ok: false, error: `connectors[${i}].config must be an object` };
  }
  const incoming = (rawConfig ?? {}) as Record<string, unknown>;
  const schema = opts.registry.schemaFor(type);
  if (!schema) {
    // No schema declared — store the config verbatim (no fields to validate).
    out.config = incoming;
    return { ok: true, value: out };
  }
  const sentinelKey = hasSentinel(schema, incoming);
  if (sentinelKey && !(prev && Object.prototype.hasOwnProperty.call(prev.config, sentinelKey))) {
    return {
      ok: false,
      error: `connectors[${i}].config.${sentinelKey} is the masking sentinel but no stored value exists for this connection`,
    };
  }
  if (sentinelKey && prev) {
    const moved = changedDestinationFields(schema, incoming, prev.config);
    if (moved.length > 0) {
      return {
        ok: false,
        code: 'SECRET_REENTRY_REQUIRED',
        error: `connectors[${i}]: changing ${moved.join(', ')} requires re-entering the connection's secrets (stored secrets are only kept for the same destination)`,
      };
    }
  }
  const merged = mergeConfigForWrite(schema, incoming, prev?.config ?? {});
  const validated = validateConfig(schema, merged);
  if (!validated.ok) {
    return { ok: false, error: `connectors[${i}].config: ${validated.error}` };
  }
  out.config = validated.value;
  return { ok: true, value: out };
}

/**
 * Validate a role's connectors array (connectors v2 §4.1). Each entry is a
 * connection `{id?, type, label?, enabled?, config, inbound?, notify?,
 * approvals?, access?}`:
 *  - `id` absent → a NEW connection: the server mints its id;
 *  - `id` present → must name an EXISTING connection of this role (no id
 *    injection: 400 `UNKNOWN_CONNECTOR_ID`), of the same type
 *    (400 `CONNECTOR_TYPE_CHANGED`), and appear once (400 `DUPLICATE_CONNECTOR_ID`);
 *  - password fields left as the sentinel are restored from THAT connection;
 *    a sentinel on a new connection (nothing to restore) → 400.
 */
function parseConnectors(x: unknown, opts: ParseConnectorsOpts = {}): ParseConnectorsResult {
  if (x == null) return { ok: true, value: [] };
  if (!Array.isArray(x)) return { ok: false, error: 'connectors must be an array' };
  const out: Connector[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < x.length; i++) {
    const c = x[i] as unknown;
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      return { ok: false, error: `connectors[${i}] must be an object` };
    }
    const obj = c as Record<string, unknown>;
    if (typeof obj.type !== 'string' || obj.type.length === 0) {
      return { ok: false, error: `connectors[${i}].type must be a non-empty string` };
    }
    let prev: Connector | undefined;
    let id: string;
    if (obj.id !== undefined && obj.id !== null && obj.id !== '') {
      if (typeof obj.id !== 'string') {
        return { ok: false, error: `connectors[${i}].id must be a string` };
      }
      prev = opts.previous?.find((p) => p.id === obj.id);
      if (!prev) {
        return {
          ok: false,
          code: 'UNKNOWN_CONNECTOR_ID',
          error: `connectors[${i}].id '${obj.id}' does not name an existing connection of this role`,
        };
      }
      if (prev.type !== obj.type) {
        return {
          ok: false,
          code: 'CONNECTOR_TYPE_CHANGED',
          error: `connectors[${i}].type cannot change for an existing connection (was '${prev.type}')`,
        };
      }
      if (seen.has(obj.id) || (opts.copy && seen.has(`src:${obj.id}`))) {
        return {
          ok: false,
          code: 'DUPLICATE_CONNECTOR_ID',
          error: `connectors[${i}].id '${obj.id}' appears more than once`,
        };
      }
      id = opts.copy ? mintConnectorId() : obj.id;
    } else {
      id = mintConnectorId();
    }
    seen.add(id);
    if (opts.copy && prev) seen.add(`src:${prev.id}`);
    const r = parseOneConnector(obj, i, opts, prev, id);
    if (!r.ok) return r;
    out.push(r.value);
  }
  return { ok: true, value: out };
}

// ---------------------------------------------------------------------------
// Password masking on read (red-team I-4)
// ---------------------------------------------------------------------------

/**
 * Mask every string value of a config — used for a connection whose provider is
 * NOT registered: without its schema we cannot tell secrets from plain fields,
 * so nothing string-valued leaves the server. The UI shows such a connection
 * read-only and the route keeps its stored config verbatim on write.
 */
function maskAllStrings(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    out[k] = typeof v === 'string' && v.length > 0 ? PASSWORD_SENTINEL : v;
  }
  return out;
}

/** Replace connector password fields with the masking sentinel for a read. */
function maskConnector(c: Connector, registry?: ConnectorTypeLookup): Connector {
  if (c.type === 'discord') {
    // The built-in schema is known even without a registry (tests, degraded boot).
    const schema = registry?.schemaFor('discord') ?? DISCORD_CONNECTOR_SCHEMA;
    return { ...c, config: redactConfigForRead(schema, c.config) };
  }
  if (!registry?.has(c.type)) return { ...c, config: maskAllStrings(c.config) };
  const schema = registry.schemaFor(c.type);
  return { ...c, config: redactConfigForRead(schema, c.config) };
}

/** Serialise a role for a response, masking every connector's password fields. */
function maskRole(role: Role, registry?: ConnectorTypeLookup): Role {
  return { ...role, connectors: role.connectors.map((c) => maskConnector(c, registry)) };
}

export function createRolesRouter(
  store: RoleStore,
  config: Config,
  /**
   * J4 — connector-type registry: gates unknown connector types (422) and drives
   * password masking + form generation. Optional (discord stays built-in either
   * way; without it, non-discord types are rejected as unknown).
   */
  connectorRegistry?: ConnectorTypeLookup,
  /**
   * Provider registry — gates `defaultProvider` (400 `UNKNOWN_PROVIDER`) so a
   * typo is reported by the form that made it. Optional: without it the id is
   * stored unchecked, exactly as before, and `POST /orchestrators` catches it at
   * team-creation time.
   */
  providerRegistry?: ProviderIdLookup,
  /**
   * How many crons target each role, counted by SQLite in one pass
   * (docs/crons-agents.md §2.3). Feeds the `🕐 N CRONS` badge of the roles
   * screen without a second poll. Optional: absent (a boot where the cron store
   * failed, or a test that does not wire it) reads as 0 everywhere.
   */
  cronCounts?: () => Map<string, number>,
  /** Connectors v2 — live connection status per role (optional). */
  connectorStatus?: ConnectorStatusLookup,
  /**
   * Exec host registry — gates `defaultExecHost` (400 `UNKNOWN_EXEC_HOST`), for
   * the same reason as `providerRegistry`: a typo is reported by the form that
   * made it, not at the next team creation. Optional: without it the id is
   * stored unchecked and the spawn reports it.
   */
  execHosts?: { get(id: string): unknown },
): Router {
  const router = Router();

  function checkExecHost(value: string | null): { ok: true } | { ok: false; body: object } {
    if (value == null || !execHosts || execHosts.get(value) !== undefined) return { ok: true };
    return { ok: false, body: { error: `unknown exec host '${value}'`, code: 'UNKNOWN_EXEC_HOST' } };
  }

  /**
   * Validate a role's `defaultProvider` against the registry.
   *
   * WHY here and not only at team creation: `POST /orchestrators` does validate
   * (400 `UNKNOWN_PROVIDER`), but that is the wrong place to LEARN about a typo —
   * the operator is then in a different dialog, days later, and the error names a
   * provider they cannot see in the form they are looking at. `defaultEffort` and
   * `defaultPermissionMode` have always been validated here for the same reason;
   * `defaultProvider` addresses an adapter we either have or do not, so it
   * belongs with them.
   *
   * The MODEL string next to it is still NOT validated, and that is deliberate
   * and documented product behaviour: model ids ship far faster than our
   * releases, and rejecting a valid one is a worse failure than accepting a wrong
   * one (which the CLI reports on its own).
   *
   * `null` (= inherit the instance default) always passes. So does any id when no
   * registry was supplied.
   *
   * Accepted cost: a role whose provider came from a plugin that is later
   * disabled can no longer be PATCHED with that provider still in the body — the
   * caller has to pick an available one or clear the field. Reading and using the
   * role are unaffected (nothing re-validates on read, and team creation resolves
   * its own fallback), and a plugin-less id that cannot create a team is worth
   * surfacing rather than storing.
   */
  function checkProvider(value: string | null): { ok: true } | { ok: false; body: object } {
    if (value == null || !providerRegistry || providerRegistry.has(value)) return { ok: true };
    return {
      ok: false,
      body: {
        error: `unknown provider '${value}'`,
        code: 'UNKNOWN_PROVIDER',
        known: providerRegistry.types().map((t) => t.id),
      },
    };
  }

  router.get('/roles', (_req: Request, res: Response) => {
    const counts = cronCounts?.() ?? new Map<string, number>();
    res.json({
      roles: store.list().map((r) => ({
        ...maskRole(r, connectorRegistry),
        cronCount: counts.get(r.id) ?? 0,
      })),
      // Instance-level fallbacks the roles screen needs to RENDER a role that
      // inherits: a `null` threshold has to read "Inherits (35 %)", and the
      // browser has no other way to learn the 35. Additive and separate from
      // the `roles` array on purpose — the day this setting moves from an env
      // var into `instance_settings`, only the value behind this key changes
      // and the web half never notices. Same shape as `GET /providers`.
      //
      // The `??` is not dead code despite the non-optional type: route tests
      // (and any future caller) mount this router with a hand-built partial
      // `Config` cast, and serving `undefined` would drop the key from the JSON
      // — the browser would then render "Inherits (undefined %)" rather than a
      // number. The floor is the same constant `loadConfig` falls back to.
      //
      // `workerAutoCompactPct` (v0.10.1, docs/auto-compact.md §8.2) is the
      // same kind of fallback for the role's workers field — `0` (off) by
      // default, which the form renders "Hérite (désactivé)".
      defaults: {
        autoCompactPct: config.autoCompactPct ?? DEFAULT_AUTO_COMPACT_PCT,
        workerAutoCompactPct: config.workerAutoCompactPct ?? DEFAULT_WORKER_AUTO_COMPACT_PCT,
      },
    });
  });

  // J4 — connector types available for role connectors (built-in `discord` +
  // any plugin-provided types). Drives the generic connector form in the UI.
  router.get('/connector-types', (_req: Request, res: Response) => {
    res.json({ connectorTypes: connectorRegistry?.types() ?? [] });
  });

  // Connectors v2 — « Tester » button: check a connection's credentials
  // through the type's `validate` (Discord: the bot token against the API),
  // binding nothing. Body `{ config, roleId?, connectorId? }`: when the form
  // still shows masked secrets, `roleId`+`connectorId` name the stored
  // connection whose secrets fill in the sentinels (same rule as the PATCH).
  router.post(
    '/connector-types/:type/validate',
    async (req: Request<{ type: string }>, res: Response) => {
      const type = req.params.type;
      const provider = connectorRegistry?.get?.(type) ?? null;
      if (!connectorRegistry?.has(type) || !provider) {
        res.status(404).json({ error: `connector type '${type}' has no registered provider`, code: 'UNKNOWN_CONNECTOR_TYPE' });
        return;
      }
      if (typeof provider.validate !== 'function') {
        res.status(501).json({ error: `connector type '${type}' cannot be tested`, code: 'UNSUPPORTED_CAPABILITY' });
        return;
      }
      const body = (req.body ?? {}) as { config?: unknown; roleId?: unknown; connectorId?: unknown };
      if (body.config == null || typeof body.config !== 'object' || Array.isArray(body.config)) {
        res.status(400).json({ error: 'config must be an object' });
        return;
      }
      let config = { ...(body.config as Record<string, unknown>) };
      const schema =
        type === 'discord'
          ? (connectorRegistry.schemaFor(type) ?? DISCORD_CONNECTOR_SCHEMA)
          : connectorRegistry.schemaFor(type);
      const sentinelKey = schema ? hasSentinel(schema, config) : null;
      if (sentinelKey) {
        const prev =
          typeof body.roleId === 'string' && typeof body.connectorId === 'string'
            ? store.get(body.roleId)?.connectors.find((c) => c.id === body.connectorId && c.type === type)
            : undefined;
        // Review F4: a stored secret is replayed ONLY against the stored
        // non-secret fields. Otherwise "TEST" would send the stored token to a
        // server URL the caller just typed — the secret must be re-entered.
        if (!prev || changedDestinationFields(schema!, config, prev.config).length > 0) {
          res.status(400).json({
            error: `re-enter '${sentinelKey}' to test this configuration (stored secrets are only reused with the stored settings)`,
            code: 'SECRET_REENTRY_REQUIRED',
          });
          return;
        }
        config = mergeConfigForWrite(schema, config, prev.config);
      }
      try {
        const result = await provider.validate(config);
        res.json({ result: { ok: result?.ok === true, ...(result?.identity ? { identity: result.identity } : {}), ...(result?.error ? { error: result.error } : {}) } });
      } catch (err) {
        res.json({ result: { ok: false, error: err instanceof Error ? err.message : String(err) } });
      }
    },
  );

  // Connectors v2 — live status of each connection of a role, aggregated over
  // its running teams (`{ [connectorId]: { teams, statuses: {ready: n…} } }`).
  router.get('/roles/:id/connectors/status', (req: Request<{ id: string }>, res: Response) => {
    const role = store.get(req.params.id);
    if (!role) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    let status: ReturnType<ConnectorStatusLookup> = {};
    try {
      status = connectorStatus?.(role.id) ?? {};
    } catch {
      status = {};
    }
    res.json({ status });
  });

  router.post('/roles', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as RoleBody;
    if (!isNonEmptyString(body.label)) {
      res.status(400).json({ error: 'label is required and must be a non-empty string' });
      return;
    }

    const lp = parseNullableString(body.leadPrompt, 'leadPrompt');
    if (!lp.ok) return res.status(400).json({ error: lp.error });
    const lpre = parseNullableString(body.leadPreamble, 'leadPreamble');
    if (!lpre.ok) return res.status(400).json({ error: lpre.error });
    const wpre = parseNullableString(body.workerPreamble, 'workerPreamble');
    if (!wpre.ok) return res.status(400).json({ error: wpre.error });
    const dm = parseNullableString(body.defaultModel, 'defaultModel');
    if (!dm.ok) return res.status(400).json({ error: dm.error });
    // Nullable string, exactly like defaultModel: NULL = inherit the instance
    // default. Unlike defaultModel, the id IS checked against the registry —
    // see `checkProvider`.
    const dp = parseNullableString(body.defaultProvider, 'defaultProvider');
    if (!dp.ok) return res.status(400).json({ error: dp.error });
    const dpKnown = checkProvider(dp.value);
    if (!dpKnown.ok) return res.status(400).json(dpKnown.body);
    const dh = parseNullableString(body.defaultExecHost, 'defaultExecHost');
    if (!dh.ok) return res.status(400).json({ error: dh.error });
    const dhKnown = checkExecHost(dh.value);
    if (!dhKnown.ok) return res.status(400).json(dhKnown.body);
    const ha = parseExecHostAllowField(body.execHostAllow, 'execHostAllow', execHosts ?? { get: () => true });
    if (!ha.ok) return res.status(ha.status).json(ha.body);

    let effort: EffortLevel | null = null;
    if (body.defaultEffort != null) {
      if (typeof body.defaultEffort !== 'string' || !VALID_EFFORTS.has(body.defaultEffort)) {
        return res
          .status(400)
          .json({ error: 'defaultEffort must be one of low|medium|high|xhigh|max' });
      }
      effort = body.defaultEffort as EffortLevel;
    }
    let perm: PermissionMode | null = null;
    if (body.defaultPermissionMode != null) {
      if (
        typeof body.defaultPermissionMode !== 'string' ||
        !VALID_PERMS.has(body.defaultPermissionMode)
      ) {
        return res.status(400).json({ error: 'defaultPermissionMode invalid' });
      }
      perm = body.defaultPermissionMode as PermissionMode;
    }

    const wc = parseWorkerCount(body.workerCount, config.maxWorkersPerOrch);
    if (!wc.ok) return res.status(400).json({ error: wc.error });
    // Duplication (review I2): the body's connections may name the SOURCE
    // role's connection ids (and echo masked secrets) — they are restored from
    // the source and re-minted, so the copy works without the operator
    // retyping any token.
    let copySource: Connector[] | undefined;
    if (body.copyConnectorsFrom !== undefined && body.copyConnectorsFrom !== null) {
      if (typeof body.copyConnectorsFrom !== 'string') {
        return res.status(400).json({ error: 'copyConnectorsFrom must be a role id' });
      }
      const src = store.get(body.copyConnectorsFrom);
      if (!src) {
        return res
          .status(400)
          .json({ error: `copyConnectorsFrom: role ${body.copyConnectorsFrom} not found`, code: 'UNKNOWN_ROLE' });
      }
      copySource = src.connectors;
    }
    const cn = parseConnectors(body.connectors, {
      registry: connectorRegistry,
      ...(copySource ? { previous: copySource, copy: true } : {}),
    });
    if (!cn.ok) {
      return res
        .status(cn.status ?? 400)
        .json({ error: cn.error, ...(cn.code ? { code: cn.code } : {}) });
    }
    const sch = rejectLegacySchedule(body.schedule, 'schedule');
    if (!sch.ok) return res.status(400).json({ error: sch.error, code: 'SCHEDULE_MOVED' });
    const smsg = rejectLegacySchedule(body.scheduleMessage, 'scheduleMessage');
    if (!smsg.ok) return res.status(400).json({ error: smsg.error, code: 'SCHEDULE_MOVED' });
    const appr = parseApprovalBody(body.approval);
    if (!appr.ok) return res.status(400).json({ error: appr.error });

    // Dead-worker reaper toggle (optional; defaults false / 600000 in the store).
    let autoRemove: boolean | undefined;
    if (body.autoRemoveDeadWorkers !== undefined) {
      if (typeof body.autoRemoveDeadWorkers !== 'boolean') {
        return res.status(400).json({ error: 'autoRemoveDeadWorkers must be a boolean' });
      }
      autoRemove = body.autoRemoveDeadWorkers;
    }
    let autoRemoveDelay: number | undefined;
    if (body.autoRemoveDeadWorkersDelayMs !== undefined) {
      const r = parseAutoRemoveDelayMs(body.autoRemoveDeadWorkersDelayMs);
      if (!r.ok) return res.status(400).json({ error: r.error });
      autoRemoveDelay = r.value;
    }

    // Cost budget (Lot 14). Both optional; the store defaults to no budget /
    // `notify`. The dialog always SENDS both — including `costBudgetUsd: null`
    // — so that clearing a budget is expressible.
    let costBudget: number | null | undefined;
    if (body.costBudgetUsd !== undefined) {
      const r = parseCostBudget(body.costBudgetUsd);
      if (!r.ok) return res.status(400).json({ error: r.error });
      costBudget = r.value;
    }
    let budgetAction: BudgetAction | undefined;
    // Strict on `null` too, unlike the nullable text fields: there is ALWAYS an
    // action (the amount is what is optional), so "no action" is not a state a
    // caller can ask for — it is a bug in the caller.
    if (body.budgetAction !== undefined) {
      const r = parseBudgetAction(body.budgetAction);
      if (!r.ok) return res.status(400).json({ error: r.error });
      budgetAction = r.value;
    }

    // Auto-compact threshold (docs/auto-compact.md §3.3). Optional; the store
    // defaults to `null` = inherit the instance value. The dialog always SENDS
    // the field — `null` included — so that clearing it is expressible.
    let autoCompactPct: number | null | undefined;
    if (body.autoCompactPct !== undefined) {
      const r = parseAutoCompactPct(body.autoCompactPct);
      if (!r.ok) return res.status(400).json({ error: r.error });
      autoCompactPct = r.value;
    }
    // Workers' threshold (docs/auto-compact.md §8.2) — same contract, same
    // parser; `null`/absent = inherit the instance worker default (0 = off).
    let workerAutoCompactPct: number | null | undefined;
    if (body.workerAutoCompactPct !== undefined) {
      const r = parseAutoCompactPct(body.workerAutoCompactPct, 'workerAutoCompactPct');
      if (!r.ok) return res.status(400).json({ error: r.error });
      workerAutoCompactPct = r.value;
    }
    // Tool allow-lists (docs/outils-par-role.md) — absent/null = every tool.
    const tools = parseToolLists(body);
    if (!tools.ok) return res.status(400).json({ error: tools.error });

    const init: RoleInit = {
      label: body.label,
      leadPrompt: lp.value,
      leadPreamble: lpre.value,
      workerPreamble: wpre.value,
      workerCount: wc.value,
      defaultModel: dm.value,
      defaultEffort: effort,
      defaultPermissionMode: perm,
      defaultProvider: dp.value,
      ...(dh.value ? { defaultExecHost: dh.value } : {}),
      ...(ha.value ? { execHostAllow: ha.value } : {}),
      connectors: cn.value,
      approval: appr.value,
      skills: coerceSkills(body.skills),
      ...(autoRemove !== undefined ? { autoRemoveDeadWorkers: autoRemove } : {}),
      ...(autoRemoveDelay !== undefined ? { autoRemoveDeadWorkersDelayMs: autoRemoveDelay } : {}),
      ...(costBudget !== undefined ? { costBudgetUsd: costBudget } : {}),
      ...(budgetAction !== undefined ? { budgetAction } : {}),
      ...(autoCompactPct !== undefined ? { autoCompactPct } : {}),
      ...(workerAutoCompactPct !== undefined ? { workerAutoCompactPct } : {}),
      ...tools.value,
    };
    const role = store.create(init);
    res.status(201).json({ role: maskRole(role, connectorRegistry) });
  });

  router.get('/roles/:id', (req: Request<{ id: string }>, res: Response) => {
    const role = store.get(req.params.id);
    if (!role) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json({ role: maskRole(role, connectorRegistry) });
  });

  router.patch('/roles/:id', (req: Request<{ id: string }>, res: Response) => {
    const existing = store.get(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    const body = (req.body ?? {}) as RoleBody;
    const patch: RolePatch = {};

    if (body.label !== undefined) {
      if (!isNonEmptyString(body.label)) {
        return res.status(400).json({ error: 'label must be a non-empty string' });
      }
      patch.label = body.label;
    }
    if (body.leadPrompt !== undefined) {
      const r = parseNullableString(body.leadPrompt, 'leadPrompt');
      if (!r.ok) return res.status(400).json({ error: r.error });
      patch.leadPrompt = r.value;
    }
    if (body.leadPreamble !== undefined) {
      const r = parseNullableString(body.leadPreamble, 'leadPreamble');
      if (!r.ok) return res.status(400).json({ error: r.error });
      patch.leadPreamble = r.value;
    }
    if (body.workerPreamble !== undefined) {
      const r = parseNullableString(body.workerPreamble, 'workerPreamble');
      if (!r.ok) return res.status(400).json({ error: r.error });
      patch.workerPreamble = r.value;
    }
    if (body.defaultModel !== undefined) {
      const r = parseNullableString(body.defaultModel, 'defaultModel');
      if (!r.ok) return res.status(400).json({ error: r.error });
      patch.defaultModel = r.value;
    }
    if (body.defaultProvider !== undefined) {
      const r = parseNullableString(body.defaultProvider, 'defaultProvider');
      if (!r.ok) return res.status(400).json({ error: r.error });
      const known = checkProvider(r.value);
      if (!known.ok) return res.status(400).json(known.body);
      patch.defaultProvider = r.value;
    }
    if (body.defaultExecHost !== undefined) {
      const r = parseNullableString(body.defaultExecHost, 'defaultExecHost');
      if (!r.ok) return res.status(400).json({ error: r.error });
      const known = checkExecHost(r.value);
      if (!known.ok) return res.status(400).json(known.body);
      patch.defaultExecHost = r.value;
    }
    if (body.execHostAllow !== undefined) {
      const r = parseExecHostAllowField(body.execHostAllow, 'execHostAllow', execHosts ?? { get: () => true });
      if (!r.ok) return res.status(r.status).json(r.body);
      patch.execHostAllow = r.value ?? null;
    }
    if (body.defaultEffort !== undefined) {
      if (body.defaultEffort === null) {
        patch.defaultEffort = null;
      } else if (
        typeof body.defaultEffort !== 'string' ||
        !VALID_EFFORTS.has(body.defaultEffort)
      ) {
        return res
          .status(400)
          .json({ error: 'defaultEffort must be one of low|medium|high|xhigh|max' });
      } else {
        patch.defaultEffort = body.defaultEffort as EffortLevel;
      }
    }
    if (body.defaultPermissionMode !== undefined) {
      if (body.defaultPermissionMode === null) {
        patch.defaultPermissionMode = null;
      } else if (
        typeof body.defaultPermissionMode !== 'string' ||
        !VALID_PERMS.has(body.defaultPermissionMode)
      ) {
        return res.status(400).json({ error: 'defaultPermissionMode invalid' });
      } else {
        patch.defaultPermissionMode = body.defaultPermissionMode as PermissionMode;
      }
    }
    if (body.workerCount !== undefined) {
      const r = parseWorkerCount(body.workerCount, config.maxWorkersPerOrch);
      if (!r.ok) return res.status(400).json({ error: r.error });
      patch.workerCount = r.value;
    }
    if (body.connectors !== undefined) {
      const r = parseConnectors(body.connectors, {
        registry: connectorRegistry,
        previous: existing.connectors,
      });
      if (!r.ok) {
        return res
          .status(r.status ?? 400)
          .json({ error: r.error, ...(r.code ? { code: r.code } : {}) });
      }
      patch.connectors = r.value;
    }
    if (body.schedule !== undefined) {
      const r = rejectLegacySchedule(body.schedule, 'schedule');
      if (!r.ok) return res.status(400).json({ error: r.error, code: 'SCHEDULE_MOVED' });
    }
    if (body.scheduleMessage !== undefined) {
      const r = rejectLegacySchedule(body.scheduleMessage, 'scheduleMessage');
      if (!r.ok) return res.status(400).json({ error: r.error, code: 'SCHEDULE_MOVED' });
    }
    if (body.approval !== undefined) {
      const r = parseApprovalBody(body.approval);
      if (!r.ok) return res.status(400).json({ error: r.error });
      patch.approval = r.value;
    }
    if (body.skills !== undefined) {
      patch.skills = coerceSkills(body.skills);
    }
    if (body.autoRemoveDeadWorkers !== undefined) {
      if (typeof body.autoRemoveDeadWorkers !== 'boolean') {
        return res.status(400).json({ error: 'autoRemoveDeadWorkers must be a boolean' });
      }
      patch.autoRemoveDeadWorkers = body.autoRemoveDeadWorkers;
    }
    if (body.autoRemoveDeadWorkersDelayMs !== undefined) {
      const r = parseAutoRemoveDelayMs(body.autoRemoveDeadWorkersDelayMs);
      if (!r.ok) return res.status(400).json({ error: r.error });
      patch.autoRemoveDeadWorkersDelayMs = r.value;
    }
    // Cost budget (Lot 14). `null` is a meaningful patch value — it clears the
    // budget — so it goes through the parser rather than being skipped.
    if (body.costBudgetUsd !== undefined) {
      const r = parseCostBudget(body.costBudgetUsd);
      if (!r.ok) return res.status(400).json({ error: r.error });
      patch.costBudgetUsd = r.value;
    }
    if (body.budgetAction !== undefined) {
      const r = parseBudgetAction(body.budgetAction);
      if (!r.ok) return res.status(400).json({ error: r.error });
      patch.budgetAction = r.value;
    }
    // Auto-compact threshold. `null` is a meaningful patch value — it clears the
    // per-role override and hands the role back to the instance default — so it
    // goes through the parser rather than being skipped.
    if (body.autoCompactPct !== undefined) {
      const r = parseAutoCompactPct(body.autoCompactPct);
      if (!r.ok) return res.status(400).json({ error: r.error });
      patch.autoCompactPct = r.value;
    }
    // Same for the workers' threshold (`null` = back to the instance default).
    if (body.workerAutoCompactPct !== undefined) {
      const r = parseAutoCompactPct(body.workerAutoCompactPct, 'workerAutoCompactPct');
      if (!r.ok) return res.status(400).json({ error: r.error });
      patch.workerAutoCompactPct = r.value;
    }
    // Tool allow-lists: `null` = back to every tool, absent = unchanged.
    const tools = parseToolLists(body);
    if (!tools.ok) return res.status(400).json({ error: tools.error });
    Object.assign(patch, tools.value);
    const updated = store.update(req.params.id, patch);
    if (!updated) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json({ role: maskRole(updated, connectorRegistry) });
  });

  router.delete('/roles/:id', (req: Request<{ id: string }>, res: Response) => {
    store.delete(req.params.id);
    res.status(204).end();
  });

  return router;
}
