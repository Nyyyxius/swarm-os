import { isRemoteExecHost } from '../exec-hosts/index.js';
import { execHostHttpError, resolveCwdForHost } from '../../http/exec-host-ingress.js';
import { z } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Spawner } from '../spawner/index.js';
import type { Session } from '../orchestrator/session.js';
import type { Orchestrator } from '../orchestrator/index.js';
import { WorkerCapError } from '../orchestrator/index.js';
import {
  sendMessage,
  broadcast,
  readInbox,
  sendMessageToLead,
  broadcastToLeads,
  MessageError,
  type MessagingDefaults,
} from '../orchestrator/messaging.js';
import { validateCwdUnderWorkspace } from '../../http/validation.js';
import { isDiscordConnector, connectorString, isConnectorEnabled } from '../roles/index.js';
import { registerConnectorTools } from './connector-tools.js';
import type { Config, EffortLevel, PermissionMode } from '../../config.js';
import type { MemoryStore } from '../memory/store.js';
import type { TaskboardStore } from '../taskboard/store.js';
import type { GraphStore } from '../codegraph/store.js';
import type { SkillsSubsystem } from '../skills/index.js';
import { withModule } from '../../logger.js';
import { claudeFamilyOf, codexFamilyOf } from '../providers/ids.js';

const log = withModule('mcp.tool');

/**
 * MCP team-comms tools (plan §10).
 *
 * Phase 3 implements the full set:
 *
 *  - read tools (`team.whoami`, `team.list`)
 *  - mailbox (`team.send_message`, `team.read_inbox`, `team.broadcast`)
 *  - lead-only worker control (`team.spawn_worker`, `team.kill_worker`,
 *    `team.kill_all_workers`)
 *
 * Authentication: every call is bound to a Session via `(orchestrator,
 * session)` resolved by `McpServer.handle()` from the path
 * `/mcp/:orch_id/:session_secret`. Tool callbacks never see the secret.
 *
 * Lead-only enforcement: implemented in `requireLead(ctx)` which throws
 * `McpError(InvalidRequest, 'PERMISSION_DENIED: ...')` when the calling
 * session is not the orchestrator's lead. The lead-vs-worker check uses
 * `ctx.session.id === ctx.orchestrator.leadSessionId` — same predicate as
 * `team.whoami`'s `is_lead`.
 */

const VALID_EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const VALID_PERMS: ReadonlySet<string> = new Set([
  'auto',
  'acceptEdits',
  'bypassPermissions',
  'default',
  'dontAsk',
  'plan',
]);

export interface ToolContext {
  orchestrator: Orchestrator;
  session: Session;
  spawner: Spawner;
  /** Server-wide config — needed for cwd validation and worker defaults. */
  config: Config;
  /** Messaging defaults derived from config — passed once for clarity. */
  messagingDefaults: MessagingDefaults;
  /**
   * Shared knowledge-graph store, GLOBAL to the deployment (docs
   * memoire-partagee.md). Optional so pre-memory test paths still build a
   * context; production `McpServer` always threads it through from the Spawner.
   */
  memory?: MemoryStore;
  /**
   * Durable task-board store, scoped PER TEAM (docs/tableau-de-taches.md).
   * Optional so pre-taskboard test paths still build a context; production
   * `McpServer` threads it through from the Spawner. When absent the `board.*`
   * tools answer TASKBOARD_UNAVAILABLE.
   */
  taskboard?: TaskboardStore;
  /**
   * Code-knowledge-graph store (Graphify integration, GLOBAL to the deployment).
   * Optional so pre-codegraph test paths still build a context; production
   * `McpServer` threads it through from the Spawner. When absent the `codegraph.*`
   * tools answer `{ ok:false, reason:'CODEGRAPH_UNAVAILABLE' }`.
   */
  graph?: GraphStore;
  /**
   * Skills subsystem (docs/internal/skills/plan-skills-importables.md). Optional so pre-skills
   * test paths still build a context; production `McpServer` threads it from the
   * Spawner. When absent the `skills.*` tools answer SKILLS_UNAVAILABLE.
   */
  skills?: SkillsSubsystem;
}

/** Active sessions only (plan §10). */
function isActive(s: Session): boolean {
  return s.status === 'running' || s.status === 'starting' || s.status === 'waiting';
}

/** Shape of `team.whoami` payload — never includes `session_secret`. */
export interface WhoamiPayload {
  session_id: string;
  name: string;
  role: string;
  type: 'lead' | 'worker';
  is_lead: boolean;
  /** The exec host this session runs on (`builtin` = the server's own machine). */
  exec_host: string;
  /**
   * Lead only: the hosts `team.spawn_worker({ exec_host })` accepts — its own
   * first — with their cached health. Absent for workers.
   */
  spawnable_exec_hosts?: SpawnableExecHostView[];
}

export interface SpawnableExecHostView {
  id: string;
  /** `unknown` = not checked yet; the spawn checks it. `down` = spawning there fails. */
  health: 'ok' | 'degraded' | 'down' | 'unknown';
  /** Cap on live agents on this host; `null` = no cap. */
  max_agents: number | null;
}

export interface MemberView {
  session_id: string;
  name: string;
  role: string;
  type: 'lead' | 'worker';
}

export interface ListPayload {
  members: MemberView[];
}

export function buildWhoami(ctx: ToolContext): WhoamiPayload {
  const isLead = ctx.session.id === ctx.orchestrator.leadSessionId;
  return {
    session_id: ctx.session.id,
    name: ctx.session.name,
    role: ctx.session.role,
    type: ctx.session.type,
    is_lead: isLead,
    exec_host: ctx.session.execHostId,
    ...(isLead ? { spawnable_exec_hosts: buildSpawnableExecHosts(ctx) } : {}),
  };
}

/**
 * The lead's spawn targets (plan_exec_hosts §4.5), from the same list
 * `mayLeadSpawnOn` checks. An allow-listed id the registry no longer knows
 * (removed from `exec-hosts.json`) is left out: spawning there would fail.
 */
function buildSpawnableExecHosts(ctx: ToolContext): SpawnableExecHostView[] {
  const registry = ctx.spawner.execHosts;
  const out: SpawnableExecHostView[] = [];
  for (const id of ctx.orchestrator.spawnableExecHosts(ctx.session.execHostId)) {
    const host = registry.get(id);
    if (!host || !host.enabled) continue;
    out.push({ id, health: registry.health(id).state, max_agents: host.maxAgents });
  }
  return out;
}

/**
 * An exec-host failure as an MCP error carrying the SAME code the REST surface
 * answers (`execHostHttpError`), so a lead can tell "retry later"
 * (`HOST_UNAVAILABLE`, `HOST_AT_CAPACITY`) from "never on this host"
 * (`INVALID_EXEC_HOST`, `CWD_NOT_ON_HOST`). `null` for any other error.
 */
function execHostMcpError(err: unknown): McpError | null {
  const mapped = execHostHttpError(err);
  if (!mapped) return null;
  const { code, error } = mapped.body as { code: string; error: string };
  return new McpError(
    mapped.status >= 500 || mapped.status === 409 ? ErrorCode.InvalidRequest : ErrorCode.InvalidParams,
    `${code}: ${error}`,
  );
}

export function buildList(ctx: ToolContext): ListPayload {
  // Scope strictly to the calling orchestrator (plan §10 + §14: never reveal
  // sessions from other orchestrators).
  const members: MemberView[] = ctx.orchestrator
    .listSessions()
    .filter(isActive)
    .map((s) => ({
      session_id: s.id,
      name: s.name,
      role: s.role,
      type: s.type,
    }));
  return { members };
}

/**
 * Wrap a payload in the standard MCP `CallToolResult` envelope. We supply
 * BOTH `structuredContent` (typed result, the canonical channel for tools
 * with an outputSchema) AND a `content` text fallback (for clients that
 * don't surface structured content yet). Per the SDK's tool contract that
 * ships in v1.29: when an outputSchema is declared, structuredContent is
 * the source of truth and content is informational.
 */
export function ok<T extends object>(payload: T): {
  structuredContent: { [k: string]: unknown };
  content: Array<{ type: 'text'; text: string }>;
} {
  return {
    structuredContent: payload as { [k: string]: unknown },
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

/**
 * Throw a clean MCP `PERMISSION_DENIED` for a worker that calls a lead-only
 * tool. We use `ErrorCode.InvalidRequest` (the SDK doesn't have a dedicated
 * permission code in 1.29) and prefix the message with `PERMISSION_DENIED:`
 * so the client can pattern-match without inspecting the numeric code.
 */
export function requireLead(ctx: ToolContext, toolName: string): void {
  const isLead = ctx.session.id === ctx.orchestrator.leadSessionId;
  if (!isLead) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      `PERMISSION_DENIED: tool ${toolName} is lead-only; calling session ${ctx.session.id} is a worker`,
    );
  }
}

/**
 * `discord.send_message` posting rule. The lead may post anywhere (channel root
 * or any thread); a WORKER may post ONLY inside an existing thread — i.e. it must
 * pass a `thread_id`. This keeps the human's main channel a lead-owned surface
 * (a worker can never broadcast to the root) while letting a delegated worker
 * reply in the thread the lead handed it. A worker only ever learns a `thread_id`
 * from its lead (delivered via `team.read_inbox` → `source.thread_id`), so this
 * is a safe intra-team scoping, not a new exfiltration surface.
 */
export function requireLeadOrThread(
  ctx: ToolContext,
  threadId: string | undefined,
  toolName: string,
): void {
  const isLead = ctx.session.id === ctx.orchestrator.leadSessionId;
  if (isLead) return;
  if (!threadId) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      `PERMISSION_DENIED: tool ${toolName} at the channel root is lead-only; a worker must pass thread_id to reply inside a thread`,
    );
  }
}

/**
 * Status reactions any session (lead OR worker) may post via
 * `discord.add_reaction`. Deliberately EXCLUDES the approval-decision emojis
 * (✅ / ♾️ / ❌ read by `modules/approvals/reaction.ts`) so a reaction posted
 * through this tool can NEVER resolve a pending approval. `⏳` is the default:
 * the same "seen / in progress" ack the bot auto-posts on inbound delivery.
 */
export const ALLOWED_REACTION_EMOJIS = ['⏳', '👀', '🔄', '🙏', '🎉'] as const;
export const DEFAULT_REACTION_EMOJI = '⏳';

/** Throw a clean `InvalidParams` when `emoji` is outside the safe allowlist. */
export function assertAllowedReactionEmoji(emoji: string, toolName: string): void {
  if (!(ALLOWED_REACTION_EMOJIS as readonly string[]).includes(emoji)) {
    const code = toolName.startsWith('connector.') ? 'CONNECTOR_EMOJI_NOT_ALLOWED' : 'DISCORD_EMOJI_NOT_ALLOWED';
    throw new McpError(
      ErrorCode.InvalidParams,
      `${code}: tool ${toolName} accepts only ${ALLOWED_REACTION_EMOJIS.join(
        ' ',
      )} (the approval emojis ✅ ♾️ ❌ are reserved); got '${emoji}'`,
    );
  }
}

/**
 * Per-tool log line. We log `sid.slice(0,8)` rather than the full session
 * id to keep log volume sane; the session secret is NEVER logged (it's not
 * even in scope here — McpServer drops it before invoking tools).
 */
export function logCall(tool: string, ctx: ToolContext, ok: boolean, err?: string): void {
  log.info({
    event: 'mcp.call',
    tool,
    sid: ctx.session.id,
    orch: ctx.orchestrator.id,
    ok,
    ...(err ? { err } : {}),
  });
}

/**
 * Translate a `MessageError` into an MCP error. Size violations map to
 * `InvalidParams` (the SDK's closest equivalent to HTTP 413), and other
 * validation failures to `InvalidRequest`.
 */
function throwAsMcp(err: MessageError): never {
  const code =
    err.code === 'MESSAGE_TOO_LARGE' ? ErrorCode.InvalidParams : ErrorCode.InvalidRequest;
  throw new McpError(code, `${err.code}: ${err.message}`);
}

/**
 * Resolve the Discord channel + ready bot for the calling orch's role. Shared
 * by the deprecated `discord.*` aliases — all three need the same triplet of
 * validations (channel configured, token configured, bot ready) and throw the
 * same error codes so the LLM can pattern-match uniformly.
 *
 * Connectors v2: a role may carry several Discord connections. Without
 * `connector_id` the alias targets the single ENABLED Discord connection
 * (several → `AMBIGUOUS_CONNECTOR`, never a silent « first found »), and the
 * bot is the one bound to THAT connection (`pool.botFor(orch, connection)`).
 */
function resolveDiscordContext(
  ctx: ToolContext,
  toolName: string,
  connectorId?: string,
): {
  bot: NonNullable<ReturnType<NonNullable<Spawner['discordBotPool']>['botForOrch']>>;
  channelId: string;
  connectorId: string;
} {
  const roleId = ctx.orchestrator.roleId;
  const role = roleId && ctx.spawner.roleStore ? ctx.spawner.roleStore.get(roleId) : null;
  const discords = (role?.connectors ?? []).filter(
    (c) => isDiscordConnector(c) && isConnectorEnabled(c) && (!connectorId || c.id === connectorId),
  );
  if (connectorId && discords.length === 0) {
    logCall(toolName, ctx, false, 'UNKNOWN_CONNECTOR');
    throw new McpError(
      ErrorCode.InvalidParams,
      `UNKNOWN_CONNECTOR: '${connectorId}' is not an enabled Discord connection of this role`,
    );
  }
  // Prefer connections that can actually post when several exist (a
  // webhook-only Discord connection never could).
  const withBot = discords.filter((c) => connectorString(c, 'channelId') && connectorString(c, 'botToken'));
  const pool = withBot.length > 0 ? withBot : discords;
  if (pool.length > 1) {
    logCall(toolName, ctx, false, 'AMBIGUOUS_CONNECTOR');
    throw new McpError(
      ErrorCode.InvalidParams,
      `AMBIGUOUS_CONNECTOR: this role has ${pool.length} Discord connections — pass connector_id (one of: ${pool
        .map((c) => c.id)
        .join(', ')}), or use connector.send`,
    );
  }
  const discord = pool[0];
  const channelId = discord ? connectorString(discord, 'channelId') : undefined;
  if (!discord || !channelId) {
    logCall(toolName, ctx, false, 'NO_DISCORD_CHANNEL');
    throw new McpError(
      ErrorCode.InvalidRequest,
      "NO_DISCORD_CHANNEL: this orchestrator's role has no Discord channelId configured",
    );
  }
  if (!connectorString(discord, 'botToken')) {
    logCall(toolName, ctx, false, 'DISCORD_BOT_NOT_CONFIGURED');
    throw new McpError(
      ErrorCode.InvalidRequest,
      "DISCORD_BOT_NOT_CONFIGURED: this orchestrator's role has no Discord botToken configured",
    );
  }
  const bot = ctx.spawner.discordBotPool?.botFor(ctx.orchestrator.id, discord.id);
  if (!bot || !bot.isReady()) {
    logCall(toolName, ctx, false, 'DISCORD_BOT_DISABLED');
    throw new McpError(
      ErrorCode.InvalidRequest,
      'DISCORD_BOT_DISABLED: the Discord bot for this role failed to start or is not yet connected',
    );
  }
  return { bot, channelId, connectorId: discord.id };
}

/** The `source` block of `team.read_inbox` (connectors v2 §4.4). */
export interface InboxSource {
  kind: string;
  connector_id?: string;
  connector_label?: string;
  message_id?: string;
  thread_id?: string;
  thread_name?: string;
  author_id?: string;
  author?: string;
  /** Pre-v2 alias, kept for prompts written against the Discord-only shape. */
  discord_message_id?: string;
}

/**
 * Project a mailbox message's external origin into the generic `source` block.
 * Pure: exported for unit tests.
 */
export function projectInboxSource(
  m: {
    sourceKind?: string;
    sourceMessageId?: string;
    threadId?: string;
    threadName?: string;
    connectorId?: string;
    authorId?: string;
    authorName?: string;
  },
  labelOf: (connectorId: string) => string | undefined = () => undefined,
): InboxSource {
  const label = m.connectorId ? labelOf(m.connectorId) : undefined;
  return {
    kind: m.sourceKind ?? 'unknown',
    ...(m.connectorId ? { connector_id: m.connectorId } : {}),
    ...(label ? { connector_label: label } : {}),
    ...(m.sourceMessageId ? { message_id: m.sourceMessageId } : {}),
    ...(m.threadId ? { thread_id: m.threadId } : {}),
    ...(m.threadName ? { thread_name: m.threadName } : {}),
    ...(m.authorId ? { author_id: m.authorId } : {}),
    ...(m.authorName ? { author: m.authorName } : {}),
    ...(m.sourceKind === 'discord' && m.sourceMessageId
      ? { discord_message_id: m.sourceMessageId }
      : {}),
  };
}

/** Label lookup for the calling team's connections (wired first, then the role). */
function connectorLabelResolver(ctx: ToolContext): (connectorId: string) => string | undefined {
  let roleLabels: Map<string, string> | null = null;
  return (connectorId) => {
    const wired = ctx.spawner.wiredConnection?.(ctx.orchestrator.id, connectorId);
    if (wired) return wired.label;
    if (!roleLabels) {
      roleLabels = new Map();
      try {
        const roleId = ctx.orchestrator.roleId;
        const role = roleId && ctx.spawner.roleStore ? ctx.spawner.roleStore.get(roleId) : null;
        for (const c of role?.connectors ?? []) if (c.label) roleLabels.set(c.id, c.label);
      } catch {
        /* best-effort — a label is cosmetic */
      }
    }
    return roleLabels.get(connectorId);
  };
}

/**
 * Register all team-comms tools on a freshly-constructed `McpServer`.
 * `ctxResolver` returns the per-call ToolContext (a thunk because the same
 * SDK server may eventually be reused across requests in a future Phase).
 */
export function registerTeamCommsTools(
  server: McpServer,
  ctxResolver: () => ToolContext,
): void {
  // ---- team.whoami -----------------------------------------------------
  server.registerTool(
    'team.whoami',
    {
      title: 'Identify the calling session',
      description:
        'Returns the calling session\'s metadata (id, name, role, type, is_lead) and `exec_host`, the machine it runs on. For the lead, `spawnable_exec_hosts` lists the machines `team.spawn_worker({ exec_host })` accepts (its own first) with their health. No arguments.',
      inputSchema: {},
      outputSchema: {
        session_id: z.string(),
        name: z.string(),
        role: z.string(),
        type: z.enum(['lead', 'worker']),
        is_lead: z.boolean(),
        exec_host: z.string(),
        spawnable_exec_hosts: z
          .array(
            z.object({
              id: z.string(),
              health: z.enum(['ok', 'degraded', 'down', 'unknown']),
              max_agents: z.number().nullable(),
            }),
          )
          .optional(),
      },
    },
    () => {
      const ctx = ctxResolver();
      const payload = buildWhoami(ctx);
      logCall('team.whoami', ctx, true);
      return ok(payload);
    },
  );

  // ---- team.list -------------------------------------------------------
  server.registerTool(
    'team.list',
    {
      title: 'List active team members',
      description:
        'Returns the active sessions in the calling orchestrator (id, name, role, type). Excludes terminated sessions and sessions from other orchestrators.',
      inputSchema: {},
      outputSchema: {
        members: z.array(
          z.object({
            session_id: z.string(),
            name: z.string(),
            role: z.string(),
            type: z.enum(['lead', 'worker']),
          }),
        ),
      },
    },
    () => {
      const ctx = ctxResolver();
      const payload = buildList(ctx);
      logCall('team.list', ctx, true);
      return ok(payload);
    },
  );

  // ---- team.send_message -----------------------------------------------
  server.registerTool(
    'team.send_message',
    {
      title: 'Send a direct message to a teammate',
      description:
        'Pushes content into the recipient\'s in-memory mailbox. Idle recipients receive a short signal in their PTY. Bounded queue: oldest message is dropped past the cap.',
      inputSchema: {
        to: z.string().describe('Recipient session id (use team.list to discover ids)'),
        content: z.string(),
      },
      outputSchema: {
        delivered: z.boolean(),
        queue_size: z.number(),
        dropped: z.boolean(),
      },
    },
    (args) => {
      const ctx = ctxResolver();
      const a = args as { to: string; content: string };
      try {
        const out = sendMessage(
          {
            orchestrator: ctx.orchestrator,
            mailbox: ctx.orchestrator.mailbox,
            defaults: ctx.messagingDefaults,
          },
          ctx.session.id,
          a.to,
          a.content,
        );
        logCall('team.send_message', ctx, true);
        return ok({
          delivered: out.delivered,
          queue_size: out.queueSize,
          dropped: out.dropped,
        });
      } catch (err) {
        logCall(
          'team.send_message',
          ctx,
          false,
          err instanceof Error ? err.message : String(err),
        );
        if (err instanceof MessageError) throwAsMcp(err);
        throw err;
      }
    },
  );

  // ---- team.read_inbox -------------------------------------------------
  server.registerTool(
    'team.read_inbox',
    {
      title: 'Read and clear the calling session\'s inbox',
      description:
        'Returns and atomically clears every message queued for the calling session. Returns an empty array if the inbox is empty. Cross-team messages (from another team\'s lead) carry an extra `from_orchestrator` field. Messages from an external channel (Discord, Slack, any connector) carry `source` = { kind, connector_id, connector_label?, message_id, thread_id?, thread_name?, author_id?, author? } — answer in the same place with `connector.send({ connector_id, thread_id, reply_to: message_id })`.',
      inputSchema: {},
      outputSchema: {
        messages: z.array(
          z.object({
            id: z.string(),
            from: z.string(),
            content: z.string(),
            ts: z.string(),
            from_orchestrator: z
              .object({
                id: z.string(),
                name: z.string(),
                lead_name: z.string(),
              })
              .optional(),
            // Present only for messages originating from an external channel
            // connector (Discord, Slack, any plugin type — connectors v2).
            // Carries WHERE the message came from so the lead answers « au
            // bon endroit »: copy `connector_id` into `connector.send`, and
            // `message_id` / `thread_id` into `reply_to` / `thread_id`.
            // `discord_message_id` is kept as an alias when kind is 'discord'.
            source: z
              .object({
                kind: z.string(),
                connector_id: z.string().optional(),
                connector_label: z.string().optional(),
                message_id: z.string().optional(),
                thread_id: z.string().optional(),
                thread_name: z.string().optional(),
                author_id: z.string().optional(),
                author: z.string().optional(),
                discord_message_id: z.string().optional(),
              })
              .optional(),
          }),
        ),
      },
    },
    () => {
      const ctx = ctxResolver();
      const raw = readInbox(
        {
          orchestrator: ctx.orchestrator,
          mailbox: ctx.orchestrator.mailbox,
          defaults: ctx.messagingDefaults,
        },
        ctx.session.id,
      );
      // Phase 8 — stamp delivered in SQLite so the next boot's rehydrate
      // doesn't re-emit these messages. We do this synchronously here (not
      // inside Mailbox.read) so the markDelivered call sits AFTER the
      // agent has effectively received the message in this turn. The
      // window between flush and stamp is sub-millisecond in practice;
      // a process death inside that window would re-deliver a few
      // messages at next boot (acceptable at-least-once trade-off).
      if (raw.length > 0) {
        try {
          ctx.orchestrator.persistence.db.markMailboxMessagesDelivered(
            raw.map((m) => m.id),
          );
        } catch {
          /* best-effort — db.write_failed already logged inside */
        }
      }
      // Connection labels, resolved once per read from the LIVE wiring (then
      // the role, for a connection unwired since the message arrived).
      const labelOf = connectorLabelResolver(ctx);
      const messages = raw.map((m) => ({
        id: m.id,
        from: m.from,
        content: m.content,
        ts: m.ts,
        ...(m.fromOrchestratorId
          ? {
              from_orchestrator: {
                id: m.fromOrchestratorId,
                name: m.fromOrchestratorName ?? m.fromOrchestratorId,
                lead_name: m.fromSessionName ?? m.from,
              },
            }
          : {}),
        ...(m.sourceKind && (m.sourceMessageId || m.connectorId)
          ? { source: projectInboxSource(m, labelOf) }
          : {}),
      }));
      logCall('team.read_inbox', ctx, true);
      return ok({ messages });
    },
  );

  // ---- team.broadcast --------------------------------------------------
  server.registerTool(
    'team.broadcast',
    {
      title: 'Broadcast a message to all teammates',
      description:
        'Pushes the content into every active teammate\'s mailbox (excluding the sender). Idle recipients are signalled.',
      inputSchema: {
        content: z.string(),
      },
      outputSchema: {
        delivered_to: z.array(z.string()),
      },
    },
    (args) => {
      const ctx = ctxResolver();
      const a = args as { content: string };
      try {
        const out = broadcast(
          {
            orchestrator: ctx.orchestrator,
            mailbox: ctx.orchestrator.mailbox,
            defaults: ctx.messagingDefaults,
          },
          ctx.session.id,
          a.content,
        );
        logCall('team.broadcast', ctx, true);
        return ok({ delivered_to: out.delivered_to });
      } catch (err) {
        logCall(
          'team.broadcast',
          ctx,
          false,
          err instanceof Error ? err.message : String(err),
        );
        if (err instanceof MessageError) throwAsMcp(err);
        throw err;
      }
    },
  );

  // ---- team.spawn_worker (lead-only) -----------------------------------
  server.registerTool(
    'team.spawn_worker',
    {
      title: 'Spawn a new worker session (lead-only)',
      description:
        "Lead-only. Spawns a new PTY worker agent with its own team-comms MCP. Returns the new session metadata. cwd defaults to the lead's cwd; provider/model/effort/permissionMode default to the team's defaults. For claude, prefer the family aliases `opus` / `sonnet` / `fable` / `haiku` (optionally `opus[1m]`): they always run the newest release of that family, and a concrete id such as `claude-sonnet-4-6` is upgraded to its family's newest anyway. For codex, the same with `astra` / `sol` / `luna` / `terra` (newest `gpt-<version>-<family>` the account on the worker's machine offers; `gpt-6-astra` is upgraded too). `provider` selects which CLI the worker runs (see GET /providers) — that is how a mixed team is built, e.g. a claude lead with gemini workers. `exec_host` names the machine the worker runs on: omitted = your own machine; otherwise one of the ids `team.whoami` returns in `spawnable_exec_hosts` (hosts the operator allow-listed for this team or its role) — any other is refused with PERMISSION_DENIED. Use it to send heavy work to a less loaded machine; a `cwd` is resolved on that machine's workspace.",
      inputSchema: {
        name: z.string(),
        role: z.string(),
        prompt: z.string(),
        cwd: z.string().optional(),
        model: z.string().optional(),
        effort: z.string().optional(),
        permissionMode: z.string().optional(),
        provider: z.string().optional(),
        exec_host: z.string().optional(),
      },
      outputSchema: {
        session: z.object({
          id: z.string(),
          name: z.string(),
          role: z.string(),
          type: z.enum(['lead', 'worker']),
          status: z.string(),
          cwd: z.string(),
          model: z.string(),
          effort: z.string(),
          permissionMode: z.string(),
          provider: z.string(),
          exec_host: z.string(),
        }),
      },
    },
    async (args) => {
      const ctx = ctxResolver();
      requireLead(ctx, 'team.spawn_worker');
      const a = args as {
        name: string;
        role: string;
        prompt: string;
        cwd?: string;
        model?: string;
        effort?: string;
        permissionMode?: string;
        provider?: string;
        exec_host?: string;
      };
      // Exec host (docs/internal/plans/plan_exec_hosts.md §4.5): a lead may
      // spawn on its own host, or on a host its team (else its role)
      // allow-lists. A lead runs code as its host's account; on a remote host
      // that account must not be able to start agents elsewhere — least of all
      // on the built-in host, next to the server — unless the operator said
      // so. Omitted ⇒ the lead's own host (not the team default, which could
      // differ).
      const leadHost = ctx.session.execHostId;
      const workerHost = a.exec_host && a.exec_host.length > 0 ? a.exec_host : leadHost;
      if (!ctx.orchestrator.mayLeadSpawnOn(leadHost, workerHost)) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `PERMISSION_DENIED: this lead may spawn workers on its own exec host ('${leadHost}') ` +
            `and on its team's allow-listed hosts only, not '${workerHost}' ` +
            `(allowed: ${ctx.orchestrator.spawnableExecHosts(leadHost).join(', ')})`,
        );
      }
      // Prompt size cap (same envelope as the REST orchestrator-create
      // surface, plan §13).
      const promptBytes = Buffer.byteLength(a.prompt, 'utf8');
      if (promptBytes > ctx.config.maxPromptSizeBytes) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `PROMPT_TOO_LARGE: ${promptBytes} bytes > ${ctx.config.maxPromptSizeBytes}`,
        );
      }
      // Validate optional model/effort/permissionMode strings up-front so
      // the agent gets a clean MCP error rather than a vague spawn failure.
      //
      // The model is checked for EMPTINESS only, never against a catalogue: ids
      // ship faster than our releases, so refusing a valid one is the worse
      // failure. But `model: ""` is not a model id — it is an argv hole. Zod's
      // `z.string()` accepts it, `??` inheritance does not treat it as absent,
      // and the CLI receives `--model ''`. The HTTP twin
      // (`routes/orchestrators.ts`, `POST /orchestrators/:id/workers`) has
      // always answered 400 here; a lead calling the MCP tool must get the same
      // answer, because a divergence between the two channels is itself a bug.
      if (a.model != null && a.model.length === 0) {
        throw new McpError(
          ErrorCode.InvalidParams,
          'INVALID_MODEL: must be a non-empty string when provided',
        );
      }
      if (a.effort != null && !VALID_EFFORTS.has(a.effort)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `INVALID_EFFORT: must be one of ${[...VALID_EFFORTS].join('|')}`,
        );
      }
      if (a.permissionMode != null && !VALID_PERMS.has(a.permissionMode)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `INVALID_PERMISSION_MODE: must be one of ${[...VALID_PERMS].join('|')}`,
        );
      }
      // Same up-front check for the provider id, against the live registry
      // rather than a constant set (a plugin can add one). An unknown id would
      // otherwise fall back to the team default and give the lead a worker it
      // did not ask for, silently. The model string stays unvalidated on
      // purpose — see `routes/orchestrators.ts`.
      if (a.provider != null) {
        const known = ctx.spawner.providerRegistry.types().map((t) => t.id);
        if (!ctx.spawner.providerRegistry.has(a.provider)) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `UNKNOWN_PROVIDER: must be one of ${known.join('|')}`,
          );
        }
        // Availability AS SEEN FROM the worker's host (a CLI installed here
        // says nothing about that machine).
        let availabilityCache;
        try {
          availabilityCache = ctx.spawner.providerAvailabilityFor(workerHost);
        } catch (err) {
          throw (
            execHostMcpError(err) ??
            new McpError(
              ErrorCode.InvalidParams,
              `INVALID_EXEC_HOST: ${err instanceof Error ? err.message : String(err)}`,
            )
          );
        }
        const availability = await availabilityCache.resolve(a.provider);
        if (!availability.pending && !availability.available) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `PROVIDER_UNAVAILABLE: ${a.provider} — ${availability.reason ?? 'not available'}`,
          );
        }
      }
      // cwd validation — reuse the same realpath check as the REST surface
      // (plan §14). Defaults to the lead's cwd if omitted.
      const cwdInput = a.cwd ?? ctx.orchestrator.lead?.cwd ?? null;
      if (!cwdInput) {
        throw new McpError(
          ErrorCode.InvalidParams,
          'INVALID_CWD: lead has no cwd to inherit; pass cwd explicitly',
        );
      }
      // The host must be ready (master + prepare) before the synchronous spawn.
      let host;
      try {
        host = ctx.spawner.execHosts.require(workerHost);
        await ctx.spawner.prepareExecHost(workerHost);
      } catch (err) {
        throw (
          execHostMcpError(err) ??
          new McpError(
            ErrorCode.InvalidRequest,
            `HOST_UNAVAILABLE: ${err instanceof Error ? err.message : String(err)}`,
          )
        );
      }
      // Inheriting the lead's tree onto ANOTHER host only works when that tree
      // lives in the other host's workspace (plan §4.2: one tree per team).
      // Say so plainly instead of reinterpreting the lead's local path as a
      // path relative to the remote workspace.
      if (a.cwd == null && workerHost !== leadHost && isRemoteExecHost(host)) {
        const ws = host.paths.workspaceRoot;
        const hostWs = host.paths.hostWorkspaceRoot ?? ws;
        const under = (root: string): boolean => cwdInput === root || cwdInput.startsWith(root + '/');
        if (!under(ws) && !under(hostWs)) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `CWD_NOT_ON_HOST: your cwd (${cwdInput}) is not on exec host '${workerHost}'; a worker there ` +
              `works in that host's workspace — pass cwd relative to it (e.g. 'my-repo'), ` +
              `or work from a tree under ${ws} so you and the worker share it`,
          );
        }
      }
      let resolvedCwd: string;
      try {
        // On a remote host the lead sees HOST-side paths; `resolveCwdForHost`
        // accepts both spellings and checks containment in that host's tree.
        resolvedCwd = isRemoteExecHost(host)
          ? await resolveCwdForHost(ctx.spawner.execHosts, host, cwdInput)
          : await validateCwdUnderWorkspace(cwdInput, ctx.config.workspaceRoot);
      } catch (err) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `INVALID_CWD: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // A lead names models from its own context, which is stale the day a new
      // release ships: `claude-sonnet-5` is read as "a sonnet", i.e. the newest
      // one (docs/model-aliases.md). Only plain members of a known claude family
      // are upgraded; variants, other vendors and aliases pass through.
      let model = a.model;
      const workerProvider = a.provider ?? ctx.orchestrator.defaultProvider;
      if (model != null && (workerProvider === 'claude' || workerProvider === 'codex')) {
        const alias = workerProvider === 'claude' ? claudeFamilyOf(model) : codexFamilyOf(model);
        if (alias !== null) {
          log.info({ event: 'model.alias_normalized', provider: workerProvider, requested: model, alias });
          model = alias;
        }
      }

      try {
        const worker = ctx.orchestrator.addWorker({
          name: a.name,
          role: a.role,
          prompt: a.prompt,
          cwd: resolvedCwd,
          model,
          effort: a.effort as EffortLevel | undefined,
          permissionMode: a.permissionMode as PermissionMode | undefined,
          provider: a.provider,
          execHost: workerHost,
        });
        logCall('team.spawn_worker', ctx, true);
        const v = worker.toView();
        return ok({
          session: {
            id: v.id,
            name: v.name,
            role: v.role,
            type: v.type,
            status: v.status,
            cwd: v.cwd,
            model: v.model,
            effort: v.effort,
            permissionMode: v.permissionMode,
            provider: v.provider,
            exec_host: worker.execHostId,
          },
        });
      } catch (err) {
        logCall(
          'team.spawn_worker',
          ctx,
          false,
          err instanceof Error ? err.message : String(err),
        );
        if (err instanceof WorkerCapError) {
          throw new McpError(ErrorCode.InvalidRequest, `${err.code}: ${err.message}`);
        }
        throw execHostMcpError(err) ?? err;
      }
    },
  );

  // ---- team.kill_worker (lead-only) ------------------------------------
  server.registerTool(
    'team.kill_worker',
    {
      title: 'Kill a worker session (lead-only)',
      description:
        'Lead-only. SIGTERM, 5s grace, SIGKILL. Idempotent — unknown ids return { killed: false } rather than an error.',
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        killed: z.boolean(),
      },
    },
    (args) => {
      const ctx = ctxResolver();
      requireLead(ctx, 'team.kill_worker');
      const a = args as { id: string };
      const killed = ctx.orchestrator.killWorker(a.id);
      logCall('team.kill_worker', ctx, true);
      return ok({ killed });
    },
  );

  // ---- team.kill_all_workers (lead-only) -------------------------------
  server.registerTool(
    'team.kill_all_workers',
    {
      title: 'Kill all workers in the team (lead-only)',
      description:
        'Lead-only. Sweeps every worker, leaving the lead alone. Returns the array of session ids that were targeted.',
      inputSchema: {},
      outputSchema: {
        killed: z.array(z.string()),
      },
    },
    () => {
      const ctx = ctxResolver();
      requireLead(ctx, 'team.kill_all_workers');
      const killed = ctx.orchestrator.killAllWorkers();
      logCall('team.kill_all_workers', ctx, true);
      return ok({ killed });
    },
  );

  // ---- team.context_compact (self) -------------------------------------
  // Lifecycle tool: the caller declares it is PAUSING (blocked on info from a
  // teammate, a human, or an external service). The server summarizes the
  // caller's own context with `/compact` at its next idle boundary so it can
  // resume later without a bloated transcript. Never fires mid-turn.
  server.registerTool(
    'team.context_compact',
    {
      title: 'Compact your own context (pausing on a blocker)',
      description:
        'Call when you are pausing because you are blocked waiting on information (a teammate reply, a human, an external service). The server injects /compact at your next idle moment: your conversation is summarized and you continue. Your role/instructions are preserved. Optionally pass a `reason` to steer the summary. Idempotent — returns { scheduled:false } if a reset is already armed.',
      inputSchema: {
        reason: z
          .string()
          .optional()
          .describe('Optional summary guidance, e.g. "waiting on db-worker for the schema"'),
      },
      outputSchema: {
        scheduled: z.boolean(),
      },
    },
    (args) => {
      const ctx = ctxResolver();
      const a = args as { reason?: string };
      const scheduled = ctx.session.requestContextReset('/compact', {
        idleMs: ctx.messagingDefaults.idleThresholdMs,
        instructions: a.reason,
      });
      logCall('team.context_compact', ctx, true);
      return ok({ scheduled });
    },
  );

  // ---- team.context_clear (self) ---------------------------------------
  // Lifecycle tool: the caller declares ALL its work is DONE and its inbox is
  // empty. The server wipes the caller's context with `/clear` at its next
  // idle boundary, leaving it alive and ready for the next assignment. The
  // role survives the clear (it lives in the system prompt). Intended for the
  // lead when the whole mission is complete; a worker that finishes should
  // instead report to the lead and let the lead decide (team.clear_worker).
  server.registerTool(
    'team.context_clear',
    {
      title: 'Clear your own context (all work done)',
      description:
        'Call ONLY when you have finished ALL your work and your inbox is empty. The server injects /clear at your next idle moment: your conversation is wiped and you start fresh, still knowing your role. Use this (as the lead) when the whole mission is complete and you want to sit idle ready for the next request. Workers should report completion to the lead instead of self-clearing. Idempotent — returns { scheduled:false } if a reset is already armed.',
      inputSchema: {},
      outputSchema: {
        scheduled: z.boolean(),
      },
    },
    () => {
      const ctx = ctxResolver();
      const scheduled = ctx.session.requestContextReset('/clear', {
        idleMs: ctx.messagingDefaults.idleThresholdMs,
      });
      logCall('team.context_clear', ctx, true);
      return ok({ scheduled });
    },
  );

  // ---- team.clear_worker (lead-only) -----------------------------------
  // The lead resets a worker it judges done. `/clear` (default) leaves the
  // worker alive with a fresh context, ready to be reassigned; `compact:true`
  // summarizes instead of wiping. Mirrors team.kill_worker's id contract.
  server.registerTool(
    'team.clear_worker',
    {
      title: 'Reset a worker\'s context (lead-only)',
      description:
        'Lead-only. Resets a worker you deem finished but want to keep alive for a future task. Default injects /clear (fresh context, role preserved) at the worker\'s next idle moment; pass compact:true to /compact instead. Returns { scheduled:false } for unknown/non-worker/terminated ids or if a reset is already armed.',
      inputSchema: {
        id: z.string().describe('Worker session id (use team.list to discover ids)'),
        compact: z
          .boolean()
          .optional()
          .describe('When true, /compact (summarize) instead of /clear (wipe).'),
      },
      outputSchema: {
        scheduled: z.boolean(),
      },
    },
    (args) => {
      const ctx = ctxResolver();
      requireLead(ctx, 'team.clear_worker');
      const a = args as { id: string; compact?: boolean };
      const scheduled = ctx.orchestrator.requestWorkerContextReset(
        a.id,
        a.compact ? '/compact' : '/clear',
      );
      logCall('team.clear_worker', ctx, true);
      return ok({ scheduled });
    },
  );

  // ---- swarm.list_teams (lead-only) ------------------------------------
  // Cross-team discovery: returns the other active orchestrators and their
  // leads. Workers cannot use this — coordination across teams is the
  // lead's responsibility. Member workers of other teams are intentionally
  // hidden to keep the inter-team boundary tight.
  server.registerTool(
    'swarm.list_teams',
    {
      title: 'List other active teams (lead-only)',
      description:
        'Lead-only. Returns active orchestrators other than the caller\'s, with each team\'s lead and current active worker count. Used as the directory for swarm.send_to_lead.',
      inputSchema: {},
      outputSchema: {
        teams: z.array(
          z.object({
            orchestrator_id: z.string(),
            name: z.string(),
            role: z.string(),
            status: z.string(),
            worker_count: z.number(),
            lead: z.object({
              session_id: z.string(),
              name: z.string(),
              role: z.string(),
            }),
          }),
        ),
      },
    },
    () => {
      const ctx = ctxResolver();
      requireLead(ctx, 'swarm.list_teams');
      const teams = ctx.spawner
        .listActive()
        .filter((o) => o.id !== ctx.orchestrator.id)
        .map((o) => {
          const lead = o.lead;
          if (!lead || !isActive(lead)) return null;
          const worker_count = o
            .listSessions()
            .filter((s) => s.type === 'worker' && isActive(s)).length;
          return {
            orchestrator_id: o.id,
            name: o.name,
            role: o.role,
            status: o.status,
            worker_count,
            lead: {
              session_id: lead.id,
              name: lead.name,
              role: lead.role,
            },
          };
        })
        .filter((t): t is NonNullable<typeof t> => t !== null);
      logCall('swarm.list_teams', ctx, true);
      return ok({ teams });
    },
  );

  // ---- swarm.send_to_lead (lead-only) ----------------------------------
  // 1-to-1 cross-team message to another team's lead. Re-resolves the
  // target lead just before push to close the lead-flip race window
  // (handled inside sendMessageToLead).
  server.registerTool(
    'swarm.send_to_lead',
    {
      title: 'Send a message to another team\'s lead (lead-only)',
      description:
        'Lead-only. Pushes content into the target orchestrator\'s lead inbox. The recipient sees the message via team.read_inbox with a from_orchestrator tag. Use swarm.list_teams to discover orchestrator_ids.',
      inputSchema: {
        orchestrator_id: z
          .string()
          .describe('Target orchestrator id (use swarm.list_teams to discover)'),
        content: z.string(),
      },
      outputSchema: {
        delivered: z.boolean(),
        to_session_id: z.string(),
        to_orchestrator_id: z.string(),
        queue_size: z.number(),
        dropped: z.boolean(),
      },
    },
    (args) => {
      const ctx = ctxResolver();
      requireLead(ctx, 'swarm.send_to_lead');
      const a = args as { orchestrator_id: string; content: string };
      try {
        const out = sendMessageToLead(
          ctx.spawner,
          ctx.orchestrator,
          ctx.session.id,
          a.orchestrator_id,
          a.content,
          ctx.messagingDefaults,
        );
        logCall('swarm.send_to_lead', ctx, true);
        return ok({
          delivered: out.delivered,
          to_session_id: out.to_session_id,
          to_orchestrator_id: out.to_orchestrator_id,
          queue_size: out.queueSize,
          dropped: out.dropped,
        });
      } catch (err) {
        logCall(
          'swarm.send_to_lead',
          ctx,
          false,
          err instanceof Error ? err.message : String(err),
        );
        if (err instanceof MessageError) throwAsMcp(err);
        throw err;
      }
    },
  );

  // ---- swarm.broadcast_to_leads (lead-only) ----------------------------
  // Best-effort fan-out to every other active team's lead. Per-recipient
  // failures (lead exited mid-loop) are silently skipped — caller sees the
  // final delivered_to list.
  server.registerTool(
    'swarm.broadcast_to_leads',
    {
      title: 'Broadcast a message to every other team\'s lead (lead-only)',
      description:
        'Lead-only. Pushes content into every other active orchestrator\'s lead inbox. Excludes the caller\'s own team. Use sparingly — this lands in every other lead\'s inbox simultaneously.',
      inputSchema: {
        content: z.string(),
      },
      outputSchema: {
        delivered_to: z.array(
          z.object({
            orchestrator_id: z.string(),
            session_id: z.string(),
          }),
        ),
      },
    },
    (args) => {
      const ctx = ctxResolver();
      requireLead(ctx, 'swarm.broadcast_to_leads');
      const a = args as { content: string };
      try {
        const out = broadcastToLeads(
          ctx.spawner,
          ctx.orchestrator,
          ctx.session.id,
          a.content,
          ctx.messagingDefaults,
        );
        logCall('swarm.broadcast_to_leads', ctx, true);
        return ok({ delivered_to: out.delivered_to });
      } catch (err) {
        logCall(
          'swarm.broadcast_to_leads',
          ctx,
          false,
          err instanceof Error ? err.message : String(err),
        );
        if (err instanceof MessageError) throwAsMcp(err);
        throw err;
      }
    },
  );

  // ---- discord.send_message (lead-only) --------------------------------
  // Outbound conversational write to the role's Discord channel. The channel
  // and bot identity are both per-role: the role must carry a
  // `DiscordConnector` with `channelId` AND `botToken`. We route via the
  // pool's `botForOrch(orchId)` — that's the bot this orch subscribed to at
  // create/resume time, which may differ from the role's *current* token
  // if the operator edited the role mid-flight (decision: orchs stay on
  // their original bot until termination). Inbound humans land back in
  // the lead's inbox via the bot's `messageCreate` handler.
  server.registerTool(
    'discord.send_message',
    {
      title: "Post a message to the role's Discord channel (lead, or worker in a thread)",
      description:
        "DEPRECATED alias — prefer connector.send (any platform, automatic chunking). Posts `content` to the Discord channel bound to this orchestrator's role (role.connectors[type=discord].channelId). The lead may post anywhere; a WORKER may post ONLY inside a thread (pass `thread_id`) — channel-root posting is lead-only. When `thread_id` is provided, posts into that thread instead of the channel root — use the `source.thread_id` returned by `team.read_inbox` to stay in the same fil. When `reply_to_message_id` is provided, attaches a Discord native reply reference (use the `source.discord_message_id` from the inbound message). Returns the freshly-posted `message_id` (Discord snowflake) so you can chain follow-ups. Errors PERMISSION_DENIED when a worker posts to the channel root, NO_DISCORD_CHANNEL when the role has no channel, DISCORD_BOT_NOT_CONFIGURED when the role has no bot token, DISCORD_BOT_DISABLED when the bot failed to start, DISCORD_SEND_FAILED on Discord-side errors. Discord's hard limit is 2000 chars — chunk longer messages yourself.",
      inputSchema: {
        content: z.string().min(1).max(2000),
        thread_id: z.string().optional(),
        reply_to_message_id: z.string().optional(),
        connector_id: z.string().optional(),
      },
      outputSchema: {
        delivered: z.boolean(),
        channel_id: z.string(),
        message_id: z.string(),
        thread_id: z.string().optional(),
      },
    },
    async (args) => {
      const ctx = ctxResolver();
      const a = args as {
        content: string;
        thread_id?: string;
        reply_to_message_id?: string;
        connector_id?: string;
      };
      // Lead posts anywhere; a worker may only reply inside a thread.
      requireLeadOrThread(ctx, a.thread_id, 'discord.send_message');

      const { bot, channelId } = resolveDiscordContext(ctx, 'discord.send_message', a.connector_id);

      try {
        const sent = await bot.sendMessage(channelId, a.content, {
          ...(a.thread_id ? { threadId: a.thread_id } : {}),
          ...(a.reply_to_message_id ? { replyToMessageId: a.reply_to_message_id } : {}),
        });
        logCall('discord.send_message', ctx, true);
        return ok({
          delivered: true,
          channel_id: channelId,
          message_id: sent.messageId,
          ...(a.thread_id ? { thread_id: a.thread_id } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logCall('discord.send_message', ctx, false, msg);
        throw new McpError(ErrorCode.InternalError, `DISCORD_SEND_FAILED: ${msg}`);
      }
    },
  );

  // ---- discord.create_thread (lead-only) -------------------------------
  // Open a new Discord thread on the role's channel. Two modes:
  //  - `from_message_id` set: anchor the thread on that message (the message
  //    becomes the thread's "starter"). Use the `source.discord_message_id`
  //    from the inbound message to spin a thread off the human's question.
  //  - `from_message_id` absent: create a free-standing thread on the channel.
  // Returns `{ thread_id, thread_name, channel_id }`. The lead can then post
  // into the new thread via `discord.send_message({ thread_id })`.
  server.registerTool(
    'discord.create_thread',
    {
      title: "Open a new thread on the role's Discord channel (lead-only)",
      description:
        "DEPRECATED alias — prefer connector.create_thread. Lead-only. Creates a new Discord thread. If `from_message_id` is provided, the thread is anchored to that message (use `source.discord_message_id` from inbox). Otherwise a free-standing thread is opened on the channel root. `auto_archive_minutes` controls when Discord hides the thread (default 1440 = 24h; Discord supports 60, 1440, 4320, 10080). Returns the new `thread_id`, which you pass back into `discord.send_message({ thread_id })` to keep the conversation in the fil. Errors DISCORD_THREAD_PARENT_MESSAGE_NOT_FOUND (anchor message gone), DISCORD_THREAD_CHANNEL_NOT_THREADABLE (channel doesn't support threads), DISCORD_THREAD_CREATE_FAILED (Discord-side failure).",
      inputSchema: {
        name: z.string().min(1).max(100),
        from_message_id: z.string().optional(),
        auto_archive_minutes: z.number().int().positive().optional(),
        connector_id: z.string().optional(),
      },
      outputSchema: {
        thread_id: z.string(),
        thread_name: z.string(),
        channel_id: z.string(),
      },
    },
    async (args) => {
      const ctx = ctxResolver();
      requireLead(ctx, 'discord.create_thread');
      const a = args as {
        name: string;
        from_message_id?: string;
        auto_archive_minutes?: number;
        connector_id?: string;
      };

      const { bot, channelId } = resolveDiscordContext(ctx, 'discord.create_thread', a.connector_id);

      try {
        const { threadId, threadName } = await bot.createThread(channelId, {
          name: a.name,
          ...(a.from_message_id ? { fromMessageId: a.from_message_id } : {}),
          ...(a.auto_archive_minutes ? { autoArchiveMinutes: a.auto_archive_minutes } : {}),
        });
        logCall('discord.create_thread', ctx, true);
        return ok({
          thread_id: threadId,
          thread_name: threadName,
          channel_id: channelId,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Surface the specific error code if `bot.createThread` raised one of
        // the typed messages; otherwise fall back to the generic
        // DISCORD_THREAD_CREATE_FAILED bucket.
        logCall('discord.create_thread', ctx, false, msg);
        if (/^DISCORD_THREAD_/.test(msg)) {
          throw new McpError(ErrorCode.InternalError, msg);
        }
        throw new McpError(ErrorCode.InternalError, `DISCORD_THREAD_CREATE_FAILED: ${msg}`);
      }
    },
  );

  // ---- discord.add_reaction (worker-accessible) ------------------------
  // Post a status reaction (default ⏳) onto a message on the role's Discord
  // channel. Worker-accessible (no requireLead): reactions carry no free-form
  // content and the emoji is allowlisted, so a worker can neither broadcast text
  // nor touch an approval decision. Scoped to the calling orch's own channel via
  // `resolveDiscordContext` (`botForOrch(orch.id)`) — a worker cannot reach
  // another team's channel. Note: the bot ALSO auto-adds ⏳ the instant an
  // inbound message lands in the inbox, so this tool is rarely needed — it is
  // here for the worker path (workers do not receive inbound Discord events) and
  // for re-acknowledging a message in a thread the worker was handed.
  server.registerTool(
    'discord.add_reaction',
    {
      title: "React to a Discord message with a status emoji (lead or worker)",
      description:
        "DEPRECATED alias — prefer connector.react. Adds a status reaction (default ⏳ 'seen / working on it') to a message on this orchestrator's role Discord channel. Pass `message_id` (the `source.discord_message_id` from `team.read_inbox`); if the message lives in a thread, also pass `thread_id` (the `source.thread_id`). `emoji` is optional and restricted to a safe status set: ⏳ 👀 🔄 🙏 🎉 — the approval emojis (✅ ♾️ ❌) are intentionally NOT postable here. NOTE: the bot AUTO-adds ⏳ the moment an inbound message reaches the inbox, so you rarely need to call this; it exists mainly for workers (who receive no inbound Discord events directly) and for re-acking in a thread. Errors DISCORD_EMOJI_NOT_ALLOWED (emoji outside the allowlist), NO_DISCORD_CHANNEL, DISCORD_BOT_NOT_CONFIGURED, DISCORD_BOT_DISABLED, DISCORD_REACTION_FAILED (Discord-side error, e.g. the bot lacks the Add Reactions permission or the message is gone).",
      inputSchema: {
        message_id: z.string().min(1),
        emoji: z.string().optional(),
        thread_id: z.string().optional(),
        connector_id: z.string().optional(),
      },
      outputSchema: {
        reacted: z.boolean(),
        channel_id: z.string(),
        message_id: z.string(),
        emoji: z.string(),
      },
    },
    async (args) => {
      const ctx = ctxResolver();
      const a = args as { message_id: string; emoji?: string; thread_id?: string; connector_id?: string };
      const emoji = a.emoji ?? DEFAULT_REACTION_EMOJI;
      // Validate the emoji BEFORE resolving the bot so a bad emoji fails fast
      // and identically whether or not the channel/bot is configured.
      assertAllowedReactionEmoji(emoji, 'discord.add_reaction');

      const { bot, channelId } = resolveDiscordContext(ctx, 'discord.add_reaction', a.connector_id);

      try {
        await bot.addReaction(
          channelId,
          a.message_id,
          emoji,
          a.thread_id ? { threadId: a.thread_id } : {},
        );
        logCall('discord.add_reaction', ctx, true);
        return ok({
          reacted: true,
          channel_id: channelId,
          message_id: a.message_id,
          emoji,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logCall('discord.add_reaction', ctx, false, msg);
        throw new McpError(ErrorCode.InternalError, `DISCORD_REACTION_FAILED: ${msg}`);
      }
    },
  );

  // ---- connector.* (connectors v2) ---------------------------------------
  // Generic channel tools — `discord.*` above are their deprecated aliases.
  registerConnectorTools(server, ctxResolver);
}
