/**
 * Pool of Discord bot connections, keyed by bot token.
 *
 * Each role can now carry its own `botToken` (see `DiscordConnector`).
 * Instead of a single global `DiscordBotService` singleton, we maintain
 * one `DiscordBotService` per distinct token, started lazily at the
 * first orch subscription and stopped when the last orch unsubscribes.
 *
 * Connectors v2: subscriptions are keyed by `(orchId, connectorId)`, so one
 * team may hold several Discord connections (two bots, or one bot on two
 * channels). The pre-v2 invariant "an orch stays on its token until it
 * terminates" is REPLACED by the hot re-wire (decision 4): a token change on
 * the role unsubscribes the connection and re-subscribes it on the new token.
 * Outbound calls route via `botFor(orchId, connectorId)` — the bot captured at
 * subscribe time for that very connection.
 */

import { DiscordBotService, type OrchSubscription } from './bot.js';
import { withModule } from '../../logger.js';

const log = withModule('discord-pool');

/** Pool key of one subscription — `orchId:connectorId` (connectors v2 §4.3). */
function poolKey(orchId: string, connectorId: string | undefined): string {
  return `${orchId}:${connectorId ?? ''}`;
}

export class DiscordBotPool {
  private readonly pool = new Map<string, DiscordBotService>();
  /** token → subscription keys holding a reference on that bot (refcount). */
  private readonly refs = new Map<string, Set<string>>();
  /**
   * Subscription key (`orchId:connectorId`) → token. Pre-v2 this was keyed by
   * orchId alone, so a team with two Discord connections overwrote the first
   * token: the first bot's refcount leaked (never stopped) and outbound calls
   * went to the wrong bot.
   */
  private readonly keyToken = new Map<string, string>();
  /**
   * In-flight `start()` promises so two concurrent subscribes on the same
   * brand-new token share one Gateway connection attempt instead of racing.
   */
  private readonly starting = new Map<string, Promise<DiscordBotService | null>>();
  /** Last start failure per token (cleared on success) — surfaced as the connection's error. */
  private readonly startErrors = new Map<string, string>();

  /** Why the last Gateway start of `token` failed, or null. */
  lastStartError(token: string): string | null {
    return this.startErrors.get(token) ?? null;
  }
  /**
   * Generation per subscription key, bumped by every subscribe / unsubscribe
   * (I4). A subscribe that awaited a Gateway start and finds its generation
   * moved on (unsubscribed, or re-subscribed on another token meanwhile) does
   * NOT register — no leaked reference, no phantom second bot on one key.
   */
  private readonly keyGen = new Map<string, number>();
  /** token → number of subscribes currently awaiting that token's start. */
  private readonly pendingByToken = new Map<string, number>();

  /** One monotonic counter (see ConnectorRegistry.bumpGen): entries can be purged safely. */
  private genCounter = 0;

  private bump(key: string): number {
    const g = ++this.genCounter;
    this.keyGen.set(key, g);
    return g;
  }

  /** Forget a released key's generation (no per-(team, connection) leak). */
  private purge(key: string, gen: number): void {
    if (this.keyGen.get(key) === gen && !this.keyToken.has(key)) this.keyGen.delete(key);
  }

  /**
   * Start (or reuse) the bot for `token` and register `sub` against it.
   * Returns the live bot, or `null` if the start failed — the caller's
   * orch keeps running, just without Discord. A key re-subscribed on a
   * DIFFERENT token (hot token change) first releases the old one.
   */
  async subscribeOrch(token: string, sub: OrchSubscription): Promise<DiscordBotService | null> {
    const key = poolKey(sub.orchestratorId, sub.connectorId);
    const gen = this.bump(key);
    const previous = this.keyToken.get(key);
    if (previous && previous !== token) await this.releaseKey(key);
    this.pendingByToken.set(token, (this.pendingByToken.get(token) ?? 0) + 1);
    let bot: DiscordBotService | null;
    try {
      bot = await this.getOrStart(token);
    } finally {
      const n = (this.pendingByToken.get(token) ?? 1) - 1;
      if (n > 0) this.pendingByToken.set(token, n);
      else this.pendingByToken.delete(token);
    }
    if (!bot) return null;
    if ((this.keyGen.get(key) ?? 0) !== gen) {
      // Superseded while the Gateway was starting: never register. If nobody
      // else holds or awaits this bot, stop it instead of leaving it running.
      log.info({ event: 'discord.pool.subscribe_superseded', orchId: sub.orchestratorId, connectorId: sub.connectorId });
      await this.stopIfUnused(token);
      return null;
    }
    // A key already registered on this very token (re-subscribe): release it
    // first so the bot keeps exactly one subscription for the key.
    if (this.keyToken.get(key) === token) this.pool.get(token)?.unsubscribeOrchestrator(sub.orchestratorId, sub.connectorId);
    bot.subscribeOrchestrator(sub);
    let set = this.refs.get(token);
    if (!set) {
      set = new Set();
      this.refs.set(token, set);
    }
    set.add(key);
    this.keyToken.set(key, token);
    log.info({
      event: 'discord.pool.subscribed',
      orchId: sub.orchestratorId,
      connectorId: sub.connectorId,
      channelId: sub.channelId,
      refCount: set.size,
    });
    return bot;
  }

  /** Detach ONE connection of an orch (connectors v2). Also cancels a pending start. */
  async unsubscribe(orchId: string, connectorId: string): Promise<void> {
    const key = poolKey(orchId, connectorId);
    const gen = this.bump(key);
    await this.releaseKey(key);
    this.purge(key, gen);
  }

  /** Stop + drop `token`'s bot when no subscription holds it and none awaits it. */
  private async stopIfUnused(token: string): Promise<void> {
    if ((this.refs.get(token)?.size ?? 0) > 0 || (this.pendingByToken.get(token) ?? 0) > 0) return;
    const bot = this.pool.get(token);
    if (!bot) return;
    this.pool.delete(token);
    this.refs.delete(token);
    try {
      await bot.stop();
    } catch (err) {
      log.warn({ event: 'discord.pool.bot_stop_failed', error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Detach EVERY connection of `orchId`. If the last subscriber of a bot
   * leaves, the bot is stopped and dropped from the pool — the next subscribe
   * on that token will reopen a fresh Gateway connection.
   */
  async unsubscribeOrch(orchId: string): Promise<void> {
    const bumped = new Map<string, number>();
    for (const k of [...this.keyGen.keys()]) if (k.startsWith(`${orchId}:`)) bumped.set(k, this.bump(k));
    const keys = [...this.keyToken.keys()].filter((k) => k.startsWith(`${orchId}:`));
    for (const k of keys) await this.releaseKey(k);
    for (const [k, g] of bumped) this.purge(k, g);
  }

  private async releaseKey(key: string): Promise<void> {
    const token = this.keyToken.get(key);
    if (!token) return;
    const sep = key.indexOf(':');
    const orchId = key.slice(0, sep);
    const connectorId = key.slice(sep + 1) || undefined;
    const bot = this.pool.get(token);
    bot?.unsubscribeOrchestrator(orchId, connectorId);
    this.keyToken.delete(key);
    const set = this.refs.get(token);
    set?.delete(key);
    if (set && set.size === 0 && (this.pendingByToken.get(token) ?? 0) === 0) {
      this.refs.delete(token);
      this.pool.delete(token);
      log.info({ event: 'discord.pool.bot_stopping_last_unsubscribed' });
      try {
        await bot?.stop();
      } catch (err) {
        log.warn({
          event: 'discord.pool.bot_stop_failed',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** The bot one connection is bound to, or `null`. */
  botFor(orchId: string, connectorId: string): DiscordBotService | null {
    const token = this.keyToken.get(poolKey(orchId, connectorId));
    if (!token) return null;
    return this.pool.get(token) ?? null;
  }

  /**
   * The bot an orch is currently bound to — the FIRST of its connections when
   * it has several (pre-v2 callers). `null` when the orch never subscribed (no
   * role/token) or the start originally failed.
   */
  botForOrch(orchId: string): DiscordBotService | null {
    for (const [key, token] of this.keyToken) {
      if (key.startsWith(`${orchId}:`)) return this.pool.get(token) ?? null;
    }
    return null;
  }

  /** Number of subscriptions holding `token` (tests / diagnostics). */
  refCount(token: string): number {
    return this.refs.get(token)?.size ?? 0;
  }

  /** Number of live bots (tests / diagnostics). */
  size(): number {
    return this.pool.size;
  }

  /** Stop every bot in the pool. Used at server shutdown. */
  async stopAll(): Promise<void> {
    const bots = [...this.pool.values()];
    this.pool.clear();
    this.refs.clear();
    this.keyToken.clear();
    this.starting.clear();
    // Cancel every in-flight subscribe (they will find their generation moved).
    for (const k of [...this.keyGen.keys()]) this.bump(k);
    await Promise.allSettled(
      bots.map(async (bot) => {
        try {
          await bot.stop();
        } catch (err) {
          log.warn({
            event: 'discord.pool.bot_stop_failed',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );
  }

  // -- internals ---------------------------------------------------------

  private async getOrStart(token: string): Promise<DiscordBotService | null> {
    const existing = this.pool.get(token);
    if (existing) return existing;
    const inFlight = this.starting.get(token);
    if (inFlight) return inFlight;

    const promise = this.startNew(token).finally(() => {
      this.starting.delete(token);
    });
    this.starting.set(token, promise);
    return promise;
  }

  private async startNew(token: string): Promise<DiscordBotService | null> {
    const bot = this.createBot(token);
    try {
      await bot.start();
      this.startErrors.delete(token);
      this.pool.set(token, bot);
      log.info({ event: 'discord.pool.bot_started' });
      return bot;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.startErrors.set(token, error);
      log.warn({ event: 'discord.pool.bot_start_failed', error });
      try {
        await bot.stop();
      } catch {
        /* best-effort: the start path may have left the client half-open */
      }
      return null;
    }
  }

  /**
   * Test seam: subclasses can swap in a stub `DiscordBotService` without
   * monkey-patching the real Gateway client. The production path takes
   * the default implementation.
   */
  protected createBot(token: string): DiscordBotService {
    return new DiscordBotService({ token });
  }
}
