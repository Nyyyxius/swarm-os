/**
 * ConnectorRegistry — channel connectors exposed to roles (plan §J4).
 *
 * A *connector* binds an orchestrator's lead to an external channel (Discord,
 * Slack, …): inbound platform messages land in the lead's inbox, and the lead
 * writes back through whatever outbound path the connector provides. J1–J3
 * shipped one hard-wired connector type (`discord`); J4 turns that into a
 * pluggable surface.
 *
 * Like the MCP-tool and HTTP registries, this is a mutable `Map<type,
 * provider>` consulted at wire time by `Spawner.wireConnectors`. Enable/disable
 * of a plugin that provides a connector type is a Map mutation:
 *   - `register(type, provider, meta)` adds the provider AND retro-wires every
 *     already-live orchestrator whose role carries that type (red-team I1).
 *   - the returned `Disposable` removes it AND calls `provider.stopAll()` so a
 *     disabled plugin leaves no dangling subscriptions.
 *
 * The built-in `discord` provider (below) wraps the existing `DiscordBotPool`
 * unchanged — the pool/bot internals and their unit tests are untouched.
 */

import type { Mailbox } from '../orchestrator/mailbox.js';
import type { DiscordBotPool } from '../discord/pool.js';
import type { PluginConfigSchema } from './config-schema.js';
import {
  isConnectorProviderV2,
  type AnyChannelConnectorProvider,
  type ChannelConnectorProvider,
  type ChannelConnectorProviderV2,
  type ConnectorBinding,
  type ConnectorCapabilities,
  type ConnectorSendInput,
  type ConnectorSendResult,
  type ConnectorStatus,
  type ApprovalPrompt,
  type Disposable,
  type PluginOrchSubscription,
} from './api-types.js';
import { withModule } from '../../logger.js';

const log = withModule('plugins.connectors');

/** Conservative default when a provider does not say how long a message may be. */
export const DEFAULT_MAX_MESSAGE_LENGTH = 2000;

/** Metadata surfaced to the UI (`GET /connector-types`) for one registered type. */
export interface ConnectorTypeInfo {
  type: string;
  label: string;
  /** Form/validation schema (parsed subset JSON Schema); null when undeclared. */
  schema: PluginConfigSchema | null;
  /** True for the host-provided `discord` connector; false for plugin-provided. */
  builtin: boolean;
  /** 1 = legacy `subscribeOrch` contract (one connection per orch), 2 = v2. */
  apiVersion: 1 | 2;
  capabilities: ConnectorCapabilities;
  /** The type implements `validate` (« Tester » button). */
  canValidate: boolean;
}

interface RegisterMeta {
  label: string;
  schema: PluginConfigSchema | null;
  builtin?: boolean;
}

interface Registered {
  /** Always v2 — a v1 provider is wrapped in a `V1ProviderAdapter`. */
  provider: ChannelConnectorProviderV2;
  info: ConnectorTypeInfo;
}

/** `orchId:connectorId` — THE subscription key everywhere (§4.3). */
export function subKey(orchId: string, connectorId: string): string {
  return `${orchId}:${connectorId}`;
}

/**
 * Wraps a v1 provider (`subscribeOrch(config, sub)`) into the v2 contract
 * (decision 8). v1 has no notion of a connection id, so ONE connection per type
 * and per orchestrator: a second connection of the same v1 type on the same
 * orchestrator is refused (logged, status `error: provider v1 mono-connexion`)
 * instead of silently displacing the first one — which is what happened pre-v2.
 * `send`/`postApproval` map onto the optional `sendToOrchChannel` seam.
 */
export class V1ProviderAdapter implements ChannelConnectorProviderV2 {
  readonly apiVersion = 2 as const;
  /** Marks the adapter: fan-out notifications skip v1 connections (they never had them). */
  readonly legacyV1 = true;
  readonly capabilities: ConnectorCapabilities = { maxMessageLength: DEFAULT_MAX_MESSAGE_LENGTH };
  /** orchId → the ONE connectorId bound through this v1 provider. */
  private readonly bound = new Map<string, string>();
  /** subKeys refused because the orch already holds a connection of this type. */
  private readonly refused = new Set<string>();

  constructor(
    readonly type: string,
    readonly inner: ChannelConnectorProvider,
  ) {}

  async subscribe(b: ConnectorBinding, sub: PluginOrchSubscription): Promise<void> {
    const current = this.bound.get(b.orchId);
    if (current && current !== b.connectorId) {
      this.refused.add(subKey(b.orchId, b.connectorId));
      log.warn({
        event: 'plugins.connector_v1_second_connection_refused',
        type: this.type,
        orchId: b.orchId,
        connectorId: b.connectorId,
        boundConnectorId: current,
        note: 'provider v1 mono-connexion — upgrade the plugin to contract v2',
      });
      return;
    }
    this.bound.set(b.orchId, b.connectorId);
    this.refused.delete(subKey(b.orchId, b.connectorId));
    await this.inner.subscribeOrch(b.config, sub);
  }

  async unsubscribe(orchId: string, connectorId: string): Promise<void> {
    this.refused.delete(subKey(orchId, connectorId));
    if (this.bound.get(orchId) !== connectorId) return;
    this.bound.delete(orchId);
    await this.inner.unsubscribeOrch(orchId);
  }

  /** Blanket detach (destroy/hide/restart): v1 semantics, cheap when unknown. */
  async detachOrch(orchId: string): Promise<void> {
    this.bound.delete(orchId);
    for (const k of [...this.refused]) if (k.startsWith(`${orchId}:`)) this.refused.delete(k);
    await this.inner.unsubscribeOrch(orchId);
  }

  async stopAll(): Promise<void> {
    this.bound.clear();
    this.refused.clear();
    await this.inner.stopAll();
  }

  async send(orchId: string, connectorId: string, m: ConnectorSendInput): Promise<ConnectorSendResult | null> {
    if (!this.inner.sendToOrchChannel || this.bound.get(orchId) !== connectorId) return null;
    const res = await this.inner.sendToOrchChannel(orchId, m.text);
    return res?.messageId ? { messageId: res.messageId } : null;
  }

  async postApproval(
    orchId: string,
    connectorId: string,
    p: ApprovalPrompt,
  ): Promise<{ messageId: string } | null> {
    // v1 plugins (e.g. `discord-agent`) render the card themselves from text.
    return this.send(orchId, connectorId, { text: p.text });
  }

  status(orchId: string, connectorId: string): ConnectorStatus {
    if (this.refused.has(subKey(orchId, connectorId))) return 'error';
    return this.bound.get(orchId) === connectorId ? 'ready' : 'unbound';
  }
}

/** Normalise a provider's declared capabilities (a plugin may send junk). */
function normalizeCapabilities(raw: unknown): ConnectorCapabilities {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: ConnectorCapabilities = {
    maxMessageLength:
      typeof c.maxMessageLength === 'number' && Number.isFinite(c.maxMessageLength) && c.maxMessageLength >= 100
        ? Math.floor(c.maxMessageLength)
        : DEFAULT_MAX_MESSAGE_LENGTH,
  };
  for (const k of [
    'threads',
    'reactions',
    'buttons',
    'reactionDecisions',
    'attachmentsIn',
    'attachmentsOut',
    'edit',
  ] as const) {
    if (c[k] === true) out[k] = true;
  }
  return out;
}

export class ConnectorRegistry {
  private readonly providers = new Map<string, Registered>();
  /** orchId → (connectorId → type): what is currently bound, per connection. */
  private readonly bindings = new Map<string, Map<string, string>>();
  /**
   * Set once by the Spawner. When a provider is registered late (a plugin
   * enabled while teams are already running), this callback wires the existing
   * orchestrators of matching roles (red-team I1). Kept as a single hook rather
   * than an event emitter — there is exactly one consumer (the Spawner).
   */
  private retroactiveWirer?: (type: string) => void;

  setRetroactiveWirer(cb: (type: string) => void): void {
    this.retroactiveWirer = cb;
  }

  /**
   * Register `provider` under `type`. Accepts contract v2 or v1 (wrapped).
   * Returns a `Disposable` that removes it and tears down its subscriptions
   * (`stopAll`). A built-in type cannot be shadowed by a plugin (the override
   * throws so the plugin's enable fails cleanly).
   */
  register(
    type: string,
    provider: AnyChannelConnectorProvider,
    meta: RegisterMeta,
  ): Disposable {
    const existing = this.providers.get(type);
    if (existing?.info.builtin) {
      throw new Error(`connector type '${type}' is reserved by a built-in provider`);
    }
    const v2 = isConnectorProviderV2(provider);
    const wrapped: ChannelConnectorProviderV2 = v2
      ? provider
      : new V1ProviderAdapter(type, provider as ChannelConnectorProvider);
    const entry: Registered = {
      provider: wrapped,
      info: {
        type,
        label: meta.label,
        schema: meta.schema,
        builtin: meta.builtin ?? false,
        apiVersion: v2 ? 2 : 1,
        capabilities: normalizeCapabilities(wrapped.capabilities),
        canValidate: typeof wrapped.validate === 'function',
      },
    };
    // A re-register replaces the provider: its bindings are gone with it.
    if (existing) this.dropBindingsOfType(type);
    this.providers.set(type, entry);
    log.info({
      event: 'plugins.connector_registered',
      type,
      builtin: entry.info.builtin,
      apiVersion: entry.info.apiVersion,
    });
    // Retro-wire live orchestrators bound to a role carrying this type. Guarded
    // so a wiring throw can never escape the register() call (24/7 safety).
    try {
      this.retroactiveWirer?.(type);
    } catch (err) {
      log.warn({
        event: 'plugins.connector_retro_wire_failed',
        type,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return {
      dispose: () => {
        // Only remove if still OUR entry (a re-register may have swapped it).
        const cur = this.providers.get(type);
        if (cur !== entry) return;
        this.providers.delete(type);
        this.dropBindingsOfType(type);
        log.info({ event: 'plugins.connector_unregistered', type });
        void Promise.resolve()
          .then(() => wrapped.stopAll())
          .catch((err: unknown) => {
            log.warn({
              event: 'plugins.connector_stop_all_failed',
              type,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      },
    };
  }

  private dropBindingsOfType(type: string): void {
    for (const [orchId, m] of this.bindings) {
      for (const [cid, t] of m) if (t === type) m.delete(cid);
      if (m.size === 0) this.bindings.delete(orchId);
    }
  }

  /** The (v2, possibly wrapped) provider of `type`, or null. */
  get(type: string): ChannelConnectorProviderV2 | null {
    return this.providers.get(type)?.provider ?? null;
  }

  has(type: string): boolean {
    return this.providers.has(type);
  }

  /** Schema declared for `type` (drives the UI form + role config validation). */
  schemaFor(type: string): PluginConfigSchema | null {
    return this.providers.get(type)?.info.schema ?? null;
  }

  /** Registration info of one type, or null. */
  info(type: string): ConnectorTypeInfo | null {
    return this.providers.get(type)?.info ?? null;
  }

  /** Every registered type — the payload of `GET /connector-types`. */
  types(): ConnectorTypeInfo[] {
    return [...this.providers.values()].map((r) => r.info);
  }

  /**
   * Bind one connection of one orchestrator. Records the binding BEFORE the
   * provider call (so an unsubscribe racing a slow subscribe still detaches
   * it) and never throws: a provider failure is logged and the binding dropped.
   */
  async subscribe(binding: ConnectorBinding, sub: PluginOrchSubscription): Promise<void> {
    const reg = this.providers.get(binding.type);
    if (!reg) return;
    let m = this.bindings.get(binding.orchId);
    if (!m) {
      m = new Map();
      this.bindings.set(binding.orchId, m);
    }
    m.set(binding.connectorId, binding.type);
    try {
      await reg.provider.subscribe(binding, sub);
    } catch (err) {
      log.warn({
        event: 'plugins.connector_subscribe_failed',
        type: binding.type,
        orchId: binding.orchId,
        connectorId: binding.connectorId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Detach ONE connection (differential re-wire). Best-effort, never throws. */
  async unsubscribe(orchId: string, connectorId: string): Promise<void> {
    const m = this.bindings.get(orchId);
    const type = m?.get(connectorId);
    m?.delete(connectorId);
    if (m && m.size === 0) this.bindings.delete(orchId);
    if (!type) return;
    const reg = this.providers.get(type);
    if (!reg) return;
    try {
      await reg.provider.unsubscribe(orchId, connectorId);
    } catch (err) {
      log.warn({
        event: 'plugins.connector_unsubscribe_failed',
        type,
        orchId,
        connectorId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Is `(orchId, connectorId)` currently bound? */
  isBound(orchId: string, connectorId: string): boolean {
    return this.bindings.get(orchId)?.has(connectorId) ?? false;
  }

  /** The connections currently bound for `orchId`. */
  boundConnectors(orchId: string): Array<{ connectorId: string; type: string }> {
    const m = this.bindings.get(orchId);
    return m ? [...m].map(([connectorId, type]) => ({ connectorId, type })) : [];
  }

  /** Live status of one connection (`unbound` when not bound or unknown type). */
  status(orchId: string, connectorId: string, type: string): ConnectorStatus {
    const reg = this.providers.get(type);
    if (!reg || !this.isBound(orchId, connectorId)) return 'unbound';
    try {
      return reg.provider.status?.(orchId, connectorId) ?? 'ready';
    } catch {
      return 'error';
    }
  }

  /**
   * Detach `orchId` from EVERY connection (destroy / hide / restart). v1
   * providers additionally get the blanket `unsubscribeOrch(orchId)` they
   * always got (cheap, and covers a subscribe still in flight). Best-effort.
   */
  async unsubscribeAll(orchId: string): Promise<void> {
    const bound = this.boundConnectors(orchId);
    this.bindings.delete(orchId);
    const calls: Array<Promise<unknown>> = [];
    for (const { connectorId, type } of bound) {
      const reg = this.providers.get(type);
      if (!reg || reg.provider instanceof V1ProviderAdapter) continue;
      calls.push(Promise.resolve().then(() => reg.provider.unsubscribe(orchId, connectorId)));
    }
    for (const reg of this.providers.values()) {
      if (reg.provider instanceof V1ProviderAdapter) {
        calls.push(Promise.resolve().then(() => (reg.provider as V1ProviderAdapter).detachOrch(orchId)));
      }
    }
    await Promise.allSettled(calls);
  }
}

/**
 * Built-in `discord` connector — adapts the generic `ChannelConnectorProvider`
 * surface onto the existing `DiscordBotPool` WITHOUT touching the pool/bot
 * internals. The pool's `OrchSubscription` needs a `Mailbox`; we hand it a shim
 * whose `push` delegates to the generic `sub.pushToLeadInbox` (which itself does
 * `mailbox.push` + `emitMailboxMessage` + idle wake). Because `pushToLeadInbox`
 * already wakes the lead, the pool-side `notifyLead` is a no-op — so the lead is
 * signalled exactly once, matching the pre-J4 single-wake behaviour.
 */
export class DiscordConnectorProvider implements ChannelConnectorProvider {
  constructor(private readonly pool: DiscordBotPool) {}

  async subscribeOrch(
    config: Record<string, unknown>,
    sub: PluginOrchSubscription,
  ): Promise<void> {
    const channelId = typeof config.channelId === 'string' ? config.channelId : undefined;
    const botToken = typeof config.botToken === 'string' ? config.botToken : undefined;
    // Parity with the pre-J4 `wireDiscordBot`: a discord connector with only a
    // webhook (no bot token / channel) opens no Gateway connection.
    if (!channelId || !botToken) return;

    const shimMailbox = {
      push: (
        _leadId: string,
        msg: {
          from: string;
          content: string;
          sourceKind?: string;
          sourceMessageId?: string;
          threadId?: string;
          threadName?: string;
        },
      ): { dropped: boolean; queueSize: number } => {
        sub.pushToLeadInbox(msg.content, {
          from: msg.from,
          sourceKind: msg.sourceKind,
          sourceMessageId: msg.sourceMessageId,
          threadId: msg.threadId,
          threadName: msg.threadName,
        });
        return { dropped: false, queueSize: 0 };
      },
    } as unknown as Mailbox;

    await this.pool.subscribeOrch(botToken, {
      orchestratorId: sub.orchestratorId,
      channelId,
      getLeadSessionId: sub.getLeadSessionId,
      mailbox: shimMailbox,
      // Wake already handled inside `pushToLeadInbox` — avoid a double signal.
      notifyLead: () => {},
      // P4: forward the approval-reply router so a native reply on this channel
      // can be turned into a decision before it reaches the inbox.
      ...(sub.tryConsumeApprovalReply
        ? { tryConsumeApprovalReply: sub.tryConsumeApprovalReply }
        : {}),
      // P5: forward the approval-REACTION router the same way — this sub is
      // rebuilt field-by-field, so a method not listed here is silently dropped.
      ...(sub.tryConsumeApprovalReaction
        ? { tryConsumeApprovalReaction: sub.tryConsumeApprovalReaction }
        : {}),
    });
  }

  async unsubscribeOrch(orchId: string): Promise<void> {
    await this.pool.unsubscribeOrch(orchId);
  }

  async stopAll(): Promise<void> {
    await this.pool.stopAll();
  }
}

/**
 * Schema for the built-in `discord` connector (drives the UI form + role config
 * validation + password masking). `botToken` is a password field — masked on
 * read, preserved on write when the operator leaves the sentinel untouched.
 * `webhookUrl` is intentionally NOT a password: the read-only role view shows it
 * so operators can confirm which webhook is wired.
 */
export const DISCORD_CONNECTOR_SCHEMA: PluginConfigSchema = {
  type: 'object',
  properties: {
    webhookUrl: {
      type: 'string',
      title: 'Webhook URL',
      description: 'Outbound system notifications (session waiting, orch ended, exit anomaly).',
    },
    channelId: {
      type: 'string',
      title: 'Channel ID',
      description: 'Discord channel snowflake the lead converses in (requires a bot token).',
    },
    botToken: {
      type: 'string',
      format: 'password',
      title: 'Bot Token',
      description: 'Per-role Discord bot OAuth token for the inbound/outbound bridge.',
    },
  },
};
