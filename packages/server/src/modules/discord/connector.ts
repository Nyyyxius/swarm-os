/**
 * Built-in `discord` connector, contract v2 (connectors v2 step 3).
 *
 * Implements EXACTLY the public `ChannelConnectorProviderV2` a plugin
 * implements — Discord is the reference that proves the contract carries
 * everything the integrated bot used to do from the inside: inbound with
 * author ids (host allow-list), send / react / create_thread, native system
 * notifications (webhook embeds first, bot text second), approval cards and
 * their settlement.
 *
 * One Discord connection = `{webhookUrl?, channelId?, botToken?}`:
 *  - `botToken` + `channelId` → a Gateway subscription in the shared
 *    `DiscordBotPool` (one bot per token, refcounted per `(orch, connection)`);
 *  - `webhookUrl` → system notification embeds, no Gateway at all.
 *
 * 24/7 safety: every method is bounded by the bot's own 5 s timeouts or the
 * webhook notifier's, and none throws for an unbound connection — it returns
 * `null`/`false` so the host can fall back.
 */

import type { DiscordBotPool } from './pool.js';
import { validateBotToken } from './portal.js';
import { DiscordWebhookNotifier } from '../notify/discord.js';
import { formatNotificationText } from '../notify/text.js';
import type { NotificationInput } from '../notify/index.js';
import type {
  ApprovalPrompt,
  ApprovalSettlement,
  ChannelConnectorProviderV2,
  ConnectorBinding,
  ConnectorCapabilities,
  ConnectorSendInput,
  ConnectorSendResult,
  ConnectorStatus,
  ConnectorValidateResult,
  PluginOrchSubscription,
} from '../plugins/api-types.js';
import { withModule } from '../../logger.js';

const log = withModule('discord.connector');

/** Discord hard-caps a message at 2000 chars. */
export const DISCORD_MAX_MESSAGE_LENGTH = 2000;

interface DiscordBindingState {
  webhookUrl?: string;
  channelId?: string;
  botToken?: string;
  /** Gateway outcome for bot connections. */
  gateway: 'none' | 'connecting' | 'ready' | 'error';
  /** Why the Gateway failed (status `error`), e.g. an invalid bot token. */
  error?: string;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function key(orchId: string, connectorId: string): string {
  return `${orchId}:${connectorId}`;
}

export interface DiscordConnectorOptions {
  /** Embed footer / title context for webhook notifications. */
  projectName?: string;
  /** Deep links in notifications (never carries a token). */
  publicUrl?: string | null;
  /** Test seam for the webhook notifier. */
  createWebhookNotifier?: (webhookUrl: string) => { notify(n: NotificationInput): Promise<void> };
}

export class DiscordConnectorProvider implements ChannelConnectorProviderV2 {
  readonly apiVersion = 2 as const;
  readonly capabilities: ConnectorCapabilities = {
    threads: true,
    reactions: true,
    attachmentsIn: true,
    // Approval decisions on the built-in bot are native REPLIES (unchanged
    // behaviour): no buttons, no reaction-decisions yet.
    maxMessageLength: DISCORD_MAX_MESSAGE_LENGTH,
  };
  private readonly bindings = new Map<string, DiscordBindingState>();
  private readonly webhookNotifiers = new Map<string, { notify(n: NotificationInput): Promise<void> }>();

  constructor(
    private readonly pool: DiscordBotPool,
    private readonly opts: DiscordConnectorOptions = {},
  ) {}

  async subscribe(b: ConnectorBinding, sub: PluginOrchSubscription): Promise<void> {
    const state: DiscordBindingState = {
      webhookUrl: str(b.config.webhookUrl),
      channelId: str(b.config.channelId),
      botToken: str(b.config.botToken),
      gateway: 'none',
    };
    const k = key(b.orchId, b.connectorId);
    this.bindings.set(k, state);
    // Parity with the pre-J4 `wireDiscordBot`: a webhook-only connection opens
    // no Gateway connection.
    if (!state.channelId || !state.botToken) return;
    state.gateway = 'connecting';
    const bot = await this.pool.subscribeOrch(state.botToken, {
      orchestratorId: b.orchId,
      connectorId: b.connectorId,
      channelId: state.channelId,
      getLeadSessionId: sub.getLeadSessionId,
      // v2 inbound: through the host subscription (allow-list, origin stamp,
      // lead wake) — no direct mailbox access.
      pushInbound: (content, meta) => sub.pushToLeadInbox(content, meta),
      ...(sub.isAuthorAllowed ? { isAuthorAllowed: (id: string) => sub.isAuthorAllowed!(id) } : {}),
      // Wake already handled inside `pushToLeadInbox` — avoid a double signal.
      notifyLead: () => {},
      // P4/P5 approval routers, forwarded field by field (this object is
      // rebuilt here, so a router not listed is silently dropped).
      ...(sub.tryConsumeApprovalReply ? { tryConsumeApprovalReply: sub.tryConsumeApprovalReply } : {}),
      ...(sub.tryConsumeApprovalReaction
        ? { tryConsumeApprovalReaction: sub.tryConsumeApprovalReaction }
        : {}),
    });
    // The binding may have been dropped while the Gateway was starting.
    if (this.bindings.get(k) !== state) return;
    state.gateway = bot ? 'ready' : 'error';
    if (!bot) {
      state.error = this.pool.lastStartError(state.botToken) ?? 'Discord Gateway did not start';
      log.warn({
        event: 'discord.connector.gateway_failed',
        orchId: b.orchId,
        connectorId: b.connectorId,
        error: state.error,
      });
    }
  }

  /** Why a connection is in `error` (Gateway start failure), or null. */
  failure(orchId: string, connectorId: string): string | null {
    const st = this.bindings.get(key(orchId, connectorId));
    return st?.gateway === 'error' ? (st.error ?? null) : null;
  }

  async unsubscribe(orchId: string, connectorId: string): Promise<void> {
    this.bindings.delete(key(orchId, connectorId));
    await this.pool.unsubscribe(orchId, connectorId);
  }

  async stopAll(): Promise<void> {
    this.bindings.clear();
    await this.pool.stopAll();
  }

  /** The live bot + channel of a bot connection, or null. */
  private botOf(orchId: string, connectorId: string) {
    const st = this.bindings.get(key(orchId, connectorId));
    if (!st?.channelId) return null;
    const bot = this.pool.botFor(orchId, connectorId);
    if (!bot || !bot.isReady()) return null;
    return { bot, channelId: st.channelId };
  }

  async send(orchId: string, connectorId: string, m: ConnectorSendInput): Promise<ConnectorSendResult | null> {
    const b = this.botOf(orchId, connectorId);
    if (!b) return null;
    const sent = await b.bot.sendMessage(b.channelId, m.text, {
      ...(m.threadId ? { threadId: m.threadId } : {}),
      ...(m.replyTo ? { replyToMessageId: m.replyTo } : {}),
    });
    return { messageId: sent.messageId, ...(m.threadId ? { threadId: m.threadId } : {}) };
  }

  async react(
    orchId: string,
    connectorId: string,
    messageId: string,
    emoji: string,
    threadId?: string,
  ): Promise<void> {
    const b = this.botOf(orchId, connectorId);
    if (!b) throw new Error('DISCORD_BOT_DISABLED: no live Discord bot for this connection');
    await b.bot.addReaction(b.channelId, messageId, emoji, threadId ? { threadId } : {});
  }

  async createThread(
    orchId: string,
    connectorId: string,
    opts: { name: string; fromMessageId?: string; autoArchiveMinutes?: number },
  ): Promise<{ threadId: string; threadName?: string }> {
    const b = this.botOf(orchId, connectorId);
    if (!b) throw new Error('DISCORD_BOT_DISABLED: no live Discord bot for this connection');
    return b.bot.createThread(b.channelId, opts);
  }

  /**
   * System notification: the webhook EMBED first (the pre-v2 per-role notifier,
   * byte-identical), else a plain-text post through the bot. `false` when the
   * connection has neither (so the host can fall back to the instance notifier).
   */
  async notify(
    orchId: string,
    connectorId: string,
    n: NotificationInput,
    binding?: ConnectorBinding,
  ): Promise<boolean> {
    const st = this.bindings.get(key(orchId, connectorId));
    // The webhook needs no live subscription: the host's current config wins
    // (covers `orchestrator.ended`, emitted after the team was detached).
    const webhookUrl = (binding ? str(binding.config.webhookUrl) : undefined) ?? st?.webhookUrl;
    if (webhookUrl) {
      await this.webhookNotifier(webhookUrl).notify(n);
      return true;
    }
    if (!st) return false;
    const sent = await this.send(orchId, connectorId, {
      text: formatNotificationText(n, { publicUrl: this.opts.publicUrl ?? null }),
    }).catch((err: unknown) => {
      log.warn({
        event: 'discord.connector.notify_failed',
        orchId,
        connectorId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    });
    return sent != null;
  }

  private webhookNotifier(url: string): { notify(n: NotificationInput): Promise<void> } {
    let n = this.webhookNotifiers.get(url);
    if (!n) {
      n =
        this.opts.createWebhookNotifier?.(url) ??
        new DiscordWebhookNotifier({
          webhookUrl: url,
          projectName: this.opts.projectName ?? 'swarm-os',
          publicUrl: this.opts.publicUrl ?? null,
        });
      this.webhookNotifiers.set(url, n);
    }
    return n;
  }

  /**
   * Approval card: a plain bot message (reply protocol — unchanged from P4).
   * `null` when the connection has no live bot (a webhook embed cannot be
   * replied to; the host then posts an informational embed via `notify`).
   */
  async postApproval(
    orchId: string,
    connectorId: string,
    p: ApprovalPrompt,
  ): Promise<{ messageId: string } | null> {
    const sent = await this.send(orchId, connectorId, { text: p.text });
    return sent ? { messageId: sent.messageId } : null;
  }

  /** Settle a card decided elsewhere: a native reply under it. */
  async settleApproval(
    orchId: string,
    connectorId: string,
    messageId: string,
    outcome: ApprovalSettlement,
  ): Promise<void> {
    await this.send(orchId, connectorId, { text: outcome.text, replyTo: messageId });
  }

  status(orchId: string, connectorId: string): ConnectorStatus {
    const st = this.bindings.get(key(orchId, connectorId));
    if (!st) return 'unbound';
    if (st.gateway === 'none') return 'ready'; // webhook-only
    if (st.gateway === 'ready') {
      return this.pool.botFor(orchId, connectorId)?.isReady() ? 'ready' : 'connecting';
    }
    return st.gateway;
  }

  /** « Tester »: validate the bot token (if any) against the Discord API. */
  async validate(config: Record<string, unknown>): Promise<ConnectorValidateResult> {
    const token = str(config.botToken);
    if (!token) {
      return str(config.webhookUrl)
        ? { ok: true, identity: 'webhook only (no bot token to check)' }
        : { ok: false, error: 'set a webhook URL, or a bot token + channel id' };
    }
    const r = await validateBotToken(token);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, identity: `bot @${r.bot.username}` };
  }
}
