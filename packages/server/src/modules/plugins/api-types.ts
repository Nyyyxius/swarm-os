/**
 * Plugin system — public contract shared between the host and plugin authors.
 *
 * This module declares the FULL surface (`SwarmPluginApi` and every satellite
 * type) so plugin authors compile against a stable shape from J1 onward. The
 * host only *materialises* a reduced subset in J1 (`log`, `config.get`,
 * `storage.kv`, `events.on/emit`, `schedule.interval` — see `api.ts`); the
 * remaining groups (`teams`, `roles`, `messaging`, `mcp`, `http`, `notify`,
 * `connectors`, `settings`) are declared here but throw a clear
 * `PluginCapabilityError` until a later milestone wires them (J2–J4).
 *
 * ⚠️ Crash-isolation is structural: EVERY callback a plugin registers is
 * wrapped by the host's `guard()` before it can run, and every façade carries
 * an epoch token so a tick still in flight after `disable()` raises a benign
 * `PluginDisabledError` instead of a silent no-op (see `host.ts`).
 */

import { z } from 'zod';
import type { Logger } from 'pino';
import type { Router } from 'express';
import type { ApprovalReplyResolver } from '../approvals/reply.js';
import type { ApprovalReactionResolver } from '../approvals/reaction.js';
import type { SwarmEvent, SwarmEventKind } from '../../events.js';
import type { Role, RoleInit, RolePatch } from '../roles/index.js';
import type { CronInit, CronPatch, CronRecord } from '../crons/store.js';
import type {
  SendOutcome,
  BroadcastOutcome,
  CrossSendOutcome,
  CrossBroadcastOutcome,
} from '../orchestrator/messaging.js';
import type { Message } from '../orchestrator/mailbox.js';
import type {
  HostExecInput,
  HostExecResult,
  HostJobRef,
  HostJobStatus,
  HostJobSpawnInput,
} from '../orchestrator/ssh-exec.js';
import type { NotificationInput, NotificationLevel } from '../notify/index.js';
import type { InstanceSettings } from '../settings/index.js';
import type { UiPanel } from './manifest.js';

export type {
  HostExecInput,
  HostExecResult,
  HostJobRef,
  HostJobStatus,
  HostJobSpawnInput,
} from '../orchestrator/ssh-exec.js';
export type { UiPanel } from './manifest.js';

/**
 * Capabilities a manifest may DECLARE. The operator then GRANTS a subset in
 * the UI; `buildPluginApi` materialises only `manifest ∩ granted`. Declaring a
 * capability does not grant access — it only makes the checkbox appear.
 */
export const PLUGIN_CAPABILITIES = [
  'events',
  'events-emit',
  'messaging',
  'teams',
  'roles',
  'mcp-tools',
  'http-routes',
  'http-public',
  'agent-assets',
  'db-kv',
  'db-tables',
  'notify',
  'schedule',
  'connectors',
  'settings-read',
  'host-exec',
  'crons',
] as const;

export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

// ---------------------------------------------------------------------------
// Disposables
// ---------------------------------------------------------------------------

export interface Disposable {
  dispose(): void;
}

/**
 * Tracks the resources a plugin acquires during `activate()` and tears them
 * down in REVERSE order at `disable()`. Every `on`/`register`/`schedule`
 * method auto-adds its handle here, so a plugin that never implements
 * `deactivate()` is still fully torn down. Each `dispose()` runs in its own
 * try/catch so one throwing disposable can't strand the rest.
 */
export class DisposableStore {
  private readonly items: Disposable[] = [];
  private disposed = false;

  constructor(private readonly onError?: (err: unknown) => void) {}

  add<T extends Disposable>(d: T): T {
    if (this.disposed) {
      // Late add after teardown — dispose immediately so it can't leak.
      try {
        d.dispose();
      } catch {
        /* swallowed — store is already torn down */
      }
      return d;
    }
    this.items.push(d);
    return d;
  }

  disposeAll(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Reverse order: last-acquired resource released first.
    for (let i = this.items.length - 1; i >= 0; i--) {
      const d = this.items[i];
      if (!d) continue;
      try {
        d.dispose();
      } catch (err) {
        this.onError?.(err);
      }
    }
    this.items.length = 0;
  }
}

/**
 * Raised by any façade method reached through a STALE epoch — i.e. an
 * asynchronous tick that was still in flight when the plugin got disabled.
 * `guard()` swallows it WITHOUT charging the crash counter. Never surfaced as
 * a silent no-op: value-returning methods (`kv.get`, `teams.list`, …) would
 * otherwise return `undefined` and crash the plugin's own code.
 */
export class PluginDisabledError extends Error {
  constructor(pluginName: string) {
    super(`plugin '${pluginName}' is disabled (stale epoch)`);
    this.name = 'PluginDisabledError';
  }
}

/**
 * Raised when a plugin reaches a façade whose capability the operator did not
 * grant (or that this milestone does not materialise yet). This IS a real
 * error surfaced to the plugin — not swallowed by `guard()` unless the plugin
 * itself lets it propagate out of a guarded callback.
 */
export class PluginCapabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginCapabilityError';
  }
}

/**
 * Raised by `storage.defineTable` / `storage.prepare` when a plugin's SQL
 * violates the private-table contract: a statement that is not mono-statement,
 * a DDL/DML referencing a table OUTSIDE the plugin's `plugin_<name'>_` prefix,
 * a `defineTable` that would create a non-prefixed object, or a forbidden verb
 * (PRAGMA/ATTACH/DETACH/VACUUM/transaction control). This is a real error
 * surfaced to the plugin — the guardrail keeps a plugin's SQL strictly inside
 * its own tables and off the core schema (`roles`, `plugins`, …).
 */
export class PluginStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginStorageError';
  }
}

// ---------------------------------------------------------------------------
// Runtime status / view
// ---------------------------------------------------------------------------

export type PluginRuntimeStatus =
  | 'disabled'
  | 'enabled'
  | 'error'
  | 'crashed'
  | 'quarantined'
  /** Dependencies being installed in the background (dir / scan plugin). */
  | 'installing';

/** Returned by every REST endpoint and `PluginHost.list()`. */
export interface PluginView {
  name: string;
  version: string;
  displayName?: string;
  status: PluginRuntimeStatus;
  enabled: boolean;
  sourceKind: string;
  /**
   * Git HEAD the plugin was installed from. Null for npm/dir/upload sources and
   * for anything installed before origin tracking existed — those can only ever
   * report an "unknown" update status.
   */
  sourceCommit: string | null;
  /**
   * Update detection. Declared here, but NOT populated by this module: the
   * plugin host knows nothing about remotes. `routes/plugins.ts` (`withUpdate`)
   * fills both in from the `UpdateService` sweep as the view goes out.
   *
   * Absent whenever detection is not wired, or the sweep has never seen this
   * plugin — treat an absent value as "not checked", never as "up to date".
   * `latestVersion` stays null for a git plugin: the newest thing at its source
   * is a sha, and there is nowhere honest to put one here.
   */
  latestVersion?: string | null;
  updateStatus?: 'up_to_date' | 'available' | 'unknown' | 'error';
  apiVersion: number;
  /** Requested by the manifest. */
  capabilities: PluginCapability[];
  /** Granted by the operator (⊆ capabilities). Null before first enable. */
  grantedCapabilities: string[] | null;
  failCount: number;
  quarantinedUntil: string | null;
  lastError: string | null;
  installedAt: string;
  updatedAt: string;
  /**
   * UI panels the plugin declares (feature B.3). Surfaced ONLY when the plugin
   * is enabled — a disabled plugin's HTTP routes are torn down, so exposing a
   * panel would dead-link. Empty `[]` otherwise.
   */
  uiPanels: UiPanel[];
}

// ---------------------------------------------------------------------------
// Tool / connector projections (materialised in later milestones)
// ---------------------------------------------------------------------------

export interface PluginToolDef {
  name: string;
  title: string;
  description: string;
  /** When true the host applies the existing `requireLead` guard. */
  leadOnly?: boolean;
  inputSchema: z.ZodRawShape;
  outputSchema?: z.ZodRawShape;
  handler(
    args: Record<string, unknown>,
    ctx: PluginToolContext,
  ): Promise<object> | object;
}

/**
 * PROJECTION of the real MCP `ToolContext` — a plugin never receives the
 * live Orchestrator/Session/Spawner handles or the `session_secret`.
 */
export interface PluginToolContext {
  orchestratorId: string;
  orchestratorName: string;
  sessionId: string;
  sessionName: string;
  role: string;
  isLead: boolean;
}

// ---------------------------------------------------------------------------
// Channel connectors — contract v2 (docs/internal/analyses/connecteurs/
// 00-architecture.md §4.3). ONE contract for the built-in Discord and every
// plugin: a role carries N connections, each identified by a stable
// `connectorId`, and every call is keyed by `(orchId, connectorId)`.
// ---------------------------------------------------------------------------

/** What a connector type can do. Drives the host's MCP tools and approval rendering. */
export interface ConnectorCapabilities {
  /** `createThread` is implemented and `threadId` is honoured by `send`. */
  threads?: boolean;
  /** `react` is implemented (status reactions such as ⏳). */
  reactions?: boolean;
  /**
   * Approval cards are rendered with native BUTTONS whose clicks come back via
   * `sub.tryResolveApproval({ via: 'button', actionId, approvalId? })`.
   */
  buttons?: boolean;
  /**
   * Reactions ADDED by humans on an approval card are forwarded to
   * `sub.tryResolveApproval({ via: 'reaction', emoji })` (✅ ♾️ ❌). Distinct
   * from `reactions`, which only says the bot can POST reactions.
   */
  reactionDecisions?: boolean;
  /** Inbound attachments are reported in `pushToLeadInbox` meta. */
  attachmentsIn?: boolean;
  /** Outbound attachments (reserved; no host tool yet). */
  attachmentsOut?: boolean;
  /** Messages can be edited (reserved; `settleApproval` may use it). */
  edit?: boolean;
  /** Hard cap of one outbound message; the HOST chunks longer text. */
  maxMessageLength: number;
}

/** One connection bound to one orchestrator. */
export interface ConnectorBinding {
  orchId: string;
  connectorId: string;
  /** The connection's type (the registry key the provider was registered under). */
  type: string;
  label?: string;
  /** Provider-specific config, validated against the type's schema. */
  config: Record<string, unknown>;
}

export interface ConnectorSendInput {
  text: string;
  /** Post inside this thread (platform thread id, e.g. Discord thread / Slack thread_ts). */
  threadId?: string;
  /** Native reply reference (platform message id). */
  replyTo?: string;
}

export interface ConnectorSendResult {
  messageId: string;
  threadId?: string;
}

export type ApprovalActionId = 'approve' | 'approve_always' | 'deny';

/**
 * An approval card, built ONCE by the host (`approvals/channel-notify.ts`) and
 * handed to each connection's `postApproval`. `render` is the host's choice from
 * the type's capabilities (buttons > reactionDecisions > reply); `text` already
 * carries the matching instructions. A provider rendering buttons MUST carry
 * `approvalId` (or the posted message id) so a click can be correlated.
 */
export interface ApprovalPrompt {
  approvalId: string;
  orchestratorName: string;
  sessionName: string;
  summary: string;
  text: string;
  /**
   * `none` = INFORMATIONAL card (the connection does not accept decisions —
   * e.g. `inbound: false`): render no button/reaction, decide from the UI.
   */
  render: 'buttons' | 'reactions' | 'reply' | 'none';
  actions: Array<{ id: ApprovalActionId; label: string; emoji: string }>;
}

/** Outcome passed to `settleApproval` on the cards the decision did NOT come from. */
export interface ApprovalSettlement {
  approvalId: string;
  /** Terminal status: approved | denied | answered_in_console | expired. */
  status: string;
  /** Provenance (`web`, `discord:<user>`, `slack:<user>`, …) — may be null. */
  by: string | null;
  /** Ready-to-post human text (« Réglé : approuvé par … »). */
  text: string;
}

export type ConnectorStatus = 'connecting' | 'ready' | 'error' | 'unbound';

export interface ConnectorValidateResult {
  ok: boolean;
  /** Human identity of the credentials (bot name, workspace…). */
  identity?: string;
  error?: string;
}

/** Inbound attachment metadata (`pushToLeadInbox`). */
export interface ConnectorAttachment {
  name?: string;
  url?: string;
  contentType?: string;
  size?: number;
}

/**
 * Metadata of an inbound message. The HOST stamps `connectorId` and the source
 * kind (= the connection's type for v2 providers) — a provider cannot forge
 * them — and applies the connection's allow-list to `authorId` BEFORE pushing.
 */
export interface ConnectorInboundMeta {
  /** Display sender label (`slack:alice`). Default `connector:<type>`. */
  from?: string;
  /** v1 only — honoured for v1 providers, ignored (forced to the type) for v2. */
  sourceKind?: string;
  /** v1 name of `messageId`. */
  sourceMessageId?: string;
  /** Native id of the inbound message. */
  messageId?: string;
  threadId?: string;
  threadName?: string;
  /** Platform author id — checked against the connection's allow-list. */
  authorId?: string;
  authorName?: string;
  attachments?: ConnectorAttachment[];
}

export interface ConnectorPushResult {
  delivered: boolean;
  reason?: 'not_allowed' | 'inbound_disabled' | 'no_lead' | 'revoked' | 'error';
}

/** Unified approval decision coming back from a channel (reply, reaction or button). */
export interface ApprovalDecisionInput {
  via: 'reply' | 'reaction' | 'button';
  /** Id of the message the decision targets (the card, or the message replied to). */
  messageId?: string;
  /** Approval id carried by a button payload (alternative to `messageId`). */
  approvalId?: string;
  /** Reply text (`via: 'reply'`). */
  text?: string;
  /** Reaction emoji (`via: 'reaction'`). */
  emoji?: string;
  /** Button action (`via: 'button'`). */
  actionId?: ApprovalActionId | string;
  /** Platform author id — checked against the connection's allow-list (fail-closed). */
  authorId?: string;
  authorName?: string;
}

export interface ApprovalDecisionResult {
  /** true → it WAS a decision on one of our cards; do not push it to the inbox. */
  consumed: boolean;
  /** Short text to post back (omitted when not consumed or refused). */
  confirmation?: string;
  /** true → the author is not on the connection's allow-list (nothing resolved). */
  refused?: boolean;
}

/**
 * Channel connector provider, contract v2. Built-in Discord implements it; a
 * plugin opts in with `apiVersion: 2`. Every method is keyed by
 * `(orchId, connectorId)` so one provider can serve several connections of the
 * same orchestrator (two Slack channels, two Discord bots…).
 *
 * Crash-safety: the host wraps every method of a PLUGIN provider in `guard()`
 * (a throw is charged to the quarantine counter and reads as "failed"). A
 * provider must still never block: bound every network call in time.
 */
export interface ChannelConnectorProviderV2 {
  apiVersion: 2;
  capabilities: ConnectorCapabilities;
  subscribe(binding: ConnectorBinding, sub: PluginOrchSubscription): Promise<void>;
  unsubscribe(orchId: string, connectorId: string): Promise<void>;
  stopAll(): Promise<void>;
  /**
   * Post a message; `null` when this connection cannot post right now.
   * MUST verify that `threadId` is a thread of THIS connection's channel (not
   * the channel itself, not another channel) and that `replyTo` is a message
   * of it — the ids come from an agent and may be forged (security M3).
   */
  send(orchId: string, connectorId: string, m: ConnectorSendInput): Promise<ConnectorSendResult | null>;
  react?(
    orchId: string,
    connectorId: string,
    messageId: string,
    emoji: string,
    threadId?: string,
  ): Promise<void>;
  createThread?(
    orchId: string,
    connectorId: string,
    opts: { name: string; fromMessageId?: string; autoArchiveMinutes?: number },
  ): Promise<{ threadId: string; threadName?: string }>;
  /**
   * Native system notification (embeds/blocks). Return `false` when nothing was
   * delivered (not configured / not ready) so the host can fall back. Absent →
   * the host formats a text and uses `send`.
   *
   * `binding` carries the connection's CURRENT config: a notification may be
   * emitted after the team was detached (`orchestrator.ended` fires once the
   * lead has exited, after `destroy()` unsubscribed it), so a provider that can
   * deliver without a live subscription (a webhook) should use it.
   */
  notify?(
    orchId: string,
    connectorId: string,
    n: NotificationInput,
    binding?: ConnectorBinding,
  ): Promise<boolean | void>;
  /** Post an approval card. Absent → the host posts `prompt.text` via `send`. */
  postApproval?(
    orchId: string,
    connectorId: string,
    prompt: ApprovalPrompt,
  ): Promise<{ messageId: string } | null>;
  /** Mark a card as settled elsewhere (remove buttons, edit, or reply). */
  settleApproval?(
    orchId: string,
    connectorId: string,
    messageId: string,
    outcome: ApprovalSettlement,
  ): Promise<void>;
  status?(orchId: string, connectorId: string): ConnectorStatus;
  /**
   * Why a connection is in `error` (invalid token, missing scope, bot not in
   * the channel…), or null. Sync, cheap: read from the provider's own state.
   * Shown next to the status in the roles UI. Never put a secret in it.
   */
  failure?(orchId: string, connectorId: string): string | null;
  /** « Tester » button: check credentials without binding anything. */
  validate?(config: Record<string, unknown>): Promise<ConnectorValidateResult>;
}

/**
 * A deliberate refusal by a connector provider — e.g. `THREAD_NOT_IN_CHANNEL`
 * for a `threadId` an agent forged (docs/plugins.md §6.5). Mark the error with
 * `connectorRefusal: true`: the host forwards its message to the caller (the
 * MCP tool answers it to the agent) and does NOT charge it to the plugin's
 * crash counter — an agent repeating a bad id must not quarantine the plugin.
 */
export function isConnectorRefusal(err: unknown): err is Error & { connectorRefusal: true } {
  return err instanceof Error && (err as { connectorRefusal?: unknown }).connectorRefusal === true;
}

/** Either contract — `api.connectors.register` accepts both. */
export type AnyChannelConnectorProvider = ChannelConnectorProvider | ChannelConnectorProviderV2;

/** Type guard: does `p` implement contract v2? */
export function isConnectorProviderV2(p: unknown): p is ChannelConnectorProviderV2 {
  return (
    p != null &&
    typeof p === 'object' &&
    (p as { apiVersion?: unknown }).apiVersion === 2 &&
    typeof (p as { subscribe?: unknown }).subscribe === 'function'
  );
}

/**
 * Contract v1 (J4) — still accepted: the registry wraps it into a v2 adapter
 * (one connection per type and per orchestrator; a second connection of the
 * same v1 type on one orchestrator is refused with status `error`).
 */
export interface ChannelConnectorProvider {
  subscribeOrch(
    connectorConfig: Record<string, unknown>,
    sub: PluginOrchSubscription,
  ): Promise<void>;
  unsubscribeOrch(orchId: string): Promise<void>;
  stopAll(): Promise<void>;
  /**
   * P5 (approval gate) — OPTIONAL outbound seam. Post `text` to the channel the
   * given orch is bound to and return the posted message id, or `null` when this
   * provider/orch cannot post (not bound, gateway down, no id). The server's
   * approval hook (`modules/approvals/channel-notify.ts`, via the v1 adapter) calls this to route the
   * "approval requested" message through a plugin-owned channel (e.g. the
   * `discord-agent` connector) and persist the returned id so a native *reply*
   * can later be correlated back to the approval. Additive: providers that omit
   * it simply fall back to the built-in bot / webhook path.
   *
   * ⚠️ The host reconstructs a guarded provider in `plugins/api.ts`; any new
   * method here MUST be forwarded there or it is silently dropped.
   */
  sendToOrchChannel?(orchId: string, text: string): Promise<{ messageId: string } | null>;
}

export interface PluginOrchSubscription {
  orchestratorId: string;
  /** v2 — the connection this subscription belongs to (set by the host). */
  connectorId?: string;
  /** v2 — the connection's type. */
  connectorType?: string;
  /** v2 — the connection's operator label, if any. */
  label?: string;
  getLeadSessionId(): string | null;
  /**
   * Deliver an inbound message to the lead's inbox. The host applies the
   * connection's `inbound` switch and allow-list (on `meta.authorId`) first and
   * says whether the message was delivered — a provider should only post its
   * "seen" acknowledgement (⏳) when `delivered` is true. v1 callers may ignore
   * the return value.
   */
  pushToLeadInbox(content: string, meta?: ConnectorInboundMeta): ConnectorPushResult;
  /**
   * v2 — host allow-list verdict for an author id, so a provider can reject
   * early (before downloading attachments, transcribing audio…).
   */
  isAuthorAllowed?(authorId: string | null | undefined): boolean;
  /**
   * v2 — unified approval resolver (reply, reaction or button). Correlates the
   * decision to a card posted on THIS connection, checks the author against
   * the allow-list (fail-closed) and resolves through the shared core. Sync.
   */
  tryResolveApproval?(input: ApprovalDecisionInput): ApprovalDecisionResult;
  /** Wake the lead's PTY if idle — same path as the Discord bridge. */
  notifyLead(): void;
  /**
   * P4 — optional approval-reply router forwarded to the channel bot. When set,
   * the bot tries it FIRST on native replies; a consumed decision is resolved +
   * confirmed and NOT pushed to the inbox. See `modules/approvals/reply.ts`.
   */
  tryConsumeApprovalReply?: ApprovalReplyResolver;
  /**
   * P5 — optional approval-REACTION router, the sibling of `tryConsumeApprovalReply`.
   * When set, the bot calls it on `messageReactionAdd`: a ✅/♾️/❌ reaction on an
   * approval card resolves the matching pending approval through the shared core.
   * A reaction is NEVER pushed to the inbox, so a non-consumed result is a no-op.
   * See `modules/approvals/reaction.ts`.
   *
   * ⚠️ Like `tryConsumeApprovalReply`, this is forwarded through the sub
   * reconstruction in `connector-registry.ts` — a new method dropped there never
   * reaches the built-in bot.
   */
  tryConsumeApprovalReaction?: ApprovalReactionResolver;
}

// ---------------------------------------------------------------------------
// TeamView — snapshot projection of an orchestrator (no session_secret)
// ---------------------------------------------------------------------------

export interface TeamView {
  id: string;
  name: string;
  role: string;
  status: string;
  leadSessionId: string | null;
  sessions: Array<{
    id: string;
    name: string;
    role: string;
    type: 'lead' | 'worker';
    status: string;
  }>;
}

// ---------------------------------------------------------------------------
// CronView — a cron plus its live scheduling state (api.crons.*)
// ---------------------------------------------------------------------------

export type { CronAction, CronInit, CronPatch, CronRecord } from '../crons/store.js';

/**
 * What every `api.crons.*` method returns: the stored record plus the one piece
 * of state that is NOT in the table — when it will actually fire next.
 *
 * `nextRun` is read off the `Cron` the scheduler already armed, never recomputed
 * from a bare `new Cron(expr)` (a fresh probe would evaluate in the process's
 * local timezone instead of `SWARM_OS_SCHEDULE_TZ`). It is `null` whenever no
 * fire is coming: the cron is `paused`, cadence is disabled instance-wide
 * (`SWARM_OS_SCHEDULE_ENABLED=false`), or the row was just written and the
 * re-arm has not happened yet. A plugin must therefore read `paused` — not a
 * null `nextRun` — to decide whether a cron is switched off.
 */
export type CronView = CronRecord & { nextRun: string | null };

// ---------------------------------------------------------------------------
// Notify — plugin custom notifications (api.notify.custom)
// ---------------------------------------------------------------------------

export type PluginNotificationLevel = NotificationLevel;

/**
 * Free-form notification a plugin sends via `api.notify.custom`. The embed
 * title is prefixed `[plugin:<name>]` by the façade — the plugin name is
 * injected, never supplied by the caller. `level` maps to the embed colour
 * (info → green, warn → yellow, critical → red); default `info`.
 */
export interface PluginCustomNotification {
  /** Non-empty, ≤ 200 chars after trim. */
  title: string;
  /** Non-empty, ≤ 4000 chars after trim. */
  message: string;
  /** Default `'info'`. */
  level?: PluginNotificationLevel;
}

// ---------------------------------------------------------------------------
// The injected API
// ---------------------------------------------------------------------------

export interface SwarmPluginApi {
  readonly pluginName: string;
  readonly log: Logger;
  readonly zod: typeof z;

  readonly config: {
    get<T = Record<string, unknown>>(): T;
    /** Otherwise the host `reload()`s the plugin on a config PUT. */
    onChange(cb: (next: unknown) => void): Disposable;
  };

  readonly storage: {
    kv: {
      get(k: string): string | null;
      set(k: string, v: string): void;
      delete(k: string): void;
      list(prefix?: string): Array<{ key: string; value: string }>;
    };
    /** J2 — private `plugin_<name'>_*` tables. */
    defineTable(ddl: string): void;
    prepare<P extends object = object, R = unknown>(
      sql: string,
    ): { run(p?: P): void; get(p?: P): R | undefined; all(p?: P): R[] };
  };

  readonly events: {
    /**
     * Handlers are dispatched ASYNCHRONOUSLY (`setImmediate`) so they never
     * sit on the synchronous `emitEvent → sendMessage` path; each is wrapped
     * by `guard()` and removed at `disable()`.
     */
    on(kind: SwarmEventKind | '*', cb: (ev: SwarmEvent) => void): Disposable;
    /** Kind is forced to `plugin.${pluginName}.${subKind}` — no forging core kinds. */
    emit(
      subKind: string,
      payload?: unknown,
      opts?: { orchestratorId?: string; sessionId?: string },
    ): void;
  };

  readonly teams: {
    list(): TeamView[];
    get(id: string): TeamView | null;
    create(spec: {
      name: string;
      roleId?: string;
      cwd: string;
      prompt?: string;
    }): Promise<{ id: string; leadSessionId: string }>;
    destroy(id: string, reason?: string): Promise<void>;
    spawnWorker(
      orchId: string,
      spec: { name: string; role?: string; prompt: string; cwd?: string },
    ): Promise<{ sessionId: string }>;
    killWorker(orchId: string, sessionId: string): Promise<void>;
  };

  readonly roles: {
    list(): Role[];
    get(id: string): Role | null;
    create(init: RoleInit): Role;
    update(id: string, patch: RolePatch): Role;
    delete(id: string): void;
  };

  /**
   * Agent crons (capability `crons`, docs/crons-agents.md) — the same entity the
   * `#/crons` screen and `/crons` REST surface drive, with the same validation.
   * This is how a plugin PROVISIONS the cadences it needs instead of asking the
   * operator to type them in.
   *
   * The intended pattern is an idempotent UPSERT BY NAME, run at every
   * `activate()`, so a redeploy reconciles rather than duplicates:
   *
   * ```ts
   * const wanted = { name: 'trader-open', roleId, schedule: '30 9 * * 1-5',
   *                  action: 'message' as const, message: 'market open: {{now}}' };
   * const found = api.crons.getByName(wanted.name);
   * if (!found) await api.crons.create(wanted);
   * else if (found.schedule !== wanted.schedule || found.message !== wanted.message) {
   *   await api.crons.update(found.id, { schedule: wanted.schedule, message: wanted.message });
   * }
   * ```
   *
   * Diff BEFORE calling `update`: every mutation re-arms the whole scheduler and
   * bumps `updatedAt`, so an unconditional write on every activation makes the
   * cron look permanently edited. `name` is UNIQUE (it is also the `cron:<name>`
   * sender of the delivered messages): creating one that already exists throws
   * rather than silently adopting the existing row.
   *
   * Every call throws when the crons subsystem did not start on this boot (a
   * degraded boot leaves the tables unreadable) — the same failure the `/crons`
   * route reports by not being mounted at all.
   */
  readonly crons: {
    list(): CronView[];
    get(id: string): CronView | null;
    /** `null` when no cron carries that name — the read half of an upsert. */
    getByName(name: string): CronView | null;
    /** Async: a `script` cron's path is realpath-checked before it is stored. */
    create(init: CronInit): Promise<CronView>;
    /** Partial edit. Throws when `id` is unknown. */
    update(id: string, patch: CronPatch): Promise<CronView>;
    /** Idempotent — deleting an unknown id is a no-op. Run history cascades. */
    delete(id: string): void;
  };

  readonly messaging: {
    sendToSession(orchId: string, sessionId: string, content: string): SendOutcome;
    sendToLead(orchId: string, content: string): CrossSendOutcome;
    broadcast(orchId: string, content: string): BroadcastOutcome;
    broadcastToLeads(content: string): CrossBroadcastOutcome;
    /** Destructive — reserved for bridges. */
    readInbox(orchId: string, sessionId: string): Message[];
  };

  readonly mcp: { registerTool(def: PluginToolDef): Disposable };

  readonly http: {
    /**
     * Build a fresh router from the SERVER's express instance. Plugins should
     * use this rather than importing their own express — a router from a
     * different express version may not mount cleanly.
     */
    createRouter(): Router;
    registerRouter(router: Router): Disposable; // /plugin-api/<name>/* — after auth
    registerPublicRouter(router: Router): Disposable; // /public/plugins/<name>/* — before auth
  };

  readonly notify: {
    send(input: NotificationInput): Promise<void>;
    /** Free-form alert embed titled `[plugin:<name>] …` — see `PluginCustomNotification`. */
    custom(input: PluginCustomNotification): Promise<void>;
  };

  readonly schedule: {
    cron(expr: string, cb: () => void | Promise<void>): Disposable;
    interval(ms: number, cb: () => void): Disposable;
  };

  readonly connectors: {
    /**
     * Register a channel connector type. Accepts contract v2
     * (`ChannelConnectorProviderV2`, `apiVersion: 2`) or the legacy v1
     * (`subscribeOrch`/`unsubscribeOrch`), which the host wraps.
     */
    register(type: string, provider: AnyChannelConnectorProvider): Disposable;
  };

  readonly settings: { instance(): InstanceSettings };

  /**
   * Scripts/CLI the plugin ships for the AGENTS to run (capability
   * `agent-assets`). `basePath` is the transport-aware absolute directory the
   * plugin's declared `agentAssets.dir` was copied to — the plugin uses it when
   * announcing its scripts to leads (e.g. `bash <basePath>/hello.sh`).
   */
  readonly agentAssets: {
    /** The path on the BUILT-IN exec host (the historical, instance-level answer). */
    readonly basePath: string;
    /**
     * The path as seen by the agents of ONE exec host — by session (the
     * agent the plugin is talking to) or by host id. A user-defined host has
     * its own copy under its workspace (staged now if it is missing), so its
     * agents must be told that path, not the built-in one. Throws when the
     * session or host is unknown, or the host is not usable right now.
     */
    basePathFor(target: { sessionId?: string; execHostId?: string }): string;
  };

  /**
   * Run an arbitrary command on the HOST over SSH (capability `host-exec`).
   *
   * ⚠️ TRUST MODEL — this is the most powerful capability in the system: it is
   * arbitrary code execution on the host, as the SSH user. Grant it ONLY to
   * plugins you trust absolutely. It is available **only** under the `ssh`
   * agent transport (`SWARM_OS_AGENT_TRANSPORT=ssh`); the call rejects with a
   * clear error under the `local` transport (there is no host to reach).
   *
   * Semantics: `argv` is run directly (each element `shellQuote`d — no shell
   * word-splitting), no interactive PTY. A non-zero exit is a normal result
   * (`code` set); a timeout kills the ssh process and returns `timedOut: true`.
   * `cwd` container paths (`/workspace`, `/data`) are translated to their host
   * equivalents; anything else is treated as a host-native path.
   *
   * `exec` is for SHORT commands (bounded, foreground). For long-running work
   * that must OUTLIVE the call (and even a swarm-os restart) use the detached
   * job trio `spawnJob` / `jobStatus` / `killJob` (same `host-exec` capability).
   */
  readonly host: {
    exec(input: HostExecInput): Promise<HostExecResult>;
    /**
     * Launch `argv` as a DETACHED host job and return its `jobId`. The job runs
     * under `setsid` (its own session), so it survives the SSH channel closing
     * AND a swarm-os restart; its bookkeeping lives on the `/data` bind mount.
     * Poll it with `jobStatus`; stop it with `killJob`.
     */
    spawnJob(input: HostJobSpawnInput): Promise<HostJobRef>;
    /** Snapshot a job's liveness + captured output tails (`tailBytes` per stream). */
    jobStatus(input: { jobId: string; tailBytes?: number }): Promise<HostJobStatus>;
    /** Terminate a job's whole process group (SIGTERM, grace, SIGKILL). Idempotent. */
    killJob(input: { jobId: string }): Promise<void>;
  };
}

// ---------------------------------------------------------------------------
// Plugin entry point
// ---------------------------------------------------------------------------

export interface SwarmPlugin {
  activate(api: SwarmPluginApi): void | Promise<void>;
  /** Optional — the DisposableStore covers everything registered via the API. */
  deactivate?(): void | Promise<void>;
}
