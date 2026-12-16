import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import {
  Session,
  type SessionInit,
  type SessionView,
  type SessionType,
  type ContextResetCommand,
} from './session.js';
import { Mailbox } from './mailbox.js';
import {
  buildPreamble,
  type ConnectionSummary,
  type PluginToolSummary,
  type SkillFragment,
} from './preamble.js';
import type { FeatureName } from '../features/registry.js';
import { emitMailboxMessage } from './messaging.js';
import {
  AUTO_COMPACT_INSTRUCTIONS,
  decideAutoCompact,
  type AutoCompactDecision,
  type AutoCompactInput,
} from './auto-compact.js';
import { eventBus } from '../../events.js';
import { withModule } from '../../logger.js';
import type { AgentProcess } from './agent-process.js';
import type { Config, EffortLevel, PermissionMode } from '../../config.js';
import type { Notifier } from '../notify/index.js';
import { NoOpNotifier } from '../notify/null.js';
import type { Persistence } from './persistence.js';
import { NoOpPersistence, sessionRowTokenSeed, sessionToRow } from './persistence.js';
import { computeOrchestratorHealth, type OrchestratorHealth } from './health.js';
import { makeMailboxPersistenceForOrch } from './mailbox-persistence.js';
import { buildResumeNotice } from './log-tail-reader.js';
import type { SessionRow } from '../db/index.js';
import {
  createLocalRangeReader,
  createLocalTailReader,
  createSshRangeReader,
  createSshTailReader,
  type ContextUsageWiring,
  type RolloutLister,
} from './context-usage.js';
import { createLocalRolloutLister, createSshRolloutLister } from './context-usage-codex.js';
import { CallLedger } from '../metrics/call-usage.js';
import { createBuiltinProviderRegistry } from '../providers/index.js';
import { modelContextLimit, modelCostRates, type ModelCatalogue } from '../providers/catalogue.js';
import { canRunOnRemoteExecHost, DEFAULT_PROVIDER_ID } from '../providers/ids.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { resolveAgentDefaults } from '../providers/resolve.js';
import type { AgentProvider } from '../providers/types.js';
import type { TaskboardStore } from '../taskboard/store.js';
import type { HostTunnels } from '../exec-hosts/tunnels.js';
import {
  BUILTIN_EXEC_HOST_ID,
  ExecHostCapacityError,
  ExecHostConfigError,
  ExecHostRegistry,
  ExecHostUnavailableError,
  hookTokenFor,
  hookUrlFor,
  isRemoteExecHost,
  isUsableHealth,
  isSshExecHost,
  ExecHostCwdError,
  mcpEndpointFor,
  requireAgentExecHost,
  resolveExecHostId,
  sessionRuntimeFor,
  type ExecHost,
} from '../exec-hosts/index.js';

const log = withModule('orchestrator');

/** `Session.stopReason` of an agent whose ssh link died (plan §4.7). */
const TRANSPORT_LOST = 'transport-lost';
/** Stop reason of a transport-lost session whose in-place resume gave up. */
const TRANSPORT_RESUME_ABANDONED = 'transport-lost-abandoned';
/** Stop reason of a session whose exec host was down when it should have (re)started. */
const HOST_UNAVAILABLE = 'host-unavailable';
const HOST_UNAVAILABLE_ABANDONED = 'host-unavailable-abandoned';
/** Delays between in-place resume attempts after a transport loss. */
const TRANSPORT_RESUME_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000, 30_000, 60_000];
/** Past this, a transport-lost session stays `interrupted` (a lead stops its team). */
const TRANSPORT_RESUME_GIVE_UP_MS = 30 * 60_000;
/**
 * After a requested stop of a remote session, how long its agent gets to exit
 * on its own (the same grace as `Session.stop`) before the orphan kill runs.
 */
export const STOP_ORPHAN_KILL_DELAY_MS = 5_000;
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['exited', 'killed', 'failed', 'interrupted']);

/** The monitoring readers of the sessions on one exec host. */
interface TranscriptReaders {
  readTail: ContextUsageWiring['readTail'];
  readRange: ContextUsageWiring['readRange'];
  listRollouts: RolloutLister;
}

export type OrchestratorStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';
export type { OrchestratorHealth } from './health.js';
export { computeOrchestratorHealth } from './health.js';

export interface OrchestratorInit {
  name: string;
  role: string;
  /** Optional FK into the `roles` table. Stored as denormalized label in `role`. */
  roleId?: string | null;
  defaultModel: string;
  defaultEffort: EffortLevel;
  defaultPermissionMode: PermissionMode;
  /**
   * Provider id every session of this team inherits unless it names its own.
   * Optional so pre-multi-provider callsites keep compiling; it then falls
   * back to `config.defaultProvider` (itself `'claude'` by default).
   */
  defaultProvider?: string;
  /**
   * Exec host every session of this team runs on unless it names its own
   * (docs/internal/plans/plan_exec_hosts.md §3). `null`/absent = no team-level
   * choice: the role's default, then the built-in host.
   */
  defaultExecHost?: string | null;
  /**
   * Extra exec hosts this team's lead may target with `team.spawn_worker`
   * (plan §4.5). `null`/absent = the team does not say: the role's list, else
   * the lead's own host only.
   */
  execHostAllow?: string[] | null;
  leadPreamble: string | null;
  workerPreamble: string | null;
  lead: {
    cwd: string;
    prompt: string;
    preamble?: string | null;
  };
  /**
   * Phase 8 — auto-resume only. When provided, reuse this UUID instead of
   * minting a fresh one. The Spawner sets this when rebuilding an
   * orchestrator from a persisted DB row so the session ids, log paths,
   * mailbox routing keys, and history references all stay stable.
   */
  id?: string;
  /**
   * Phase 8 — auto-resume only. When provided, reuse this ISO timestamp
   * for `createdAt` so the historical "team age" survives the restart.
   */
  createdAt?: string;
  /**
   * Phase 8 — auto-resume only. Seed for the monotonic `resume_count`.
   * Incremented once at the end of a successful `resume()`.
   */
  resumeCount?: number;
}

export interface OrchestratorView {
  id: string;
  name: string;
  role: string;
  roleId: string | null;
  status: OrchestratorStatus;
  leadSessionId: string | null;
  defaultModel: string;
  defaultEffort: EffortLevel;
  defaultPermissionMode: PermissionMode;
  /** Team-level provider default. Each session's own is on `SessionView.provider`. */
  defaultProvider: string;
  /** Team-level exec host, when one was chosen. Absent = none (additive). */
  defaultExecHost?: string;
  /** Team-level `team.spawn_worker` host allow-list, when set. Absent = none. */
  execHostAllow?: string[];
  leadPreamble: string | null;
  workerPreamble: string | null;
  createdAt: string;
  endedAt: string | null;
  lastError: string | null;
  sessions: SessionView[];
  /**
   * Phase update_system S1 — cumulative count of bus messages pushed into
   * this orchestrator's mailbox since it started. Monotone, never reset
   * (`read`/`peek`/`removeSession`/`clearAll` don't decrement). One push =
   * one increment, so a broadcast hitting N recipients adds N. In-memory
   * only: history rows recovered from SQLite expose `msgCount: 0` because
   * the live mailbox no longer exists.
   */
  msgCount: number;
  /** Phase 4: surfaced so UI can show "interrupted (server-restart)" etc. */
  stopReason?: string | null;
  /**
   * Phase update_system S7 — aggregated health verdict, derived from
   * `status`, `lead.status`, worker statuses, and `lastError`. Recomputed
   * on every `toView()` call by `computeOrchestratorHealth` (pure
   * function). The new desktop UI maps this to the per-team pill
   * (`ok|warn|bad|stopped` ↔ `HEALTHY|DEGRADED|FAILED|OFFLINE`).
   */
  health: OrchestratorHealth;
  /**
   * Phase 8 — count of successful auto-resumes since this orch's first
   * boot. 0 means "never restarted"; >0 means the UI can surface a
   * "Resumed N×" chip so operators can spot restart loops without grepping
   * logs.
   */
  resumeCount: number;
  /** Phase 8 — ISO timestamp of the latest successful resume (or null). */
  lastResumedAt: string | null;
}

/** Phase 4: optional dependencies wired by the Spawner. */
export interface OrchestratorDeps {
  notifier?: Notifier;
  persistence?: Persistence;
  /**
   * Adapter lookup table. The id → `AgentProvider` resolution happens HERE
   * (not in `Session`): the orchestrator is the only layer that knows both the
   * team default and the per-session override, and `Session` should receive an
   * adapter, never a string it would have to resolve against global state.
   *
   * Omitted in unit tests ⇒ a private built-in registry is built from `config`.
   */
  providerRegistry?: ProviderRegistry;
  /**
   * Live model catalogue, read for ONE thing here: the context window of a
   * session's model (docs/monitoring-agents.md — "Limites par modèle"). Omitted
   * ⇒ the pinned per-model table answers instead, and an unknown model shows
   * `—` rather than a made-up denominator.
   */
  modelCatalogue?: ModelCatalogue | null;
  /**
   * Per-call ledger (`session_calls`) shared by every team of the process —
   * the Spawner owns it, so the hourly retention purge is one clock, not one
   * per team. Absent ⇒ one is built over `persistence.db` (a no-op over the
   * `NoOpPersistence` stub).
   */
  callLedger?: CallLedger;
  /**
   * Invoked once when the orchestrator first reaches a terminal status
   * (`stopped` / `failed`) AND `setHideOnExit(true)` was called beforehand
   * (i.e. the operator clicked KILL on the lead). The Spawner wires this to
   * its own `hideOrchestrator(id)` so the team disappears from the map
   * without a second REMOVE click.
   */
  onHideRequested?: (orchestratorId: string) => void;
  /**
   * Plugin tools to announce in every preamble this orchestrator builds.
   *
   * A THUNK, not an array: enable/disable mutates the registry while teams are
   * running, and each session must be told what is registered at ITS spawn, not
   * at the orchestrator's creation. A FUNCTION rather than the registry object
   * for the same reason `mcpToolName` is one — this layer has no business
   * knowing that a plugin subsystem exists.
   *
   * Omitted (every unit test, every embedder) ⇒ no plugin section.
   */
  pluginTools?: () => readonly PluginToolSummary[];
  /**
   * Connectors v2 — the role connections the LEAD can talk through, listed in
   * its preamble (id, label, type) so it can target `connector.send`. A thunk
   * read at each lead spawn (a role edit applies at the next (re)start).
   * Omitted ⇒ no connections section.
   */
  connections?: () => readonly ConnectionSummary[];
  /**
   * Built-in feature snapshot (true = enabled). MIRRORS `pluginTools` — a thunk
   * so a toggle mid-team is seen at each spawn. Not consumed yet: Lots 4/5/8 will
   * pass it to `buildPreamble` (feature-section stripping) and gate the board
   * auto-card. Held here now so `index.ts` can wire it end-to-end. Omitted ⇒ none.
   */
  features?: () => Record<FeatureName, boolean>;
  /**
   * Resolver for the skills active on this team's role (docs/plan-skills-
   * importables.md §2.1, durable channel). Called at EACH spawn so the preamble
   * reflects the CURRENT activation. Mirrors `pluginTools`. Omitted ⇒ none.
   */
  skills?: (orchestratorId: string, sessionId: string, hostId?: string) => readonly SkillFragment[];
  /**
   * Durable task-board store (docs/tableau-de-taches.md). When present, each
   * NEWLY-spawned worker (not a resumed one) auto-gets a `todo` card assigned to
   * it (Phase 3 §11 — "so the operator always sees the tasks in flight").
   * Omitted in unit tests that don't exercise the board ⇒ no auto-cards.
   */
  taskboard?: TaskboardStore;
  /**
   * docs/auto-compact.md D7 — resolves the auto-compact threshold, in percent,
   * for a team's role. Same style as `pluginTools` / `features`: a FUNCTION, not
   * a number, because it is called at EVERY idle boundary of every session and a
   * role edited while the fleet runs must apply at the next one — this server
   * runs 24/7 and a restart is not an acceptable way to change a percentage.
   *
   * `roleId` is the team's (`Orchestrator.roleId`), possibly `null`; the
   * implementation answers the instance default for a null, unknown or deleted
   * role. Omitted (every unit test, every embedder) ⇒ `config.autoCompactPct`
   * for the lead, `config.workerAutoCompactPct` for a worker.
   *
   * `sessionType` (docs/auto-compact.md §8.2, v0.10.1) — which of the role's
   * two thresholds is asked for: the lead's (`autoCompactPct`) or the
   * workers' (`workerAutoCompactPct`, OFF by default). Optional so a resolver
   * written against v0.10.0 keeps compiling; one that ignores it answers the
   * lead's threshold for everybody, which is what v0.10.0 did.
   */
  autoCompact?: { thresholdPctFor(roleId: string | null, sessionType?: SessionType): number };
  /**
   * docs/outils-par-role.md (v0.10.2) — the BUILT-IN tool allow-list for one
   * kind of agent of a team of role `roleId` (`null` = every tool). Read once
   * per spawn, so a role edit reaches the next new worker at once and a lead at
   * its next (re)start. Omitted (unit tests, embedders) ⇒ every tool.
   */
  toolPolicy?: { builtinToolsFor(roleId: string | null, sessionType: SessionType): string[] | null };
  /**
   * Exec hosts (docs/internal/plans/plan_exec_hosts.md) — where each session's
   * agent runs. Omitted ⇒ a private registry built from `config`, holding only
   * the built-in host; that is also all a shared one holds today (Lot 1).
   */
  execHosts?: ExecHostRegistry;
  /**
   * Master / prepare / orphan-kill services of the user-defined hosts. Absent
   * (unit tests, embedders) ⇒ a session on a remote host is never resumed
   * after a transport loss (it stays `interrupted`), and `resume()` skips the
   * readiness step — the cached health then decides alone.
   */
  execHostTunnels?: HostTunnels;
  /**
   * The role-level default exec host, read LIVE at each spawn (resolution
   * `session > team > role > builtin`, plan §3). Omitted ⇒ no role layer.
   */
  execHostDefaultFor?: (roleId: string | null) => string | null;
  /**
   * Live sessions on a host across the WHOLE instance (every team), for the
   * host's `maxAgents` cap (§4.6). Omitted ⇒ this team's own sessions only.
   */
  execHostLoad?: (hostId: string) => number;
  /**
   * The role-level `team.spawn_worker` host allow-list, read LIVE (§4.5).
   * Omitted ⇒ no role layer.
   */
  execHostAllowFor?: (roleId: string | null) => readonly string[] | null;
}

export interface StartOptions {
  /** Skip the actual `claude` spawn — used by smoke test when CLI unavailable. */
  skipSpawn?: boolean;
  /** Test hook — substitute the lead's underlying AgentProcess. */
  agentProcessOverride?: AgentProcess;
}

/**
 * Spec passed to `addWorker()`. Mirrors the MCP `team.spawn_worker` schema
 * (plan §10), with optional inheritance from orchestrator defaults.
 */
export interface WorkerSpec {
  name: string;
  role: string;
  /** Initial prompt seed. The preamble is concatenated automatically. */
  prompt: string;
  /** Defaults to the lead's cwd if omitted. Caller MUST validate first. */
  cwd?: string;
  model?: string;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
  /**
   * Provider id for THIS worker. Omitted ⇒ the team default. This is the field
   * that makes a mixed team possible (an Opus lead with gemini workers); it is
   * fed by `team.spawn_worker` and, from Lot 7, by the UI.
   */
  provider?: string;
  /**
   * Exec host for THIS worker (plan §3). Omitted ⇒ the team default, then the
   * role's, then the built-in host. Resolved and persisted on the session.
   */
  execHost?: string | null;
  /** Optional override that wins over the orchestrator-level worker preamble. */
  preamble?: string | null;
  /** Test hooks — same as StartOptions for the lead. */
  skipSpawn?: boolean;
  agentProcessOverride?: AgentProcess;
  /**
   * Phase 8 — auto-resume only. When provided, reuse this session id +
   * startedAt instead of minting a fresh UUID. Required so the rebuilt
   * worker keeps the same DB row, log path, and mailbox routing key.
   */
  existingId?: string;
  startedAt?: string;
  /**
   * In-place resume only (a transport loss, a boot-marked row): the caller
   * keeps the PREVIOUS session (or row) when the spawn fails synchronously and
   * retries later, so a failed attempt must not announce itself — no
   * `session.created` (the UI would replay its spawn animation on every
   * retry) and no row write over the previous incarnation's.
   */
  inPlaceResume?: boolean;
  /**
   * Auto-resume only — seed for the worker's cumulative "messages processed"
   * counter, read from its persisted row (docs/monitoring-agents.md).
   */
  messagesProcessed?: number;
  /**
   * Auto-resume only — seed for the worker's cumulative token counters, read
   * from its persisted row (docs/monitoring-agents.md, Lot 11).
   */
  tokenUsage?: SessionInit['tokenUsage'];
  /**
   * Auto-resume only — seed for the worker's cumulative provider-REPORTED cost
   * (docs/monitoring-agents.md, Lot 13).
   */
  reportedCostUsd?: SessionInit['reportedCostUsd'];
  /**
   * Phase 8 — auto-resume only. Prefixed to the worker's positional prompt
   * (NOT the durable system prompt) so the agent sees the "## Server restart
   * notice" block at the start of its replayed prompt, and so a later `/clear`
   * discards it instead of re-surfacing it on every reset.
   */
  resumeNotice?: string;
}

export class WorkerCapError extends Error {
  readonly code = 'MAX_WORKERS_PER_ORCH';
  constructor(cap: number) {
    super(`max workers per orchestrator (${cap}) reached`);
    this.name = 'WorkerCapError';
  }
}

/**
 * S5 — typed error for per-session lifecycle actions. The HTTP layer maps
 * `httpStatus` straight to the response; the `code` is the stable token
 * clients switch on.
 */
export class SessionActionError extends Error {
  constructor(
    public readonly code:
      | 'SESSION_UNKNOWN'
      | 'LEAD_NOT_STOPPABLE'
      | 'LEAD_NOT_RESTARTABLE'
      | 'ALREADY_TERMINATED'
      | 'NOT_PAUSED'
      | 'INVALID_TRANSITION'
      | 'RESTART_IN_PROGRESS'
      // Monitoring (docs/monitoring-agents.md) — operator context reset.
      | 'PROVIDER_NO_RESET'
      | 'SESSION_NOT_ACTIVE'
      | 'RESET_ALREADY_PENDING',
    message: string,
    public readonly httpStatus: number,
  ) {
    super(message);
    this.name = 'SessionActionError';
  }
}

/** Max length of an auto-generated task-board card title (Phase 3). */
const AUTO_CARD_TITLE_MAX = 120;

/**
 * Derive a task-board card title for a freshly-spawned worker from its
 * name/prompt/role. The worker name anchors it; the first non-empty line of the
 * prompt (or, failing that, the role) describes the task. Truncated cleanly with
 * an ellipsis. Never empty — `title` is a required, non-blank store field.
 */
export function deriveAutoCardTitle(spec: {
  name: string;
  role: string;
  prompt: string;
}): string {
  const promptLine = (spec.prompt ?? '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  const descriptor = promptLine || spec.role?.trim() || 'worker task';
  const name = spec.name?.trim() || 'worker';
  const title = `${name}: ${descriptor}`;
  return title.length > AUTO_CARD_TITLE_MAX
    ? title.slice(0, AUTO_CARD_TITLE_MAX - 1).trimEnd() + '…'
    : title;
}

/**
 * Owns one team: 1 lead session + 0..N worker sessions, plus the in-memory
 * mailbox shared across them (plan §11).
 */
export class Orchestrator {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly roleId: string | null;
  readonly defaultModel: string;
  readonly defaultEffort: EffortLevel;
  readonly defaultPermissionMode: PermissionMode;
  /** Team-level provider id (see `_resolveProvider` for id → adapter). */
  readonly defaultProvider: string;
  /** See `OrchestratorInit.defaultExecHost`. */
  readonly defaultExecHost: string | null;
  /** See `OrchestratorInit.execHostAllow`. Mutable through `setExecHostAllow`. */
  private _execHostAllow: string[] | null;
  /** Adapter lookup — public so the MCP layer can validate a requested id. */
  readonly providerRegistry: ProviderRegistry;
  readonly leadPreamble: string | null;
  readonly workerPreamble: string | null;
  readonly createdAt: string;
  readonly mailbox: Mailbox;

  private _status: OrchestratorStatus = 'starting';
  private _endedAt: string | null = null;
  private _lastError: string | null = null;
  private _leadSessionId: string | null = null;
  private _stopReason: string | null = null;
  private _endNotified = false;
  private _hideOnExit = false;
  private _hideRequestFired = false;
  /**
   * Set by `shutdownForRestart()` so the cascading `_onLeadExit` /
   * `_onWorkerExit` handlers do NOT call `this.stop()` — we want the orch
   * row to stay in `running` so auto-resume picks it up on next boot.
   */
  private _shuttingDownForRestart = false;
  // Phase 8 — auto-resume audit. `_resumeCount` is incremented at the end
  // of a successful `resume()`; `_lastResumedAt` is stamped at the same
  // time. Both are persisted via UPSERT in `_setStatus` and surfaced in
  // `toView()` for the UI chip.
  private _resumeCount: number;
  private _lastResumedAt: string | null = null;

  readonly notifier: Notifier;
  readonly persistence: Persistence;
  private readonly _onHideRequested: ((orchestratorId: string) => void) | null;
  private readonly _pluginTools: (() => readonly PluginToolSummary[]) | null;
  private readonly _connections: (() => readonly ConnectionSummary[]) | null;
  // Built-in feature snapshot thunk. Stored (mirroring `_pluginTools`) but not
  // read yet — Lots 4/5/8 consume it. `void`-referenced in the constructor so
  // the wiring is exercised without changing any behaviour in Lot 1.
  private readonly _features: (() => Record<FeatureName, boolean>) | null;
  private readonly _taskboard: TaskboardStore | null;
  private readonly _skills:
    | ((orchestratorId: string, sessionId: string, hostId?: string) => readonly SkillFragment[])
    | null;
  /** Monitoring — model context limits (`null` ⇒ the pinned table answers). */
  private readonly _modelCatalogue: ModelCatalogue | null;
  /** docs/outils-par-role.md — per-role built-in tool allow-list, or `null`. */
  private readonly _toolPolicy: {
    builtinToolsFor(roleId: string | null, sessionType: SessionType): string[] | null;
  } | null;
  /** docs/auto-compact.md D7 — live per-role threshold resolver, or `null`. */
  private readonly _autoCompact: {
    thresholdPctFor(roleId: string | null, sessionType?: SessionType): number;
  } | null;
  /** Where each session's agent runs. See `OrchestratorDeps.execHosts`. */
  private readonly _execHosts: ExecHostRegistry;
  /** See `OrchestratorDeps.execHostTunnels`. */
  private readonly _tunnels: HostTunnels | null;
  /** See `OrchestratorDeps.execHostDefaultFor`. */
  private readonly _execHostDefaultFor: ((roleId: string | null) => string | null) | null;
  private readonly _execHostLoad: ((hostId: string) => number) | null;
  private readonly _execHostAllowFor: ((roleId: string | null) => readonly string[] | null) | null;
  /**
   * Sessions waiting to be resumed in place after a transport loss (plan
   * §4.7), keyed by session id. Holds the pending timer so a stop can cancel it.
   */
  private readonly _transportResumes = new Map<string, NodeJS.Timeout>();
  /**
   * Worker ROWS whose host was down at boot, waiting to be resumed in place
   * (`_scheduleRowResume`). They have no `Session` in `sessions`, yet they
   * still hold a slot on their host (`maxAgents`) and may have survivors
   * there that a team stop must kill.
   */
  private readonly _pendingRows = new Map<string, SessionRow>();
  /**
   * Monitoring — transcript tail / range readers and codex rollout lister, ONE
   * SET PER EXEC HOST, built on first use. They used to be chosen once per
   * orchestrator from the global transport; a team whose sessions run on two
   * machines needs each session to read its transcript where IT runs. Keyed by
   * host id: the closures hold the host and nothing per-session, so sessions
   * on the same host share them.
   */
  private readonly _readersByHost = new Map<string, TranscriptReaders>();
  /** Monitoring — per-call ledger (`session_calls`). */
  private readonly _callLedger: CallLedger;

  /** All sessions, including terminated ones, indexed by id. */
  private readonly sessions = new Map<string, Session>();

  /**
   * Monitoring — what a new `Session` needs to track its context window.
   *
   * The limit is a THUNK, not a value: the catalogue is cold at boot and warms
   * up a few seconds later, so a limit captured at spawn time would pin every
   * session started in that window to `—` for its whole life.
   */
  private _contextUsageWiring(
    provider: AgentProvider,
    model: string,
    host: ExecHost,
  ): ContextUsageWiring {
    const readers = this._readersFor(host);
    return {
      ttlMs: this.config.contextUsageTtlMs ?? 0,
      limitTokens: () => modelContextLimit(this._modelCatalogue, provider.id, model),
      // Lot 11 — a thunk for the same reason as the limit: prices arrive with
      // the catalogue, seconds after boot, and a session spawned in that window
      // must not be priceless for the rest of its life.
      costRates: () => modelCostRates(this._modelCatalogue, provider.id, model),
      readTail: readers.readTail,
      readRange: readers.readRange,
      listRollouts: readers.listRollouts,
      // Per-call ledger — only the claude transcript source ever emits calls.
      recordCalls: (session, calls) => {
        this._callLedger.record(session, calls);
      },
    };
  }

  /**
   * Snapshot the plugin tools for one preamble.
   *
   * Swallows a throwing thunk rather than failing the spawn — unlike the tool
   * NAMER, which is load-bearing (a broken namer silently blanks the mailbox
   * discipline, so it must fail loudly), this section is advisory. Losing a
   * capability listing is worth strictly less than losing the team.
   */
  private _readSkills(sessionId: string, hostId: string): readonly SkillFragment[] {
    if (!this._skills) return [];
    try {
      // The host decides WHERE the skill assets are staged (plan §4.2).
      return this._skills(this.id, sessionId, hostId);
    } catch (err) {
      log.warn({
        event: 'orch.skills_unavailable',
        orchId: this.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  private _readConnections(): readonly ConnectionSummary[] {
    if (!this._connections) return [];
    try {
      return this._connections();
    } catch (err) {
      log.warn({
        event: 'orch.connections_unavailable',
        orchId: this.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  private _readPluginTools(): readonly PluginToolSummary[] {
    if (!this._pluginTools) return [];
    try {
      return this._pluginTools();
    } catch (err) {
      log.warn({
        event: 'orch.plugin_tools_unavailable',
        orchId: this.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  constructor(
    private readonly init: OrchestratorInit,
    private readonly config: Config,
    deps: OrchestratorDeps = {},
  ) {
    // Phase 8: reuse the persisted UUID when resuming, otherwise mint a
    // fresh one. Same for `createdAt` and `resumeCount` so the historical
    // audit survives a server restart.
    this.id = init.id ?? crypto.randomUUID();
    this.name = init.name;
    this.role = init.role;
    this.roleId = init.roleId ?? null;
    this.defaultModel = init.defaultModel;
    this.defaultEffort = init.defaultEffort;
    this.defaultPermissionMode = init.defaultPermissionMode;
    this.defaultProvider = init.defaultProvider ?? config.defaultProvider ?? DEFAULT_PROVIDER_ID;
    this.providerRegistry = deps.providerRegistry ?? createBuiltinProviderRegistry(config);
    this.leadPreamble = init.leadPreamble;
    this.workerPreamble = init.workerPreamble;
    this.createdAt = init.createdAt ?? new Date().toISOString();
    this._resumeCount = init.resumeCount ?? 0;
    // Mailbox persistence hook is wired below once `persistence` is set.
    this.notifier = deps.notifier ?? new NoOpNotifier();
    this.persistence = deps.persistence ?? new NoOpPersistence();
    this._onHideRequested = deps.onHideRequested ?? null;
    this._pluginTools = deps.pluginTools ?? null;
    this._connections = deps.connections ?? null;
    this._features = deps.features ?? null;
    // Consumed at buildPreamble time (feature-section stripping / stale-mention
    // lint, D5) via `this._features?.()`; Lot 5 also reads it to gate the board
    // auto-card. `null` (no thunk wired) ⇒ every feature treated as enabled.
    this._taskboard = deps.taskboard ?? null;
    this._skills = deps.skills ?? null;
    this._autoCompact = deps.autoCompact ?? null;
    this._toolPolicy = deps.toolPolicy ?? null;
    this._modelCatalogue = deps.modelCatalogue ?? null;
    this._callLedger = deps.callLedger ?? new CallLedger(this.persistence.db);
    this._execHosts = deps.execHosts ?? new ExecHostRegistry(config);
    this._tunnels = deps.execHostTunnels ?? null;
    this._execHostDefaultFor = deps.execHostDefaultFor ?? null;
    this._execHostLoad = deps.execHostLoad ?? null;
    this._execHostAllowFor = deps.execHostAllowFor ?? null;
    this.defaultExecHost = init.defaultExecHost ?? null;
    this._execHostAllow = init.execHostAllow ?? null;
    // Phase 8 — write-through mailbox: every push/markDelivered routes to
    // SQLite via the hook below. Constructed AFTER persistence is set.
    // The hook impl is provided by mailbox-persistence.ts to keep the DB
    // SQL out of mailbox.ts. When persistence is a NoOp (tests), the hook
    // resolves to undefined so the mailbox stays purely in-memory.
    this.mailbox = new Mailbox({
      maxSize: this.config.maxInboxSize,
      persist: makeMailboxPersistenceForOrch(this.id, this.persistence),
    });
  }

  /**
   * KILL-on-lead flow: ask for soft-delete of the whole team once the
   * orchestrator reaches a terminal status. The actual hide is delegated to
   * the Spawner via the `onHideRequested` dep.
   *
   * (see `_readPluginTools` below for the preamble snapshot)
   */
  setHideOnExit(v: boolean): void {
    this._hideOnExit = v;
  }

  /** Public Phase 4 accessor — needed by persistence to write `stop_reason`. */
  get stopReason(): string | null {
    return this._stopReason;
  }

  /**
   * The exec host id a NEW session resolves to: `session > team > role >
   * builtin` (plan §3) — the pure rule, see `resolveExecHostId`.
   */
  resolveExecHostId(sessionLevel: string | null | undefined): string {
    let roleLevel: string | null = null;
    if (this._execHostDefaultFor) {
      try {
        roleLevel = this._execHostDefaultFor(this.roleId);
      } catch {
        // A role-store hiccup must not move a session elsewhere silently — but
        // it must not block the spawn either: no role layer this time.
        roleLevel = null;
      }
    }
    return resolveExecHostId({
      session: sessionLevel ?? null,
      team: this.defaultExecHost,
      role: roleLevel,
    });
  }

  /**
   * The exec host a session runs on, by id (`null` = built-in), or a THROW:
   * unknown / disabled host and incomplete ssh config are `ExecHostConfigError`,
   * a user-defined host whose cached health is not `ok` is
   * `ExecHostUnavailableError` — the session is NOT built, never silently built
   * somewhere else. The health check is in memory only (the fail-fast guard,
   * plan §4.2); callers that can await run `HostTunnels.ensureReady` first.
   *
   * Also refuses what a remote host cannot run: opencode and kilo (plan §1
   * non-goals — their control plane needs a `-L` forward that does not exist), and a cwd
   * outside the host's workspace (§4.2: all sessions of a team must see the
   * same tree, and the agent would otherwise `cd` into nothing).
   */
  private _hostForSession(
    hostId: string | null | undefined,
    check: { providerId: string; cwd: string; resumed?: boolean },
  ): ExecHost {
    const host = requireAgentExecHost(this._execHosts.require(hostId ?? BUILTIN_EXEC_HOST_ID));
    if (isRemoteExecHost(host)) {
      if (!canRunOnRemoteExecHost(check.providerId)) {
        throw new ExecHostConfigError(host.id, `${check.providerId} cannot run on a remote exec host`);
      }
      const ws = host.paths.workspaceRoot;
      // The cwd reaching here is a realpath (`resolveCwdForHost`) or a
      // persisted one: compare against BOTH spellings of the workspace. Its
      // canonical form is built from the realpath of the mount's PARENT — a
      // local directory — so no sync call ever reaches the export (§4.2);
      // `<mount>/workspace` itself is never a link (nosymfollow + lstat check).
      const canonicalWs = canonicalUnderMount(host.remote.mount, ws);
      const under = (root: string): boolean => check.cwd === root || check.cwd.startsWith(root + '/');
      if (!under(ws) && !under(canonicalWs)) {
        throw new ExecHostCwdError(
          host.id,
          check.cwd,
          `a session there works under that host's workspace (${ws}); all sessions of a team ` +
            `share one tree, so the team's tree must live there (or pass a cwd under it)`,
        );
      }
      this._execHosts.assertUsable(host);
      // `maxAgents` caps NEW sessions only: a resumed one (boot, restart in
      // place, transport loss) gets back the slot it already had — the same
      // rule as `maxOrchestrators` at boot. Counted in the same tick as the
      // synchronous construction that follows, so two spawns cannot race.
      if (host.maxAgents !== null && !check.resumed && this._liveOnHost(host.id) >= host.maxAgents) {
        throw new ExecHostCapacityError(host.id, host.maxAgents);
      }
    } else {
      // The same one-tree rule for the built-in host: a tree under a remote
      // host's mount is usable here only when that mount sits inside our own
      // workspace (the mixed-team layout, docs/deploy/exec-hosts §7.1) — never
      // a worker working over NFS on a tree the server merely mounts.
      const owner = this._execHosts.hostOwningPath(check.cwd);
      const ws = this.config.workspaceRoot;
      if (owner && check.cwd !== ws && !check.cwd.startsWith(ws + '/')) {
        throw new ExecHostCwdError(
          host.id,
          check.cwd,
          `this tree is on exec host '${owner.id}', whose mount is outside the server's workspace (${ws})`,
        );
      }
    }
    return host;
  }

  /**
   * The feature snapshot a session's preamble is rendered with. Code graph
   * never indexes a tree under a host mount (plan_exec_hosts §11), so a
   * session working there is not told to query it.
   */
  private _featuresFor(cwd: string): Record<FeatureName, boolean> | null {
    const features = this._features?.() ?? null;
    if (features?.codegraph && this._execHosts.hostOwningPath(cwd)) {
      return { ...features, codegraph: false };
    }
    return features;
  }

  /** The team's own `team.spawn_worker` allow-list (`null` = not set). */
  get execHostAllow(): readonly string[] | null {
    return this._execHostAllow;
  }

  /** Replace the team's allow-list (`null` = clear: fall back to the role's). Persisted. */
  setExecHostAllow(list: string[] | null): void {
    this._execHostAllow = list && list.length > 0 ? [...new Set(list)] : list ? [] : null;
    this.persistence.writeOrchestrator(this);
  }

  /**
   * May this team's lead, running on `leadHost`, spawn a worker on `target`
   * (plan §4.5)? Its own host always; another host only when the team's list
   * — else the role's, read live — names it. Default deny: a lead runs code
   * as its host's account, and a remote account must not start agents
   * elsewhere, least of all next to the server.
   */
  mayLeadSpawnOn(leadHost: string, target: string): boolean {
    return this.spawnableExecHosts(leadHost).includes(target);
  }

  /**
   * The hosts this team's lead, running on `leadHost`, may name in
   * `team.spawn_worker({ exec_host })` — its own first, then the team's list
   * (else the role's, read live). What `team.whoami` shows the lead, so the
   * check and the discovery cannot disagree.
   */
  spawnableExecHosts(leadHost: string): string[] {
    const list = this._execHostAllow ?? this._execHostAllowFor?.(this.roleId) ?? null;
    return [leadHost, ...(list ?? []).filter((h) => h !== leadHost)];
  }

  /** Live sessions on `hostId` — instance-wide when the spawner says. */
  private _liveOnHost(hostId: string): number {
    if (this._execHostLoad) return this._execHostLoad(hostId);
    return this.liveSessionsOnHost(hostId);
  }

  /**
   * This team's sessions holding a slot on `hostId` (what `Spawner` sums
   * across teams): the live ones, plus those waiting for an in-place resume —
   * a transport-lost session and a boot-marked worker row. Their resume
   * bypasses the cap (`resumed`), so without the reservation new spawns
   * would take their slots while the link was down and the resumes would
   * then push the host past `maxAgents`.
   */
  liveSessionsOnHost(hostId: string): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.execHostId !== hostId) continue;
      if (this._isActive(s) || this._awaitsTransportResume(s)) n++;
    }
    for (const r of this._pendingRows.values()) {
      if ((r.exec_host ?? BUILTIN_EXEC_HOST_ID) === hostId) n++;
    }
    return n;
  }

  /** Interrupted by a transport loss, and the team still wants it back. */
  private _awaitsTransportResume(s: Session): boolean {
    return (
      s.status === 'interrupted' &&
      s.stopReason === TRANSPORT_LOST &&
      this._status === 'running' &&
      !this._shuttingDownForRestart
    );
  }

  /**
   * gemini's auth type on a remote host that does not pin one: the server
   * cannot see that account's `~/.gemini`, but the host check can — OAuth
   * credentials there mean `oauth-personal` (§4.6). Otherwise the adapter's
   * ssh default applies, as on the built-in host.
   */
  private _withDetectedGeminiAuth(host: ExecHost): ExecHost {
    if (!isRemoteExecHost(host) || host.geminiAuthType != null) return host;
    if (this._execHosts.health(host.id).details?.geminiOAuth !== true) return host;
    return { ...host, geminiAuthType: 'oauth-personal' };
  }

  /** The host-health hooks of a session on `host` (`SessionInit.hostHooks`). */
  private _hostHooksFor(host: ExecHost): SessionInit['hostHooks'] {
    if (!isRemoteExecHost(host)) return null;
    const registry = this._execHosts;
    const tunnels = this._tunnels;
    return {
      // Read now, i.e. right before the synchronous construction + spawn the
      // hooks are built for: the master this session's ssh client will use.
      ...(tunnels ? { masterGeneration: tunnels.masterGeneration(host.id) } : {}),
      mayTouchMount: () => isUsableHealth(registry.health(host.id).state),
      onTransportLost: () => {
        if (tunnels) tunnels.noteTransportLost(host.id);
        else registry.setHealth(host.id, 'down', 'transport-lost');
      },
      onStoppedExit: (sessionId: string) => this._scheduleStopOrphanKill(host.id, sessionId),
    };
  }

  /**
   * A remote session exited on a requested stop (kill, remove, team stop or
   * delete). Its ssh client is gone, but an agent that ignores SIGHUP/SIGTERM
   * survives on the host (§4.7): once the normal exit grace has passed, run
   * the orphan kill for it. Fire and forget — never blocks the stop; skipped
   * quietly when the host is not usable (sshd's `ClientAlive` reaps it then),
   * or when the same id is live again (an in-place respawn owns it now).
   */
  private _scheduleStopOrphanKill(hostId: string, sessionId: string): void {
    const tunnels = this._tunnels;
    if (!tunnels) return;
    const timer = setTimeout(() => {
      const skip = (why: string): void => {
        log.info({ event: 'stop.orphan_kill_skipped', orchId: this.id, hostId, sessionId, error: why });
      };
      const host = this._execHosts.get(hostId);
      if (!isRemoteExecHost(host)) return skip('host no longer defined');
      if (!isUsableHealth(this._execHosts.health(hostId).state)) return skip('host not usable');
      const cur = this.sessions.get(sessionId);
      if (cur && !TERMINAL_STATUSES.has(cur.status)) return skip('session live again');
      void tunnels.killOrphans(host, sessionId).catch((err: unknown) => {
        skip(err instanceof Error ? err.message : String(err));
      });
    }, STOP_ORPHAN_KILL_DELAY_MS);
    timer.unref?.();
  }

  /**
   * Everything a `Session` takes from its exec host, in `SessionInit` shape.
   * Centralised so the three Session construction sites (`start`, `resume`,
   * `addWorker`) stay in sync — it replaces `_sshTransportBundle()`, which
   * returned `null` (= spawn locally) when the ssh config was incomplete.
   *
   * For the built-in host every value is the `Config` field it replaces, so
   * the spawn is byte-identical (`exec-hosts/builtin-freeze.test.ts`).
   */
  private _transportFor(host: ExecHost): Pick<
    SessionInit,
    | 'execHost'
    | 'hostHooks'
    | 'mcpRuntimeDir'
    | 'mcpHost'
    | 'mcpPort'
    | 'hookUrl'
    | 'hookToken'
    | 'runtimeRoot'
    | 'sourceDir'
    | 'siblingSource'
  > {
    const runtime = sessionRuntimeFor(host);
    const mcp = mcpEndpointFor(host);
    return {
      execHost: this._withDetectedGeminiAuth(host),
      // Per-session runtime roots: where the server writes this session's
      // config dir, mcp.json and secret env file.
      mcpRuntimeDir: runtime.mcpRuntimeDir,
      runtimeRoot: runtime.claudeRuntimeDir,
      sourceDir: runtime.claudeSourceDir,
      siblingSource: runtime.claudeJsonSource,
      // MCP server is hardcoded to loopback (plan §14). The host string is
      // intentionally not configurable — only the port is.
      mcpHost: mcp.host,
      mcpPort: mcp.port,
      hookUrl: hookUrlFor(host),
      // Per-host bearer (plan §4.5): the instance token for the built-in host,
      // a derived one for a user-defined host.
      hookToken: hookTokenFor(host, this.config),
      hostHooks: this._hostHooksFor(host),
    };
  }

  /** The transcript readers for sessions on `host` (see `_readersByHost`). */
  private _readersFor(host: ExecHost): TranscriptReaders {
    let readers = this._readersByHost.get(host.id);
    if (!readers) {
      // SSH sessions read the transcript in the HOST's namespace.
      readers = isSshExecHost(host)
        ? {
            readTail: createSshTailReader(host),
            readRange: createSshRangeReader(host),
            listRollouts: createSshRolloutLister(host),
          }
        : {
            readTail: createLocalTailReader(),
            readRange: createLocalRangeReader(),
            listRollouts: createLocalRolloutLister(),
          };
      this._readersByHost.set(host.id, readers);
    }
    return readers;
  }

  /**
   * Provider id → adapter, for a session about to be built.
   *
   * Falls back to the team default, then to claude, and NEVER throws: an
   * unknown id here means a row written by a newer version, or a plugin
   * provider that has not (yet) re-registered after a restart. Refusing to
   * build the session would take the whole team down at boot; falling back
   * with a loud warn keeps the team alive and leaves a trace. Ingress
   * surfaces (`POST /orchestrators`, `team.spawn_worker`) validate the id
   * up-front, so an operator typo is still rejected at the door.
   */
  private _resolveProvider(id: string | null | undefined): AgentProvider {
    const wanted = id ?? this.defaultProvider;
    const found = this.providerRegistry.get(wanted);
    if (found) return found;
    const fallback =
      this.providerRegistry.get(this.defaultProvider) ??
      this.providerRegistry.get(DEFAULT_PROVIDER_ID);
    log.warn({
      event: 'orchestrator.provider_unknown',
      orchId: this.id,
      requested: wanted,
      fallback: fallback?.id ?? null,
    });
    if (!fallback) {
      throw new Error(`no provider adapter available for '${wanted}'`);
    }
    return fallback;
  }

  // --- Lifecycle ---------------------------------------------------------

  start(opts: StartOptions = {}): Session {
    if (this._leadSessionId) {
      const existing = this.sessions.get(this._leadSessionId);
      if (existing) return existing;
    }

    const sessionId = crypto.randomUUID();
    const leadHostId = this.resolveExecHostId(null);
    // Resolved BEFORE the preamble because the preamble is rendered for it: the
    // CLIs do not agree on what an MCP tool is called, and a text that names
    // tools the agent does not have is a team member that cannot reach its
    // mailbox (`AgentProvider.mcpToolName`).
    const provider = this._resolveProvider(this.defaultProvider);
    // One layer, but the same rule and the same helper as everywhere else: it
    // coerces `permissionMode` onto what this CLI can express, and it drops the
    // team's model if `_resolveProvider` had to fall back to a DIFFERENT
    // adapter (unknown id ⇒ another vendor's CLI would get this model id).
    const resolved = resolveAgentDefaults({
      provider,
      layers: [
        {
          source: 'team',
          provider: this.defaultProvider,
          model: this.defaultModel,
          effort: this.defaultEffort,
          permissionMode: this.defaultPermissionMode,
        },
      ],
      host: this._execHosts.get(leadHostId) ?? null,
      fallbackProvider: this.defaultProvider,
      context: { channel: 'start', orchId: this.id },
    });
    // The team stores an alias (`opus`); the lead EXECS its newest member, and
    // the session row records the concrete id (docs/model-aliases.md).
    const leadModel =
      provider.resolveModel?.(resolved.model, this._execHosts.get(leadHostId) ?? null) ?? resolved.model;
    // Pre-build the preamble so the agent has the team-comms instructions
    // baked into its initial prompt. We use the orchestrator-level
    // `leadPreamble` as the optional override layered atop the default.
    const preamble = buildPreamble({
      identity: {
        name: `${this.name}-lead`,
        role: this.role,
        sessionId,
        orchName: this.name,
      },
      isLead: true,
      customOverride: this.init.lead.preamble ?? this.leadPreamble,
      mcpToolName: (n) => provider.mcpToolName(n),
      pluginTools: this._readPluginTools(),
      connections: this._readConnections(),
      skills: this._readSkills(sessionId, leadHostId),
      // Strip OFF features' preamble sections + lint stale mentions (D5).
      features: this._featuresFor(this.init.lead.cwd),
    });

    // Resolved before the Session is built: an unusable host throws here.
    const host = this._hostForSession(leadHostId, {
      providerId: provider.id,
      cwd: this.init.lead.cwd,
    });
    const transport = this._transportFor(host);
    const lead = new Session({
      id: sessionId,
      orchestratorId: this.id,
      name: `${this.name}-lead`,
      role: this.role,
      type: 'lead',
      builtinTools: this._builtinToolsFor('lead'),
      cwd: this.init.lead.cwd,
      initialPrompt: this.init.lead.prompt,
      preamble,
      model: leadModel,
      effort: resolved.effort,
      permissionMode: resolved.permissionMode,
      // id → adapter resolution lives here; `Session` only ever sees objects.
      provider,
      logsDir: this.config.logsDir,
      // Runtime roots, MCP endpoint and hook URL — all from the session's exec
      // host (`_transportFor`).
      ...transport,
      skipSpawn: opts.skipSpawn,
      agentProcessOverride: opts.agentProcessOverride,
      onStateChange: (s, force) => this._onSessionState(s, force),
      onContextReset: (s, cmd) => this._onSessionContextReset(s, cmd),
      // docs/auto-compact.md D1/D2 — the task boundary of this agent.
      onIdle: (s) => this._onSessionIdle(s),
      idleThresholdMs: this.config.idleThresholdMs,
      autoCompactBytes: this.config.contextAutoCompactBytes,
      // docs/auto-compact.md §8.1 (D9) — "resume" line after each `/compact`.
      // `=== true`: a hand-built partial `Config` (tests, embedders) without
      // the key keeps the v0.10.0 behaviour, like `autoCompactPct` undefined
      // reads as `disabled`.
      continueAfterCompact: this.config.continueAfterCompact === true,
      // Phase 4: lead session writes a per-session settings.json injecting
      // the Notification hook. The CLAUDE_CONFIG_DIR sub-tree lives under
      // <dataDir>/.claude-runtime/sessions/<id>/. We pass the resolved
      // hookToken + main HTTP port so the hook command can POST back.
      mainHttpPort: this.config.port,
      contextUsage: this._contextUsageWiring(provider, leadModel, host),
    });

    this._leadSessionId = lead.id;
    this.sessions.set(lead.id, lead);

    if (lead.status === 'failed') {
      this._setStatus('failed');
      this._lastError = lead.lastError;
      this._endedAt = new Date().toISOString();
    } else {
      this._setStatus('running');
    }

    eventBus.emitEvent({
      kind: 'session.created',
      orchestratorId: this.id,
      sessionId: lead.id,
      payload: lead.toView(),
    });

    // Lead exit → all sessions stop, orchestrator → stopped.
    lead.once('exit', () => this._onLeadExit());

    return lead;
  }

  /**
   * Build the lead `Session` from a persisted (or snapshotted) row, with a
   * resume notice — shared by boot `resume()` and the in-place resume after a
   * transport loss (plan §4.7), so both bring a lead back identically.
   */
  private _leadSessionFromRow(leadRow: SessionRow, leadNotice: string): Session {
    // Resume on the provider the lead was ACTUALLY running (a mixed team's lead
    // may differ from the team default) — and render its preamble for THAT
    // provider, or a resumed gemini lead would come back with claude's tool
    // names.
    const provider = this._resolveProvider(leadRow.provider);
    // The row is one coherent tuple, so this normally returns it verbatim. It
    // earns its place on the two paths where the row is NOT coherent: a
    // `permission_mode` written before server-side coercion existed, and a row
    // naming a provider this build cannot resolve (`_resolveProvider` then
    // hands back a different CLI, which must not inherit the old model id).
    const resolved = resolveAgentDefaults({
      provider,
      layers: [
        {
          source: 'session-row',
          provider: leadRow.provider,
          model: leadRow.model,
          effort: leadRow.effort as EffortLevel,
          permissionMode: leadRow.permission_mode as PermissionMode,
        },
      ],
      host: this._execHosts.get(leadRow.exec_host ?? BUILTIN_EXEC_HOST_ID) ?? null,
      fallbackProvider: this.defaultProvider,
      context: { channel: 'resume', orchId: this.id, sessionId: leadRow.id },
    });
    // Build the preamble with the resume notice appended. We use the
    // persisted `init.lead.preamble` (already in `this.init.lead.preamble`)
    // OR the orchestrator-level `leadPreamble` for the customOverride —
    // same precedence as `start()`.
    const preamble = buildPreamble({
      identity: {
        name: leadRow.name,
        role: leadRow.role,
        sessionId: leadRow.id,
        orchName: this.name,
      },
      isLead: true,
      customOverride: this.init.lead.preamble ?? this.leadPreamble,
      mcpToolName: (n) => provider.mcpToolName(n),
      pluginTools: this._readPluginTools(),
      connections: this._readConnections(),
      skills: this._readSkills(leadRow.id, leadRow.exec_host ?? BUILTIN_EXEC_HOST_ID),
      // Strip OFF features' preamble sections + lint stale mentions (D5).
      features: this._featuresFor(leadRow.cwd),
    });

    // The host the lead ACTUALLY ran on, persisted on its row (NULL = the
    // built-in host, every pre-exec-hosts row). Never re-resolved: a resumed
    // agent comes back where its transcript and its tree are.
    const host = this._hostForSession(leadRow.exec_host ?? BUILTIN_EXEC_HOST_ID, {
      providerId: provider.id,
      cwd: leadRow.cwd,
      resumed: true,
    });
    const transport = this._transportFor(host);
    return new Session({
      id: leadRow.id,
      startedAt: leadRow.started_at,
      // Monitoring — the operator's running total survives the restart.
      messagesProcessed: leadRow.messages_processed ?? 0,
      tokenUsage: sessionRowTokenSeed(leadRow),
      // Lot 13 — the reported bill cannot be recomputed; without this seed a
      // redeploy would silently reset it to the estimate.
      reportedCostUsd: leadRow.reported_cost_usd ?? null,
      orchestratorId: this.id,
      name: leadRow.name,
      role: leadRow.role,
      type: 'lead',
      builtinTools: this._builtinToolsFor('lead'),
      cwd: leadRow.cwd,
      initialPrompt: leadRow.initial_prompt,
      preamble,
      resumeNotice: leadNotice,
      model: resolved.model,
      effort: resolved.effort,
      permissionMode: resolved.permissionMode,
      provider,
      logsDir: this.config.logsDir,
      ...transport,
      onStateChange: (s, force) => this._onSessionState(s, force),
      onContextReset: (s, cmd) => this._onSessionContextReset(s, cmd),
      // docs/auto-compact.md D1/D2 — the task boundary of this agent.
      onIdle: (s) => this._onSessionIdle(s),
      idleThresholdMs: this.config.idleThresholdMs,
      autoCompactBytes: this.config.contextAutoCompactBytes,
      // docs/auto-compact.md §8.1 (D9) — "resume" line after each `/compact`.
      // `=== true`: a hand-built partial `Config` (tests, embedders) without
      // the key keeps the v0.10.0 behaviour, like `autoCompactPct` undefined
      // reads as `disabled`.
      continueAfterCompact: this.config.continueAfterCompact === true,
      mainHttpPort: this.config.port,
      contextUsage: this._contextUsageWiring(provider, resolved.model, host),
    });
  }

  /**
   * Resume-time readiness of every user-defined host among `rows`: master +
   * full check (`ensureReady`), then the orphan kill of each of those
   * sessions. Never throws: returns the ROWS that must not be spawned now,
   * keyed by row id, with the reason — their host is not ready, or the orphan
   * kill could not prove their previous incarnation gone (a second agent on
   * the same cwd and transcript must never start, §4.7). They are then
   * marked, not spawned.
   */
  private async _readyHostsForResume(rows: readonly SessionRow[]): Promise<Map<string, string>> {
    const down = new Map<string, string>();
    const tunnels = this._tunnels;
    const byHost = new Map<string, SessionRow[]>();
    for (const r of rows) {
      const id = r.exec_host ?? BUILTIN_EXEC_HOST_ID;
      if (id === BUILTIN_EXEC_HOST_ID) continue;
      const list = byHost.get(id) ?? [];
      list.push(r);
      byHost.set(id, list);
    }
    for (const [hostId, list] of byHost) {
      try {
        const host = this._execHosts.require(hostId);
        if (!tunnels) {
          // No runtime services (tests, embedders): the cached health decides.
          this._execHosts.assertUsable(host);
          continue;
        }
        await tunnels.ensureReady(host, { budgetMs: 60_000, retry: true });
        for (const r of list) {
          let remaining: number | null;
          try {
            remaining = await tunnels.killOrphans(host, r.id);
          } catch {
            remaining = null;
          }
          if (remaining !== 0) {
            const reason = `orphan kill left ${remaining ?? 'an unknown number of'} process(es)`;
            down.set(r.id, reason);
            log.warn({ event: 'resume.orphans_survive', orchId: this.id, hostId, sessionId: r.id, reason });
          }
        }
      } catch (err) {
        const reason =
          err instanceof ExecHostUnavailableError
            ? err.reason
            : err instanceof Error
              ? err.message
              : String(err);
        for (const r of list) down.set(r.id, reason);
        log.warn({ event: 'resume.exec_host_not_ready', orchId: this.id, hostId, reason });
      }
    }
    return down;
  }

  /**
   * Persist `row` as interrupted by its host (never moved elsewhere, §4.7):
   * `stop_reason` says which boot-resumable class it is in, `last_error` why.
   */
  private _markRowHostInterrupted(row: SessionRow, stopReason: string, why: string): void {
    try {
      this.persistence.db.upsertSession({
        ...row,
        status: 'interrupted',
        stop_reason: stopReason,
        last_error: why,
        ended_at: row.ended_at ?? new Date().toISOString(),
      });
    } catch (err) {
      log.warn({
        event: 'resume.mark_failed',
        orchId: this.id,
        sessionId: row.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * A WORKER whose host was down at boot (it has no `Session` here): mark its
   * row and bring it back in place once the host answers — the same backoff
   * and give-up as a transport loss, without a live session to replace.
   */
  private _scheduleRowResume(row: SessionRow, attempt = 0, firstAt = Date.now()): void {
    const tunnels = this._tunnels;
    if (!tunnels) return;
    this._cancelTransportResume(row.id);
    this._pendingRows.set(row.id, row);
    if (Date.now() - firstAt > TRANSPORT_RESUME_GIVE_UP_MS) {
      this._pendingRows.delete(row.id);
      log.warn({ event: 'row_resume.gave_up', orchId: this.id, sessionId: row.id, attempt });
      this._markRowHostInterrupted(row, HOST_UNAVAILABLE_ABANDONED, row.last_error ?? 'host-unavailable');
      return;
    }
    const delay =
      TRANSPORT_RESUME_BACKOFF_MS[Math.min(attempt, TRANSPORT_RESUME_BACKOFF_MS.length - 1)] as number;
    const timer = setTimeout(() => {
      this._transportResumes.delete(row.id);
      void this._attemptRowResume(row, tunnels).then((done) => {
        if (done) this._pendingRows.delete(row.id);
        else if (this._rowStillResumable(row)) this._scheduleRowResume(row, attempt + 1, firstAt);
        else this._pendingRows.delete(row.id);
      });
    }, delay);
    timer.unref?.();
    this._transportResumes.set(row.id, timer);
  }

  private _rowStillResumable(row: SessionRow): boolean {
    return this._status === 'running' && !this._shuttingDownForRestart && !this.sessions.has(row.id);
  }

  private async _attemptRowResume(row: SessionRow, tunnels: HostTunnels): Promise<boolean> {
    if (!this._rowStillResumable(row)) return true;
    try {
      const host = this._execHosts.require(row.exec_host ?? BUILTIN_EXEC_HOST_ID);
      await tunnels.ensureReady(host, { budgetMs: 60_000, retry: true });
      const remaining = await tunnels.killOrphans(host, row.id);
      if (remaining !== 0) {
        throw new Error(`orphan kill left ${remaining ?? 'an unknown number of'} process(es)`);
      }
      if (!this._rowStillResumable(row)) return true;
      // Its reserved slot is handed to the session that now takes it.
      this._pendingRows.delete(row.id);
      const worker = this.addWorker({ ...this._workerSpecFromRow(row), inPlaceResume: true });
      if (worker.status === 'failed') {
        this.sessions.delete(row.id);
        this._pendingRows.set(row.id, row);
        this._markRowHostInterrupted(row, HOST_UNAVAILABLE, worker.lastError ?? 'respawn failed');
        // The failed attempt announced `failed` for this id; the row is still
        // waiting for its host (same reason as `_restoreAfterFailedRespawn`).
        eventBus.emitEvent({
          kind: 'session.status_changed',
          orchestratorId: this.id,
          sessionId: row.id,
          payload: { status: 'interrupted', stopReason: HOST_UNAVAILABLE },
        });
        return false;
      }
      log.info({ event: 'row_resume.ok', orchId: this.id, sessionId: row.id, hostId: host.id });
      return true;
    } catch (err) {
      log.warn({
        event: 'row_resume.attempt_failed',
        orchId: this.id,
        sessionId: row.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /** The `addWorker` spec that brings a persisted worker row back in place. */
  private _workerSpecFromRow(workerRow: SessionRow): WorkerSpec {
    return {
      name: workerRow.name,
      role: workerRow.role,
      prompt: workerRow.initial_prompt ?? '',
      cwd: workerRow.cwd,
      model: workerRow.model,
      effort: workerRow.effort as EffortLevel,
      permissionMode: workerRow.permission_mode as PermissionMode,
      provider: workerRow.provider,
      // Where it ran — never re-resolved (NULL = built-in, legacy rows).
      execHost: workerRow.exec_host ?? BUILTIN_EXEC_HOST_ID,
      existingId: workerRow.id,
      startedAt: workerRow.started_at,
      messagesProcessed: workerRow.messages_processed ?? 0,
      tokenUsage: sessionRowTokenSeed(workerRow),
      reportedCostUsd: workerRow.reported_cost_usd ?? null,
      resumeNotice: buildResumeNotice(workerRow.log_path),
    };
  }

  /**
   * Phase 8 — auto-resume entrypoint. Used by `Spawner.resumeFromDb` to
   * rebuild a previously-running team from persisted rows. Behaves like
   * `start()` + `addWorker()` for each worker, but:
   *
   *  - Reuses the persisted session ids / startedAt / log_path so history
   *    stays continuous and mailbox routing keeps working.
   *  - Appends a "## Server restart notice" (with PTY log tail) to every
   *    session's preamble so the agent knows it was interrupted and
   *    re-reads its workspace defensively.
   *  - Awaits `staggerMs` between each PTY spawn (lead first, then each
   *    worker) so 60 PTYs don't race for `/data/.claude-runtime` on boot.
   *  - Bumps `resumeCount` + stamps `lastResumedAt` only at the end, on
   *    full success. A mid-resume failure leaves the row in `failed`
   *    (caller wraps in try/catch and records `last_error`).
   *
   * Throws if the lead session can't be spawned. Worker failures are
   * captured but don't abort the whole resume — the lead being up is
   * what matters most.
   */
  async resume(opts: {
    leadRow: SessionRow;
    workerRows: SessionRow[];
    staggerMs: number;
    /**
     * update_system D.5 — extra text prepended to the LEAD's resume notice
     * only (e.g. "the server was updated to v0.5.1 — your work was
     * interrupted"). Workers deliberately do not get it: the lead owns the
     * team's narrative and is the one an operator addresses; N workers each
     * announcing the same update would just burn N contexts.
     *
     * Omitted ⇒ the resume notice is byte-for-byte what it has always been.
     */
    banner?: string | null;
  }): Promise<void> {
    if (this._leadSessionId) {
      throw new Error(`orchestrator ${this.id} already has a lead — resume called twice?`);
    }

    const leadRow = opts.leadRow;
    const leadNotice = buildResumeNotice(leadRow.log_path, opts.banner);
    // A remote host must be READY (master up, prepare done) before the
    // synchronous Session construction, and the previous incarnation's agents
    // there killed: a server restart closes our ssh clients, but a remote CLI
    // and its tool subprocesses may survive it (plan §4.7). Every host the team
    // used, once.
    const notReady = await this._readyHostsForResume([leadRow, ...opts.workerRows]);
    // Host down at boot (§4.7) — or survivors of the previous lead there that
    // could not be killed: the lead is NOT moved elsewhere nor started next to
    // them — its row says why, and the team stays `interrupted` (with that
    // reason) for the operator to restart once the host is back.
    const leadHostId = leadRow.exec_host ?? BUILTIN_EXEC_HOST_ID;
    const leadDown = notReady.get(leadRow.id);
    if (leadDown !== undefined) {
      this._markRowHostInterrupted(leadRow, HOST_UNAVAILABLE, `host-unavailable: ${leadDown}`);
      // Its workers on a down host too, so every row says why it did not come back.
      for (const w of opts.workerRows) {
        const why = notReady.get(w.id);
        if (why !== undefined) this._markRowHostInterrupted(w, HOST_UNAVAILABLE, `host-unavailable: ${why}`);
      }
      throw new ExecHostUnavailableError(leadHostId, leadDown);
    }
    const lead = this._leadSessionFromRow(leadRow, leadNotice);

    this._leadSessionId = lead.id;
    this.sessions.set(lead.id, lead);

    if (lead.status === 'failed') {
      this._setStatus('failed');
      this._lastError = lead.lastError;
      this._endedAt = new Date().toISOString();
      this._stopReason = 'resume-failed';
      throw new Error(`lead session failed to spawn on resume: ${lead.lastError ?? 'unknown'}`);
    }

    this._setStatus('running');
    eventBus.emitEvent({
      kind: 'session.created',
      orchestratorId: this.id,
      sessionId: lead.id,
      payload: lead.toView(),
    });
    lead.once('exit', () => this._onLeadExit());

    // Workers: stagger spawns to avoid /data/.claude-runtime contention.
    for (const workerRow of opts.workerRows) {
      if (workerRow.id === leadRow.id) continue; // safety net
      if (opts.staggerMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, opts.staggerMs));
      }
      // Persisted-paused sessions can't really resume into 'paused' — the
      // SIGSTOP target is gone. Bring them back as 'running' with a
      // last_error stamp so the operator sees what happened.
      const wasPaused = workerRow.status === 'paused';
      const workerDown = notReady.get(workerRow.id);
      if (workerDown !== undefined) {
        // Never moved (§4.7): marked, and resumed in place once its host answers.
        const marked = { ...workerRow, last_error: `host-unavailable: ${workerDown}` };
        this._markRowHostInterrupted(marked, HOST_UNAVAILABLE, marked.last_error);
        this._scheduleRowResume(marked);
        continue;
      }
      try {
        const worker = this.addWorker(this._workerSpecFromRow(workerRow));
        if (wasPaused) {
          log.warn({
            event: 'resume.paused_session_unpaused',
            orchId: this.id,
            sessionId: worker.id,
          });
        }
      } catch (err) {
        // A single worker failing shouldn't take down the team. Log + persist
        // a marker via the worker row (which already exists in DB from the
        // previous incarnation) — we leave the DB row as 'interrupted'
        // (atomic guard's flip) so it stays out of the live map.
        log.warn({
          event: 'resume.worker_spawn_failed',
          orchId: this.id,
          workerId: workerRow.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Successful resume: bump audit counters. Persists via writeOrchestrator.
    this._stampResumeCompleted();
  }

  /**
   * Spawn a worker. Throws `WorkerCapError` if the active worker count would
   * exceed `config.maxWorkersPerOrch`. The caller is responsible for any
   * `cwd` realpath validation BEFORE this is called — we don't redo it here
   * because the MCP and REST entrypoints have already done it.
   */
  addWorker(spec: WorkerSpec): Session {
    if (this._status === 'stopped' || this._status === 'failed' || this._status === 'stopping') {
      throw new Error(`orchestrator is ${this._status}; cannot spawn worker`);
    }
    const activeWorkers = this.listSessions().filter(
      (s) => s.type === 'worker' && this._isActive(s),
    );
    if (activeWorkers.length >= this.config.maxWorkersPerOrch) {
      throw new WorkerCapError(this.config.maxWorkersPerOrch);
    }

    const cwd = spec.cwd ?? this.init.lead.cwd;
    // The spec wins, the team default fills in. This is the seam a lead uses to
    // build a mixed team through `team.spawn_worker`.
    const provider = this._resolveProvider(spec.provider);
    // …and the fill-in is PROVIDER-SCOPED for all three of model / effort /
    // permission: the team's values only apply while the worker stays on the
    // team's provider. A claude team spawning a gemini worker with no explicit
    // model used to run `gemini -m claude-opus-…`, a spawn that fails inside
    // the agent's own PTY with a vendor error message while the UI reports
    // `running`. Same rule, same helper, as `POST /orchestrators`.
    // The host the worker will run on (resolved again, identically, below):
    // its provider's default model and alias resolution may depend on it.
    const workerDefaultsHost =
      this._execHosts.get(
        spec.existingId != null ? (spec.execHost ?? BUILTIN_EXEC_HOST_ID) : this.resolveExecHostId(spec.execHost),
      ) ?? null;
    const resolved = resolveAgentDefaults({
      provider,
      layers: [
        {
          source: 'spec',
          provider: spec.provider ?? null,
          model: spec.model ?? null,
          effort: spec.effort ?? null,
          permissionMode: spec.permissionMode ?? null,
        },
        {
          source: 'team',
          provider: this.defaultProvider,
          model: this.defaultModel,
          effort: this.defaultEffort,
          permissionMode: this.defaultPermissionMode,
        },
      ],
      fallbackProvider: this.defaultProvider,
      context: { channel: 'addWorker', orchId: this.id, worker: spec.name },
      // The worker's OWN host — its provider's default model may depend on it.
      host: workerDefaultsHost,
    });
    // A NEW worker execs the newest member of its alias' family; a resumed one
    // (`existingId`) keeps the model its row recorded — same agent, same model,
    // exactly like `resume()` does for the lead (docs/model-aliases.md).
    const model =
      spec.existingId != null
        ? resolved.model
        : (provider.resolveModel?.(resolved.model, workerDefaultsHost) ?? resolved.model);
    const effort = resolved.effort;
    const permissionMode = resolved.permissionMode;
    // Phase 8: reuse the persisted id when resuming so the row + log path
    // + mailbox routing stay stable; otherwise mint a fresh UUID.
    const sessionId = spec.existingId ?? crypto.randomUUID();
    // A resumed worker (`existingId`) comes back on the host its row names; a
    // new one resolves `spec > team > role > builtin`.
    const hostId =
      spec.existingId != null
        ? (spec.execHost ?? BUILTIN_EXEC_HOST_ID)
        : this.resolveExecHostId(spec.execHost);
    const preambleText = buildPreamble({
      identity: {
        name: spec.name,
        role: spec.role,
        sessionId,
        orchName: this.name,
      },
      isLead: false,
      customOverride: spec.preamble ?? this.workerPreamble,
      // Rendered for the worker's OWN provider, which in a mixed team is not
      // necessarily the team default (`team.spawn_worker({ provider })`).
      mcpToolName: (n) => provider.mcpToolName(n),
      pluginTools: this._readPluginTools(),
      skills: this._readSkills(sessionId, hostId),
      // Strip OFF features' preamble sections + lint stale mentions (D5).
      features: this._featuresFor(cwd),
    });

    const host = this._hostForSession(hostId, {
      providerId: provider.id,
      cwd,
      resumed: spec.existingId != null,
    });
    const transport = this._transportFor(host);
    const worker = new Session({
      id: sessionId,
      startedAt: spec.startedAt,
      messagesProcessed: spec.messagesProcessed,
      tokenUsage: spec.tokenUsage ?? null,
      reportedCostUsd: spec.reportedCostUsd ?? null,
      orchestratorId: this.id,
      name: spec.name,
      role: spec.role,
      type: 'worker',
      builtinTools: this._builtinToolsFor('worker'),
      cwd,
      initialPrompt: spec.prompt,
      preamble: preambleText,
      resumeNotice: spec.resumeNotice ?? null,
      model,
      effort,
      permissionMode,
      provider,
      logsDir: this.config.logsDir,
      ...transport,
      skipSpawn: spec.skipSpawn,
      agentProcessOverride: spec.agentProcessOverride,
      onStateChange: (s, force) => this._onSessionState(s, force),
      onContextReset: (s, cmd) => this._onSessionContextReset(s, cmd),
      // docs/auto-compact.md D1/D2 — the task boundary of this agent.
      onIdle: (s) => this._onSessionIdle(s),
      idleThresholdMs: this.config.idleThresholdMs,
      autoCompactBytes: this.config.contextAutoCompactBytes,
      // docs/auto-compact.md §8.1 (D9) — "resume" line after each `/compact`.
      // `=== true`: a hand-built partial `Config` (tests, embedders) without
      // the key keeps the v0.10.0 behaviour, like `autoCompactPct` undefined
      // reads as `disabled`.
      continueAfterCompact: this.config.continueAfterCompact === true,
      mainHttpPort: this.config.port,
      contextUsage: this._contextUsageWiring(provider, model, host),
    });

    this.sessions.set(worker.id, worker);

    // See `WorkerSpec.inPlaceResume`: the caller restores the previous
    // session and its view; nothing of this failed attempt is announced.
    if (spec.inPlaceResume && worker.status === 'failed') return worker;

    eventBus.emitEvent({
      kind: 'session.created',
      orchestratorId: this.id,
      sessionId: worker.id,
      payload: worker.toView(),
    });

    // Persist immediately so the worker row exists before any exit event.
    this.persistence.writeSession(worker, { force: true });

    // Worker exit handling — distinct from lead exit. Abnormal exit fires
    // a synthetic mailbox message + signal to the lead.
    worker.once('exit', () => this._onWorkerExit(worker));

    // Phase 3 auto-card: a brand-new worker (NOT a resumed one — resumes reuse
    // `existingId`, and its card already lives in SQLite) gets a `todo` card
    // auto-assigned to it, so the operator always sees the task in flight.
    // Best-effort: a board failure must NEVER fail a spawn (24/7 safety).
    // D8.5 — also consult the feature registry via the `features` thunk so a
    // disabled board writes no card. Default true when no thunk is wired (unit
    // tests): optional chaining short-circuits to `undefined`, and
    // `undefined !== false` is true.
    if (
      this._taskboard &&
      spec.existingId == null &&
      this._features?.().board !== false
    ) {
      try {
        this._taskboard.createAutoCardForWorker({
          orchestratorId: this.id,
          assigneeSessionId: worker.id,
          title: deriveAutoCardTitle(spec),
          body: spec.prompt ?? '',
          createdBy: this._leadSessionId ?? 'system',
        });
      } catch (err) {
        log.warn({
          event: 'taskboard.auto_card_failed',
          orchId: this.id,
          workerId: worker.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return worker;
  }

  /** Phase 4: every session state change funnels through here. */
  private _onSessionState(session: Session, force: boolean): void {
    // Process shutdown (`shutdownForRestart`): the rows must stay as they were
    // — live — for the next boot's auto-resume. The PTYs we just signalled die
    // while the shutdown awaits other teardown (MCP, HTTP), and a `killed`
    // persisted in that window used to make a session silently NOT come back.
    // Any transport, built-in included; the spawn path is untouched.
    if (this._shuttingDownForRestart && isTerminalStatus(session.status)) return;
    try {
      this.persistence.writeSession(session, { force });
    } catch (err) {
      log.warn({
        event: 'persistence.session_failed',
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Fired right after a session injected a `/clear` or `/compact`.
   *
   * It used to re-signal the inbox here behind a `setTimeout(2000)` — a guess
   * at how long a `/clear` takes to process, which was too short for a
   * `/compact` (a model call) and therefore only ever covered `/clear`.
   * docs/auto-compact.md D2 step 1 replaced it with something exact:
   * `Session._fireContextReset` drops `lastInboxSignalAt` as the command
   * reaches the PTY, and the NEXT idle boundary — i.e. the moment the
   * compaction is genuinely over and the PTY goes quiet — re-signals whatever
   * is still queued. One rule, both commands, no timer.
   *
   * Kept as a hook (rather than unwired) because it is the one callback that
   * observes a reset actually landing, and `SessionInit.onContextReset` is part
   * of the Session's published surface.
   */
  private _onSessionContextReset(session: Session, cmd: ContextResetCommand): void {
    log.debug({
      event: 'session.context_reset_observed',
      orchId: this.id,
      sessionId: session.id,
      cmd,
      inboxCount: this.mailbox.size(session.id),
    });
  }

  // --- docs/auto-compact.md D2 — the idle boundary handler ----------------

  /**
   * The agent named by `session` has just gone idle, and the Session has
   * already vouched that the line is free (step 0 of D2 lives in
   * `Session._fireIdleBoundary`: right status, no dialog, no armed reset, no
   * armed notice). Three steps, synchronous, in this order — preceded since
   * v0.10.1 by step 0bis, the post-compact nudge (docs/auto-compact.md §8.1),
   * which, when it types, takes the whole boundary.
   *
   * Synchronous on purpose: everything it reads is a cached snapshot or an
   * O(1) queue length, and an `async` handler re-entered by a second boundary
   * would have to carry its own lock for no benefit at all.
   */
  private _onSessionIdle(session: Session): void {
    const queued = this.mailbox.size(session.id);
    // Is the inbox signal owed at this boundary? This IS guarantee G.
    //
    // "Signal when something arrived after the last signal we sent" doubles as
    // "signal again after a context reset", because `_fireContextReset` drops
    // the stamp to `null` on submission. One rule covers both, and the cap it
    // implies is exactly one nudge per message: an agent that ignores its inbox
    // is not re-poked at every boundary for the rest of its life.
    //
    // It also closes the hole the mailbox has had since Phase 3 — a message
    // that arrives MID-TURN is never signalled (`messaging.sendMessage` only
    // injects when the recipient is already idle), so it waited for the agent
    // to poll. It is now delivered at the end of that turn.
    //
    // Computed once, up front, because two steps below can deliver it: the
    // post-compact nudge (0bis, combined into one line) or the plain signal (1).
    const inboxDue = queued > 0 && this._inboxSignalDue(session);
    // --- 0bis. The post-compact nudge (docs/auto-compact.md §8.1, D9) -----
    //
    // A server-fired `/compact` reached the PTY and THIS is the first free
    // boundary since: the compaction is over (its spinner kept the PTY busy
    // for the whole model call) and the agent is sitting at an empty prompt.
    // Tell it to resume — with the inbox signal folded into the same line when
    // it is owed too, so exactly one injection hits the Ink input line.
    //
    // Typed ⇒ the boundary is spent: the agent was just handed a turn, it is no
    // longer "idle with nothing to do", so there is no auto-compact decision to
    // take (the gauge is `stale`/`not-grown` right after a reset anyway) and no
    // sample to freshen for it — the resumed turn's own boundary does both.
    // Refused (line busy) ⇒ nothing consumed, fall through to the usual steps;
    // the nudge goes out at a later boundary.
    if (session.postCompactNudgeOwed && this._nudgeAfterCompact(session, queued, inboxDue)) {
      return;
    }
    // --- 1. The inbox signal ----------------------------------------------
    if (inboxDue) {
      try {
        if (!session.signalInbox()) {
          // Refused because the line is busy (a half-typed injection). Not an
          // error: the stamp was not moved either, so the next boundary
          // retries this very message.
          log.debug({
            event: 'session.inbox_signal_deferred',
            orchId: this.id,
            sessionId: session.id,
            inboxCount: queued,
          });
        }
      } catch (err) {
        log.warn({
          event: 'session.inbox_signal_failed',
          orchId: this.id,
          sessionId: session.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // --- 2. The auto-compact decision ------------------------------------
    this._decideSessionAutoCompact(session, queued);
    // --- 3. Read what the turn just wrote ----------------------------------
    //
    // A turn has just ended, so its API calls are on disk and unread. This is
    // the server-side trigger of the per-call ledger (`session_calls`) and of
    // the token totals: without it, an instance nobody is watching would read
    // NO worker transcript at all (`toView()` — the other trigger — runs on the
    // UI's poll, and workers default to auto-compact OFF), and a restart would
    // drop whatever the cursor had not reached.
    //
    // Fire-and-forget, TTL ignored, at most one per period of silence — i.e.
    // one incremental read (the bytes since the cursor, not a scan) per turn,
    // chained only while the cursor is behind. The in-flight flag and the
    // global cap still hold. It also freshens the gauge for the NEXT
    // auto-compact decision, which only ever makes that decision better
    // informed. Not decided by `decision`: the ledger wants every turn whatever
    // the auto-compact settings.
    session.catchUpContextUsage();
  }

  /**
   * D2 step 1's rule, on its own: is there mail newer than the last inbox
   * signal this agent got (or has the stamp been dropped by a context reset)?
   * Only meaningful when the queue is non-empty — the caller checks that.
   */
  private _inboxSignalDue(session: Session): boolean {
    const newest = this.mailbox.newestTs(session.id);
    const stamp = session.lastInboxSignalAt;
    return stamp === null || (newest !== null && newest > stamp);
  }

  /**
   * Step 0bis of D2 (docs/auto-compact.md §8.1, D9) — type the post-compact
   * nudge through `Session.signalPostCompact`, the same gate as the inbox
   * signal, and make it visible. Returns `true` only when the line was
   * actually typed; `false` leaves the nudge owed for a later boundary.
   *
   * `withInbox` folds the inbox signal into the same line (and stamps it), so
   * a boundary never carries two injections — see
   * `POST_COMPACT_NUDGE_WITH_INBOX_TEXT`.
   */
  private _nudgeAfterCompact(session: Session, inboxCount: number, withInbox: boolean): boolean {
    let typed: boolean;
    try {
      typed = session.signalPostCompact({ inbox: withInbox });
    } catch (err) {
      log.warn({
        event: 'session.post_compact_nudge_failed',
        orchId: this.id,
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    if (!typed) {
      // The line is taken (another injection half-typed, a dialog raised
      // between the boundary and here). Not an error, nothing was consumed.
      log.debug({
        event: 'session.post_compact_nudge_deferred',
        orchId: this.id,
        sessionId: session.id,
        inboxCount,
      });
      return false;
    }
    // The console line is written by the Session itself, BEFORE the text it
    // types (see `signalPostCompact`), so the two never share a line.
    log.info({
      event: 'session.post_compact_nudge',
      orchId: this.id,
      sessionId: session.id,
      sessionType: session.type,
      inboxCount,
      inboxSignalled: withInbox,
    });
    eventBus.emitEvent({
      kind: 'session.post_compact_nudge',
      orchestratorId: this.id,
      sessionId: session.id,
      payload: { inboxCount, inboxSignalled: withInbox },
    });
    return true;
  }

  /**
   * Step 2 of D2 — run the pure decision, log it the way an operator can act
   * on, and arm the `/compact` when it says so.
   *
   * The threshold depends on WHO the agent is (docs/auto-compact.md §8.2):
   * the lead uses the role's `autoCompactPct`, a worker the role's
   * `workerAutoCompactPct` — OFF unless the role or the instance turns it on.
   */
  private _decideSessionAutoCompact(session: Session, inboxCount: number): AutoCompactDecision {
    const thresholdPct = this._autoCompactThresholdPct(session.type);
    const usage = session.contextUsage;
    const input: AutoCompactInput = {
      thresholdPct,
      usage,
      floorTokens: session.contextFloorTokens,
      inboxCount,
      resetPending: session.hasPendingContextReset,
      dialogPending: session.dialogPending,
    };
    const decision = decideAutoCompact(input);
    // The rounded percentage, for the logs only — `null` when there is nothing
    // honest to print (gemini, an unknown model window, a session with no turn
    // yet). Never invented.
    const pct = usage?.pct != null ? Math.round(usage.pct * 100) : null;

    if (!decision.fire) {
      // C3 starving C1: the agent has mail it has never read, and that alone is
      // what is keeping it from being compacted. Re-run the SAME pure function
      // with an empty inbox to find out — once per session, until the next
      // actual arming, because the fix is human (or the agent finally reading
      // its inbox), not another log line.
      if (
        decision.reason === 'inbox-pending' &&
        !session.autoCompactStarvedWarned &&
        decideAutoCompact({ ...input, inboxCount: 0 }).fire
      ) {
        session.autoCompactStarvedWarned = true;
        log.warn({
          event: 'session.auto_compact_starved',
          orchId: this.id,
          sessionId: session.id,
          inboxCount,
          thresholdPct,
          ...(pct !== null ? { pct } : {}),
        });
      }
      // "Why is my agent not compacting" is answered by the FIRST reason that
      // stopped it, and an agent sitting below its threshold produces one of
      // these per boundary forever — so `info` on a CHANGE of reason, `debug`
      // otherwise. The line carries the dialog type for `blocked`, which is the
      // one reason whose fix is a human walking to a console.
      const changed = session.lastAutoCompactSkipReason !== decision.reason;
      session.lastAutoCompactSkipReason = decision.reason;
      const entry = {
        event: 'session.auto_compact_skipped',
        orchId: this.id,
        sessionId: session.id,
        reason: decision.reason,
        ...(pct !== null ? { pct } : {}),
        ...(decision.reason === 'blocked' && session.dialogPendingType !== null
          ? { notificationType: session.dialogPendingType }
          : {}),
      };
      if (changed) log.info(entry);
      else log.debug(entry);
      return decision;
    }

    // It fires at the NEXT boundary — which is right now if the agent is still
    // idle, or after the current turn if a message woke it in between. Refused
    // (`false`) only on a race with another armer; nothing to log loudly, the
    // next boundary answers `reset-pending`.
    const armed = session.requestContextReset('/compact', {
      idleMs: this.config.idleThresholdMs,
      instructions: AUTO_COMPACT_INSTRUCTIONS,
    });
    if (!armed) return decision;
    session.lastAutoCompactSkipReason = null;
    session.autoCompactStarvedWarned = false;
    // Same channel as `context /compact armed`, so an operator attached to the
    // console sees the decision and its two figures, not just its effect.
    session.appendServerLogLine(
      `[swarm-os] auto-compact armed — context ${decision.pct}% ≥ ${thresholdPct}%`,
    );
    log.info({
      event: 'session.auto_compact_armed',
      orchId: this.id,
      sessionId: session.id,
      sessionType: session.type,
      pct: decision.pct,
      thresholdPct,
      floorTokens: session.contextFloorTokens,
    });
    eventBus.emitEvent({
      kind: 'session.auto_compact',
      orchestratorId: this.id,
      sessionId: session.id,
      payload: { pct: decision.pct, thresholdPct },
    });
    return decision;
  }

  /**
   * docs/outils-par-role.md — the built-in tool allow-list for a session of
   * `sessionType` in this team, or `null` (every tool). A resolver that THROWS
   * (store error) degrades to `null`: a spawn must never fail over a tool list.
   */
  private _builtinToolsFor(sessionType: SessionType): string[] | null {
    if (!this._toolPolicy) return null;
    try {
      return this._toolPolicy.builtinToolsFor(this.roleId, sessionType);
    } catch (err) {
      log.warn({
        event: 'orchestrator.tool_policy_failed',
        orchestratorId: this.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * D6 — the threshold in force for this team RIGHT NOW, in percent, for one
   * kind of agent (docs/auto-compact.md §8.2): `'lead'` (the default, and the
   * only kind v0.10.0 knew) or `'worker'`.
   *
   * Re-read at every boundary and never cached: a role edited while the fleet
   * runs must apply at the next boundary of each of its agents. A resolver that
   * throws (a store mid-migration, a plugin-supplied one) costs the override,
   * never the boundary — we fall back to the instance default of the same
   * kind rather than skipping the decision.
   */
  private _autoCompactThresholdPct(sessionType: SessionType = 'lead'): number {
    if (this._autoCompact !== null) {
      try {
        return this._autoCompact.thresholdPctFor(this.roleId, sessionType);
      } catch (err) {
        log.warn({
          event: 'orch.auto_compact_threshold_unavailable',
          orchId: this.id,
          sessionType,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // A partial `Config` without the worker key reads `undefined`, which the
    // pure decision answers `disabled` — the same default the real config has.
    return sessionType === 'worker' ? this.config.workerAutoCompactPct : this.config.autoCompactPct;
  }

  /**
   * Lead-driven context reset of a specific session in this team. Used by the
   * `team.clear_worker` MCP tool: a worker that reports "done" is reset by the
   * lead (the worker never self-clears — that decision is the lead's). Returns
   * `false` for unknown / non-worker / terminated targets, or when a reset is
   * already armed. The command fires at the worker's next idle boundary.
   */
  requestWorkerContextReset(
    id: string,
    cmd: ContextResetCommand,
    instructions?: string,
  ): boolean {
    const s = this.sessions.get(id);
    if (!s || s.type !== 'worker') return false;
    return s.requestContextReset(cmd, {
      idleMs: this.config.idleThresholdMs,
      instructions,
    });
  }

  /**
   * Operator-driven context reset of ANY session in this team, lead included
   * (docs/monitoring-agents.md, "Action compact/clear opérateur"). Backs
   * `POST /sessions/:id/context-reset`.
   *
   * Separate from `requestWorkerContextReset` on purpose: that one stays
   * worker-only because it backs the `team.clear_worker` MCP tool, where "the
   * lead decides, the worker never self-clears" IS the semantics. A human
   * asking has no such constraint — a lead is as resettable as a worker.
   *
   * Refusals are `SessionActionError`s so the HTTP layer maps them for free,
   * and they are checked in this order so each one stays distinguishable:
   * unknown id (404) → provider without the command → session not live →
   * reset already armed. The command itself is only ARMED here; it fires at
   * the session's next idle boundary, never mid-turn.
   */
  requestContextReset(
    sessionId: string,
    cmd: ContextResetCommand,
    instructions?: string,
  ): Session {
    const s = this.sessions.get(sessionId);
    if (!s) {
      throw new SessionActionError('SESSION_UNKNOWN', `session ${sessionId} not found`, 404);
    }
    if (!s.supportsContextReset(cmd)) {
      throw new SessionActionError(
        'PROVIDER_NO_RESET',
        `provider '${s.toView().provider}' has no '${cmd}' — nothing would be typed`,
        409,
      );
    }
    if (s.status !== 'running' && s.status !== 'waiting') {
      throw new SessionActionError(
        'SESSION_NOT_ACTIVE',
        `session ${sessionId} is not active (status=${s.status})`,
        409,
      );
    }
    if (s.hasPendingContextReset) {
      throw new SessionActionError(
        'RESET_ALREADY_PENDING',
        `session ${sessionId} already has a context reset armed`,
        409,
      );
    }
    if (!s.requestContextReset(cmd, { idleMs: this.config.idleThresholdMs, instructions })) {
      // Every documented refusal is covered above, so landing here means the
      // session lost its PTY between the status check and the arm. Report it
      // rather than answer 200 for a command nobody will ever type.
      throw new SessionActionError(
        'SESSION_NOT_ACTIVE',
        `session ${sessionId} has no live agent process`,
        409,
      );
    }
    return s;
  }

  /**
   * Kill a single worker by session id. SIGTERM, 5s grace, SIGKILL.
   *
   * Idempotent: returns `false` if the id is unknown OR the session is
   * already terminated, `true` if a stop was actually requested. Lead is
   * NEVER killable via this entrypoint — use `stop()` to take down the
   * whole orchestrator.
   */
  killWorker(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    if (s.type !== 'worker') return false;
    if (
      s.status === 'exited' ||
      s.status === 'killed' ||
      s.status === 'failed' ||
      s.status === 'interrupted'
    ) {
      return false;
    }
    s.stop('killed-by-lead', 5000);
    return true;
  }

  /**
   * Kill every worker in the team (lead survives). Returns the ids that
   * were actually targeted.
   */
  killAllWorkers(): string[] {
    const killed: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.type !== 'worker') continue;
      if (this.killWorker(s.id)) killed.push(s.id);
    }
    return killed;
  }

  // --- S5 per-session lifecycle actions ---------------------------------

  /**
   * S5 — stop a single worker. Refuses the lead (use `DELETE /orchestrators`
   * to take down the whole team) and refuses already-terminated sessions.
   *
   * When `opts.hideAfterExit` is true, the session will be soft-deleted from
   * the map once the PTY actually exits (handled in `_onWorkerExit`). Used by
   * the KILL UI button to collapse the two-click stop-then-remove flow.
   */
  stopSession(
    id: string,
    reason = 'user-stop-rest',
    opts: { hideAfterExit?: boolean } = {},
  ): Session {
    const s = this.sessions.get(id);
    if (!s) {
      throw new SessionActionError('SESSION_UNKNOWN', `session ${id} not found`, 404);
    }
    if (s.type === 'lead') {
      throw new SessionActionError(
        'LEAD_NOT_STOPPABLE',
        'cannot stop the lead session directly — use DELETE /orchestrators/:id',
        409,
      );
    }
    if (
      s.status === 'exited' ||
      s.status === 'killed' ||
      s.status === 'failed' ||
      s.status === 'interrupted'
    ) {
      throw new SessionActionError(
        'ALREADY_TERMINATED',
        `session ${id} is already terminated (status=${s.status})`,
        409,
      );
    }
    if (opts.hideAfterExit) s.setHideAfterExit(true);
    s.stop(reason, 5000);
    return s;
  }

  /**
   * S5 — pause a session (SIGSTOP). Lead is allowed (operator may want to
   * freeze the lead to inspect state); workers obviously are too.
   */
  pauseSession(id: string, reason = 'user-pause-rest'): Session {
    const s = this.sessions.get(id);
    if (!s) {
      throw new SessionActionError('SESSION_UNKNOWN', `session ${id} not found`, 404);
    }
    if (
      s.status === 'exited' ||
      s.status === 'killed' ||
      s.status === 'failed' ||
      s.status === 'interrupted'
    ) {
      throw new SessionActionError(
        'ALREADY_TERMINATED',
        `session ${id} is terminated (status=${s.status})`,
        409,
      );
    }
    if (!s.pause(reason)) {
      throw new SessionActionError(
        'INVALID_TRANSITION',
        `session ${id} cannot be paused from status=${s.status}`,
        409,
      );
    }
    return s;
  }

  /** S5 — resume a paused session (SIGCONT). */
  resumeSession(id: string, reason = 'user-resume-rest'): Session {
    const s = this.sessions.get(id);
    if (!s) {
      throw new SessionActionError('SESSION_UNKNOWN', `session ${id} not found`, 404);
    }
    if (s.status !== 'paused') {
      throw new SessionActionError(
        'NOT_PAUSED',
        `session ${id} is not paused (status=${s.status})`,
        409,
      );
    }
    if (!s.resume(reason)) {
      throw new SessionActionError(
        'INVALID_TRANSITION',
        `session ${id} could not be resumed`,
        409,
      );
    }
    return s;
  }

  /**
   * S5 — restart a worker: stop the existing PTY (marked `killed` with
   * `stopReason: 'restart-requested'`) and spawn a fresh session with the
   * same config (model, effort, permissionMode, cwd, role, name, prompt).
   *
   * The new session has a fresh UUID (see plan §5.1) — the old row stays
   * visible in history. Lead restart is forbidden (cf. §5.2): bringing the
   * lead back up requires rebuilding the entire team.
   */
  restartSession(id: string): { oldSession: Session; newSession: Session } {
    const old = this.sessions.get(id);
    if (!old) {
      throw new SessionActionError('SESSION_UNKNOWN', `session ${id} not found`, 404);
    }
    if (old.type === 'lead') {
      throw new SessionActionError(
        'LEAD_NOT_RESTARTABLE',
        'cannot restart the lead — destroy and recreate the whole orchestrator',
        409,
      );
    }
    if (old.restarting) {
      throw new SessionActionError(
        'RESTART_IN_PROGRESS',
        `session ${id} is already being restarted`,
        409,
      );
    }
    old.setRestarting(true);
    // Recapture the spawn config BEFORE asking the old session to die — the
    // accessors are still valid for terminal sessions, but reading first
    // keeps the code path simpler and resilient to future changes.
    const spec: WorkerSpec = {
      name: old.name,
      role: old.role,
      prompt: old.initialPromptRaw ?? '',
      cwd: old.cwd,
      model: old.model,
      effort: old.effort,
      permissionMode: old.permissionMode,
      // Carry the provider across a restart. Omitting it would silently
      // re-resolve to the TEAM default, so restarting the gemini worker of a
      // claude team would bring it back as claude — with `old.model` (a gemini
      // id) still pinned, which then fails inside the agent's PTY.
      provider: old.toView().provider,
      // Same machine as before: a restart is not a migration.
      execHost: old.execHostId,
    };
    // Kill the old session if it's still alive — otherwise leave it as-is
    // (its row stays in history). Even terminated, mark the stop reason so
    // history reports "restart-requested" instead of a stale value.
    if (
      old.status !== 'exited' &&
      old.status !== 'killed' &&
      old.status !== 'failed' &&
      old.status !== 'interrupted'
    ) {
      old.stop('restart-requested', 5000);
    }
    // addWorker mints a new UUID, rebuilds the preamble against the new
    // session id, and emits `session.created` itself.
    let newSession: Session;
    try {
      newSession = this.addWorker(spec);
    } finally {
      // Always clear the flag — a successful restart hands off to the new
      // session, a failed one leaves the old session in its terminal state.
      old.setRestarting(false);
    }
    return { oldSession: old, newSession };
  }

  /**
   * Idempotent stop: SIGTERM lead+workers, grace 5s, SIGKILL.
   */
  stop(reason: string): void {
    if (this._status === 'stopped' || this._status === 'failed') return;
    if (this._status !== 'stopping') {
      this._setStatus('stopping');
    }
    this._stopReason ??= reason;
    this._cancelTransportResumes();
    this._killTransportLostOrphans();
    for (const s of this.sessions.values()) {
      s.stop(reason, 5000);
    }
    // Wipe the mailbox now — every PTY is going down anyway, no point
    // keeping queued messages that nobody can read.
    this.mailbox.clearAll();
    // Safety net: if the lead never emits exit (e.g. spawn-failed lead with no
    // 'exit' EventEmitter event), force the transition after grace+1s.
    const safety = setTimeout(() => {
      if (this._status === 'stopping') {
        this._setStatus('stopped');
        this._endedAt ??= new Date().toISOString();
      }
    }, 6000);
    safety.unref();
  }

  /**
   * Process-shutdown tear-down (SIGTERM/SIGINT to the server). Kills the
   * session PTYs and clears the mailbox, but DELIBERATELY does not mutate
   * the orchestrator's persisted state: status stays `running`, `stopReason`
   * stays null, `endedAt` stays null. The DB row therefore looks like
   * "still live" to the next boot, and `listResumableOrchestrators()` picks
   * it up via the normal auto-resume path.
   *
   * The reaper branch in `loadResumableState()` (orchs in 'stopping') stays
   * reserved for operator-initiated stops (`Orchestrator.stop()` via REST
   * or MCP) that didn't finish before the process died — those legitimately
   * shouldn't come back.
   */
  shutdownForRestart(reason: string): void {
    if (this._status === 'stopped' || this._status === 'failed') return;
    // Suppress the lead/worker exit cascade so the dying PTYs don't drag
    // the orch into 'stopping' via _onLeadExit → this.stop('lead-stopped').
    this._shuttingDownForRestart = true;
    this._cancelTransportResumes();
    for (const s of this.sessions.values()) {
      // Its exit-time transcript read would race the exec hosts' masters going
      // away (and could not be persisted anyway, see `_onSessionState`).
      s.prepareForProcessShutdown();
      s.stop(reason, 5000);
    }
    this.mailbox.clearAll();
  }

  // --- Accessors ---------------------------------------------------------

  get status(): OrchestratorStatus {
    return this._status;
  }

  get leadSessionId(): string | null {
    return this._leadSessionId;
  }

  get lead(): Session | null {
    return this._leadSessionId ? (this.sessions.get(this._leadSessionId) ?? null) : null;
  }

  getSession(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  listSessions(): Session[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Soft-delete a terminal worker session from the map. Callers must check
   * that the session exists, is terminal, and is NOT the lead (lead removal
   * goes through `Spawner.hideOrchestrator`). Returns true if hidden, false
   * if the session was not found or was already gone.
   *
   * The in-memory row is dropped so subsequent `toView()` calls do not
   * include it; the DB row is flipped `hidden_at` so it stays out of
   * history lists too.
   */
  hideSession(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.sessions.delete(id);
    this.mailbox.removeSession(id);
    this._cancelTransportResume(id);
    // plan §8 risk 6 — a removed session on a user-defined host takes its
    // per-session dir off the host's disk. Guarded, best-effort, no-op locally.
    session.cleanupHostArtifacts();
    this.persistence.db.hideSession(id);
    return true;
  }

  toView(): OrchestratorView {
    const sessions = this.listSessions().map((s) => {
      // Monitoring — THE heartbeat of the context tracker (no timer exists in
      // this feature): the UI polls `/orchestrators` every 3 s, and this call
      // starts at most one TTL'd, byte-bounded transcript read per session.
      // Fire-and-forget by construction — it returns before any I/O happens, so
      // the view below is always the previous snapshot.
      s.maybeRefreshContextUsage();
      return {
        ...s.toView(),
        // Monitoring — decorated here rather than in `Session.toView()`: the
        // session has no handle on the mailbox. O(1), and 0 once drained.
        inboxCount: this.mailbox.size(s.id),
      };
    });
    const base = {
      id: this.id,
      name: this.name,
      role: this.role,
      roleId: this.roleId,
      status: this._status,
      leadSessionId: this._leadSessionId,
      defaultModel: this.defaultModel,
      defaultEffort: this.defaultEffort,
      defaultPermissionMode: this.defaultPermissionMode,
      defaultProvider: this.defaultProvider,
      ...(this.defaultExecHost ? { defaultExecHost: this.defaultExecHost } : {}),
      ...(this._execHostAllow ? { execHostAllow: [...this._execHostAllow] } : {}),
      leadPreamble: this.leadPreamble,
      workerPreamble: this.workerPreamble,
      createdAt: this.createdAt,
      endedAt: this._endedAt,
      lastError: this._lastError,
      sessions,
      msgCount: this.mailbox.messagesTotal,
      stopReason: this._stopReason,
      // Phase 8 — auto-resume audit, surfaced for UI chip.
      resumeCount: this._resumeCount,
      lastResumedAt: this._lastResumedAt,
    };
    return {
      ...base,
      // S7 — derived field, recomputed on every serialization. Cheap
      // (O(N) over sessions, N ≤ maxWorkersPerOrch).
      health: computeOrchestratorHealth(base),
    };
  }

  /**
   * Phase 8 — bump the resume audit counters. Called once per successful
   * `resume()` at the very end so the count never reflects a half-resumed
   * orch. UPSERT through the existing persistence hook.
   */
  _stampResumeCompleted(): void {
    this._resumeCount++;
    this._lastResumedAt = new Date().toISOString();
    try {
      this.persistence.writeOrchestrator(this);
    } catch (err) {
      log.warn({
        event: 'persistence.resume_stamp_failed',
        orchId: this.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // --- Internals ---------------------------------------------------------

  private _isActive(s: Session): boolean {
    // S5 — `paused` counts as active: the PTY still exists, the slot in the
    // worker cap is consumed, and pause/resume must not let an operator
    // sneak past `maxWorkersPerOrch`. Treat it the same as running for every
    // active-set computation.
    return (
      s.status === 'running' ||
      s.status === 'starting' ||
      s.status === 'waiting' ||
      s.status === 'paused'
    );
  }

  private _setStatus(s: OrchestratorStatus): void {
    if (this._status === s) return;
    this._status = s;
    eventBus.emitEvent({
      kind: 'orchestrator.updated',
      orchestratorId: this.id,
      payload: { status: s },
    });
    // Phase 4: persist + maybe notify on terminal transitions.
    try {
      this.persistence.writeOrchestrator(this);
    } catch (err) {
      log.warn({
        event: 'persistence.orch_failed',
        orchId: this.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if ((s === 'stopped' || s === 'failed') && !this._endNotified) {
      this._endNotified = true;
      const lead = this.lead;
      const message =
        s === 'stopped'
          ? `Orchestrator ${this.name} stopped cleanly${this._stopReason ? ` (${this._stopReason})` : ''}.`
          : `Orchestrator ${this.name} failed${this._lastError ? `: ${this._lastError}` : ''}.`;
      // Fire-and-forget — `Notifier.notify` already wraps in try/catch and
      // is timeout-bounded, but we wrap once more so a buggy notifier can't
      // crash the orchestrator.
      void this.notifier
        .notify({
          kind: 'orchestrator.ended',
          orchestrator: {
            id: this.id,
            name: this.name,
            role: this.role,
            status: s,
          },
          session: lead
            ? {
                id: lead.id,
                name: lead.name,
                role: lead.role,
                type: lead.type,
                status: lead.status,
                exitCode: lead.exitCode,
                stopReason: lead.stopReason,
              }
            : undefined,
          message,
          extra: {
            exitCode: lead?.exitCode ?? null,
            stopReason: this._stopReason,
          },
        })
        .catch((err) => {
          log.warn({
            event: 'notify.dispatch_failed',
            kind: 'orchestrator.ended',
            orchId: this.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
    // KILL UI flow on the lead: hide the whole team once it reaches terminal.
    // Guarded by `_hideRequestFired` so we never invoke the callback twice
    // (a `stopped → failed` re-transition is unlikely but possible if a
    // downstream component reclassifies).
    if (
      (s === 'stopped' || s === 'failed') &&
      this._hideOnExit &&
      !this._hideRequestFired &&
      this._onHideRequested
    ) {
      this._hideRequestFired = true;
      try {
        this._onHideRequested(this.id);
      } catch (err) {
        log.warn({
          event: 'hide_on_exit.callback_failed',
          orchId: this.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Resume `old` IN PLACE (same id, same row, same transcript tree) once its
   * exec host answers again, after a transport loss (plan §4.7).
   *
   * Each attempt: `ensureReady` (re-creates the master — retrying through
   * "port in use" while the host still holds the old forwards — and redoes the
   * prepare round trip), then the orphan kill (the remote CLI and its tool
   * subprocesses usually survive a blip, and a second agent on the same cwd
   * and transcript is the one outcome that must never happen), then the spawn.
   * Backoff between attempts; gives up after `TRANSPORT_RESUME_GIVE_UP_MS`
   * (the session stays `interrupted`; a lead then takes the team down as an
   * ordinary lead exit would have).
   */
  private _scheduleTransportResume(old: Session, attempt = 0, firstAt = Date.now()): void {
    const tunnels = this._tunnels;
    if (!tunnels) return;
    this._cancelTransportResume(old.id);
    if (Date.now() - firstAt > TRANSPORT_RESUME_GIVE_UP_MS) {
      log.warn({ event: 'transport_resume.gave_up', orchId: this.id, sessionId: old.id, attempt });
      // Re-labelled so a later boot does not resume it either (only
      // `transport-lost` rows are boot-resumable).
      old.markTransportResumeAbandoned(TRANSPORT_RESUME_ABANDONED);
      if (old.id === this._leadSessionId && this._status === 'running') this.stop('transport-lost');
      return;
    }
    const delay =
      TRANSPORT_RESUME_BACKOFF_MS[Math.min(attempt, TRANSPORT_RESUME_BACKOFF_MS.length - 1)] as number;
    log.info({
      event: 'transport_resume.scheduled',
      orchId: this.id,
      sessionId: old.id,
      hostId: old.execHostId,
      attempt,
      delayMs: delay,
    });
    const timer = setTimeout(() => {
      this._transportResumes.delete(old.id);
      void this._attemptTransportResume(old, tunnels).then((done) => {
        if (!done && this._stillResumable(old)) {
          this._scheduleTransportResume(old, attempt + 1, firstAt);
        }
      });
    }, delay);
    timer.unref?.();
    this._transportResumes.set(old.id, timer);
  }

  /**
   * A synchronous respawn of `old` (same id) failed: put `old` back in the map
   * and its row back in the DB, and tell the UI. The failed attempt already
   * emitted `session.status_changed`/`session.exited` with `failed` for this
   * id; without this event the UI would show the session failed while the
   * server still holds it `interrupted`, awaiting the next attempt.
   */
  private _restoreAfterFailedRespawn(old: Session): void {
    this.sessions.set(old.id, old);
    this.persistence.writeSession(old, { force: true });
    eventBus.emitEvent({
      kind: 'session.status_changed',
      orchestratorId: this.id,
      sessionId: old.id,
      payload: { status: old.status, stopReason: old.stopReason, view: old.toView() },
    });
  }

  /** The team still wants `old` back, and nothing replaced it meanwhile. */
  private _stillResumable(old: Session): boolean {
    return (
      this._status === 'running' &&
      !this._shuttingDownForRestart &&
      this.sessions.get(old.id) === old
    );
  }

  /** One attempt; `true` when the session is back (or no longer wanted). */
  private async _attemptTransportResume(old: Session, tunnels: HostTunnels): Promise<boolean> {
    if (!this._stillResumable(old)) return true;
    const started = Date.now();
    try {
      const host = this._execHosts.require(old.execHostId);
      await tunnels.ensureReady(host, { budgetMs: 60_000, retry: true });
      const remaining = await tunnels.killOrphans(host, old.id);
      if (remaining !== 0) {
        // Never start a second agent next to a survivor we could not kill.
        throw new Error(`orphan kill left ${remaining ?? 'an unknown number of'} process(es)`);
      }
      if (!this._stillResumable(old)) return true;
      const notice = buildResumeNotice(old.logPath);
      if (old.id === this._leadSessionId) {
        const row = { ...sessionToRow(old.toView(), old.initialPromptRaw), exec_host: host.id };
        const lead = this._leadSessionFromRow(row, notice);
        this.sessions.set(lead.id, lead);
        if (lead.status === 'failed') {
          // A synchronous spawn failure never emits `exit`: keep the OLD
          // session as the team's lead and retry, rather than reporting success
          // with a dead lead under a running team.
          this._restoreAfterFailedRespawn(old);
          throw new Error(`lead respawn failed: ${lead.lastError ?? 'unknown'}`);
        }
        eventBus.emitEvent({
          kind: 'session.created',
          orchestratorId: this.id,
          sessionId: lead.id,
          payload: lead.toView(),
        });
        this.persistence.writeSession(lead, { force: true });
        lead.once('exit', () => this._onLeadExit());
      } else {
        const v = old.toView();
        const worker = this.addWorker({
          name: old.name,
          role: old.role,
          prompt: old.initialPromptRaw ?? '',
          cwd: old.cwd,
          model: old.model,
          effort: old.effort,
          permissionMode: old.permissionMode,
          provider: v.provider,
          execHost: host.id,
          existingId: old.id,
          startedAt: old.startedAt,
          messagesProcessed: old.messagesProcessed,
          tokenUsage: old.tokenUsage,
          reportedCostUsd: old.reportedCostUsd,
          resumeNotice: notice,
          inPlaceResume: true,
        });
        if (worker.status === 'failed') {
          this._restoreAfterFailedRespawn(old);
          throw new Error(`worker respawn failed: ${worker.lastError ?? 'unknown'}`);
        }
      }
      log.info({
        event: 'transport_resume.ok',
        orchId: this.id,
        sessionId: old.id,
        hostId: host.id,
        ms: Date.now() - started,
      });
      return true;
    } catch (err) {
      log.warn({
        event: 'transport_resume.attempt_failed',
        orchId: this.id,
        sessionId: old.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /**
   * A stopped team must not leave agents running on a host: the sessions it
   * still counted as transport-lost may have survivors there (§4.7). Fire and
   * forget — the kill runs only if the host answers now; otherwise sshd's
   * `ClientAlive` reaps them on the host.
   */
  private _killTransportLostOrphans(): void {
    const tunnels = this._tunnels;
    if (!tunnels) return;
    const targets: Array<{ id: string; hostId: string }> = [];
    for (const s of this.sessions.values()) {
      if (s.status !== 'interrupted' || s.stopReason !== TRANSPORT_LOST) continue;
      targets.push({ id: s.id, hostId: s.execHostId });
    }
    // Boot-marked worker rows (host down at boot) are not in `sessions`, but
    // their previous incarnation may well have survived on the host too.
    for (const r of this._pendingRows.values()) {
      if (this.sessions.has(r.id)) continue;
      targets.push({ id: r.id, hostId: r.exec_host ?? BUILTIN_EXEC_HOST_ID });
    }
    this._pendingRows.clear();
    for (const t of targets) {
      const host = this._execHosts.get(t.hostId);
      if (!isRemoteExecHost(host)) continue;
      void tunnels
        .ensureReady(host)
        .then(() => tunnels.killOrphans(host, t.id))
        .catch((err: unknown) => {
          log.info({
            event: 'stop.orphan_kill_skipped',
            orchId: this.id,
            sessionId: t.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  }


  /**
   * An ssh exit 255 classified the session `transport-lost`. Ask the master
   * whether the link really died (`confirmTransportLoss`): if yes, resume in
   * place; if the master still answers, the agent died on the host (OOM,
   * signal) — re-file it as a crash and let the ordinary exit path (`onCrash`)
   * handle it, after killing whatever it left behind.
   */
  private _onTransportLoss(s: Session, onCrash: () => void): void {
    const tunnels = this._tunnels;
    const host = this._execHosts.get(s.execHostId);
    if (!tunnels || !isRemoteExecHost(host)) {
      this._scheduleTransportResume(s);
      return;
    }
    void tunnels
      .confirmTransportLoss(host, s.masterGenerationAtSpawn)
      .catch(() => true)
      .then((lost) => {
        if (lost) {
          if (this._stillResumable(s)) this._scheduleTransportResume(s);
          return;
        }
        s.reclassifyTransportLossAsCrash();
        void tunnels.killOrphans(host, s.id).catch(() => null);
        onCrash();
      });
  }

  private _cancelTransportResume(id: string): void {
    const t = this._transportResumes.get(id);
    if (t) clearTimeout(t);
    this._transportResumes.delete(id);
  }

  private _cancelTransportResumes(): void {
    for (const t of this._transportResumes.values()) clearTimeout(t);
    this._transportResumes.clear();
  }

  private _onLeadExit(): void {
    if (this._status === 'stopped' || this._status === 'failed') return;
    if (this._shuttingDownForRestart) {
      // Process is going down — leave the orch row in 'running' so the
      // next boot's loadResumableState picks it up via auto-resume.
      return;
    }
    // plan §4.7 — the LINK to the lead's host died, not the lead: keep the
    // team (workers elsewhere carry on) and bring the lead back in place.
    const lead = this.lead;
    if (lead && this._status === 'running' && lead.stopReason === TRANSPORT_LOST) {
      this._onTransportLoss(lead, () => this._onLeadExit());
      return;
    }
    if (this._status === 'stopping') {
      // Externally-requested shutdown finished cleanly: lead PTY is gone.
      this._setStatus('stopped');
      this._endedAt ??= new Date().toISOString();
      eventBus.emitEvent({
        kind: 'orchestrator.updated',
        orchestratorId: this.id,
        payload: { status: this._status, reason: this._stopReason ?? 'lead-stopped' },
      });
      return;
    }
    // Lead exited on its own — sweep workers, mark stopped.
    this.stop('lead-stopped');
  }

  /**
   * Worker exit handler. Two paths:
   *
   * 1. **Clean / requested stop** (`killed`, `exited`, `interrupted`): drop
   *    the worker's inbox, no notification — the lead asked for this or the
   *    worker said its piece and exited normally.
   * 2. **Abnormal** (`failed`, or `exited` with non-zero code that wasn't
   *    user-initiated): push a synthetic system message into the lead's
   *    inbox describing what happened, including the last 20 lines of the
   *    worker's output ring buffer. Idle-signal the lead so it picks the
   *    message up promptly.
   */
  private _onWorkerExit(worker: Session): void {
    // Always wipe the dead worker's own inbox — nobody's reading it.
    this.mailbox.removeSession(worker.id);

    // KILL UI flow: the operator asked for stop-then-remove in one click. Drop
    // the row from the map now that the PTY is gone (the session is in a
    // terminal status by definition at this point — `_onWorkerExit` only fires
    // after the Session emits its `exit` event). Run before any further checks
    // so the hide happens even when the orchestrator itself is also shutting
    // down (clean cascade).
    if (worker.hideAfterExit) this.hideSession(worker.id);

    // plan §4.7 — transport lost, not a crash: no anomaly mail to the lead
    // (`interrupted` is a clean status below), and the worker comes back in
    // place once its host answers again.
    if (
      worker.stopReason === TRANSPORT_LOST &&
      this._status === 'running' &&
      !this._shuttingDownForRestart &&
      this.sessions.get(worker.id) === worker
    ) {
      this._onTransportLoss(worker, () => this._onWorkerExit(worker));
      return;
    }

    const lead = this.lead;
    if (!lead) return; // lead already gone — no point notifying anyone
    if (this._status === 'stopping' || this._status === 'stopped') return;
    if (this._shuttingDownForRestart) return; // process going down — no point notifying

    const status = worker.status;
    const code = worker.exitCode;
    // Normal-stop path: 'killed' covers both SIGTERM-by-lead and `stop()`-on-self;
    // we ALSO accept 'exited' with code 0 as normal.
    const isClean =
      status === 'killed' ||
      status === 'interrupted' ||
      (status === 'exited' && (code === 0 || code === null));
    if (isClean) return;

    let lastLines = worker.getRecentLines(20).join('\n');
    // Defensive cap on the synthetic message: the worker's last lines could
    // contain very long output (no per-line cap on a PTY). Trim to keep the
    // synthetic message under the user-visible message size cap so the
    // lead's inbox can't be skewed by one runaway worker. We cap with a
    // tail-preserving truncation: the last bytes are the most relevant.
    const headroomBytes = Math.max(512, this.config.maxMessageSizeBytes - 256);
    if (Buffer.byteLength(lastLines, 'utf8') > headroomBytes) {
      // Keep the tail (most recent output) and prepend a marker.
      const buf = Buffer.from(lastLines, 'utf8');
      const tail = buf.subarray(buf.length - headroomBytes).toString('utf8');
      lastLines = `…[truncated]…\n${tail}`;
    }
    const content =
      `worker ${worker.name} (${worker.id}) exited abnormally with exit_code=${code}` +
      `; status=${status}` +
      (lastLines ? `; last 20 lines:\n${lastLines}` : '');

    this.mailbox.push(lead.id, { from: 'system', content });
    emitMailboxMessage(this.id, 'system', lead.id);
    // Idle-signal the lead (best-effort). We bypass `messaging.sendMessage`
    // here to avoid the active-recipient check (the lead is by definition
    // the recipient — and this is server-internal book-keeping anyway).
    // Through `signalInbox` since docs/auto-compact.md §3.2 — this site used to
    // carry a LITERAL copy of `SIGNAL_TEXT` and no guard at all, so a worker
    // dying while the lead had a permission dialog on screen answered it.
    try {
      const idleMs = Date.now() - lead.idleSince;
      if (idleMs >= this.config.idleThresholdMs) {
        lead.signalInbox();
      }
    } catch {
      /* best-effort */
    }
    log.warn({
      event: 'worker.exit_anomaly',
      orchId: this.id,
      workerId: worker.id,
      status,
      exitCode: code,
    });

    // Phase 4: in addition to the synthetic mail to the lead, fire a Discord
    // notification so a human can intervene without watching the UI.
    void this.notifier
      .notify({
        kind: 'session.exit_anomaly',
        orchestrator: {
          id: this.id,
          name: this.name,
          role: this.role,
          status: this._status,
        },
        session: {
          id: worker.id,
          name: worker.name,
          role: worker.role,
          type: worker.type,
          status: worker.status,
          exitCode: worker.exitCode,
          stopReason: worker.stopReason,
        },
        message: `Worker ${worker.name} exited abnormally (exit_code=${code}, status=${status}).`,
        extra: { exitCode: code },
      })
      .catch((err) => {
        log.warn({
          event: 'notify.dispatch_failed',
          kind: 'session.exit_anomaly',
          workerId: worker.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }
}

/**
 * `p` (under `mount`) with the mount's parent directory resolved — the parent is
 * on a local filesystem, so this never touches the export. Falls back to `p`.
 */
function canonicalUnderMount(mount: string, p: string): string {
  try {
    const parent = fs.realpathSync(path.dirname(mount));
    return path.join(parent, path.basename(mount), path.relative(mount, p));
  } catch {
    return p;
  }
}

function isTerminalStatus(status: string): boolean {
  return status === 'exited' || status === 'killed' || status === 'failed' || status === 'interrupted';
}
