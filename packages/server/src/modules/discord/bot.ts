/**
 * Bidirectional Discord integration for swarm-os.
 *
 * Owns a single `discord.js` Gateway connection and a reverse-map of
 * `channelId → live orchestrator subscriptions`. Boundaries:
 *
 *  - **Inbound** (Discord → lead inbox): every `messageCreate` event for a
 *    subscribed channel is pushed into each matching lead's mailbox via the
 *    existing `Mailbox.push` primitive, then `notifyLead` is invoked so the
 *    spawner can wake the (idle) lead via the standard PTY signal — the same
 *    path `team.send_message` / `team.broadcast` use. Bot/system messages
 *    are dropped to avoid loops.
 *  - **Outbound** (lead → Discord): the MCP tool `discord.send_message`
 *    resolves the orch's role channel and calls `sendMessage()`.
 *
 * Reliability mirrors the webhook notifier: every async path is timeout-
 * bounded (5 s) and never blocks the orchestrator. Login failure at boot
 * leaves the service in a "disabled" state — callers see clean errors,
 * the server keeps running.
 *
 * Per-role: instantiated lazily by `DiscordBotPool` when an orch whose
 * role carries a `botToken` first subscribes. The pool keeps one
 * `DiscordBotService` per distinct token.
 */

import {
  Client,
  GatewayIntentBits,
  ChannelType,
  type Message,
  type Channel,
} from 'discord.js';
import { withModule } from '../../logger.js';
import type { Mailbox } from '../orchestrator/mailbox.js';
import type { ApprovalReplyResolver } from '../approvals/reply.js';
import type { ApprovalReactionResolver } from '../approvals/reaction.js';
import type { ConnectorInboundMeta, ConnectorPushResult } from '../plugins/api-types.js';

const log = withModule('discord-bot');

const DEFAULT_SEND_TIMEOUT_MS = 5000;
const READY_TIMEOUT_MS = 15_000;

/**
 * Status reaction the bot posts on an inbound human message the instant it is
 * delivered to an agent's inbox — a lightweight, text-free "seen — working on
 * it" acknowledgement for the human that adds no inbox noise. U+23F3.
 *
 * Reserved-emoji safety: this is deliberately NOT one of the approval-decision
 * emojis (✅ / ♾️ / ❌ read by `modules/approvals/reaction.ts`), so the bot's own
 * auto-ack can never be mistaken for — or race with — an approval resolution.
 */
export const HOURGLASS_REACTION = '⏳'; // ⏳

/**
 * Payload accepted by `TextChannel.send` / `ThreadChannel.send`. We narrow to
 * the fields we actually use (content + optional Discord native reply) so the
 * private channel cast stays tight.
 */
type SendPayload = {
  content: string;
  /**
   * Review F5: only explicit USER mentions may ping — never @everyone, @here
   * or a role, whatever an agent (or a name relayed from another platform)
   * writes in the text.
   */
  allowedMentions?: { parse: Array<'users' | 'roles' | 'everyone'>; repliedUser?: boolean };
  reply?: {
    messageReference: string;
    failIfNotExists?: boolean;
  };
};

/**
 * Minimal structural type of a thread-capable parent channel
 * (`TextChannel` / `NewsChannel` / `ForumChannel` at runtime). We only call
 * `messages.fetch` and `threads.create`, so we keep the shape narrow and
 * sidestep importing the full channel union from discord.js.
 */
type ThreadParentChannel = {
  messages?: { fetch: (id: string) => Promise<unknown> };
  threads?: {
    create: (opts: {
      name: string;
      autoArchiveDuration: number;
      type: number;
    }) => Promise<{ id: string; name: string }>;
  };
};

/**
 * One live orchestrator listening on a Discord channel. The lead session id
 * is read lazily because, while the current code does not respawn the lead,
 * the indirection costs nothing and keeps us forward-compatible.
 */
export interface OrchSubscription {
  orchestratorId: string;
  /**
   * Connectors v2 — the role connection this subscription serves. With the
   * orch id it forms the subscription key, so one team can listen on two
   * channels of the same bot. Absent for pre-v2 callers (one per orch).
   */
  connectorId?: string;
  channelId: string;
  getLeadSessionId: () => string | null;
  /**
   * Pre-v2 inbound sink. Superseded by `pushInbound` when set (the v2 provider
   * routes through the host subscription, which applies the allow-list and
   * stamps the origin).
   */
  mailbox?: Mailbox;
  /**
   * v2 inbound sink: the host's `sub.pushToLeadInbox`. Its `delivered` verdict
   * decides the ⏳ acknowledgement (no ⏳ for a refused author).
   */
  pushInbound?: (content: string, meta: ConnectorInboundMeta) => ConnectorPushResult;
  /**
   * v2 host allow-list (fail-closed). When set, a message from an author it
   * refuses is ignored entirely for this subscription — neither delivered nor
   * allowed to decide an approval.
   */
  isAuthorAllowed?: (authorId: string) => boolean;
  /**
   * Wake the lead session after a successful mailbox push, so Claude calls
   * `team.read_inbox` instead of leaving the message stranded until the next
   * idle window. Best-effort: the spawner gates on `isIdle` and swallows
   * write errors. Same pattern as `messaging.ts` for in-process traffic.
   */
  notifyLead: () => void;
  /**
   * P4 — optional approval-reply router. When an inbound message is a native
   * *reply* (`msg.reference.messageId` set), the bot calls this FIRST. If it
   * returns `consumed: true`, the message was a decision on a pending approval
   * of this orch — the bot posts the `confirmation` (if any) and does NOT push
   * the message to the lead inbox. `consumed: false` (or absent resolver) → the
   * message flows to the inbox exactly as before. Sync by construction (see
   * `modules/approvals/reply.ts`).
   */
  tryConsumeApprovalReply?: ApprovalReplyResolver;
  /**
   * P5 — optional approval-REACTION router, the sibling of the reply router. The
   * built-in bot does not yet act on reactions (the plugin gateway does), but the
   * field is forwarded through `connector-registry.ts` for parity so it is
   * available the day the built-in path grows a `messageReactionAdd` handler.
   * See `modules/approvals/reaction.ts`.
   */
  tryConsumeApprovalReaction?: ApprovalReactionResolver;
}

export interface DiscordBotServiceOptions {
  token: string;
  /** For tests — defaults to `DEFAULT_SEND_TIMEOUT_MS`. */
  sendTimeoutMs?: number;
}

/** A clear message for a failed Discord login (invalid token, missing intents…). */
export function describeLoginError(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  const msg = err instanceof Error ? err.message : String(err);
  if (code === 'TokenInvalid' || /invalid token/i.test(msg)) {
    return 'Discord login failed: the bot token is invalid (check it in the Discord developer portal)';
  }
  if (code === 'DisallowedIntents' || /disallowed intents/i.test(msg)) {
    return 'Discord login failed: privileged intents not enabled (enable MESSAGE CONTENT INTENT for the bot)';
  }
  return `Discord login failed: ${msg}`;
}

export class DiscordBotService {
  private readonly client: Client;
  private readonly token: string;
  private readonly sendTimeoutMs: number;
  /** channelId → subs. A channelId may serve multiple orchs of the same role. */
  private readonly subscriptions = new Map<string, Set<OrchSubscription>>();
  /** Inverse index `orchId:connectorId` → sub, for O(1) unsubscribe. */
  private readonly subsByKey = new Map<string, OrchSubscription>();
  private ready = false;

  constructor(opts: DiscordBotServiceOptions) {
    this.token = opts.token;
    this.sendTimeoutMs = opts.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        // PRIVILEGED — must be enabled in the Discord Developer Portal.
        // Without it, `message.content` is always empty for non-mention
        // messages and the inbound flow appears silently broken.
        GatewayIntentBits.MessageContent,
      ],
    });
  }

  /**
   * Log into Discord and register the `messageCreate` listener. Resolves
   * once the gateway emits `ready`. Throws if login fails or the ready
   * event never fires within `READY_TIMEOUT_MS` — the caller (`index.ts`)
   * catches and logs without crashing the server.
   */
  async start(): Promise<void> {
    this.client.on('messageCreate', (msg) => {
      try {
        this.handleMessageCreate(msg);
      } catch (err) {
        log.warn({
          event: 'discord.bot.handler_error',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
    this.client.on('error', (err) => {
      log.warn({ event: 'discord.bot.client_error', error: err.message });
    });
    this.client.on('shardError', (err) => {
      log.warn({ event: 'discord.bot.shard_error', error: err.message });
    });
    let timer: NodeJS.Timeout | undefined;
    const onReady = (): void => {
      if (timer) clearTimeout(timer);
      readyResolve();
    };
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      timer = setTimeout(() => {
        reject(new Error(`discord bot did not emit 'ready' within ${READY_TIMEOUT_MS}ms`));
      }, READY_TIMEOUT_MS);
      this.client.once('clientReady', onReady);
    });
    // Never an unhandled rejection (pre-existing bug on master): with an
    // invalid token `login` throws first and nothing awaited `readyPromise`,
    // whose timer then rejected ~15 s later. Marked handled here; the real
    // outcome is still observed through the `await` below.
    readyPromise.catch(() => undefined);
    try {
      await this.client.login(this.token);
    } catch (err) {
      if (timer) clearTimeout(timer);
      this.client.off('clientReady', onReady);
      throw new Error(describeLoginError(err));
    }
    await readyPromise;
    this.ready = true;
    log.info({
      event: 'discord.bot.ready',
      botUserId: this.client.user?.id ?? null,
      botUsername: this.client.user?.username ?? null,
    });
  }

  async stop(): Promise<void> {
    this.ready = false;
    try {
      await this.client.destroy();
      log.info({ event: 'discord.bot.stopped' });
    } catch (err) {
      log.warn({
        event: 'discord.bot.stop_failed',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  isReady(): boolean {
    return this.ready;
  }

  /**
   * Register an orchestrator for inbound messages on `channelId`. Idempotent
   * on `orchestratorId` — re-subscribing replaces the previous entry.
   */
  subscribeOrchestrator(sub: OrchSubscription): void {
    const key = subscriptionKey(sub.orchestratorId, sub.connectorId);
    const previous = this.subsByKey.get(key);
    if (previous) {
      const prevSet = this.subscriptions.get(previous.channelId);
      prevSet?.delete(previous);
      if (prevSet && prevSet.size === 0) this.subscriptions.delete(previous.channelId);
    }
    let set = this.subscriptions.get(sub.channelId);
    if (!set) {
      set = new Set();
      this.subscriptions.set(sub.channelId, set);
    }
    set.add(sub);
    this.subsByKey.set(key, sub);
    log.info({
      event: 'discord.bot.subscribed',
      orchId: sub.orchestratorId,
      connectorId: sub.connectorId,
      channelId: sub.channelId,
      subsOnChannel: set.size,
    });
  }

  /**
   * Detach one connection (`connectorId` given) or EVERY subscription of the
   * orch (`connectorId` omitted — pre-v2 callers, destroy).
   */
  unsubscribeOrchestrator(orchestratorId: string, connectorId?: string): void {
    const keys =
      connectorId !== undefined
        ? [subscriptionKey(orchestratorId, connectorId)]
        : [...this.subsByKey.keys()].filter((k) => k.startsWith(`${orchestratorId}:`));
    for (const key of keys) {
      const sub = this.subsByKey.get(key);
      if (!sub) continue;
      const set = this.subscriptions.get(sub.channelId);
      set?.delete(sub);
      if (set && set.size === 0) this.subscriptions.delete(sub.channelId);
      this.subsByKey.delete(key);
      log.info({
        event: 'discord.bot.unsubscribed',
        orchId: orchestratorId,
        connectorId: sub.connectorId,
        channelId: sub.channelId,
      });
    }
  }

  /**
   * Post `content` to a channel. Wrapped in a 5 s timeout. Throws on any
   * failure so the MCP tool can surface a clean error to the lead.
   *
   * - `opts.threadId`: post into that thread instead of the channel root.
   *   A `ThreadChannel` is itself a `Channel`, so we just `fetch` by id.
   * - `opts.replyToMessageId`: attach a Discord native reply reference.
   *   `failIfNotExists: false` keeps the post as a normal message if the
   *   referenced message has been deleted (friendlier than throwing).
   *
   * Returns the freshly-posted message id (Discord snowflake) so the lead
   * can chain follow-ups (reply, start_thread).
   */
  async sendMessage(
    channelId: string,
    content: string,
    opts?: { threadId?: string; replyToMessageId?: string },
  ): Promise<{ messageId: string; channelId: string }> {
    if (!this.ready) {
      throw new Error('discord bot not ready');
    }
    const target = opts?.threadId ?? channelId;
    if (opts?.threadId) await this.assertThreadOfChannel(channelId, opts.threadId);
    const channel = await this.fetchSendableChannel(target);
    const payload: SendPayload = { content, allowedMentions: { parse: ['users'] } };
    if (opts?.replyToMessageId) {
      payload.reply = {
        messageReference: opts.replyToMessageId,
        failIfNotExists: false,
      };
    }
    const sendPromise = channel.send(payload);
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`discord send timed out after ${this.sendTimeoutMs}ms`)),
        this.sendTimeoutMs,
      );
    });
    try {
      const sent = await Promise.race([sendPromise, timeoutPromise]);
      log.info({
        event: 'discord.bot.sent',
        channelId: target,
        threadId: opts?.threadId,
        length: content.length,
      });
      return { messageId: sent.id, channelId: target };
    } catch (err) {
      log.warn({
        event: 'discord.bot.send_failed',
        channelId: target,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Open a new Discord thread on `channelId`. Two modes:
   *  - `opts.fromMessageId` set → anchored to that message via
   *    `Message.startThread()`; the new thread inherits the message as its
   *    starter.
   *  - `opts.fromMessageId` absent → free-standing thread created on the
   *    channel itself via `channel.threads.create({ type: PublicThread })`.
   *
   * Both paths are wrapped in the same 5 s timeout as `sendMessage`.
   * Returns the new thread's id and name so the lead can immediately post
   * into it via `sendMessage({ threadId })`.
   */
  async createThread(
    channelId: string,
    opts: { name: string; fromMessageId?: string; autoArchiveMinutes?: number },
  ): Promise<{ threadId: string; threadName: string }> {
    if (!this.ready) {
      throw new Error('discord bot not ready');
    }
    const autoArchiveDuration = opts.autoArchiveMinutes ?? 1440;
    const cached = this.client.channels.cache.get(channelId);
    const channel = cached ?? (await this.client.channels.fetch(channelId));
    if (!channel) {
      throw new Error(`discord channel not found: ${channelId}`);
    }
    const createPromise = (async () => {
      if (opts.fromMessageId) {
        const parent = channel as ThreadParentChannel;
        if (!parent.messages || typeof parent.messages.fetch !== 'function') {
          throw new Error(
            `DISCORD_THREAD_CHANNEL_NOT_THREADABLE: ${channelId} cannot host threads`,
          );
        }
        let msg: { startThread?: (o: unknown) => Promise<{ id: string; name: string }> };
        try {
          msg = (await parent.messages.fetch(opts.fromMessageId)) as typeof msg;
        } catch (err) {
          const m = err instanceof Error ? err.message : String(err);
          throw new Error(`DISCORD_THREAD_PARENT_MESSAGE_NOT_FOUND: ${m}`);
        }
        if (!msg || typeof msg.startThread !== 'function') {
          throw new Error(
            `DISCORD_THREAD_CHANNEL_NOT_THREADABLE: message ${opts.fromMessageId} cannot start a thread`,
          );
        }
        const t = await msg.startThread({ name: opts.name, autoArchiveDuration });
        return { threadId: t.id, threadName: t.name };
      }
      const parent = channel as ThreadParentChannel;
      if (!parent.threads || typeof parent.threads.create !== 'function') {
        throw new Error(
          `DISCORD_THREAD_CHANNEL_NOT_THREADABLE: ${channelId} cannot host threads`,
        );
      }
      const t = await parent.threads.create({
        name: opts.name,
        autoArchiveDuration,
        type: ChannelType.PublicThread,
      });
      return { threadId: t.id, threadName: t.name };
    })();
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`discord create_thread timed out after ${this.sendTimeoutMs}ms`)),
        this.sendTimeoutMs,
      );
    });
    try {
      const result = await Promise.race([createPromise, timeoutPromise]);
      log.info({
        event: 'discord.bot.thread_created',
        channelId,
        threadId: result.threadId,
        fromMessageId: opts.fromMessageId,
      });
      return result;
    } catch (err) {
      log.warn({
        event: 'discord.bot.thread_create_failed',
        channelId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Add a unicode `emoji` reaction to an existing message. Powers the
   * worker-accessible `discord.add_reaction` MCP tool. (The auto-⏳-on-delivery
   * path in `handleMessageCreate` reacts on the live `Message` object directly,
   * so it never takes this fetch path.)
   *
   * `opts.threadId` names the thread the message lives in — a `ThreadChannel` is
   * itself a `Channel`, so we fetch by id exactly as `sendMessage` does. Wrapped
   * in the same timeout as `sendMessage`; throws on failure so the MCP tool can
   * surface a clean error. Posting a reaction is a REST call and needs no extra
   * Gateway intent.
   */
  async addReaction(
    channelId: string,
    messageId: string,
    emoji: string,
    opts?: { threadId?: string },
  ): Promise<{ reacted: true; channelId: string; messageId: string; emoji: string }> {
    if (!this.ready) {
      throw new Error('discord bot not ready');
    }
    const target = opts?.threadId ?? channelId;
    if (opts?.threadId) await this.assertThreadOfChannel(channelId, opts.threadId);
    const reactPromise = (async () => {
      const channel = await this.fetchReactableChannel(target);
      const msg = await channel.messages.fetch(messageId);
      if (!msg || typeof msg.react !== 'function') {
        throw new Error(`discord message ${messageId} cannot be reacted to`);
      }
      await msg.react(emoji);
    })();
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`discord add_reaction timed out after ${this.sendTimeoutMs}ms`)),
        this.sendTimeoutMs,
      );
    });
    try {
      await Promise.race([reactPromise, timeoutPromise]);
      log.info({
        event: 'discord.bot.reaction_added',
        channelId: target,
        messageId,
        emoji,
        auto: false,
      });
      return { reacted: true, channelId: target, messageId, emoji };
    } catch (err) {
      log.warn({
        event: 'discord.bot.reaction_failed',
        channelId: target,
        messageId,
        auto: false,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // -- internals ----------------------------------------------------------

  /**
   * Security M3 — a `threadId` must name a THREAD whose parent is the
   * connection's channel. Without this check a worker (allowed to post only
   * inside a thread) could pass the channel id itself and post at the root,
   * and a hijacked agent could pass ANY channel the bot can see (another
   * team's, an admin channel). Bounded by the send timeout. Throws
   * `THREAD_NOT_IN_CHANNEL: …`.
   */
  private async assertThreadOfChannel(channelId: string, threadId: string): Promise<void> {
    if (threadId === channelId) {
      throw new Error('THREAD_NOT_IN_CHANNEL: thread_id is the channel itself, not a thread');
    }
    let timer: NodeJS.Timeout | undefined;
    const lookup = (async () => {
      const cached = this.client.channels.cache.get(threadId);
      return cached ?? (await this.client.channels.fetch(threadId));
    })();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`discord thread lookup timed out after ${this.sendTimeoutMs}ms`)),
        this.sendTimeoutMs,
      );
    });
    let thread: unknown;
    try {
      thread = await Promise.race([lookup, timeout]);
    } catch (err) {
      throw new Error(
        `THREAD_NOT_IN_CHANNEL: thread ${threadId} not found (${err instanceof Error ? err.message : String(err)})`,
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
    const t = thread as { isThread?: () => boolean; parentId?: string | null } | null;
    if (!t || typeof t.isThread !== 'function' || !t.isThread() || t.parentId !== channelId) {
      throw new Error(`THREAD_NOT_IN_CHANNEL: ${threadId} is not a thread of the connection's channel`);
    }
  }

  /**
   * Fetch a channel we only need to pull a message from (to react to it). The
   * shape is narrower than `fetchSendableChannel`: we require `messages.fetch`,
   * not `send`. A `ThreadChannel` satisfies this the same as a text channel.
   */
  private async fetchReactableChannel(channelId: string): Promise<{
    messages: {
      fetch: (id: string) => Promise<{ react?: (emoji: string) => Promise<unknown> }>;
    };
  }> {
    const cached = this.client.channels.cache.get(channelId);
    const channel = cached ?? (await this.client.channels.fetch(channelId));
    if (!channel) {
      throw new Error(`discord channel not found: ${channelId}`);
    }
    const c = channel as unknown as {
      messages?: {
        fetch: (id: string) => Promise<{ react?: (emoji: string) => Promise<unknown> }>;
      };
    };
    if (!c.messages || typeof c.messages.fetch !== 'function') {
      throw new Error(`discord channel ${channelId} cannot fetch messages`);
    }
    return c as {
      messages: {
        fetch: (id: string) => Promise<{ react?: (emoji: string) => Promise<unknown> }>;
      };
    };
  }

  private async fetchSendableChannel(channelId: string): Promise<
    Channel & { send: (payload: SendPayload) => Promise<{ id: string }> }
  > {
    const cached = this.client.channels.cache.get(channelId);
    const channel = cached ?? (await this.client.channels.fetch(channelId));
    if (!channel) {
      throw new Error(`discord channel not found: ${channelId}`);
    }
    if (!channel.isTextBased() || !('send' in channel)) {
      throw new Error(`discord channel ${channelId} is not text-based`);
    }
    return channel as Channel & { send: (payload: SendPayload) => Promise<{ id: string }> };
  }

  /**
   * Public for testability. Fans out an inbound channel message to every
   * orchestrator subscribed to that channel. Bot/system messages are
   * dropped to avoid loops (this catches our own bot, webhooks, and any
   * other automated poster sharing the channel).
   */
  handleMessageCreate(msg: Message): void {
    if (msg.author?.bot === true) return;
    if (msg.system === true) return;
    // When the message is posted inside a thread, `msg.channelId` is the
    // thread's own snowflake and `msg.channel.parentId` is the parent text
    // channel. Subscriptions are keyed by the PARENT id (that's what the
    // role's `channelId` resolves to), so we must resolve to the parent
    // before lookup — otherwise thread messages would never reach the lead.
    const channel = msg.channel as {
      isThread?: () => boolean;
      parentId?: string | null;
      name?: string;
    };
    const isThread = typeof channel.isThread === 'function' && channel.isThread();
    const parentChannelId = isThread
      ? channel.parentId ?? msg.channelId
      : msg.channelId;
    const subs = this.subscriptions.get(parentChannelId);
    if (!subs || subs.size === 0) return;

    const content = renderMessage(msg);
    const threadId = isThread ? msg.channelId : undefined;
    const threadName = isThread ? channel.name : undefined;
    // Auto-⏳ (feature: hourglass ack). Set as soon as the message lands in at
    // least one lead inbox, then posted ONCE after the fan-out. Gating on actual
    // delivery means we skip bot/system messages (early return), no-subscriber
    // channels (early return), consumed approval replies (`continue` before the
    // push) and no-lead orchs (`continue` before the push) — the human sees the
    // hourglass exactly when an agent has actually received their message.
    let deliveredToAnyInbox = false;
    for (const sub of subs) {
      // ---- v2 host allow-list (decision 2) ----------------------------------
      // Checked FIRST: an author the connection does not allow can neither
      // reach the lead nor decide an approval. Fail-closed.
      if (sub.isAuthorAllowed && !sub.isAuthorAllowed(msg.author.id)) {
        log.info({
          event: 'discord.bot.author_not_allowed',
          orchId: sub.orchestratorId,
          connectorId: sub.connectorId,
          channelId: parentChannelId,
          authorId: msg.author.id,
        });
        continue;
      }
      // ---- P4: is this a reply that DECIDES a pending approval? -------------
      // Checked BEFORE the lead guard + inbox push: a decision needs no lead,
      // and a consumed reply must NOT also land in the inbox. Only native
      // replies (`msg.reference.messageId`) can correlate. The resolver is sync;
      // the confirmation post is fire-and-forget.
      if (msg.reference?.messageId && sub.tryConsumeApprovalReply) {
        let consumed = false;
        try {
          const result = sub.tryConsumeApprovalReply({
            referenceMessageId: msg.reference.messageId,
            content: msg.content ?? '',
            author: msg.author.username,
            authorId: msg.author.id,
          });
          consumed = result.consumed;
          if (result.consumed && result.confirmation) {
            // Reply into the same channel/thread the operator wrote in.
            void this.sendMessage(msg.channelId, result.confirmation, {
              replyToMessageId: msg.id,
            }).catch(() => {
              /* best-effort — the store record is authoritative regardless */
            });
          }
        } catch (err) {
          log.warn({
            event: 'discord.bot.approval_reply_failed',
            orchId: sub.orchestratorId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        if (consumed) {
          log.info({
            event: 'discord.bot.approval_resolved_via_reply',
            orchId: sub.orchestratorId,
            channelId: parentChannelId,
            referenceMessageId: msg.reference.messageId,
            authorId: msg.author.id,
          });
          continue; // do NOT push a consumed decision to the lead inbox
        }
      }

      if (sub.pushInbound) {
        // v2 path: the host subscription applies the allow-list again, stamps
        // the origin (connector id, author) and wakes the lead itself.
        let res: ConnectorPushResult;
        try {
          res = sub.pushInbound(content, {
            from: `discord:${msg.author.username}`,
            messageId: msg.id,
            authorId: msg.author.id,
            authorName: msg.author.username,
            ...(threadId ? { threadId } : {}),
            ...(threadName ? { threadName } : {}),
            ...(msg.attachments && msg.attachments.size > 0
              ? {
                  attachments: [...msg.attachments.values()].map((a) => ({
                    url: a.url,
                    ...(a.name ? { name: a.name } : {}),
                    ...(a.contentType ? { contentType: a.contentType } : {}),
                    ...(typeof a.size === 'number' ? { size: a.size } : {}),
                  })),
                }
              : {}),
          });
        } catch (err) {
          log.warn({
            event: 'discord.bot.push_failed',
            orchId: sub.orchestratorId,
            connectorId: sub.connectorId,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        if (res.delivered) {
          deliveredToAnyInbox = true;
          log.info({
            event: 'discord.bot.message_received',
            orchId: sub.orchestratorId,
            connectorId: sub.connectorId,
            channelId: parentChannelId,
            threadId,
            authorId: msg.author.id,
            length: content.length,
          });
        }
        continue;
      }

      const leadSessionId = sub.getLeadSessionId();
      if (!leadSessionId) {
        log.warn({
          event: 'discord.bot.skip_no_lead',
          orchId: sub.orchestratorId,
          channelId: parentChannelId,
        });
        continue;
      }
      if (!sub.mailbox) continue;
      try {
        sub.mailbox.push(leadSessionId, {
          from: `discord:${msg.author.username}`,
          content,
          sourceKind: 'discord',
          sourceMessageId: msg.id,
          ...(threadId ? { threadId } : {}),
          ...(threadName ? { threadName } : {}),
        });
        deliveredToAnyInbox = true;
        log.info({
          event: 'discord.bot.message_received',
          orchId: sub.orchestratorId,
          channelId: parentChannelId,
          threadId,
          authorId: msg.author.id,
          length: content.length,
        });
      } catch (err) {
        log.warn({
          event: 'discord.bot.push_failed',
          orchId: sub.orchestratorId,
          channelId: parentChannelId,
          threadId,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      try {
        sub.notifyLead();
      } catch (err) {
        log.warn({
          event: 'discord.bot.notify_failed',
          orchId: sub.orchestratorId,
          channelId: parentChannelId,
          threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Post the ⏳ acknowledgement once, after the fan-out, iff the message
    // actually reached an inbox. Fire-and-forget (see `reactHourglass`).
    if (deliveredToAnyInbox) {
      this.reactHourglass(msg);
    }
  }

  /**
   * Best-effort ⏳ acknowledgement on a freshly-delivered inbound message.
   * Fire-and-forget: reacting is a courtesy to the human and MUST NOT break the
   * inbound flow if the bot lacks the `Add Reactions` permission or Discord
   * rejects the call — hence the swallow. Reacts on the live `Message` object we
   * already hold, so no channel/message fetch is needed. Posting a reaction is a
   * REST call and needs NO extra Gateway intent (intents gate received events,
   * not outbound reactions).
   */
  private reactHourglass(msg: Message): void {
    const m = msg as unknown as { react?: (emoji: string) => Promise<unknown>; id?: string };
    if (typeof m.react !== 'function') return;
    let pending: Promise<unknown>;
    try {
      // Invoke synchronously (not deferred behind a microtask) so the REST call
      // is issued immediately; only the RESULT is handled fire-and-forget.
      pending = Promise.resolve(m.react(HOURGLASS_REACTION));
    } catch (err) {
      log.warn({
        event: 'discord.bot.reaction_failed',
        messageId: m.id,
        auto: true,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    void pending
      .then(() => {
        log.info({
          event: 'discord.bot.reaction_added',
          messageId: m.id,
          emoji: HOURGLASS_REACTION,
          auto: true,
        });
      })
      .catch((err: unknown) => {
        log.warn({
          event: 'discord.bot.reaction_failed',
          messageId: m.id,
          auto: true,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }
}

/**
 * Build the content string that lands in the lead's inbox. Includes the
 * message body, attachment URLs (if any), and a short quoted snippet when
 * the message is a reply.
 */
function renderMessage(msg: Message): string {
  const parts: string[] = [];
  if (msg.reference?.messageId) {
    const ref = msg.channel.messages?.cache?.get(msg.reference.messageId);
    if (ref) {
      const quoted = truncate(ref.content ?? '', 200);
      if (quoted) {
        parts.push(`> (replying to ${ref.author?.username ?? 'unknown'}: ${quoted})`);
      }
    }
  }
  if (msg.content && msg.content.length > 0) {
    parts.push(msg.content);
  }
  if (msg.attachments && msg.attachments.size > 0) {
    const urls = [...msg.attachments.values()].map((a) => a.url);
    parts.push(`Attachments:\n${urls.join('\n')}`);
  }
  return parts.join('\n\n');
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 3) + '...';
}

/** Subscription key inside one bot: `orchId:connectorId` (connectorId may be empty). */
function subscriptionKey(orchId: string, connectorId: string | undefined): string {
  return `${orchId}:${connectorId ?? ''}`;
}
