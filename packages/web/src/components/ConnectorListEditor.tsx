import { useState } from 'react';
import {
  api,
  apiErrorMessage,
  isDiscordConnectorView,
  CONNECTOR_PASSWORD_SENTINEL,
  type ConnectorLiveStatus,
  type ConnectorSchema,
  type ConnectorTypeInfo,
  type ConnectorView,
} from '../api/client';
import { DiscordOnboarding } from './DiscordOnboarding';

/** Example ids for the allow-list field, in the platform's own id format. */
const ALLOW_LIST_EXAMPLES: Record<string, string> = {
  slack: 'U0123ABC, …',
  google_chat: '112233445566778899000, …',
};

function allowListPlaceholder(draft: ConnectorView): string {
  if (isDiscordConnectorView(draft)) return '123456789012345678, …';
  return ALLOW_LIST_EXAMPLES[draft.type] ?? 'user id, …';
}

/**
 * Connectors v2 — the list of a role's connections, shared by `RolesPage`
 * (CONNECTORS section) and `RoleDialog` (creation modal).
 *
 * One card per connection: label, type badge, live status, the common
 * switches (enabled / inbound / notifications / approvals), the author
 * allow-list (fail-closed: empty = nobody), and the type's own fields — the
 * guided `DiscordOnboarding` for Discord, the schema-driven form otherwise.
 * « Add connection » picks a type among `GET /connector-types`.
 *
 * A connection whose type is NOT registered (plugin disabled / uninstalled) is
 * shown read-only and sent back to the server untouched, which keeps it
 * (pre-v2 the section silently deleted it on save).
 *
 * The component is controlled: `value` in, `onChange(next)` out. Use
 * `draftsToConnectors` at submit time to validate and serialise.
 */

/** A connection being edited — `key` is a stable React key (the id, or a temp one). */
export interface ConnectorDraft extends ConnectorView {
  key: string;
}

let tmpCounter = 0;

/** Wrap server connections as editable drafts. */
export function toDrafts(connectors: ConnectorView[]): ConnectorDraft[] {
  return connectors.map((c) => ({
    ...c,
    config: { ...(c.config ?? {}) },
    ...(c.access ? { access: { ...c.access } } : {}),
    key: c.id ?? `new-${++tmpCounter}`,
  }));
}

/** Is a value present (non-empty)? */
export function connNonEmpty(v: unknown): boolean {
  return v !== undefined && v !== null && String(v).trim() !== '';
}

const SNOWFLAKE_RE = /^\d{17,20}$/;

/**
 * Validate + serialise the drafts for `PATCH/POST /roles`. Returns an error
 * naming the connection when something would be refused by the server.
 */
export function draftsToConnectors(
  drafts: ConnectorDraft[],
  types: ConnectorTypeInfo[],
): { ok: true; value: ConnectorView[] } | { ok: false; error: string } {
  const out: ConnectorView[] = [];
  for (const d of drafts) {
    const name = d.label?.trim() || types.find((t) => t.type === d.type)?.label || d.type;
    const common: Omit<ConnectorView, 'type' | 'config'> = {
      ...(d.id ? { id: d.id } : {}),
      ...(d.label?.trim() ? { label: d.label.trim() } : {}),
      enabled: d.enabled !== false,
      inbound: d.inbound !== false,
      approvals: d.approvals !== false,
      notify: d.notify ?? 'all',
      access: {
        ...(d.access?.allowedUserIds?.trim()
          ? {
              allowedUserIds: d.access.allowedUserIds
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean)
                .join(','),
            }
          : {}),
        ...(d.access?.allowAll ? { allowAll: true } : {}),
      },
    };
    if (isDiscordConnectorView(d)) {
      const url = String(d.config.webhookUrl ?? '').trim();
      const cid = String(d.config.channelId ?? '').trim();
      const tok = String(d.config.botToken ?? '').trim();
      // `•••` = the stored (masked) webhook, kept server-side.
      if (url && url !== CONNECTOR_PASSWORD_SENTINEL && !/^https?:\/\//i.test(url)) {
        return { ok: false, error: `${name}: the webhook URL must start with http:// or https://` };
      }
      if (cid && !SNOWFLAKE_RE.test(cid)) {
        return { ok: false, error: `${name}: the channel ID must be 17–20 digits (a Discord snowflake)` };
      }
      if (tok && !cid) {
        return { ok: false, error: `${name}: set a channel ID alongside the bot token` };
      }
      if (!url && !(tok && cid)) {
        return { ok: false, error: `${name}: set a webhook URL, or a bot token + channel ID (or both)` };
      }
      out.push({
        ...common,
        type: 'discord',
        config: {
          ...(url ? { webhookUrl: url } : {}),
          ...(cid ? { channelId: cid } : {}),
          ...(tok ? { botToken: tok } : {}),
        },
      });
      continue;
    }
    const info = types.find((t) => t.type === d.type);
    if (!info || !info.schema) {
      // Orphan (provider absent) or schema-less type: sent back as-is — the
      // server keeps the stored config of an existing connection.
      out.push({ ...common, type: d.type, config: { ...d.config } });
      continue;
    }
    const schema = info.schema;
    const config: Record<string, unknown> = {};
    for (const [k, prop] of Object.entries(schema.properties)) {
      const v = d.config[k];
      if (prop.type === 'boolean') {
        if (v !== undefined) config[k] = Boolean(v);
        continue;
      }
      if (!connNonEmpty(v)) continue;
      if (prop.type === 'number') {
        const n = Number(v);
        if (!Number.isFinite(n)) return { ok: false, error: `${name}: '${prop.title ?? k}' must be a number` };
        config[k] = n;
      } else {
        config[k] = typeof v === 'string' ? v.trim() : v;
      }
    }
    const missing = (schema.required ?? []).filter((k) => !connNonEmpty(config[k]) && config[k] !== false);
    if (missing.length > 0) {
      const titles = missing.map((k) => schema.properties[k]?.title ?? k).join(', ');
      return { ok: false, error: `${name}: required field(s) missing — ${titles}` };
    }
    out.push({ ...common, type: d.type, config });
  }
  return { ok: true, value: out };
}

/** A fresh connection of `type` — fail-closed allow-list, everything else on. */
export function newConnectorDraft(type: string): ConnectorDraft {
  return {
    key: `new-${++tmpCounter}`,
    type,
    config: {},
    enabled: true,
    inbound: true,
    approvals: true,
    notify: 'all',
    access: {},
  };
}

/**
 * Generic connector form — renders inputs from a connector type's declared
 * schema (J4). Password fields pre-fill with the server's sentinel (`•••`) when
 * a value is stored; leaving them untouched preserves the secret server-side.
 */
export function GenericConnectorFields({
  schema,
  value,
  onChange,
  inputClassName,
}: {
  schema: ConnectorSchema;
  value: Record<string, unknown>;
  onChange: (key: string, v: unknown) => void;
  inputClassName?: string;
}) {
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      {Object.entries(schema.properties).map(([key, prop]) => {
        const label = prop.title ?? key;
        const required = schema.required?.includes(key) ?? false;
        const cur = value[key];
        const help = (
          <>
            {prop.description && <span className="field-help">{prop.description}</span>}
            {prop['x-helpUrl'] && (
              <a className="field-help" href={prop['x-helpUrl']} target="_blank" rel="noreferrer">
                help ↗
              </a>
            )}
          </>
        );
        if (prop.type === 'boolean') {
          return (
            <label key={key} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={Boolean(cur)}
                onChange={(e) => onChange(key, e.target.checked)}
              />
              <span className="k">{label}</span>
            </label>
          );
        }
        if (prop.enum && prop.enum.length > 0) {
          return (
            <label key={key} style={{ display: 'grid', gap: 4 }}>
              <span className="k">
                {label}
                {required ? ' *' : ''}
              </span>
              <select
                className={inputClassName}
                value={String(cur ?? '')}
                onChange={(e) => onChange(key, e.target.value)}
              >
                <option value="">(unset)</option>
                {prop.enum.map((o) => (
                  <option key={String(o)} value={String(o)}>
                    {String(o)}
                  </option>
                ))}
              </select>
              {help}
            </label>
          );
        }
        if (prop.format === 'textarea') {
          return (
            <label key={key} style={{ display: 'grid', gap: 4 }}>
              <span className="k">
                {label}
                {required ? ' *' : ''}
              </span>
              <textarea
                className={inputClassName}
                rows={3}
                value={String(cur ?? '')}
                onChange={(e) => onChange(key, e.target.value)}
              />
              {help}
            </label>
          );
        }
        const inputType =
          prop.format === 'password'
            ? 'password'
            : prop.format === 'url'
              ? 'url'
              : prop.type === 'number'
                ? 'number'
                : 'text';
        return (
          <label key={key} style={{ display: 'grid', gap: 4 }}>
            <span className="k">
              {label}
              {required ? ' *' : ''}
            </span>
            <input
              className={inputClassName}
              type={inputType}
              value={String(cur ?? '')}
              placeholder={prop.description ?? ''}
              onChange={(e) => onChange(key, e.target.value)}
            />
            {help}
          </label>
        );
      })}
    </div>
  );
}

/** Compact human status of one connection over the role's running teams. */
export function statusSummary(s: ConnectorLiveStatus | undefined): string | null {
  if (!s || s.teams === 0) return null;
  const parts = Object.entries(s.statuses)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => (s.teams > 1 ? `${k} ×${n}` : k));
  return parts.join(' · ') || null;
}

const STATUS_COLOR: Record<string, string> = {
  ready: 'var(--ok, #10b981)',
  connecting: 'var(--amber, #f59e0b)',
  error: 'var(--bad, #ef4444)',
  unbound: 'var(--text-dim, #94a3b8)',
};

const banner = (color: string) => ({
  borderLeft: `3px solid ${color}`,
  padding: '4px 8px',
  fontSize: 11.5,
  color,
});

function ConnectorCard({
  draft,
  info,
  types,
  sameTypeCount,
  status,
  roleId,
  inputClassName,
  onChange,
  onRemove,
}: {
  draft: ConnectorDraft;
  info: ConnectorTypeInfo | undefined;
  types: ConnectorTypeInfo[];
  sameTypeCount: number;
  status: ConnectorLiveStatus | undefined;
  roleId?: string;
  inputClassName?: string;
  onChange: (next: ConnectorDraft) => void;
  onRemove: () => void;
}) {
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const typeLabel = info?.label ?? draft.type;
  const orphan = !info && !isDiscordConnectorView(draft);
  const set = (patch: Partial<ConnectorDraft>) => onChange({ ...draft, ...patch });
  const setConfig = (key: string, v: unknown) => set({ config: { ...draft.config, [key]: v } });
  const access = draft.access ?? {};
  const allowAll = access.allowAll === true;
  const hasList = !!access.allowedUserIds?.trim();
  const live = statusSummary(status);
  const liveKey = status ? Object.keys(status.statuses).find((k) => (status.statuses[k] ?? 0) > 0) : undefined;

  async function test() {
    setTesting(true);
    setTestResult(null);
    try {
      const r = await api.validateConnector(draft.type, {
        config: draft.config,
        ...(roleId && draft.id ? { roleId, connectorId: draft.id } : {}),
      });
      setTestResult({
        ok: r.result.ok,
        text: r.result.ok ? `OK${r.result.identity ? ` — ${r.result.identity}` : ''}` : r.result.error ?? 'failed',
      });
    } catch (e) {
      setTestResult({ ok: false, text: apiErrorMessage(e) });
    } finally {
      setTesting(false);
    }
  }

  return (
    <div
      data-testid="connector-card"
      style={{
        display: 'grid',
        gap: 10,
        padding: 10,
        border: '1px solid var(--line, #334155)',
        borderRadius: 4,
        opacity: draft.enabled === false ? 0.65 : 1,
      }}
    >
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <span
          style={{ fontSize: 10.5, letterSpacing: 0.5, padding: '1px 6px', border: '1px solid currentColor', borderRadius: 3 }}
        >
          {typeLabel.toUpperCase()}
        </span>
        <input
          aria-label="connection label"
          className={inputClassName}
          style={{ flex: 1, minWidth: 120 }}
          value={draft.label ?? ''}
          placeholder={`${typeLabel} (label)`}
          disabled={orphan}
          onChange={(e) => set({ label: e.target.value })}
        />
        {live && (
          <span style={{ fontSize: 10.5, color: STATUS_COLOR[liveKey ?? 'unbound'] ?? 'inherit' }}>{live}</span>
        )}
        {draft.id && <span style={{ fontSize: 10, color: 'var(--text-dim, #94a3b8)' }}>{draft.id}</span>}
        <button type="button" className="btn danger" aria-label="remove connection" onClick={onRemove}>
          REMOVE
        </button>
      </div>

      {status?.errors && status.errors.length > 0 && (
        <div style={banner(STATUS_COLOR.error!)} data-testid="connector-error">
          {status.errors.join(' · ')}
        </div>
      )}
      {orphan && (
        <div style={banner('var(--amber, #f59e0b)')}>
          Provider « {draft.type} » is not registered (plugin disabled or uninstalled). The connection is kept as-is
          and cannot be edited until the provider is back.
        </div>
      )}
      {info?.apiVersion === 1 && sameTypeCount > 1 && (
        <div style={banner('var(--amber, #f59e0b)')}>
          This plugin uses the legacy connector contract: only ONE {typeLabel} connection per team is wired, the others
          are refused.
        </div>
      )}

      {!orphan && (
        <>
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12 }}>
            <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <input
                type="checkbox"
                aria-label="enabled"
                checked={draft.enabled !== false}
                onChange={(e) => set({ enabled: e.target.checked })}
              />
              enabled
            </label>
            <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <input
                type="checkbox"
                aria-label="inbound messages"
                checked={draft.inbound !== false}
                onChange={(e) => set({ inbound: e.target.checked })}
              />
              inbound
            </label>
            <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <input
                type="checkbox"
                aria-label="system notifications"
                checked={(draft.notify ?? 'all') !== 'none'}
                onChange={(e) => set({ notify: e.target.checked ? 'all' : 'none' })}
              />
              notifications
            </label>
            <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <input
                type="checkbox"
                aria-label="approval cards"
                checked={draft.approvals !== false}
                onChange={(e) => set({ approvals: e.target.checked })}
              />
              approvals
            </label>
          </div>

          <div style={{ display: 'grid', gap: 4 }}>
            <span className="k" style={{ fontSize: 11 }}>
              ALLOWED AUTHORS (platform user ids, comma-separated)
            </span>
            <input
              aria-label="allowed user ids"
              className={inputClassName}
              value={access.allowedUserIds ?? ''}
              disabled={allowAll}
              placeholder={allowListPlaceholder(draft)}
              onChange={(e) => set({ access: { ...access, allowedUserIds: e.target.value } })}
            />
            <label style={{ display: 'flex', gap: 4, alignItems: 'center', fontSize: 12 }}>
              <input
                type="checkbox"
                aria-label="allow everyone"
                checked={allowAll}
                onChange={(e) => set({ access: { ...access, allowAll: e.target.checked } })}
              />
              allow everyone in the channel
            </label>
            {allowAll && (
              <div style={banner('var(--bad, #ef4444)')}>
                ⚠ Allow-list disabled: ANY member of the channel can talk to the lead and approve its actions. Restrict it
                to the user ids above.
              </div>
            )}
            {!allowAll && !hasList && (
              <div style={banner('var(--amber, #f59e0b)')}>
                Nobody is allowed yet: inbound messages and approval decisions from this channel are refused.
              </div>
            )}
          </div>

          {isDiscordConnectorView(draft) ? (
            <DiscordOnboarding
              webhookUrl={String(draft.config.webhookUrl ?? '')}
              setWebhookUrl={(v) => setConfig('webhookUrl', v)}
              channelId={String(draft.config.channelId ?? '')}
              setChannelId={(v) => setConfig('channelId', v)}
              botToken={String(draft.config.botToken ?? '')}
              setBotToken={(v) => setConfig('botToken', v)}
              {...(inputClassName ? { inputClassName } : {})}
            />
          ) : info?.schema ? (
            <GenericConnectorFields
              schema={info.schema}
              value={draft.config}
              onChange={setConfig}
              {...(inputClassName ? { inputClassName } : {})}
            />
          ) : (
            <div className="field-help">This connector type declares no configuration.</div>
          )}

          {(info?.canValidate || (isDiscordConnectorView(draft) && types.some((t) => t.type === 'discord'))) && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button type="button" className="btn" disabled={testing} onClick={() => void test()}>
                {testing ? 'TESTING…' : 'TEST'}
              </button>
              {testResult && (
                <span style={{ fontSize: 11.5, color: testResult.ok ? 'var(--ok, #10b981)' : 'var(--bad, #ef4444)' }}>
                  {testResult.text}
                </span>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function ConnectorListEditor({
  value,
  onChange,
  types,
  status,
  roleId,
  inputClassName,
}: {
  value: ConnectorDraft[];
  onChange: (next: ConnectorDraft[]) => void;
  types: ConnectorTypeInfo[];
  /** Live status per connection id (RolesPage only). */
  status?: Record<string, ConnectorLiveStatus>;
  /** Role being edited — lets « Tester » reuse stored (masked) secrets. */
  roleId?: string;
  inputClassName?: string;
}) {
  // Discord is offered even when the server's type list is unavailable (old
  // server / fetch failure): it is the built-in.
  const addable: ConnectorTypeInfo[] = types.some((t) => t.type === 'discord')
    ? types
    : [{ type: 'discord', label: 'Discord', schema: null, builtin: true }, ...types];
  const [newType, setNewType] = useState<string>('');
  const chosen = newType || addable[0]?.type || 'discord';

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      {value.length === 0 && (
        <div className="field-help">No connection yet. Add one below (Discord, or any plugin-provided type).</div>
      )}
      {value.map((d, i) => (
        <ConnectorCard
          key={d.key}
          draft={d}
          info={types.find((t) => t.type === d.type)}
          types={types}
          sameTypeCount={value.filter((x) => x.type === d.type && x.enabled !== false).length}
          status={d.id ? status?.[d.id] : undefined}
          {...(roleId ? { roleId } : {})}
          {...(inputClassName ? { inputClassName } : {})}
          onChange={(next) => onChange(value.map((x, j) => (j === i ? next : x)))}
          onRemove={() => onChange(value.filter((_, j) => j !== i))}
        />
      ))}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <select
          aria-label="new connection type"
          className={inputClassName}
          value={chosen}
          onChange={(e) => setNewType(e.target.value)}
        >
          {addable.map((t) => (
            <option key={t.type} value={t.type}>
              {t.label}
            </option>
          ))}
        </select>
        <button type="button" className="btn" onClick={() => onChange([...value, newConnectorDraft(chosen)])}>
          + ADD CONNECTION
        </button>
      </div>
    </div>
  );
}
