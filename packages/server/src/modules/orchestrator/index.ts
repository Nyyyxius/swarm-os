import * as crypto from 'node:crypto';
import {
  Session,
  type SessionInit,
  type SessionView,
  type SessionType,
  type ContextResetCommand,
} from './session.js';
import { Mailbox } from './mailbox.js';
import { buildPreamble, type PluginToolSummary, type SkillFragment } from './preamble.js';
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
import { NoOpPersistence, sessionRowTokenSeed } from './persistence.js';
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
import { DEFAULT_PROVIDER_ID } from '../providers/ids.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { resolveAgentDefaults } from '../providers/resolve.js';
import type { AgentProvider } from '../providers/types.js';
import type { TaskboardStore } from '../taskboard/store.js';
import {
  ExecHostRegistry,
  hookUrlFor,
  isSshExecHost,
  mcpEndpointFor,
  requireAgentExecHost,
  sessionRuntimeFor,
  type ExecHost,
} from '../exec-hosts/index.js';

const log = withModule('orchestrator');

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
  skills?: (orchestratorId: string, sessionId: string) => readonly SkillFragment[];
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
  // Built-in feature snapshot thunk. Stored (mirroring `_pluginTools`) but not
  // read yet — Lots 4/5/8 consume it. `void`-referenced in the constructor so
  // the wiring is exercised without changing any behaviour in Lot 1.
  private readonly _features: (() => Record<FeatureName, boolean>) | null;
  private readonly _taskboard: TaskboardStore | null;
  private readonly _skills:
    | ((orchestratorId: string, sessionId: string) => readonly SkillFragment[])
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
  private _readSkills(sessionId: string): readonly SkillFragment[] {
    if (!this._skills) return [];
    try {
      return this._skills(this.id, sessionId);
    } catch (err) {
      log.warn({
        event: 'orch.skills_unavailable',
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
   * The exec host a new session runs on. Lot 1: always the built-in host (the
   * resolution `session > team > role > builtin` and its persistence arrive in
   * Lot 2). Throws `ExecHostConfigError` on an incomplete ssh config — the
   * session is NOT built, rather than silently built as a local one.
   */
  private _hostForSession(): ExecHost {
    return requireAgentExecHost(this._execHosts.builtin);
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
    | 'mcpRuntimeDir'
    | 'mcpHost'
    | 'mcpPort'
    | 'hookUrl'
    | 'runtimeRoot'
    | 'sourceDir'
    | 'siblingSource'
  > {
    const runtime = sessionRuntimeFor(host);
    const mcp = mcpEndpointFor(host);
    return {
      execHost: host,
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
      fallbackProvider: this.defaultProvider,
      context: { channel: 'start', orchId: this.id },
    });
    // The team stores an alias (`opus`); the lead EXECS its newest member, and
    // the session row records the concrete id (docs/model-aliases.md).
    const leadModel = provider.resolveModel?.(resolved.model) ?? resolved.model;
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
      skills: this._readSkills(sessionId),
      // Strip OFF features' preamble sections + lint stale mentions (D5).
      features: this._features?.() ?? null,
    });

    // Resolved before the Session is built: an unusable host throws here.
    const host = this._hostForSession();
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
      hookToken: this.config.hookToken,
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
      skills: this._readSkills(leadRow.id),
      // Strip OFF features' preamble sections + lint stale mentions (D5).
      features: this._features?.() ?? null,
    });

    const host = this._hostForSession();
    const transport = this._transportFor(host);
    const lead = new Session({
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
      hookToken: this.config.hookToken,
      mainHttpPort: this.config.port,
      contextUsage: this._contextUsageWiring(provider, resolved.model, host),
    });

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
      try {
        const worker = this.addWorker({
          name: workerRow.name,
          role: workerRow.role,
          prompt: workerRow.initial_prompt ?? '',
          cwd: workerRow.cwd,
          model: workerRow.model,
          effort: workerRow.effort as EffortLevel,
          permissionMode: workerRow.permission_mode as PermissionMode,
          provider: workerRow.provider,
          existingId: workerRow.id,
          startedAt: workerRow.started_at,
          messagesProcessed: workerRow.messages_processed ?? 0,
          tokenUsage: sessionRowTokenSeed(workerRow),
          reportedCostUsd: workerRow.reported_cost_usd ?? null,
          resumeNotice: buildResumeNotice(workerRow.log_path),
        });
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
    });
    // A NEW worker execs the newest member of its alias' family; a resumed one
    // (`existingId`) keeps the model its row recorded — same agent, same model,
    // exactly like `resume()` does for the lead (docs/model-aliases.md).
    const model =
      spec.existingId != null
        ? resolved.model
        : (provider.resolveModel?.(resolved.model) ?? resolved.model);
    const effort = resolved.effort;
    const permissionMode = resolved.permissionMode;
    // Phase 8: reuse the persisted id when resuming so the row + log path
    // + mailbox routing stay stable; otherwise mint a fresh UUID.
    const sessionId = spec.existingId ?? crypto.randomUUID();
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
      skills: this._readSkills(sessionId),
      // Strip OFF features' preamble sections + lint stale mentions (D5).
      features: this._features?.() ?? null,
    });

    const host = this._hostForSession();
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
      hookToken: this.config.hookToken,
      mainHttpPort: this.config.port,
      contextUsage: this._contextUsageWiring(provider, model, host),
    });

    this.sessions.set(worker.id, worker);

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
    for (const s of this.sessions.values()) {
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

  private _onLeadExit(): void {
    if (this._status === 'stopped' || this._status === 'failed') return;
    if (this._shuttingDownForRestart) {
      // Process is going down — leave the orch row in 'running' so the
      // next boot's loadResumableState picks it up via auto-resume.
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
