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
  /**
   * Name of the plugin providing the type. A type already provided by ANOTHER
   * plugin cannot be taken over (the second enable fails with a clear error);
   * the same plugin re-registering (reload) replaces its own provider.
   */
  owner?: string;
}

/** A connector type is already provided by another plugin (the enable fails, 422). */
export class ConnectorTypeConflictError extends Error {
  constructor(
    readonly type: string,
    readonly owner: string,
  ) {
    super(`connector type '${type}' is already provided by plugin '${owner}' — disable that plugin first`);
    this.name = 'ConnectorTypeConflictError';
  }
}

interface Registered {
  /** Always v2 — a v1 provider is wrapped in a `V1ProviderAdapter`. */
  provider: ChannelConnectorProviderV2;
  info: ConnectorTypeInfo;
  /** Plugin that registered it (none for host registrations). */
  owner?: string;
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
  constructor(
    readonly type: string,
    readonly inner: ChannelConnectorProvider,
  ) {}

  async subscribe(b: ConnectorBinding, sub: PluginOrchSubscription): Promise<void> {
    const current = this.bound.get(b.orchId);
    if (current && current !== b.connectorId) {
      log.warn({
        event: 'plugins.connector_v1_second_connection_refused',
        type: this.type,
        orchId: b.orchId,
        connectorId: b.connectorId,
        boundConnectorId: current,
        note: 'provider v1 mono-connexion — upgrade the plugin to contract v2',
      });
      // THROW (not a silent return): the registry then drops the binding and
      // reports `error`, so the refused connection neither counts as live
      // (no AMBIGUOUS_CONNECTOR) nor stays a phantom — and the next re-wire
      // retries it once the first connection is gone.
      throw new V1SecondConnectionError(this.type, current);
    }
    this.bound.set(b.orchId, b.connectorId);
    try {
      await this.inner.subscribeOrch(b.config, sub);
      if (!this.bound.has(b.orchId)) {
        // Detached (team destroyed / restarted) while the plugin call ran:
        // the detach's unsubscribeOrch landed BEFORE this bind — undo it.
        await Promise.resolve()
          .then(() => this.inner.unsubscribeOrch(b.orchId))
          .catch(() => undefined);
      }
    } catch (err) {
      // Review N1: a FAILED subscribe must not leave this connection "bound"
      // here — otherwise the next connection of the type stays refused
      // forever. Release the plugin's partial state too (best-effort).
      if (this.bound.get(b.orchId) === b.connectorId) {
        this.bound.delete(b.orchId);
        await Promise.resolve()
          .then(() => this.inner.unsubscribeOrch(b.orchId))
          .catch(() => undefined);
      }
      throw err;
    }
  }

  async unsubscribe(orchId: string, connectorId: string): Promise<void> {
    if (this.bound.get(orchId) !== connectorId) return;
    this.bound.delete(orchId);
    await this.inner.unsubscribeOrch(orchId);
  }

  /** Blanket detach (destroy/hide/restart): v1 semantics, cheap when unknown. */
  async detachOrch(orchId: string): Promise<void> {
    this.bound.delete(orchId);
    await this.inner.unsubscribeOrch(orchId);
  }

  async stopAll(): Promise<void> {
    this.bound.clear();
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
    return this.bound.get(orchId) === connectorId ? 'ready' : 'unbound';
  }
}

/** Raised by the v1 adapter for a second connection of the same type on one orch. */
export class V1SecondConnectionError extends Error {
  constructor(type: string, boundConnectorId: string) {
    super(`provider v1 mono-connexion: '${type}' is already bound to ${boundConnectorId} on this team`);
    this.name = 'V1SecondConnectionError';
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

/** A queued connector operation exceeded the registry's per-operation cap. */
export class ConnectorOpTimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`connector ${what} timed out after ${ms}ms`);
    this.name = 'ConnectorOpTimeoutError';
  }
}

/** Default cap of one queued connector operation (subscribe / unsubscribe). */
export const DEFAULT_CONNECTOR_OP_TIMEOUT_MS = 60_000;

export class ConnectorRegistry {
  private readonly providers = new Map<string, Registered>();
  private readonly opTimeoutMs: number;

  constructor(opts: { opTimeoutMs?: number } = {}) {
    this.opTimeoutMs =
      typeof opts.opTimeoutMs === 'number' && opts.opTimeoutMs > 0
        ? opts.opTimeoutMs
        : DEFAULT_CONNECTOR_OP_TIMEOUT_MS;
  }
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
    // Another plugin owns the type: refuse, and leave ITS provider untouched
    // (pre-fix the newcomer silently replaced it, and disabling the newcomer
    // then removed the type altogether).
    if (existing?.owner && meta.owner && existing.owner !== meta.owner) {
      log.warn({ event: 'plugins.connector_type_conflict', type, owner: existing.owner, refused: meta.owner });
      throw new ConnectorTypeConflictError(type, existing.owner);
    }
    const v2 = isConnectorProviderV2(provider);
    const wrapped: ChannelConnectorProviderV2 = v2
      ? provider
      : new V1ProviderAdapter(type, provider as ChannelConnectorProvider);
    const entry: Registered = {
      provider: wrapped,
      ...(meta.owner ? { owner: meta.owner } : {}),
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
        for (const [k, f] of [...this.failed]) if (f.type === type) this.failed.delete(k);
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
   * Per-key operation chains. Every provider call for one connection (or, for a
   * v1 provider, for one `(orch, type)` — v1 has no connection id) runs AFTER
   * the previous one on the same key, and immediately (synchronously) when the
   * key is idle. This is what makes RESTART safe (B1): `unsubscribeAll(orch)`
   * then `create()` under the same id issues unsubscribe-then-subscribe, and the
   * stale unsubscribe can never run after — and destroy — the fresh binding.
   */
  private readonly chains = new Map<string, Promise<unknown>>();
  /**
   * Generation per `orchId:connectorId`, bumped by every subscribe/unsubscribe.
   * A queued subscribe whose generation moved on by the time it runs is
   * dropped (a newer edit or an unsubscribe superseded it — I3).
   */
  private readonly gens = new Map<string, number>();
  /** Connections whose last subscribe failed (provider threw / v1 refusal). */
  private readonly failed = new Map<string, { type: string; error: string }>();

  private chainKey(orchId: string, connectorId: string, type: string): string {
    const reg = this.providers.get(type);
    return reg && reg.provider instanceof V1ProviderAdapter
      ? `${orchId}:@v1:${type}`
      : subKey(orchId, connectorId);
  }

  /** Run `fn` after the pending operations of `key` (now, if none). Never rejects. */
  private enqueue(key: string, fn: () => Promise<unknown>): Promise<void> {
    const prev = this.chains.get(key);
    const run = (): Promise<unknown> => {
      try {
        return Promise.resolve(fn()).catch(() => undefined);
      } catch {
        return Promise.resolve();
      }
    };
    const next = prev ? prev.then(run, run) : run();
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(key, settled);
    void settled.then(() => {
      if (this.chains.get(key) === settled) this.chains.delete(key);
    });
    return settled;
  }

  /**
   * Generations come from ONE monotonic counter (not per-key `+1`), so an
   * entry can be purged once its connection is gone without a later
   * subscribe ever reusing a value a stale queued op still holds.
   */
  private genCounter = 0;

  private bumpGen(key: string): number {
    const g = ++this.genCounter;
    this.gens.set(key, g);
    return g;
  }

  /** Forget `key`'s generation if it is still `gen` (connection gone — no leak). */
  private purgeGen(key: string, gen: number): void {
    if (this.gens.get(key) === gen) this.gens.delete(key);
  }

  /**
   * Bound one provider operation (review N3): a subscribe/unsubscribe that
   * never settles must not block its key's chain forever. On expiry the
   * operation is treated as FAILED and the chain moves on.
   */
  private withOpTimeout<T>(p: Promise<T>, what: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const t = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new ConnectorOpTimeoutError(what, this.opTimeoutMs)),
        this.opTimeoutMs,
      );
      timer.unref?.();
    });
    return Promise.race([p, t]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /**
   * Bind one connection of one orchestrator. Records the binding at call time
   * (so an unsubscribe racing a slow subscribe still detaches it), runs the
   * provider call in the key's chain, and never throws. When the provider
   * fails (throws — e.g. a refused second v1 connection) the binding is
   * DROPPED and the connection reports `error`; a later re-wire retries it.
   *
   * `opts.isCurrent` is re-checked right before the provider call: the caller
   * (Spawner) verifies the team still exists and runs, and that this is still
   * the connection's current config — a superseded subscribe is skipped.
   */
  subscribe(
    binding: ConnectorBinding,
    sub: PluginOrchSubscription,
    opts: { isCurrent?: () => boolean } = {},
  ): Promise<void> {
    const reg = this.providers.get(binding.type);
    if (!reg) return Promise.resolve();
    const key = subKey(binding.orchId, binding.connectorId);
    let m = this.bindings.get(binding.orchId);
    if (!m) {
      m = new Map();
      this.bindings.set(binding.orchId, m);
    }
    m.set(binding.connectorId, binding.type);
    this.failed.delete(key);
    const gen = this.bumpGen(key);
    // A newer subscribe of the connection owns the provider state from now on:
    // an older timed-out subscribe finishing late must not tear it down.
    this.lateSubscribes.delete(key);
    this.latestSubscribe.set(key, { binding, sub, opts });
    return this.enqueue(this.chainKey(binding.orchId, binding.connectorId, binding.type), async () => {
      const stale = (this.gens.get(key) ?? 0) !== gen || this.providers.get(binding.type) !== reg;
      let current = true;
      try {
        current = opts.isCurrent ? opts.isCurrent() : true;
      } catch {
        current = false;
      }
      if (stale || !current) {
        // Superseded (newer edit / unsubscribe / provider swapped) or the team
        // is gone: never bind. Drop the bookkeeping only if nothing newer owns it.
        if ((this.gens.get(key) ?? 0) === gen) this.dropBinding(binding.orchId, binding.connectorId);
        log.debug({ event: 'plugins.connector_subscribe_skipped', type: binding.type, orchId: binding.orchId, connectorId: binding.connectorId });
        return;
      }
      const original = Promise.resolve().then(() => reg.provider.subscribe(binding, sub));
      try {
        await this.withOpTimeout(original, 'subscribe');
      } catch (err) {
        if ((this.gens.get(key) ?? 0) === gen) {
          this.dropBinding(binding.orchId, binding.connectorId);
          this.failed.set(key, { type: binding.type, error: err instanceof Error ? err.message : String(err) });
        }
        if (err instanceof ConnectorOpTimeoutError) {
          // Reviews N5/N6: the provider call is still running. Release what it
          // binds AFTER it really ends (chained on the original promise) —
          // an unsubscribe sent now would land before the late bind.
          this.lateSubscribes.set(key, gen);
          void original.then(
            () => this.releaseLateSubscribe(reg, binding, key, gen, true),
            () => this.releaseLateSubscribe(reg, binding, key, gen, false),
          );
        } else if (!(reg.provider instanceof V1ProviderAdapter)) {
          // Review N1: a v2 provider may hold partial state from the failed
          // subscribe — ask it to release it (best-effort, bounded). The v1
          // adapter already cleaned up its side before rethrowing.
          await this.withOpTimeout(
            Promise.resolve().then(() => reg.provider.unsubscribe(binding.orchId, binding.connectorId)),
            'cleanup unsubscribe',
          ).catch(() => undefined);
        }
        log.warn({
          event: 'plugins.connector_subscribe_failed',
          type: binding.type,
          orchId: binding.orchId,
          connectorId: binding.connectorId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }

  /** Timed-out subscribes still running: key → generation of that subscribe. */
  private readonly lateSubscribes = new Map<string, number>();

  /** Last subscribe request of each connection (to re-apply it after a late, superseded bind). */
  private readonly latestSubscribe = new Map<
    string,
    { binding: ConnectorBinding; sub: PluginOrchSubscription; opts: { isCurrent?: () => boolean } }
  >();

  /**
   * A subscribe that timed out has finally settled. Unless a newer subscribe
   * of the connection took over meanwhile, ask the provider to drop whatever
   * it bound (queued on the connection's chain, bounded) — no phantom
   * subscription on the plugin side nor in the v1 adapter.
   */
  private releaseLateSubscribe(
    reg: Registered,
    binding: ConnectorBinding,
    key: string,
    gen: number,
    resolved: boolean,
  ): void {
    if (this.lateSubscribes.get(key) !== gen) {
      // Fourth review R2: a NEWER subscribe of the connection ran meanwhile,
      // and this old one may have landed after it in the provider (overwriting
      // it). Last generation must win: once the chain is free, drop whatever
      // the provider holds for the connection, then re-apply the CURRENT
      // subscribe if the connection is (still) bound.
      log.warn({
        event: 'plugins.connector_late_subscribe_superseded',
        type: binding.type,
        orchId: binding.orchId,
        connectorId: binding.connectorId,
        note: 'late bind after a newer subscribe — re-applying the current one',
      });
      void this.enqueue(this.chainKey(binding.orchId, binding.connectorId, binding.type), async () => {
        if (this.lateSubscribes.has(key)) return; // a newer timed-out subscribe settles it itself
        await this.withOpTimeout(
          Promise.resolve().then(() => reg.provider.unsubscribe(binding.orchId, binding.connectorId)),
          'late cleanup unsubscribe',
        ).catch(() => undefined);
        const latest = this.latestSubscribe.get(key);
        if (latest && this.isBound(binding.orchId, binding.connectorId)) {
          void this.subscribe(latest.binding, latest.sub, latest.opts);
        }
      });
      return;
    }
    this.lateSubscribes.delete(key);
    log.info({
      event: 'plugins.connector_late_subscribe_released',
      type: binding.type,
      orchId: binding.orchId,
      connectorId: binding.connectorId,
      resolved,
    });
    // A v1 subscribe that rejected late was already cleaned by the adapter.
    if (!resolved && reg.provider instanceof V1ProviderAdapter) return;
    void this.enqueue(this.chainKey(binding.orchId, binding.connectorId, binding.type), () =>
      this.withOpTimeout(
        Promise.resolve().then(() => reg.provider.unsubscribe(binding.orchId, binding.connectorId)),
        'late cleanup unsubscribe',
      ).catch(() => undefined),
    );
  }

  private dropBinding(orchId: string, connectorId: string): void {
    const m = this.bindings.get(orchId);
    m?.delete(connectorId);
    if (m && m.size === 0) this.bindings.delete(orchId);
  }

  /** Detach ONE connection (differential re-wire). Best-effort, never throws. */
  unsubscribe(orchId: string, connectorId: string): Promise<void> {
    const key = subKey(orchId, connectorId);
    const type = this.bindings.get(orchId)?.get(connectorId);
    this.dropBinding(orchId, connectorId);
    this.failed.delete(key);
    this.latestSubscribe.delete(key);
    const gen = this.bumpGen(key);
    if (!type) {
      this.purgeGen(key, gen);
      return Promise.resolve();
    }
    const reg = this.providers.get(type);
    if (!reg) {
      this.purgeGen(key, gen);
      return Promise.resolve();
    }
    return this.enqueue(this.chainKey(orchId, connectorId, type), async () => {
      try {
        await this.withOpTimeout(Promise.resolve(reg.provider.unsubscribe(orchId, connectorId)), 'unsubscribe');
      } catch (err) {
        log.warn({
          event: 'plugins.connector_unsubscribe_failed',
          type,
          orchId,
          connectorId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.purgeGen(key, gen);
      }
    });
  }

  /** Last subscribe failure of a connection, or null. */
  failure(orchId: string, connectorId: string): string | null {
    const own = this.failed.get(subKey(orchId, connectorId))?.error;
    if (own) return own;
    // A provider may keep a bound connection in `error` with its own reason
    // (built-in Discord: Gateway start failed, e.g. an invalid bot token).
    const type = this.bindings.get(orchId)?.get(connectorId);
    const provider = type ? this.providers.get(type)?.provider : undefined;
    const fn = (provider as { failure?: (o: string, c: string) => string | null } | undefined)?.failure;
    if (typeof fn !== 'function') return null;
    try {
      const why: unknown = fn.call(provider, orchId, connectorId);
      return typeof why === 'string' && why.length > 0 ? why : null;
    } catch {
      return null;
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
    if (reg && this.failed.has(subKey(orchId, connectorId))) return 'error';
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
   * always got. The provider calls are issued NOW (synchronously when the key
   * is idle — B1), each in its key's chain, so a subscribe issued right after
   * (restart under the same id) always runs after them. Best-effort.
   */
  unsubscribeAll(orchId: string): Promise<void> {
    const bound = this.boundConnectors(orchId);
    this.bindings.delete(orchId);
    const calls: Array<Promise<unknown>> = [];
    const bumped = new Map<string, number>();
    for (const k of [...this.gens.keys()]) if (k.startsWith(`${orchId}:`)) bumped.set(k, this.bumpGen(k));
    for (const k of [...this.latestSubscribe.keys()]) if (k.startsWith(`${orchId}:`)) this.latestSubscribe.delete(k);
    for (const k of [...this.failed.keys()]) if (k.startsWith(`${orchId}:`)) this.failed.delete(k);
    for (const { connectorId, type } of bound) {
      const reg = this.providers.get(type);
      if (!reg || reg.provider instanceof V1ProviderAdapter) continue;
      calls.push(
        this.enqueue(subKey(orchId, connectorId), () =>
          this.withOpTimeout(Promise.resolve(reg.provider.unsubscribe(orchId, connectorId)), 'unsubscribe'),
        ),
      );
    }
    for (const [type, reg] of this.providers) {
      if (reg.provider instanceof V1ProviderAdapter) {
        const adapter = reg.provider;
        calls.push(
          this.enqueue(`${orchId}:@v1:${type}`, () =>
            this.withOpTimeout(Promise.resolve(adapter.detachOrch(orchId)), 'detach'),
          ),
        );
      }
    }
    // Team gone: forget its generations once its operations ran (no leak).
    return Promise.allSettled(calls).then(() => {
      for (const [k, g] of bumped) this.purgeGen(k, g);
    });
  }
}

/**
 * Built-in `discord` connector — contract v2, lives with the Discord module
 * (`modules/discord/connector.ts`). Re-exported here for the boot wiring.
 */
export { DiscordConnectorProvider } from '../discord/connector.js';

/**
 * Schema for the built-in `discord` connector (drives the UI form + role config
 * validation + password masking). `botToken` is a password field — masked on
 * read, preserved on write when the operator leaves the sentinel untouched.
 * `webhookUrl` is a password too since the connectors v2 review (F7): the URL
 * alone lets anyone post in the channel.
 */
export const DISCORD_CONNECTOR_SCHEMA: PluginConfigSchema = {
  type: 'object',
  properties: {
    webhookUrl: {
      type: 'string',
      // A Discord webhook URL is a credential (anyone holding it can post in
      // the channel): masked on read, preserved on write (review F7).
      format: 'password',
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
