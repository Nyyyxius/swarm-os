import { randomUUID } from 'node:crypto';
import {
  Orchestrator,
  WorkerCapError,
  type OrchestratorInit,
  type OrchestratorStatus,
  type StartOptions,
} from '../orchestrator/index.js';
import type { PluginToolSummary } from '../orchestrator/preamble.js';
import type { FeatureName } from '../features/registry.js';
import { eventBus } from '../../events.js';
import { withModule } from '../../logger.js';
import type { Config, EffortLevel, PermissionMode } from '../../config.js';
import type { Session, SessionType } from '../orchestrator/session.js';
import type { Notifier } from '../notify/index.js';
import { DiscordWebhookNotifier } from '../notify/discord.js';
import { ConnectorFanoutNotifier } from '../notify/fanout.js';
import type { Persistence, ResumableState } from '../orchestrator/persistence.js';
import { CallLedger } from '../metrics/call-usage.js';
import { NoOpNotifier } from '../notify/null.js';
import { NoOpPersistence } from '../orchestrator/persistence.js';
import type { RoleStore, Role, Connector } from '../roles/index.js';
import {
  connectorConfig,
  connectorString,
  isDiscordConnector,
  isConnectorEnabled,
  isConnectorInbound,
  isAuthorAllowed,
  parseHostList,
} from "../roles/index.js";
import type { SessionRow } from '../db/index.js';
import type { DiscordBotPool } from '../discord/pool.js';
import type { ConnectorRegistry } from '../plugins/connector-registry.js';
import { canRunOnRemoteExecHost, createBuiltinProviderRegistry } from '../providers/index.js';
import type { ModelCatalogue } from '../providers/catalogue.js';
import { ProviderAvailabilityCache } from '../providers/availability.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { PluginOrchSubscription } from '../plugins/api-types.js';
import type { MemoryStore } from '../memory/store.js';
import type { TaskboardStore } from '../taskboard/store.js';
import type { GraphStore } from '../codegraph/store.js';
import type { ApprovalStore } from '../approvals/store.js';
import type { SkillsSubsystem } from '../skills/index.js';
import type { SkillFragment } from '../orchestrator/preamble.js';
import { buildChannelApprovalResolver } from '../approvals/channel-resolver.js';
import { isIdle, pushToLeadInbox, emitMailboxMessage } from '../orchestrator/messaging.js';
import {
  BUILTIN_EXEC_HOST_ID,
  ExecHostConfigError,
  ExecHostRegistry,
  ExecHostUnavailableError,
  isRemoteExecHost,
  type ExecHost,
} from '../exec-hosts/index.js';
import { HostTunnels } from '../exec-hosts/tunnels.js';

const log = withModule('spawner');

export type { OrchestratorInit, StartOptions };

export class SpawnerError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly httpStatus: number = 400,
  ) {
    super(message);
    this.name = 'SpawnerError';
  }
}

export interface SpawnerCreateResult {
  orchestrator: Orchestrator;
  lead: Session;
}

/**
 * update_system D.5 — one team's handle on a `warnLeads()` round. Keep it
 * (in memory, or in the update run) for the whole warning window: the
 * `notice_id` is what makes the read receipt observable.
 */
export interface LeadWarning {
  orch_id: string;
  orch_name: string;
  lead_id: string;
  /** Pre-minted mailbox message id — the read receipt handle. */
  notice_id: string;
  /** The mailbox row was queued. */
  queued: boolean;
  /** The PTY notice was armed (false ⇒ paused / terminal / no PTY). */
  armed: boolean;
}

/**
 * Delivery state of one warned lead, per plan D.5:
 *  - `read`          — an agent drained the inbox containing our notice.
 *  - `queued_unread` — the PTY signal landed, the message is still queued.
 *  - `never_idle`    — nothing reached the agent: the lead never offered an
 *                      idle boundary before the deadline (or had no PTY).
 */
export type LeadNoticeState = 'read' | 'queued_unread' | 'never_idle';

export interface LeadWarningStatus extends LeadWarning {
  /** The notice text was actually written into the lead's PTY. */
  signalled: boolean;
  /** An agent drained the inbox that held our notice id. */
  read: boolean;
  state: LeadNoticeState;
}

/**
 * The single definition of the `LeadNoticeState` trichotomy.
 *
 * Exported on purpose: this rule used to be a one-liner inside
 * `leadNoticeStatus`, and every fake spawner re-typed it verbatim. A copy
 * cannot fail — two independent changes to the real rule left the
 * `updates/teams-port` suite fully green while it asserted the OLD rule. Any
 * test double must call this instead of restating it, so that changing the
 * rule here changes what the doubles produce.
 *
 * Precedence is deliberate: an observed consumption outranks the PTY signal
 * (an agent that read the inbox was reached, whether or not the injector also
 * got a word in), and "nothing reached the agent" is the fallback — the
 * honest verdict whenever we have no positive evidence at all.
 */
export function deriveLeadNoticeState(o: { read: boolean; signalled: boolean }): LeadNoticeState {
  return o.read ? 'read' : o.signalled ? 'queued_unread' : 'never_idle';
}

/** update_system D.6 — a team that was alive before a destructive action. */
export interface TeamSnapshotEntry {
  orch_id: string;
  orch_name: string;
  lead_id: string | null;
}

export type TeamReconcileReason = 'ok' | 'absent' | 'not_running' | 'no_lead' | 'lead_dead';

export interface TeamReconcileEntry extends TeamSnapshotEntry {
  /** Live, non-terminal, with a live lead. */
  back: boolean;
  /** Orchestrator status now (null when it isn't in the live map at all). */
  status: OrchestratorStatus | null;
  /** Lead id now — differs from `lead_id` after a fresh restart-in-place. */
  lead_id_now: string | null;
  reason: TeamReconcileReason;
}

export interface TeamReconciliation {
  teams: TeamReconcileEntry[];
  back: number;
  missing: number;
}

/**
 * Optional dependencies the Spawner uses. Both default to no-op variants so
 * Phase 1/2/3 tests don't have to wire them — production `index.ts` always
 * passes a real notifier + persistence after Phase 4.
 */
export interface SpawnerDeps {
  notifier?: Notifier;
  persistence?: Persistence;
  /**
   * Exec hosts — where agents run (docs/internal/plans/plan_exec_hosts.md).
   * Shared by every team of the process. Omitted ⇒ built from `config`, which
   * is also all it holds today: the built-in host (Lot 1).
   */
  execHosts?: ExecHostRegistry;
  /** Exec host runtime services. Omitted ⇒ built over `execHosts`. */
  execHostTunnels?: HostTunnels;
  /**
   * Optional — when present the spawner looks up the role attached to the
   * orchestrator init (if any) to (a) build a per-role notifier that wins
   * over the global one when a Discord webhook is set on the role, and
   * (b) spawn the role's initial workers right after the lead is up.
   */
  roleStore?: RoleStore;
  /**
   * Optional Discord bot pool. Retained for the OUTBOUND path
   * (`discord.send_message` routes via `botForOrch`). Inbound wiring now flows
   * through the `connectorRegistry` (the built-in `discord` provider wraps this
   * same pool). The pool starts a bot per distinct token, lazily.
   */
  discordBotPool?: DiscordBotPool;
  /**
   * Optional connector registry (J4). When set, every role connector whose type
   * has a registered provider is subscribed at create/resume time and detached
   * at destroy/hide/restart. A provider registered LATE (a plugin enabled while
   * teams run) retro-wires the matching live orchestrators. Absent in unit tests
   * that don't exercise connectors.
   */
  connectorRegistry?: ConnectorRegistry;
  /**
   * Agent-provider adapters. Defaults to the built-in registry constructed
   * from `config` (which is what carries the per-provider host state dirs).
   * Overridable so a test can drive a `FakeProvider` end to end.
   */
  providerRegistry?: ProviderRegistry;
  /**
   * Live model catalogue, already bound to the adapters by `src/index.ts`.
   *
   * Carried here ONLY so `GET /providers` can await its cold resolve alongside
   * the availability probes — the adapters reach it directly. Absent by default,
   * which is what keeps every test hermetic: no test stack passes one, so no
   * test ever touches models.dev, and the tests that pin model ids keep passing
   * against the pinned constants without knowing this feature exists.
   */
  modelCatalogue?: ModelCatalogue;
  /**
   * Snapshot source for the plugin-tools section of every preamble. Forwarded
   * verbatim to each `Orchestrator`; see `OrchestratorDeps.pluginTools` for why
   * it is a thunk. Absent in unit tests ⇒ no plugin section.
   */
  pluginTools?: () => readonly PluginToolSummary[];
  /**
   * Built-in feature snapshot (true = enabled). MIRRORS `pluginTools` — a thunk,
   * not a value, so a toggle mid-team is seen at each spawn. Forwarded verbatim
   * to each `Orchestrator`. Not consumed yet (Lots 4/5/8 gate on it); posed here
   * so `index.ts` can wire it. Absent in unit tests ⇒ no feature gating.
   */
  features?: () => Record<FeatureName, boolean>;
  /**
   * The shared knowledge-graph store, GLOBAL to the deployment. Held on the
   * Spawner because it is the one long-lived object every surface (MCP tools via
   * `ToolContext`, REST) already reaches. Absent in unit tests that don't
   * exercise memory ⇒ the memory MCP tools answer `MEMORY_UNAVAILABLE`.
   */
  memory?: MemoryStore;
  /**
   * The durable task-board store, scoped per team. Held on the Spawner like
   * `memory` (the one long-lived object every surface reaches). Absent in unit
   * tests that don't exercise the board ⇒ the `board.*` tools answer
   * `TASKBOARD_UNAVAILABLE`.
   */
  taskboard?: TaskboardStore;
  /**
   * The code-knowledge-graph store (Graphify integration). Held on the Spawner
   * like `memory` so the MCP `codegraph.*` tools reach it via `ToolContext`.
   * Absent in unit tests that don't exercise codegraph ⇒ the tools answer
   * `CODEGRAPH_UNAVAILABLE`.
   */
  graph?: GraphStore;
  /**
   * The human-in-the-loop approval queue (docs/garde-fous-approbation.md). Held
   * on the Spawner so the Discord connector wiring can attach a P4 reply-router
   * to each orch's subscription. Absent ⇒ no reply routing (approvals still work
   * via the web/REST path).
   */
  approvals?: ApprovalStore;
  /**
   * The skills subsystem (docs/internal/skills/plan-skills-importables.md). Held on the Spawner
   * like `taskboard`: `spawner.skills` feeds the MCP `skills.*` tools and the
   * per-spawn preamble resolver. Absent ⇒ `skills.*` answer SKILLS_UNAVAILABLE
   * and no skill is injected.
   */
  skills?: SkillsSubsystem;
}

/**
 * Live state of one subscription. `revoked` is set when the connection is
 * unwired, re-bound or the team detached: the subscription object handed to
 * the provider then passes no host gate any more (F2).
 */
interface ConnectionState {
  connector: Connector;
  revoked: boolean;
}

/** One wired connection of one orchestrator (see `Spawner.wired`). */
interface WiredConnection {
  type: string;
  fingerprint: string;
  state: ConnectionState;
}

export class Spawner {
  private readonly orchestrators = new Map<string, Orchestrator>();
  private readonly pluginTools: (() => readonly PluginToolSummary[]) | null;
  private readonly features: (() => Record<FeatureName, boolean>) | null;
  /**
   * update_system D.5 — bookkeeping for the current `warnLeads()` round, keyed
   * by notice id. Carries (a) the text/sender so `leadNoticeStatus` can
   * re-push a notice that inbox pressure evicted, and (b) `readBaseline`, the
   * lead's `mailbox.readCount()` at the instant we queued the notice — the
   * reference point that turns "an agent drained this inbox" into an
   * observation instead of an inference.
   *
   * Cleared (and thus bounded to one round) at the start of every `warnLeads`
   * call; purely in-memory, exactly like the mailbox it mirrors — the warning
   * window never outlives the process. A handle with no entry here therefore
   * can never be credited with a read, which is the fail-closed direction.
   */
  private readonly _leadNotices = new Map<
    string,
    { text: string; from: string; readBaseline: number }
  >();
  readonly notifier: Notifier;
  readonly persistence: Persistence;
  readonly roleStore: RoleStore | null;
  readonly discordBotPool: DiscordBotPool | null;
  readonly connectorRegistry: ConnectorRegistry | null;
  /**
   * The adapter table every orchestrator resolves ids against. Lives on the
   * Spawner because it is the one long-lived object every surface already has
   * a handle on (HTTP routers, MCP tools, the orchestrators themselves).
   */
  readonly providerRegistry: ProviderRegistry;
  /**
   * Availability verdicts, TTL-cached. Shared by `GET /providers` and the 409
   * gate in `POST /orchestrators` so both see ONE set of probes — two caches
   * would double the SSH round-trips and could disagree with each other.
   */
  readonly providerAvailability: ProviderAvailabilityCache;
  /** Per remote host availability caches (`providerAvailabilityFor`). */
  private readonly _hostAvailability = new Map<
    string,
    { host: ExecHost; cache: ProviderAvailabilityCache }
  >();

  /** See `SpawnerDeps.execHosts`. Handed to every `Orchestrator`. */
  readonly execHosts: ExecHostRegistry;
  /**
   * Masters, prepare round trips and orphan kills of the user-defined exec
   * hosts (docs/internal/plans/plan_exec_hosts.md §4.4). One per process,
   * handed to every `Orchestrator`; the HTTP layer wires its hook listener.
   */
  readonly execHostTunnels: HostTunnels;

  /**
   * The live model catalogue, or `null` when none was wired (every test, and any
   * deployment running with the kill switch). Read by `GET /providers` only.
   */
  readonly modelCatalogue: ModelCatalogue | null;
  /**
   * Per-call ledger (`session_calls`) — one for the whole process, handed to
   * every Orchestrator (writes) and read by the call-usage routes.
   */
  readonly callLedger: CallLedger;

  /**
   * The shared knowledge-graph store (docs/memoire-partagee.md), or `null` when
   * none was wired. Threaded into every `ToolContext` by `McpServer`.
   */
  readonly memory: MemoryStore | null;
  readonly approvals: ApprovalStore | null;

  /**
   * The code-knowledge-graph store (Graphify integration), or `null` when none
   * was wired. Threaded into every `ToolContext` by `McpServer`.
   */
  readonly graph: GraphStore | null;

  /**
   * The durable task-board store (docs/tableau-de-taches.md), or `null` when
   * none was wired. Threaded into every `ToolContext` by `McpServer`.
   */
  readonly taskboard: TaskboardStore | null;

  /**
   * The skills subsystem (docs/internal/skills/plan-skills-importables.md), or `null` when none
   * was wired. Reached by the MCP `skills.*` tools via `ToolContext` and by the
   * per-spawn preamble resolver.
   */
  readonly skills: SkillsSubsystem | null;

  constructor(
    private readonly config: Config,
    deps: SpawnerDeps = {},
  ) {
    this.notifier = deps.notifier ?? new NoOpNotifier();
    this.persistence = deps.persistence ?? new NoOpPersistence();
    this.roleStore = deps.roleStore ?? null;
    this.discordBotPool = deps.discordBotPool ?? null;
    this.connectorRegistry = deps.connectorRegistry ?? null;
    this.providerRegistry = deps.providerRegistry ?? createBuiltinProviderRegistry(config);
    this.execHosts = deps.execHosts ?? new ExecHostRegistry(config);
    this.execHostTunnels =
      deps.execHostTunnels ??
      new HostTunnels(this.execHosts, config, {
        // The host check resolves every provider CLI that can run remotely —
        // read live, a plugin may register one later. opencode and
        // kilo cannot (§1).
        binaries: () =>
          this.providerRegistry
            .list()
            .filter((p) => canRunOnRemoteExecHost(p.id))
            .map((p) => p.binary),
        liveSessions: (hostId) => this.liveSessionsOnHost(hostId),
      });
    // A negative availability verdict on a remote host is cached for the TTL;
    // once the host recovers, or a fresh check finds a binary it lacked, the
    // UI must not keep reporting "unavailable" for up to a minute.
    this.execHosts.onHealthChanged((hostId) => {
      this._hostAvailability.get(hostId)?.cache.invalidateUnavailable();
    });
    this.pluginTools = deps.pluginTools ?? null;
    this.features = deps.features ?? null;
    this.providerAvailability = new ProviderAvailabilityCache({
      registry: this.providerRegistry,
      config,
    });
    this.modelCatalogue = deps.modelCatalogue ?? null;
    this.callLedger = new CallLedger(this.persistence.db);
    this.memory = deps.memory ?? null;
    this.taskboard = deps.taskboard ?? null;
    this.skills = deps.skills ?? null;
    this.graph = deps.graph ?? null;
    this.approvals = deps.approvals ?? null;
    // Retro-wire live orchestrators when a connector provider registers late
    // (a plugin enabled while teams are already running — red-team I1).
    this.connectorRegistry?.setRetroactiveWirer((type) => this.retroWireConnectorType(type));
    // Hot differential re-wire when a role's connections change (decision 4).
    // Duck-typed: test doubles of RoleStore may not implement the hook.
    if (typeof this.roleStore?.onConnectorsChanged === 'function') {
      this.roleStore.onConnectorsChanged((roleId) => this.rewireRole(roleId));
    }
  }

  /**
   * Live connections per orchestrator (connectors v2): orchId → connectorId →
   * what was wired. `fingerprint` covers what a provider sees at subscribe
   * time (type + config); `state.connector` is the LIVE connection record the
   * subscription reads at call time (allow-list, inbound switch, label…), so an
   * edit of those fields applies without a re-subscribe.
   */
  private readonly wired = new Map<string, Map<string, WiredConnection>>();

  /**
   * Subscribe an orchestrator to every ENABLED connection its role carries whose
   * type has a registered provider (J4 generalisation of `wireDiscordBot`, keyed
   * by `(orchId, connectorId)` since connectors v2). Fire-and-forget: a
   * provider's `subscribe` may lazily open a network connection (a few seconds
   * for Discord's Gateway), so `create()` stays synchronous and the orch serves
   * traffic while the connector wires up.
   */
  private wireConnectors(orch: Orchestrator, role: Role | null): void {
    if (!this.connectorRegistry || !role) return;
    for (const connector of role.connectors) {
      if (!isConnectorEnabled(connector)) continue;
      this.subscribeConnector(orch, connector);
    }
  }

  /** Fingerprint of what a provider sees at subscribe time. */
  private static connectorFingerprint(c: Connector): string {
    return JSON.stringify({ type: c.type, config: c.config ?? {} });
  }

  /**
   * Subscribe ONE connection. Builds the provider-agnostic
   * `PluginOrchSubscription` (the inbound bridge: `pushToLeadInbox` applies the
   * connection's inbound switch + allow-list, then reuses `mailbox.push` +
   * `emitMailboxMessage` + idle wake; `notifyLead` wakes the lead PTY on demand)
   * and hands it to the type's provider through the registry. Skips silently
   * when no provider is registered for the type.
   */
  private subscribeConnector(orch: Orchestrator, connector: Connector): void {
    const registry = this.connectorRegistry;
    if (!registry || !registry.has(connector.type)) return;
    const state: ConnectionState = { connector, revoked: false };
    let perOrch = this.wired.get(orch.id);
    if (!perOrch) {
      perOrch = new Map();
      this.wired.set(orch.id, perOrch);
    }
    // A previous subscription object for this connection is revoked: whatever
    // a provider still holds of it no longer passes any host gate (F2).
    const previous = perOrch.get(connector.id);
    if (previous) previous.state.revoked = true;
    const fingerprint = Spawner.connectorFingerprint(connector);
    perOrch.set(connector.id, { type: connector.type, fingerprint, state });
    const sub = this.buildConnectorSubscription(orch, state);
    const binding = {
      orchId: orch.id,
      connectorId: connector.id,
      type: connector.type,
      ...(connector.label ? { label: connector.label } : {}),
      config: connectorConfig(connector),
    };
    // Re-checked right before the provider call (the registry may queue it
    // behind a pending unsubscribe): the team must still be THIS live
    // orchestrator, this subscription not revoked, and the role's CURRENT
    // config of the connection still the one being bound (I3).
    const isCurrent = (): boolean => {
      if (state.revoked) return false;
      if (this.orchestrators.get(orch.id) !== orch) return false;
      if (orch.status === 'stopped' || orch.status === 'failed') return false;
      const roleId = orch.roleId;
      if (!roleId || !this.roleStore) return true;
      const now = this.roleStore.get(roleId)?.connectors.find((c) => c.id === connector.id);
      return !!now && isConnectorEnabled(now) && Spawner.connectorFingerprint(now) === fingerprint;
    };
    void registry.subscribe(binding, sub, { isCurrent }).catch((err: unknown) => {
      log.warn({
        event: 'spawner.connector_subscribe_failed',
        orchId: orch.id,
        type: connector.type,
        connectorId: connector.id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /**
   * Build the subscription handed to a provider for one connection. Every
   * callback reads `state.connector` LIVE, so a hot edit of the allow-list or
   * of the inbound switch applies to the very next message.
   */
  private buildConnectorSubscription(
    orch: Orchestrator,
    state: ConnectionState,
  ): PluginOrchSubscription {
    const type = state.connector.type;
    const connectorId = state.connector.id;
    const isV1 = this.connectorRegistry?.info(type)?.apiVersion === 1;
    // Approval reply/reaction resolvers (docs/builtin-features.md D9). Built ONCE
    // per subscription (they close over this orch id) when the store came up at
    // boot, then attached UNCONDITIONALLY below so a subscription wired while
    // approvals was on keeps honouring a LATER enable/disable WITHOUT a
    // re-subscribe. The flag is read AT CALL TIME: when approvals is off (or the
    // store failed to open) the resolver neutralises to `{ consumed: false }`, so
    // a Discord reply falls through to the lead inbox exactly as in the
    // pre-approvals world. Fail-open when no feature registry is wired.
    const approvalStore = this.approvals;
    const approvalsEnabled = (): boolean =>
      approvalStore != null && (this.features == null || this.features().approvals !== false);
    // Connectors v2: ONE resolver for replies, reactions and buttons,
    // correlated per connection and gated by the connection's allow-list.
    const resolver = approvalStore
      ? buildChannelApprovalResolver({
          spawner: this,
          store: approvalStore,
          orchestratorId: orch.id,
          getConnector: () => state.connector,
          isEnabled: approvalsEnabled,
        })
      : null;
    return {
      orchestratorId: orch.id,
      connectorId,
      connectorType: type,
      ...(state.connector.label ? { label: state.connector.label } : {}),
      getLeadSessionId: () => orch.leadSessionId,
      isAuthorAllowed: (authorId) => !state.revoked && isAuthorAllowed(state.connector, authorId),
      pushToLeadInbox: (content, meta) => {
        const c = state.connector;
        // A revoked subscription (connection removed, disabled or re-bound)
        // passes no gate at all, whatever the provider still holds (F2).
        if (state.revoked) {
          log.info({ event: 'spawner.connector_revoked_push', orchId: orch.id, connectorId });
          return { delivered: false, reason: 'revoked' };
        }
        // Host-enforced gates (decision 2): a provider cannot bypass them.
        if (!isConnectorInbound(c)) {
          log.debug({ event: 'spawner.connector_inbound_disabled', orchId: orch.id, connectorId });
          return { delivered: false, reason: 'inbound_disabled' };
        }
        if (!isAuthorAllowed(c, meta?.authorId)) {
          log.info({
            event: 'spawner.connector_inbound_refused',
            orchId: orch.id,
            connectorId,
            type,
            authorId: meta?.authorId ?? null,
            note: 'author not on the connection allow-list',
          });
          return { delivered: false, reason: 'not_allowed' };
        }
        try {
          pushToLeadInbox(
            orch,
            meta?.from ?? `connector:${type}`,
            content,
            {
              maxMessageSizeBytes: this.config.maxMessageSizeBytes,
              idleThresholdMs: this.config.idleThresholdMs,
            },
            {
              // The HOST stamps the origin: a v2 provider cannot forge its
              // kind. A v1 provider keeps its own (e.g. `discord-agent`
              // reports 'discord' so the lead's `discord_message_id` alias
              // keeps working).
              sourceKind: isV1 ? (meta?.sourceKind ?? type) : type,
              sourceMessageId: meta?.messageId ?? meta?.sourceMessageId,
              threadId: meta?.threadId,
              threadName: meta?.threadName,
              connectorId,
              ...(meta?.authorId ? { authorId: meta.authorId } : {}),
              ...(meta?.authorName ? { authorName: meta.authorName } : {}),
            },
          );
          return { delivered: true };
        } catch (err) {
          // Inbound delivery to a dead/oversize lead must never crash the
          // connector — log and drop (24/7 safety).
          log.warn({
            event: 'spawner.connector_push_failed',
            orchId: orch.id,
            type,
            connectorId,
            error: err instanceof Error ? err.message : String(err),
          });
          const code = (err as { code?: unknown }).code;
          return { delivered: false, reason: code === 'RECIPIENT_NOT_ACTIVE' ? 'no_lead' : 'error' };
        }
      },
      notifyLead: () => {
        const leadId = orch.leadSessionId;
        if (!leadId) return;
        const lead = orch.getSession(leadId);
        if (!lead) return;
        if (!isIdle(lead, Date.now(), this.config.idleThresholdMs)) return;
        // docs/auto-compact.md §3.2 — single gate: a connector delivery must
        // never be typed into a permission dialog or into a half-written
        // `/compact`. A refusal is not a loss — the message is already in the
        // mailbox, and the idle boundary re-signals anything newer than the
        // last stamp.
        if (!lead.signalInbox()) {
          log.debug({ event: 'spawner.notify_lead_line_busy', orchId: orch.id, sessionId: lead.id });
        }
      },
      // v2 unified resolver (reply | reaction | button). Approvals enabled
      // is decided per call (D9); the author must be allow-listed.
      tryResolveApproval: (input) => (resolver && !state.revoked ? resolver(input) : { consumed: false }),
      // P4 façade: a native reply on this connection resolves the matching
      // pending approval instead of landing in the lead inbox.
      tryConsumeApprovalReply: (input) => {
        if (!resolver || state.revoked) return { consumed: false };
        const r = resolver({
          via: 'reply',
          messageId: input.referenceMessageId,
          text: input.content,
          ...(input.authorId ? { authorId: input.authorId } : {}),
          authorName: input.author,
        });
        // A refused author is NOT consumed on the v1 façade: the plugin handles
        // the message itself (and the inbox gate refuses it again) instead of
        // believing a decision was taken (review I1).
        if (r.refused) return { consumed: false };
        return { consumed: r.consumed, ...(r.confirmation ? { confirmation: r.confirmation } : {}) };
      },
      // P5 façade: ✅/♾️/❌ reactions on an approval card.
      tryConsumeApprovalReaction: (input) => {
        if (!resolver || state.revoked) return { consumed: false };
        const r = resolver({
          via: 'reaction',
          messageId: input.messageId,
          ...(input.emoji ? { emoji: input.emoji } : {}),
          ...(input.reactorId ? { authorId: input.reactorId } : {}),
          authorName: input.reactor,
        });
        // A refused author is NOT consumed on the v1 façade: the plugin handles
        // the message itself (and the inbox gate refuses it again) instead of
        // believing a decision was taken (review I1).
        if (r.refused) return { consumed: false };
        return { consumed: r.consumed, ...(r.confirmation ? { confirmation: r.confirmation } : {}) };
      },
    };
  }

  /**
   * Wire every already-live orchestrator whose role carries `type` (red-team
   * I1). Called by the `ConnectorRegistry` when a provider registers late.
   * Connectors v2: EVERY enabled connection of the type is wired (pre-v2 a
   * `find` wired only the first one).
   */
  private retroWireConnectorType(type: string): void {
    if (!this.roleStore) return;
    for (const orch of this.listActive()) {
      if (orch.status !== 'running') continue;
      const roleId = orch.roleId;
      if (!roleId) continue;
      const role = this.roleStore.get(roleId);
      const connectors = (role?.connectors ?? []).filter(
        (c) => c.type === type && isConnectorEnabled(c),
      );
      for (const connector of connectors) {
        if (this.connectorRegistry?.isBound(orch.id, connector.id)) continue;
        this.subscribeConnector(orch, connector);
        log.info({
          event: 'spawner.connector_retro_wired',
          orchId: orch.id,
          type,
          connectorId: connector.id,
        });
      }
    }
  }

  /**
   * Differential HOT re-wire of every live team of `roleId` after its
   * connections changed (decision 4): subscribe the new ones, unsubscribe the
   * removed/disabled ones, re-subscribe those whose type+config changed (a new
   * token or channel), and update the live record of the others in place.
   * Per-connection operations are chained (unsubscribe THEN subscribe) so a
   * provider never sees the new binding before the old one is gone. Never
   * throws.
   */
  rewireRole(roleId: string): void {
    const registry = this.connectorRegistry;
    if (!registry || !this.roleStore) return;
    let role: Role | null = null;
    try {
      role = this.roleStore.get(roleId);
    } catch {
      role = null;
    }
    // A DELETED role leaves its live teams as they are (the UI promises
    // "existing orchestrators are not affected" — M4).
    if (!role) return;
    const desired = new Map<string, Connector>();
    for (const c of role.connectors) if (isConnectorEnabled(c)) desired.set(c.id, c);
    for (const orch of this.listActive()) {
      if (orch.roleId !== roleId || orch.status !== 'running') continue;
      try {
        const current = this.wired.get(orch.id) ?? new Map<string, WiredConnection>();
        for (const [cid, w] of [...current]) {
          if (desired.has(cid)) continue;
          current.delete(cid);
          w.state.revoked = true;
          void registry.unsubscribe(orch.id, cid);
          log.info({ event: 'spawner.connector_unwired', orchId: orch.id, connectorId: cid, type: w.type });
        }
        for (const [cid, c] of desired) {
          const w = current.get(cid);
          if (w && w.fingerprint === Spawner.connectorFingerprint(c) && registry.isBound(orch.id, cid)) {
            w.state.connector = c; // live fields (allow-list, inbound, label…)
            continue;
          }
          if (w) {
            // Config changed, or the previous subscribe failed (e.g. a refused
            // second v1 connection whose sibling is now gone — I5): detach,
            // then re-subscribe the CURRENT config. The registry runs both in
            // order on this connection's chain, and re-checks `isCurrent`
            // before binding, so a later edit or a destroy always wins (I3).
            w.state.revoked = true;
            current.delete(cid);
            void registry.unsubscribe(orch.id, cid);
            this.subscribeConnector(orch, c);
            log.info({ event: 'spawner.connector_rewired', orchId: orch.id, connectorId: cid, type: c.type });
            continue;
          }
          this.subscribeConnector(orch, c);
          log.info({ event: 'spawner.connector_wired_hot', orchId: orch.id, connectorId: cid, type: c.type });
        }
      } catch (err) {
        log.warn({
          event: 'spawner.connector_rewire_failed',
          orchId: orch.id,
          roleId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * The role connections a lead can talk through (enabled, provider
   * registered) — the preamble's « connections » section. Never throws.
   */
  connectionSummariesFor(roleId: string | null): Array<{ id: string; type: string; label?: string }> {
    if (!roleId || !this.roleStore || !this.connectorRegistry) return [];
    try {
      const role = this.roleStore.get(roleId);
      return (role?.connectors ?? [])
        .filter((c) => isConnectorEnabled(c) && this.connectorRegistry!.has(c.type))
        .map((c) => ({ id: c.id, type: c.type, ...(c.label ? { label: c.label } : {}) }));
    } catch {
      return [];
    }
  }

  /**
   * Live status of a role's connections over its running teams
   * (`GET /roles/:id/connectors/status`): per connection, how many teams and
   * how many of them per status (`ready`, `connecting`, `error`, `unbound`),
   * plus the distinct reasons of the `error` ones (`errors`, absent when none —
   * e.g. « invalid bot token », « the bot is not a member of the channel »).
   */
  connectorStatusForRole(
    roleId: string,
  ): Record<string, { teams: number; statuses: Record<string, number>; errors?: string[] }> {
    const out: Record<string, { teams: number; statuses: Record<string, number>; errors?: string[] }> = {};
    const registry = this.connectorRegistry;
    if (!registry || !this.roleStore) return out;
    const role = this.roleStore.get(roleId);
    if (!role) return out;
    const teams = this.listActive().filter((o) => o.roleId === roleId && o.status === 'running');
    for (const c of role.connectors) {
      const entry: { teams: number; statuses: Record<string, number>; errors?: string[] } = {
        teams: teams.length,
        statuses: {},
      };
      const errors = new Set<string>();
      for (const orch of teams) {
        const st = isConnectorEnabled(c) ? registry.status(orch.id, c.id, c.type) : 'unbound';
        entry.statuses[st] = (entry.statuses[st] ?? 0) + 1;
        if (st === 'error') {
          // A plugin's `failure()` is untrusted data: only a non-empty string counts.
          const why: unknown = registry.failure(orch.id, c.id);
          if (typeof why === 'string' && why.length > 0) errors.add(why.slice(0, 300));
        }
      }
      if (errors.size > 0) entry.errors = [...errors].slice(0, 3);
      out[c.id] = entry;
    }
    return out;
  }

  /**
   * The live connection record wired for `(orchId, connectorId)`, or null.
   * Read by the MCP `connector.*` tools and the approval / notification
   * fan-outs so they act on exactly what is bound.
   */
  wiredConnection(orchId: string, connectorId: string): Connector | null {
    return this.wired.get(orchId)?.get(connectorId)?.state.connector ?? null;
  }

  /** Every connection wired for `orchId` (live records). */
  wiredConnections(orchId: string): Connector[] {
    const m = this.wired.get(orchId);
    return m ? [...m.values()].map((w) => w.state.connector) : [];
  }

  /**
   * Detach an orchestrator from every connector provider (destroy / hide /
   * restart). Routes through the connector registry when present (covers Discord
   * + plugin connectors); otherwise falls back to the raw Discord pool for the
   * back-compat path where only a pool was injected.
   */
  private unsubscribeConnectors(orchId: string): void {
    for (const w of this.wired.get(orchId)?.values() ?? []) w.state.revoked = true;
    this.wired.delete(orchId);
    if (this.connectorRegistry) {
      void this.connectorRegistry.unsubscribeAll(orchId);
      return;
    }
    void this.discordBotPool?.unsubscribeOrch(orchId);
  }

  /**
   * Pick the notifier to attach to a new orchestrator (connectors v2 §4.6).
   *
   * A team with a role gets a `ConnectorFanoutNotifier`: every system
   * notification goes to EVERY enabled connection of the role whose `notify`
   * covers it (Discord: webhook embed first, bot text second; plugins:
   * `provider.notify` or a formatted `send`), in parallel and time-bounded, with
   * the instance notifier as the fallback when no connection delivers — which
   * is also what a team without a role, or a role without connections, gets.
   *
   * Without a connector registry (unit tests, embedders), the pre-v2 rule
   * stands: the role's first Discord webhook, else the instance notifier.
   */
  private notifierFor(role: Role | null): Notifier {
    if (!role) return this.notifier;
    if (this.connectorRegistry && this.roleStore) {
      const roleStore = this.roleStore;
      return new ConnectorFanoutNotifier({
        roleId: role.id,
        getRole: (id) => roleStore.get(id),
        registry: this.connectorRegistry,
        fallback: this.notifier,
        publicUrl: this.config.publicUrl,
      });
    }
    const discord = role.connectors.find((c) => isDiscordConnector(c) && isConnectorEnabled(c));
    const webhookUrl = discord ? connectorString(discord, 'webhookUrl') : undefined;
    if (!webhookUrl) return this.notifier;
    return new DiscordWebhookNotifier({
      webhookUrl,
      projectName: this.config.projectName,
      publicUrl: this.config.publicUrl,
    });
  }

  create(spec: OrchestratorInit, opts: StartOptions = {}): SpawnerCreateResult {
    const active = this.listActive().length;
    if (active >= this.config.maxOrchestrators) {
      throw new SpawnerError(
        `max orchestrators (${this.config.maxOrchestrators}) reached`,
        'MAX_ORCHESTRATORS',
        429,
      );
    }

    // Load the role (if any) so we can pick a notifier and know how many
    // initial workers to spawn. A missing/deleted role is non-fatal — the
    // orchestrator still gets created with the global notifier and 0
    // initial workers. The HTTP layer is responsible for validating roleId
    // upfront, so by this point the only reason for a missing role would
    // be a race with deletion or a programmatic caller passing junk.
    let role: Role | null = null;
    if (spec.roleId && this.roleStore) {
      role = this.roleStore.get(spec.roleId);
      if (!role) {
        log.warn({
          event: 'spawner.role_missing',
          roleId: spec.roleId,
          note: 'continuing with global notifier and no initial workers',
        });
      }
    }

    const effectiveNotifier = this.notifierFor(role);

    const orch = new Orchestrator(spec, this.config, {
      notifier: effectiveNotifier,
      persistence: this.persistence,
      providerRegistry: this.providerRegistry,
      execHosts: this.execHosts,
      execHostTunnels: this.execHostTunnels,
      execHostDefaultFor: (roleId) => this.execHostDefaultFor(roleId),
      execHostLoad: (hostId) => this.liveSessionsOnHost(hostId),
      execHostAllowFor: (roleId) => this.execHostAllowFor(roleId),
      // Monitoring — model context limits for the context-usage gauges.
      modelCatalogue: this.modelCatalogue,
      callLedger: this.callLedger,
      // KILL UI flow on the lead: when the operator clicked KILL we ask the
      // orchestrator to call us back once it reaches terminal, so we can soft
      // delete the whole team from the map in one shot.
      onHideRequested: (id) => {
        this.hideOrchestrator(id);
      },
      ...(this.pluginTools ? { pluginTools: this.pluginTools } : {}),
      ...(this.features ? { features: this.features } : {}),
      ...(this.taskboard ? { taskboard: this.taskboard } : {}),
      // Connectors v2 — the lead's preamble lists the role connections.
      connections: () => this.connectionSummariesFor(spec.roleId ?? null),
      // docs/auto-compact.md D6/D7 — the per-role auto-compact threshold,
      // resolved LIVE at every idle boundary (see `autoCompactThresholdFor`).
      autoCompact: {
        thresholdPctFor: (roleId, sessionType) => this.autoCompactThresholdFor(roleId, sessionType),
      },
      // docs/outils-par-role.md — per-role built-in tool allow-list, read at spawn.
      toolPolicy: {
        builtinToolsFor: (roleId, sessionType) => this.builtinToolsFor(roleId, sessionType),
      },
      skills: (orchestratorId, sessionId, hostId) =>
        this.resolveSkillsFor(spec.roleId ?? null, orchestratorId, sessionId, hostId),
    });
    this.orchestrators.set(orch.id, orch);
    eventBus.emitEvent({
      kind: 'orchestrator.created',
      orchestratorId: orch.id,
      payload: orch.toView(),
    });
    // Persist the orchestrator NOW (before lead spawn) so the row exists in
    // case the lead spawn itself crashes the process.
    this.persistence.writeOrchestrator(orch);
    let lead: Session;
    try {
      lead = orch.start(opts);
    } catch (err) {
      // The lead could not even be BUILT (exec host unknown / disabled /
      // unavailable, plan §3): no PTY exists, nothing to stop. Take the team
      // back out rather than leave a `starting` ghost in the map and the DB.
      this.orchestrators.delete(orch.id);
      this.persistence.db.hideOrchestrator(orch.id);
      throw err;
    }
    // Persist the lead after `start()` mints it (and may have flipped the
    // orchestrator to `failed`).
    this.persistence.writeSession(lead, { force: true });
    this.persistence.writeOrchestrator(orch);

    // Subscribe the orch to its role's connectors (if any) as soon as the lead
    // is up. Skipped silently when no provider is registered for a type —
    // webhook notifications remain unaffected either way.
    if (orch.status === 'running') this.wireConnectors(orch, role);

    // Spawn N initial workers if the role asks for them. Lead failure is
    // non-recoverable — skip spawning workers in that case. WorkerCapError
    // stops the loop without failing the whole orchestrator creation.
    if (role && role.workerCount && role.workerCount > 0 && orch.status === 'running') {
      for (let i = 0; i < role.workerCount; i++) {
        try {
          orch.addWorker({
            name: `${orch.name}-worker-${i + 1}`,
            role: orch.role,
            prompt: '',
            // cwd / model / effort / permissionMode all default to the
            // orchestrator's defaults inside addWorker().
            skipSpawn: opts.skipSpawn,
          });
        } catch (err) {
          if (err instanceof WorkerCapError) {
            log.warn({
              event: 'spawner.initial_workers_capped',
              orchId: orch.id,
              roleId: role.id,
              requested: role.workerCount,
              spawned: i,
            });
            break;
          }
          log.warn({
            event: 'spawner.initial_worker_failed',
            orchId: orch.id,
            roleId: role.id,
            index: i,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return { orchestrator: orch, lead };
  }

  /**
   * docs/auto-compact.md D6/D7 + §8.2 — the auto-compact threshold, in percent,
   * for one kind of agent of a team of role `roleId`. The single body behind
   * `OrchestratorDeps.autoCompact.thresholdPctFor` at both `new Orchestrator`
   * sites (create and resume), so the two can never resolve differently.
   *
   *   - lead   → `role.autoCompactPct ?? config.autoCompactPct` (35 by default);
   *   - worker → `role.workerAutoCompactPct ?? config.workerAutoCompactPct`
   *              (0 = OFF by default, v0.10.1).
   *
   * Read LIVE at every idle boundary, no cache on purpose: an operator editing
   * a role must see it apply at the next boundary of every agent of that role,
   * with no restart — this fleet runs 24/7. A null roleId, a deleted role or a
   * role that never set the field all fall back to the instance default of the
   * same kind; a store that THROWS is the Orchestrator's to catch (it falls
   * back the same way and keeps the boundary alive). `sessionType` defaults to
   * `'lead'`, the only kind a v0.10.0 caller knew.
   */
  private autoCompactThresholdFor(
    roleId: string | null,
    sessionType: SessionType = 'lead',
  ): number {
    const role = roleId ? this.roleStore?.get(roleId) : null;
    if (sessionType === 'worker') {
      return role?.workerAutoCompactPct ?? this.config.workerAutoCompactPct;
    }
    return role?.autoCompactPct ?? this.config.autoCompactPct;
  }

  /**
   * docs/outils-par-role.md — the BUILT-IN tool allow-list (claude `--tools`)
   * for one kind of agent of a team of role `roleId`: `role.leadTools` or
   * `role.workerTools`. `null` (no role, deleted role, field unset) = every
   * tool. Read at each spawn, never cached.
   */
  /**
   * The role-level default exec host (plan §3), read LIVE at each spawn like
   * the tool policy. `null` = no role, deleted role, or no choice on it.
   */
  execHostDefaultFor(roleId: string | null): string | null {
    const role = roleId ? this.roleStore?.get(roleId) : null;
    return role?.defaultExecHost ?? null;
  }

  /**
   * The role-level `team.spawn_worker` host allow-list (plan §4.5), read LIVE.
   * `null` = no role, or the role does not say.
   */
  execHostAllowFor(roleId: string | null): readonly string[] | null {
    const role = roleId ? this.roleStore?.get(roleId) : null;
    return role?.execHostAllow ?? null;
  }

  /** Live sessions on `hostId` across every team (the host's `maxAgents` cap). */
  liveSessionsOnHost(hostId: string): number {
    let n = 0;
    for (const orch of this.orchestrators.values()) n += orch.liveSessionsOnHost(hostId);
    return n;
  }

  /**
   * Provider availability AS SEEN FROM `hostId` (plan §4.6): the built-in
   * host's cache, or a per-host one, built lazily and rebuilt when the host's
   * definition changes. On a remote host every probe first needs the host
   * usable (`ensureReady`, which also runs the full check on a cold host), a
   * binary the last check did not find is unavailable without another round
   * trip, and opencode / kilo are unavailable by design. Throws `ExecHostConfigError`
   * for an unknown host.
   */
  providerAvailabilityFor(hostId: string | null | undefined): ProviderAvailabilityCache {
    const id = hostId ?? BUILTIN_EXEC_HOST_ID;
    if (id === BUILTIN_EXEC_HOST_ID) return this.providerAvailability;
    const host = this.execHosts.get(id);
    if (!host) throw new ExecHostConfigError(id, 'unknown exec host');
    const cached = this._hostAvailability.get(id);
    if (cached && cached.host === host) return cached.cache;
    const tunnels = this.execHostTunnels;
    const registry = this.execHosts;
    const cache = new ProviderAvailabilityCache({
      registry: this.providerRegistry,
      config: this.config,
      host,
      gate: async (providerId) => {
        if (!canRunOnRemoteExecHost(providerId)) {
          return { available: false, reason: `${providerId} cannot run on a remote exec host ('${id}')` };
        }
        try {
          await tunnels.ensureReady(host);
        } catch (err) {
          return {
            available: false,
            reason: `exec host '${id}' is unavailable: ${err instanceof ExecHostUnavailableError ? err.reason : String(err)}`,
          };
        }
        const binary = this.providerRegistry.get(providerId)?.binary;
        const seen = binary ? registry.health(id).details?.binaries[binary] : undefined;
        if (seen && seen.path === null) {
          return {
            available: false,
            reason: `\`${binary}\` is not on PATH on exec host '${id}' (bash -lc)`,
          };
        }
        return null;
      },
    });
    this._hostAvailability.set(id, { host, cache });
    return cache;
  }

  /**
   * Await a user-defined host's readiness (master + prepare) before a
   * synchronous spawn on it, then its model list: the spawn resolves codex's
   * default model and family aliases against THAT host's account, and a cold
   * list (first spawn after boot) would fall back to a model the account may
   * refuse. The list wait is capped (`MODEL_CATALOGUE_COLD_WAIT_MS`) and never
   * throws. No-op for the built-in host. Throws `ExecHostConfigError`
   * (unknown / disabled) or `ExecHostUnavailableError`.
   */
  async prepareExecHost(hostId: string | null | undefined): Promise<void> {
    const host = this.execHosts.require(hostId);
    await this.execHostTunnels.ensureReady(host);
    if (isRemoteExecHost(host)) {
      try {
        await this.modelCatalogue?.resolveHost(host);
      } catch {
        /* the spawn falls back to the pins, as before */
      }
    }
  }

  builtinToolsFor(roleId: string | null, sessionType: SessionType): string[] | null {
    const role = roleId ? this.roleStore?.get(roleId) : null;
    if (!role) return null;
    return (sessionType === 'worker' ? role.workerTools : role.leadTools) ?? null;
  }

  /**
   * docs/outils-par-role.md — the team-comms allow-list for one kind of agent
   * of a team of role `roleId` (`role.leadMcpTools` / `role.workerMcpTools`),
   * `null` = every tool. Called by the MCP server on EVERY request (it rebuilds
   * its tool set per request), so an edit applies to the next tool listing.
   */
  mcpToolsFor(roleId: string | null, sessionType: SessionType): string[] | null {
    const role = roleId ? this.roleStore?.get(roleId) : null;
    if (!role) return null;
    return (sessionType === 'worker' ? role.workerMcpTools : role.leadMcpTools) ?? null;
  }

  /** Resolve the skills active for a session — the per-spawn preamble thunk. */
  private resolveSkillsFor(
    roleId: string | null,
    orchestratorId: string,
    sessionId: string,
    hostId?: string,
  ): readonly SkillFragment[] {
    return this.skills
      ? this.skills.resolveForSession(roleId, orchestratorId, sessionId, hostId)
      : [];
  }

  get(id: string): Orchestrator | undefined {
    return this.orchestrators.get(id);
  }

  list(): Orchestrator[] {
    return Array.from(this.orchestrators.values());
  }

  listActive(): Orchestrator[] {
    return this.list().filter((o) => o.status !== 'stopped' && o.status !== 'failed');
  }

  /**
   * Soft-delete a terminal orchestrator. The DB row gets `hidden_at`, all
   * sessions get cascade-hidden, and the in-memory entry is dropped. Returns
   * true if the orchestrator was found AND terminal; false otherwise.
   *
   * Callers must verify terminal status (`stopped` / `failed`) before
   * calling — a still-running orchestrator can't be hidden without first
   * stopping it (its sessions are live PTYs).
   */
  hideOrchestrator(id: string): boolean {
    const orch = this.orchestrators.get(id);
    if (orch) {
      if (orch.status !== 'stopped' && orch.status !== 'failed') return false;
      this.orchestrators.delete(id);
      // plan §8 risk 6 — the per-session dirs of a removed team's sessions on
      // a user-defined host leave that host's disk. No-op for built-in ones.
      for (const s of orch.listSessions()) s.cleanupHostArtifacts();
    }
    // Drop any connector subscription so a recycled orch id with a different
    // role can't piggyback on a stale channel binding.
    this.unsubscribeConnectors(id);
    // Whether or not the in-memory row was present, flip the DB rows.
    // history-only orchestrators (server restarted, never re-added to the
    // Map) still need to be hidable.
    return this.persistence.db.hideOrchestrator(id);
  }

  /**
   * Idempotent: returns true if it was running and is now stopped, false if no-op.
   *
   * `opts.hideAfterExit` flips the orchestrator's hide-on-terminal flag so the
   * team disappears from the map as soon as the lead PTY exits — used by the
   * desktop KILL button on a lead (collapses the legacy stop-then-remove
   * two-click flow into one).
   */
  destroy(id: string, reason = 'user', opts: { hideAfterExit?: boolean } = {}): boolean {
    const orch = this.orchestrators.get(id);
    if (!orch) {
      // History-only orchestrator (server restart dropped the in-memory entry
      // but the row is still in SQLite). Honour `hideAfterExit` here too —
      // `hideOrchestrator` handles the history-row case via the DB fallback.
      if (opts.hideAfterExit) this.hideOrchestrator(id);
      return false;
    }
    if (opts.hideAfterExit) orch.setHideOnExit(true);
    if (orch.status === 'stopped' || orch.status === 'failed') {
      // Already terminal — fire the hide immediately so callers using
      // `hideAfterExit` get the expected outcome regardless of timing.
      if (opts.hideAfterExit) this.hideOrchestrator(id);
      return false;
    }
    orch.stop(reason);
    // Stop forwarding connector messages to a terminating lead.
    this.unsubscribeConnectors(id);
    eventBus.emitEvent({
      kind: 'orchestrator.destroyed',
      orchestratorId: id,
      payload: { reason },
    });
    return true;
  }

  /**
   * Process-shutdown only — tear down every orchestrator's PTYs without
   * marking the rows as 'stopping'. The DB therefore carries each orch
   * into the next boot as 'running', so `loadResumableState()` picks it
   * up via the normal auto-resume path. Operator-initiated stops go
   * through `destroy()` → `orch.stop()` and continue to land in 'stopping'.
   */
  shutdownAll(reason = 'shutdown'): void {
    for (const orch of this.orchestrators.values()) {
      try {
        orch.shutdownForRestart(reason);
      } catch (err) {
        log.error({
          event: 'orchestrator.stop_failed',
          orchId: orch.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** Counters for /health. */
  counters(): {
    orchestratorsActive: number;
    sessionsActive: number;
    sessionsWaiting: number;
    /** S5 — sessions paused via SIGSTOP. Excluded from sessionsActive. */
    sessionsPaused: number;
  } {
    let sessionsActive = 0;
    let sessionsWaiting = 0;
    let sessionsPaused = 0;
    const orchestratorsActive = this.listActive().length;
    for (const orch of this.orchestrators.values()) {
      for (const s of orch.listSessions()) {
        if (s.status === 'running' || s.status === 'starting') sessionsActive++;
        if (s.status === 'waiting') sessionsWaiting++;
        if (s.status === 'paused') sessionsPaused++;
      }
    }
    return { orchestratorsActive, sessionsActive, sessionsWaiting, sessionsPaused };
  }

  /** Find a session across all orchestrators. */
  findSession(sessionId: string): { orchestrator: Orchestrator; session: Session } | null {
    for (const orch of this.orchestrators.values()) {
      const s = orch.getSession(sessionId);
      if (s) return { orchestrator: orch, session: s };
    }
    return null;
  }

  // --- update_system D.5 / D.6 — warn the leads, then survive -------------

  /**
   * Warn EVERY live team's lead that something is about to interrupt it
   * (container recreation, in practice), and give it a real chance to react.
   *
   * Why this exists instead of `broadcastToLeadsFromExternal`: that helper
   * injects the PTY wake-up only when the lead happens to be idle at that
   * exact instant, and never retries. A lead mid-turn — i.e. every team worth
   * warning — gets a mailbox row and nothing else, forever. Here each lead
   * gets an ARMED notice (`Session.armNotice`) that keeps waiting for a real
   * idle boundary until the deadline.
   *
   * Two things are delivered per team, and they are not redundant:
   *  1. a mailbox message with a **pre-minted id** — the read receipt. Its
   *     disappearance from `mailbox.peek()` is the only honest proof an agent
   *     consumed it (see `leadNoticeStatus`).
   *  2. the armed PTY notice — what actually makes the agent look.
   *
   * The result array is the caller's handle: poll it through
   * `leadNoticeStatus()` to render the countdown screen, persist the final
   * status array as the run's `teams_warned`. Field names match that schema.
   *
   * Never throws: one unreachable team must not abort the warning round.
   */
  warnLeads(
    text: string,
    opts: { deadlineMs: number; idleMs?: number; from?: string },
  ): LeadWarning[] {
    const idleMs = opts.idleMs ?? this.config.idleThresholdMs;
    const from = opts.from ?? 'system';
    // A new round supersedes the previous one (the leads' own `armNotice`
    // does the same). Also bounds this map to one round's worth of entries.
    this._leadNotices.clear();
    const out: LeadWarning[] = [];
    for (const orch of this.listActive()) {
      const lead = orch.lead;
      if (!lead) continue;
      const st = lead.status;
      // Same activity predicate as `messaging.isActive`: `paused` is included
      // on purpose — the mailbox row is still worth queueing, and the refused
      // `armNotice` below correctly reports it as never warned.
      if (st !== 'running' && st !== 'waiting' && st !== 'starting' && st !== 'paused') continue;

      const noticeId = randomUUID();
      // Snapshot BEFORE the push: from here on, any increase means an agent
      // drained this lead's inbox while our notice was sitting in it.
      const readBaseline = orch.mailbox.readCount(lead.id);
      let queued = false;
      try {
        const res = orch.mailbox.push(lead.id, { id: noticeId, from, content: text });
        emitMailboxMessage(orch.id, from, lead.id);
        queued = true;
        if (res.dropped) {
          // The inbox was already at cap, so our push evicted the oldest
          // message. Ours survives (drop-oldest), but the queue now sits AT
          // the cap, which is exactly the state where later traffic can evict
          // ours in turn. `leadNoticeStatus` detects that and re-pushes.
          log.warn({
            event: 'warn_leads.inbox_saturated',
            orchId: orch.id,
            leadId: lead.id,
            queueSize: res.queueSize,
          });
        }
      } catch (err) {
        log.warn({
          event: 'warn_leads.push_failed',
          orchId: orch.id,
          leadId: lead.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      let armed = false;
      try {
        armed = lead.armNotice(text, { idleMs, deadlineMs: opts.deadlineMs, id: noticeId });
      } catch (err) {
        log.warn({
          event: 'warn_leads.arm_failed',
          orchId: orch.id,
          leadId: lead.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      this._leadNotices.set(noticeId, { text, from, readBaseline });
      out.push({
        orch_id: orch.id,
        orch_name: orch.name,
        lead_id: lead.id,
        notice_id: noticeId,
        armed,
        queued,
      });
    }
    log.info({
      event: 'warn_leads.round',
      teams: out.length,
      armed: out.filter((w) => w.armed).length,
      deadlineMs: opts.deadlineMs,
      idleMs,
    });
    return out;
  }

  /**
   * Current delivery status of a `warnLeads()` round. Safe to call as often
   * as the UI needs (it is a peek + a field read; no I/O).
   *
   * `read` is a genuine consumption signal, not a proxy. It needs BOTH halves
   * of the evidence, and neither alone is enough:
   *
   *  1. **Our id left the inbox.** Necessary: while the row is still queued,
   *     nothing has taken it.
   *  2. **`Mailbox.readCount()` went up.** Sufficient to name the culprit. A
   *     draining `Mailbox.read()` is the only thing that bumps it, and its
   *     only production callers are the MCP `team.read_inbox` tool and the
   *     plugin API — both mean an AGENT. The UI polls `peek()`, which is
   *     non-destructive and invisible here.
   *
   * Half (2) is not redundant, it is the correction of a real lie. An empty
   * queue is NOT evidence of a read: `Orchestrator.stop()` and
   * `shutdownForRestart()` both call `mailbox.clearAll()`, so the single most
   * likely event of an update window — the lead dying — used to erase the row
   * and leave `leadNoticeStatus` reporting `state: 'read'` for an agent that
   * never saw the message. That is precisely the falsehood the pre-minted id
   * exists to prevent, and inferring it from an ABSENCE let it back in
   * through another door. We now observe the `read()` call itself, so a wipe,
   * an eviction or a session teardown can never be mistaken for a delivery.
   *
   * The DB `delivered_at` column remains deliberately unused for the same
   * reason, one layer down: `clearAll()` stamps it too.
   *
   * The remaining way a message can vanish is the drop-oldest cap eviction,
   * and it stays distinguishable exactly as before: an eviction only ever
   * happens AT the cap and leaves the queue sitting at the cap, so an absent
   * id + no observed read + a full queue means "evicted", and we re-push it
   * with the same id so a later real read is still observable.
   */
  leadNoticeStatus(warnings: LeadWarning[]): LeadWarningStatus[] {
    return warnings.map((w) => {
      const orch = this.orchestrators.get(w.orch_id);
      const lead = orch?.getSession(w.lead_id) ?? null;
      // Only trust an outcome that belongs to OUR notice: a later `armNotice`
      // replaces the session's notice state wholesale.
      const ns = lead?.noticeState ?? null;
      const signalled = ns !== null && ns.id === w.notice_id && ns.outcome === 'fired';

      // The round's bookkeeping. Absent ⇒ this handle is not the live round
      // (superseded, cancelled, or replayed in a later process), so we have no
      // baseline to compare against and must not claim a read.
      const carried = this._leadNotices.get(w.notice_id);
      let read = false;
      if (orch && carried) {
        const queue = orch.mailbox.peek(w.lead_id);
        if (!queue.some((m) => m.id === w.notice_id)) {
          if (orch.mailbox.readCount(w.lead_id) > carried.readBaseline) {
            // An agent drained this inbox after we queued the notice, and the
            // notice is gone with it. This is the only path to `read: true`.
            read = true;
          } else if (queue.length >= this.config.maxInboxSize) {
            // Gone with no read behind it, and the queue is at the cap:
            // evicted by inbox pressure. Self-heal so the next poll can still
            // observe a real read, and stay at `read: false`.
            try {
              orch.mailbox.push(w.lead_id, {
                id: w.notice_id,
                from: carried.from,
                content: carried.text,
              });
              log.warn({
                event: 'warn_leads.notice_evicted_repushed',
                orchId: w.orch_id,
                leadId: w.lead_id,
                queueSize: queue.length,
              });
            } catch {
              /* best-effort — the armed PTY notice is the primary channel */
            }
          }
          // Otherwise: gone, below the cap, and nobody read anything — the
          // mailbox was wiped out from under the notice (lead exit →
          // `stop()`, or `shutdownForRestart()`). Stays `read: false`, so the
          // lead is recorded as `queued_unread` / `never_idle` per what
          // actually reached it.
        }
      }
      // A team that vanished from the live map (destroyed mid-window) has no
      // queue to consume from and no PTY left to signal: report it as never
      // warned rather than inventing a read.
      const state = deriveLeadNoticeState({ read, signalled });
      return { ...w, signalled, read, state };
    });
  }

  /**
   * Drop the armed notices of a round (operator cancelled the update). The
   * mailbox rows are left alone on purpose — the lead was genuinely told
   * something was coming, and a message it may already have read must not be
   * retracted from under it.
   */
  cancelLeadNotices(warnings: LeadWarning[]): number {
    let cancelled = 0;
    for (const w of warnings) {
      const lead = this.orchestrators.get(w.orch_id)?.getSession(w.lead_id);
      const ns = lead?.noticeState ?? null;
      // Only cancel a notice that is still ours and still pending.
      if (lead && ns !== null && ns.id === w.notice_id && lead.cancelNotice()) cancelled++;
      this._leadNotices.delete(w.notice_id);
    }
    return cancelled;
  }

  /**
   * update_system D.6 — snapshot the teams that are alive RIGHT NOW, in a
   * shape the caller persists BEFORE triggering anything destructive.
   *
   * This must not be reconstructed from DB rows afterwards, and that is the
   * whole point: `loadResumableState()` flips every candidate to
   * `interrupted` BEFORE returning it, `listResumableOrchestrators()` only
   * selects `starting|running`, and a failed resume leaves the row
   * `interrupted`. By the time anyone asks "which teams should have come
   * back?", the database no longer knows. This snapshot does.
   */
  snapshotLiveTeams(): TeamSnapshotEntry[] {
    return this.listActive().map((orch) => ({
      orch_id: orch.id,
      orch_name: orch.name,
      lead_id: orch.leadSessionId,
    }));
  }

  /**
   * update_system D.6 — diff a `snapshotLiveTeams()` against what is actually
   * live now (post-restart). Drives the post-update screen and its "restart
   * the teams" button.
   *
   * `back` means: the orchestrator is in the live map, not terminal, and has
   * a lead session that is not terminal either. Anything else is a casualty,
   * with `reason` saying which kind — an operator needs to tell "the team
   * never came back at all" from "it came back but its lead died on spawn"
   * (the classic resumed-lead-dies-over-SSH failure).
   *
   * Note `lead_id_now`: a resume reuses the persisted lead id, whereas a
   * fresh restart-in-place mints a new one, so a differing id is normal and
   * not an error.
   */
  reconcileTeams(snapshot: TeamSnapshotEntry[]): TeamReconciliation {
    const teams = snapshot.map((entry): TeamReconcileEntry => {
      const orch = this.orchestrators.get(entry.orch_id);
      if (!orch) {
        return { ...entry, back: false, status: null, lead_id_now: null, reason: 'absent' };
      }
      const status = orch.status;
      const lead = orch.lead;
      const base = { ...entry, status, lead_id_now: orch.leadSessionId };
      if (status === 'stopped' || status === 'failed' || status === 'stopping') {
        return { ...base, back: false, reason: 'not_running' };
      }
      if (!lead) return { ...base, back: false, reason: 'no_lead' };
      const ls = lead.status;
      if (ls !== 'running' && ls !== 'waiting' && ls !== 'starting' && ls !== 'paused') {
        return { ...base, back: false, reason: 'lead_dead' };
      }
      return { ...base, back: true, reason: 'ok' };
    });
    return {
      teams,
      back: teams.filter((t) => t.back).length,
      missing: teams.filter((t) => !t.back).length,
    };
  }

  /**
   * Phase 8 — auto-resume entrypoint. Replays the `resumable[]` list from
   * `Persistence.loadResumableState()` to rebuild each team's
   * `Orchestrator` + Session PTYs with stable ids. The DB rows were already
   * flipped to 'interrupted' by the atomic guard upstream; a successful
   * `Orchestrator.resume()` UPSERTs them back to 'running'.
   *
   * Behaviour notes:
   *   - `maxOrchestrators` is NOT enforced — we honour what was running
   *     before the restart even if the cap has since been lowered. The cap
   *     still applies to future `create()` calls. A soft warn is logged
   *     when the cap is exceeded so operators notice.
   *   - Per-orch try/catch: one bad cwd / model can't break the rest.
   *   - `staggerMs` is honoured both between orchs AND between worker
   *     spawns inside an orch (see Orchestrator.resume), avoiding a 60-way
   *     contention on `/data/.claude-runtime`.
   */
  async resumeFromDb(
    rows: ResumableState['resumable'],
    opts: {
      staggerMs?: number;
      /**
       * update_system D.5 — banner prepended to each resumed LEAD's resume
       * notice (see `Orchestrator.resume`). The caller reads the in-flight
       * update run at boot and passes e.g. "the container was recreated to
       * apply v0.5.1". Absent ⇒ resume notices are unchanged.
       */
      resumeBanner?: string | null;
    } = {},
  ): Promise<{ resumed: number; failed: Array<{ id: string; error: string }> }> {
    const staggerMs = opts.staggerMs ?? this.config.resumeStaggerMs ?? 0;
    let resumed = 0;
    const failed: Array<{ id: string; error: string }> = [];

    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      if (!item) continue;
      const { orch: row, sessions } = item;

      // Soft cap: warn if we're going over `maxOrchestrators` but DO bring
      // the orch back up. Restoring fewer teams than were running before
      // surprises the operator more than a soft cap warning.
      if (this.orchestrators.size >= this.config.maxOrchestrators) {
        log.warn({
          event: 'resume.cap_exceeded',
          orchId: row.id,
          cap: this.config.maxOrchestrators,
          inFlight: this.orchestrators.size,
        });
      }

      // Find the lead session row — every orchestrator has at most one
      // lead (type='lead'). Workers are everything else.
      const leadRow = sessions.find((s: SessionRow) => s.type === 'lead');
      const workerRows = sessions.filter((s: SessionRow) => s.type === 'worker');
      if (!leadRow) {
        failed.push({ id: row.id, error: 'no lead session row in DB — cannot resume' });
        continue;
      }

      // Build a fresh OrchestratorInit from the persisted row so the
      // constructor has everything it needs (including the preserved id,
      // createdAt, and resumeCount).
      const init: OrchestratorInit = {
        id: row.id,
        createdAt: row.created_at,
        resumeCount: row.resume_count,
        name: row.name,
        role: row.role,
        roleId: row.role_id,
        defaultModel: row.default_model,
        defaultEffort: row.default_effort as EffortLevel,
        defaultPermissionMode: row.default_permission_mode as PermissionMode,
        defaultProvider: row.default_provider,
        defaultExecHost: row.default_exec_host ?? null,
        execHostAllow: parseHostList(row.exec_host_allow),
        leadPreamble: row.lead_preamble,
        workerPreamble: row.worker_preamble,
        lead: {
          cwd: leadRow.cwd,
          prompt: leadRow.initial_prompt ?? '',
          preamble: row.lead_preamble,
        },
      };

      const role = row.role_id && this.roleStore ? this.roleStore.get(row.role_id) : null;
      const effectiveNotifier = this.notifierFor(role);
      const orch = new Orchestrator(init, this.config, {
        notifier: effectiveNotifier,
        persistence: this.persistence,
        providerRegistry: this.providerRegistry,
        execHosts: this.execHosts,
      execHostTunnels: this.execHostTunnels,
      execHostDefaultFor: (roleId) => this.execHostDefaultFor(roleId),
      execHostLoad: (hostId) => this.liveSessionsOnHost(hostId),
      execHostAllowFor: (roleId) => this.execHostAllowFor(roleId),
        modelCatalogue: this.modelCatalogue,
        callLedger: this.callLedger,
        onHideRequested: (id) => this.hideOrchestrator(id),
        ...(this.pluginTools ? { pluginTools: this.pluginTools } : {}),
        ...(this.features ? { features: this.features } : {}),
        ...(this.taskboard ? { taskboard: this.taskboard } : {}),
        connections: () => this.connectionSummariesFor(init.roleId ?? null),
        // docs/auto-compact.md D6/D7 — the per-role auto-compact threshold,
        // resolved LIVE at every idle boundary (see `autoCompactThresholdFor`).
        autoCompact: {
          thresholdPctFor: (roleId, sessionType) =>
            this.autoCompactThresholdFor(roleId, sessionType),
        },
        // docs/outils-par-role.md — per-role built-in tool allow-list, read at spawn.
        toolPolicy: {
          builtinToolsFor: (roleId, sessionType) => this.builtinToolsFor(roleId, sessionType),
        },
        skills: (orchestratorId, sessionId, hostId) =>
          this.resolveSkillsFor(init.roleId ?? null, orchestratorId, sessionId, hostId),
      });
      this.orchestrators.set(orch.id, orch);

      try {
        await orch.resume({ leadRow, workerRows, staggerMs, banner: opts.resumeBanner });
        resumed++;
        // Re-attach the role's connector subscriptions so a restarted server
        // keeps delivering channel messages to the rehydrated lead. The mailbox
        // is already rehydrated from `mailbox_messages`, so resumed orchs will
        // see both pre-restart and post-restart messages in order.
        this.wireConnectors(orch, role);
        eventBus.emitEvent({
          kind: 'orchestrator.created',
          orchestratorId: orch.id,
          payload: orch.toView(),
        });
        log.info({
          event: 'resume.orch_ok',
          orchId: orch.id,
          name: orch.name,
          workerCount: workerRows.length,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        failed.push({ id: row.id, error: errMsg });
        if (err instanceof ExecHostUnavailableError) {
          // The lead's exec host was down (plan §4.7): say so on the team row,
          // which the atomic guard already left `interrupted`.
          try {
            this.persistence.db.upsertOrchestrator({
              ...row,
              status: 'interrupted',
              stop_reason: 'host-unavailable',
              last_error: `host-unavailable: exec host '${err.hostId}': ${err.reason}`,
            });
          } catch {
            /* best-effort: the failure is logged below */
          }
        }
        // Drop the half-resumed orchestrator from the live map so the next
        // create() doesn't fail on cap. The DB row stays 'interrupted'
        // courtesy of the atomic guard — operator can manually retry later.
        this.orchestrators.delete(orch.id);
        log.warn({
          event: 'resume.orch_failed',
          orchId: orch.id,
          name: row.name,
          error: errMsg,
        });
      }

      // Inter-orch stagger so 10 leads + 50 workers don't all race for
      // `/data/.claude-runtime` and claude-cli startup at once.
      if (staggerMs > 0 && i < rows.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, staggerMs));
      }
    }

    return { resumed, failed };
  }

  /**
   * On-demand restart of a single terminal orchestrator — relaunches the team
   * IN PLACE: same id, name, role, config, preambles and `createdAt`, but a
   * brand-new lead session. Backs the desktop RESTART / REACTIVATE button so
   * the operator no longer has to KILL + create a brand-new team (which would
   * mint a new id and lose the team's identity/history).
   *
   * Why a fresh `start()` and NOT the auto-resume path: a *resumed* lead
   * re-runs claude with a "server restart" notice and — on the SSH transport —
   * reliably exits 1 within seconds (this is exactly why teams are found dead
   * after a host reboot). A *fresh* lead (identical to create-new-team) stays
   * up. So restart reuses `create()`, which also re-spawns the role's initial
   * workers and re-wires Discord. `resume_count` is bumped for the audit chip.
   *
   * Throws `SpawnerError`:
   *   - `NOT_FOUND` (404)       — no DB row for `id`.
   *   - `ALREADY_RUNNING` (409) — orch is live in the map and not terminal.
   *   - `NO_LEAD` (409)         — no lead session row to copy cwd/prompt from.
   */
  restartOrchestrator(id: string, opts: StartOptions = {}): Orchestrator {
    const live = this.orchestrators.get(id);
    if (live && live.status !== 'stopped' && live.status !== 'failed') {
      throw new SpawnerError(
        `orchestrator ${id} is ${live.status}; nothing to restart`,
        'ALREADY_RUNNING',
        409,
      );
    }

    const row = this.persistence.db.getOrchestrator(id);
    if (!row) {
      throw new SpawnerError(`orchestrator ${id} not found`, 'NOT_FOUND', 404);
    }

    // `listSessions` is ordered started_at ASC, so the LAST lead row is the
    // most recent incarnation — copy its cwd/prompt into the fresh lead.
    const leadRow = [...this.persistence.db.listSessions(id)]
      .reverse()
      .find((s) => s.type === 'lead');
    if (!leadRow) {
      throw new SpawnerError(
        `orchestrator ${id} has no lead session row — cannot restart`,
        'NO_LEAD',
        409,
      );
    }

    // Drop the stale terminal in-memory entry + its connector subs so `create()`
    // can rebuild under the same id without a key collision.
    if (live) this.orchestrators.delete(id);
    this.unsubscribeConnectors(id);

    const { orchestrator } = this.create(
      {
        id: row.id,
        createdAt: row.created_at,
        resumeCount: row.resume_count + 1,
        name: row.name,
        role: row.role,
        roleId: row.role_id,
        defaultModel: row.default_model,
        defaultEffort: row.default_effort as EffortLevel,
        defaultPermissionMode: row.default_permission_mode as PermissionMode,
        defaultProvider: row.default_provider,
        defaultExecHost: row.default_exec_host ?? null,
        execHostAllow: parseHostList(row.exec_host_allow),
        leadPreamble: row.lead_preamble,
        workerPreamble: row.worker_preamble,
        lead: {
          cwd: leadRow.cwd,
          prompt: leadRow.initial_prompt ?? '',
          preamble: row.lead_preamble,
        },
      },
      opts,
    );
    log.info({ event: 'spawner.orch_restarted', orchId: id, name: orchestrator.name });
    return orchestrator;
  }
}

// Re-export for callers that don't want to import from persistence directly.
export type { ResumableState } from '../orchestrator/persistence.js';
// Re-export so server/index.ts can pass it down without a separate import.
export type { SessionRow } from '../db/index.js';
