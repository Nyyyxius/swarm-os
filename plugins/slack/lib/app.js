/**
 * SlackApp — ONE Socket Mode connection for one app token, shared by every
 * connection (team × channel) that uses it.
 *
 * Why one: Slack does not broadcast an event to every Socket Mode connection
 * of an app, it hands it to ONE of them. Two sockets on the same app token
 * would each see about half of the messages (the bug of the v1
 * `slack-bridge` example). So the pool keys apps by app token and this class
 * routes every event itself: by channel, then to every connection bound to
 * that channel (fan-out — two teams on one channel both get the message).
 *
 * Responsibilities:
 *  - lifecycle of the socket: start, status, retry with backoff, a watchdog
 *    that restarts it if the SDK's own reconnection gave up, clear errors;
 *  - per connection: bot identity (`auth.test`) and channel checks
 *    (`conversations.info`, membership), re-checked later when they fail for
 *    a reason the operator can fix (bot invited, scope added);
 *  - inbound: messages of the channel and its threads + `app_mention`, own and
 *    bot messages ignored, early allow-list reject, names resolved
 *    (`users.info`, cached), ⏳ acknowledgement when the host delivered;
 *  - approvals: buttons (`interactive`), ✅ ♾️ ❌ reactions and replies in the
 *    card's thread → `sub.tryResolveApproval`, then the card is updated;
 *  - catch-up: after a reconnection, `conversations.history` since the last
 *    seen ts of each connection, bounded.
 *
 * Nothing here may throw into the SDK's event emitter or the host: every
 * handler acks first, then runs inside a try/catch.
 */

import {
  BoundedMap,
  BoundedSet,
  USER_ID_RE,
  describeSlackError,
  errMessage,
  isPermanentSlackError,
  isTs,
  slackErrorCode,
  str,
  withTimeout,
} from './util.js';
import {
  ACTION_PREFIX,
  decisionEmojiForReaction,
  decisionOutcomeLine,
  describeFiles,
  mentionedUserIds,
  plainToMrkdwn,
  renderInboundText,
  settledCard,
} from './format.js';

/**
 * @typedef {import('@swarm-os/plugin-sdk').PluginOrchSubscription} PluginOrchSubscription
 * @typedef {import('@swarm-os/plugin-sdk').ApprovalDecisionInput} ApprovalDecisionInput
 * @typedef {import('@swarm-os/plugin-sdk').ApprovalDecisionResult} ApprovalDecisionResult
 * @typedef {import('@swarm-os/plugin-sdk').Logger} Logger
 *
 * The subset of `@slack/web-api` WebClient the plugin uses (tests mock it).
 * @typedef {{
 *   auth: { test(a?: object): Promise<any> },
 *   apps: { connections: { open(a?: object): Promise<any> } },
 *   chat: { postMessage(a: object): Promise<any>, update(a: object): Promise<any>, postEphemeral(a: object): Promise<any> },
 *   conversations: { info(a: object): Promise<any>, history(a: object): Promise<any>, replies(a: object): Promise<any> },
 *   reactions: { add(a: object): Promise<any> },
 *   users: { info(a: object): Promise<any> },
 * }} WebLike
 *
 * The subset of `@slack/socket-mode` SocketModeClient the plugin uses.
 * @typedef {{
 *   on(event: string, cb: (...a: any[]) => unknown): unknown,
 *   start(): Promise<unknown>,
 *   disconnect(): Promise<void>,
 * }} SocketLike
 *
 * @typedef {{
 *   log: Logger,
 *   createSocket(appToken: string): SocketLike,
 *   createWeb(token: string): WebLike,
 *   ackReaction?: () => boolean,
 *   catchUpLimit?: () => number,
 *   now?: () => number,
 *   watchdogMs?: number,
 *   reverifyMs?: number,
 * }} SlackDeps
 *
 * @typedef {{
 *   token: string,
 *   web: WebLike,
 *   identity: { userId: string, botId?: string, teamId?: string, team?: string, user?: string } | null,
 *   pending: Promise<any> | null,
 *   error: unknown,
 * }} BotEntry
 *
 * One connection (team × channel) as the app sees it.
 * @typedef {{
 *   key: string,
 *   orchId: string,
 *   connectorId: string,
 *   appToken: string,
 *   botToken: string,
 *   channelId: string,
 *   channelName?: string,
 *   sub: PluginOrchSubscription,
 *   state: 'connecting' | 'ready' | 'error',
 *   error: string | null,
 *   detached: boolean,
 *   lastSeenTs: string | null,
 *   roots: BoundedMap<string>,
 *   cards: BoundedMap<{ head: string, approvalId: string }>,
 *   bot: BotEntry | null,
 *   verifyTimer: ReturnType<typeof setTimeout> | null,
 * }} SubRecord
 */

/** Message subtypes a human posts; every other one (edits, deletes, joins, bots…) is ignored. */
const HUMAN_SUBTYPES = new Set([undefined, '', 'file_share', 'thread_broadcast', 'me_message']);
/** Bot-token errors that only a config change fixes: no automatic re-check. */
const TOKEN_ERRORS = new Set([
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'not_allowed_token_type',
]);
const HOURGLASS = 'hourglass_flowing_sand';
const CALL_TIMEOUT_MS = 20_000;
const USER_TTL_MS = 60 * 60 * 1000;

/** Compare two Slack ts without float rounding. @param {string} a @param {string} b */
export function compareTs(a, b) {
  const [ai = '0', af = ''] = a.split('.');
  const [bi = '0', bf = ''] = b.split('.');
  if (ai.length !== bi.length) return ai.length - bi.length;
  if (ai !== bi) return ai < bi ? -1 : 1;
  const fa = af.padEnd(7, '0');
  const fb = bf.padEnd(7, '0');
  return fa === fb ? 0 : fa < fb ? -1 : 1;
}

/** `Date.now()` as a Slack ts. @param {number} ms */
export function tsFromMs(ms) {
  return `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, '0')}000`;
}

export class SlackApp {
  /** @param {string} appToken @param {SlackDeps} deps */
  constructor(appToken, deps) {
    this.appToken = appToken;
    this.deps = deps;
    this.log = deps.log;
    this.now = deps.now ?? (() => Date.now());
    /** @type {'idle' | 'connecting' | 'ready' | 'error'} */
    this.state = 'idle';
    /** @type {string | null} */
    this.error = null;
    this.permanentError = false;
    /** @type {SocketLike | null} */
    this.socket = null;
    this.stopped = false;
    /** The socket was connected, then lost: catch up at the next `connected`. */
    this.lostConnection = false;
    this.everConnected = false;
    /** @type {Promise<void> | null} */
    this.startPromise = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.retryTimer = null;
    this.retryDelay = 0;
    this.lastTransition = this.now();
    /** @type {Map<string, SubRecord>} */
    this.subs = new Map();
    /** @type {Map<string, Set<SubRecord>>} */
    this.byChannel = new Map();
    /** @type {Map<string, BotEntry>} */
    this.bots = new Map();
    /** Dedupe of envelopes, messages (`message` + `app_mention` share a ts), clicks. */
    this.seen = new BoundedSet(5000);
    /** @type {BoundedMap<{ name: string, at: number }>} */
    this.users = new BoundedMap(2000);
    const every = deps.watchdogMs ?? 30_000;
    /** @type {ReturnType<typeof setInterval> | null} */
    this.watchdog = every > 0 ? setInterval(() => this.tick(), every) : null;
    if (this.watchdog && typeof this.watchdog === 'object' && 'unref' in this.watchdog) this.watchdog.unref();
  }

  // -------------------------------------------------------------------------
  // Connections (subscriptions)
  // -------------------------------------------------------------------------

  /** @param {SubRecord} rec */
  addSub(rec) {
    this.subs.set(rec.key, rec);
    let set = this.byChannel.get(rec.channelId);
    if (!set) {
      set = new Set();
      this.byChannel.set(rec.channelId, set);
    }
    set.add(rec);
    rec.bot = this.botFor(rec.botToken);
    // The catch-up window of a new connection starts now.
    rec.lastSeenTs = tsFromMs(this.now());
  }

  /** @param {string} key */
  removeSub(key) {
    const rec = this.subs.get(key);
    if (!rec) return;
    this.subs.delete(key);
    rec.detached = true;
    if (rec.verifyTimer) clearTimeout(rec.verifyTimer);
    rec.verifyTimer = null;
    const set = this.byChannel.get(rec.channelId);
    set?.delete(rec);
    if (set && set.size === 0) this.byChannel.delete(rec.channelId);
    if (![...this.subs.values()].some((r) => r.botToken === rec.botToken)) this.bots.delete(rec.botToken);
  }

  /** @param {string} token @returns {BotEntry} */
  botFor(token) {
    let entry = this.bots.get(token);
    if (!entry) {
      entry = { token, web: this.deps.createWeb(token), identity: null, pending: null, error: null };
      this.bots.set(token, entry);
    }
    return entry;
  }

  /**
   * `auth.test` once per bot token (shared by its connections). A permanent
   * failure (invalid token) is remembered; a transient one is retried.
   * @param {BotEntry} bot
   */
  identify(bot) {
    if (bot.identity) return Promise.resolve(bot.identity);
    if (bot.error && isPermanentSlackError(bot.error)) return Promise.reject(bot.error);
    if (!bot.pending) {
      bot.pending = withTimeout(Promise.resolve(bot.web.auth.test()), CALL_TIMEOUT_MS, 'auth.test')
        .then((r) => {
          bot.identity = {
            userId: str(r?.user_id),
            ...(r?.bot_id ? { botId: String(r.bot_id) } : {}),
            ...(r?.team_id ? { teamId: String(r.team_id) } : {}),
            ...(r?.team ? { team: String(r.team) } : {}),
            ...(r?.user ? { user: String(r.user) } : {}),
          };
          bot.error = null;
          return bot.identity;
        })
        .catch((err) => {
          bot.error = err;
          throw err;
        })
        .finally(() => {
          bot.pending = null;
        });
    }
    return bot.pending;
  }

  /**
   * Check the bot token and the channel of one connection. Never throws: the
   * outcome is the record's `state` / `error`.
   * @param {SubRecord} rec
   */
  async verify(rec) {
    if (rec.verifyTimer) clearTimeout(rec.verifyTimer);
    rec.verifyTimer = null;
    if (rec.detached || !rec.bot) return;
    const bot = rec.bot;
    try {
      await this.identify(bot);
      const info = await withTimeout(
        Promise.resolve(bot.web.conversations.info({ channel: rec.channelId })),
        CALL_TIMEOUT_MS,
        'conversations.info',
      );
      const ch = info?.channel ?? {};
      if (ch.is_archived) throw Object.assign(new Error('is_archived'), { data: { error: 'is_archived' } });
      if (ch.is_member === false) throw Object.assign(new Error('not_in_channel'), { data: { error: 'not_in_channel' } });
      if (rec.detached) return;
      rec.channelName = typeof ch.name === 'string' ? ch.name : undefined;
      rec.state = 'ready';
      rec.error = null;
      this.log.info({ event: 'slack.connection_ready', orchId: rec.orchId, connectorId: rec.connectorId, channelId: rec.channelId });
    } catch (err) {
      if (rec.detached) return;
      this.markError(rec, err);
    }
  }

  /**
   * A connection is broken (bad token, missing scope, bot not in the channel…):
   * status `error` with a clear reason, re-checked later unless only a new
   * token can fix it.
   * @param {SubRecord} rec @param {unknown} err
   */
  markError(rec, err) {
    rec.state = 'error';
    rec.error = describeSlackError(err, { which: 'bot token', channelId: rec.channelId });
    const code = slackErrorCode(err);
    this.log.warn({
      event: 'slack.connection_error',
      orchId: rec.orchId,
      connectorId: rec.connectorId,
      channelId: rec.channelId,
      code,
      error: rec.error,
    });
    if (code && TOKEN_ERRORS.has(code)) return;
    const delay = this.deps.reverifyMs ?? (isPermanentSlackError(err) || code === 'not_in_channel' || code === 'channel_not_found' ? 300_000 : 30_000);
    if (delay <= 0 || rec.detached) return;
    if (rec.verifyTimer) clearTimeout(rec.verifyTimer);
    rec.verifyTimer = setTimeout(() => {
      rec.verifyTimer = null;
      void this.verify(rec);
    }, delay);
    if (typeof rec.verifyTimer === 'object' && rec.verifyTimer && 'unref' in rec.verifyTimer) rec.verifyTimer.unref();
  }

  /** Live status of one connection. @param {SubRecord} rec @returns {'connecting' | 'ready' | 'error'} */
  statusOf(rec) {
    if (rec.state === 'error' || this.state === 'error') return 'error';
    if (this.state !== 'ready' || rec.state !== 'ready') return 'connecting';
    return 'ready';
  }

  /** Why a connection is in `error`, or null. @param {SubRecord} rec */
  failureOf(rec) {
    if (rec.state === 'error') return rec.error;
    if (this.state === 'error') return this.error;
    return null;
  }

  // -------------------------------------------------------------------------
  // Socket lifecycle
  // -------------------------------------------------------------------------

  /** @param {'idle' | 'connecting' | 'ready' | 'error'} s */
  setState(s) {
    if (this.state !== s) this.lastTransition = this.now();
    this.state = s;
  }

  /** Start the socket if it is not running. Resolves after the attempt (never rejects). */
  ensureStarted() {
    if (this.stopped || this.state === 'ready' || this.permanentError) return Promise.resolve();
    if (!this.startPromise) {
      this.startPromise = this.startOnce().finally(() => {
        this.startPromise = null;
      });
    }
    return this.startPromise;
  }

  async startOnce() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    try {
      if (!this.socket) {
        this.socket = this.deps.createSocket(this.appToken);
        this.wire(this.socket);
      }
      this.setState('connecting');
      await this.socket.start();
      if (this.stopped) return;
      this.onConnected();
    } catch (err) {
      if (this.stopped) return;
      this.permanentError = isPermanentSlackError(err);
      this.error = describeSlackError(err, { which: 'app token' });
      if (!this.permanentError) this.error += ' — retrying';
      this.setState('error');
      this.log.warn({ event: 'slack.socket_start_failed', code: slackErrorCode(err), error: this.error });
      if (!this.permanentError) this.scheduleRetry();
    }
  }

  scheduleRetry() {
    if (this.stopped || this.retryTimer) return;
    this.retryDelay = Math.min(this.retryDelay ? this.retryDelay * 2 : 5000, 300_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.stopped || this.state === 'ready') return;
      void this.ensureStarted();
    }, this.retryDelay);
    if (typeof this.retryTimer === 'object' && this.retryTimer && 'unref' in this.retryTimer) this.retryTimer.unref();
  }

  /**
   * Watchdog: the SDK reconnects by itself, but a reconnection that fails on
   * a network error is abandoned (an unhandled rejection inside the SDK).
   * Not connected for 90 s and nothing in flight → start again.
   */
  tick() {
    if (this.stopped || this.permanentError || this.startPromise || this.retryTimer) return;
    if (this.state === 'ready' || this.state === 'idle') return;
    if (this.now() - this.lastTransition < 90_000) return;
    this.log.info({ event: 'slack.socket_watchdog_restart' });
    void this.ensureStarted();
  }

  /** @param {SocketLike} socket */
  wire(socket) {
    socket.on('connected', () => {
      if (!this.stopped) this.onConnected();
    });
    socket.on('reconnecting', () => {
      if (this.stopped) return;
      if (this.state === 'ready') this.lostConnection = true;
      this.setState('connecting');
    });
    socket.on('disconnected', () => {
      if (this.stopped || this.permanentError) return;
      if (this.state === 'ready') this.lostConnection = true;
      if (this.state !== 'error') this.setState('connecting');
    });
    socket.on('message', (/** @type {any} */ a) => this.onEvent(a, 'message'));
    socket.on('app_mention', (/** @type {any} */ a) => this.onEvent(a, 'app_mention'));
    socket.on('reaction_added', (/** @type {any} */ a) => this.onEvent(a, 'reaction_added'));
    socket.on('interactive', (/** @type {any} */ a) => this.onInteractive(a));
  }

  onConnected() {
    const catchUp = this.lostConnection;
    this.lostConnection = false;
    if (this.state !== 'ready') this.log.info({ event: 'slack.socket_connected', reconnect: this.everConnected });
    this.everConnected = true;
    this.error = null;
    this.permanentError = false;
    this.retryDelay = 0;
    this.setState('ready');
    if (catchUp) void this.catchUp();
  }

  async stop() {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    for (const rec of this.subs.values()) {
      if (rec.verifyTimer) clearTimeout(rec.verifyTimer);
      rec.verifyTimer = null;
    }
    const s = this.socket;
    this.socket = null;
    this.state = 'idle';
    if (!s) return;
    try {
      await withTimeout(Promise.resolve(s.disconnect()), 5000, 'socket disconnect');
    } catch (err) {
      this.log.warn({ event: 'slack.socket_disconnect_failed', error: errMessage(err) });
    }
  }

  // -------------------------------------------------------------------------
  // Catch-up after a reconnection
  // -------------------------------------------------------------------------

  async catchUp() {
    const limit = Math.max(1, Math.min(200, Math.floor(this.deps.catchUpLimit?.() ?? 50)));
    for (const rec of [...this.subs.values()]) {
      if (rec.detached || rec.state !== 'ready' || !rec.bot || !rec.lastSeenTs) continue;
      try {
        const r = await withTimeout(
          Promise.resolve(
            rec.bot.web.conversations.history({ channel: rec.channelId, oldest: rec.lastSeenTs, inclusive: false, limit }),
          ),
          CALL_TIMEOUT_MS,
          'conversations.history',
        );
        const msgs = (Array.isArray(r?.messages) ? r.messages : [])
          .filter((/** @type {any} */ m) => m && isTs(m.ts))
          .sort((/** @type {any} */ a, /** @type {any} */ b) => compareTs(a.ts, b.ts));
        if (msgs.length > 0) {
          this.log.info({
            event: 'slack.catch_up',
            orchId: rec.orchId,
            connectorId: rec.connectorId,
            channelId: rec.channelId,
            count: msgs.length,
          });
        }
        for (const m of msgs) await this.handleMessage({ ...m, channel: rec.channelId });
      } catch (err) {
        this.log.warn({
          event: 'slack.catch_up_failed',
          orchId: rec.orchId,
          connectorId: rec.connectorId,
          error: describeSlackError(err, { which: 'bot token', channelId: rec.channelId }),
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Inbound
  // -------------------------------------------------------------------------

  /** @param {any} args @param {'message' | 'app_mention' | 'reaction_added'} type */
  async onEvent(args, type) {
    try {
      await args?.ack?.();
    } catch {
      /* the envelope will be retried by Slack; dedupe catches it */
    }
    if (this.stopped) return;
    try {
      const eventId = str(args?.body?.event_id);
      if (eventId && !this.seen.add(`evt:${eventId}`)) return;
      const ev = args?.event ?? {};
      if (type === 'reaction_added') await this.handleReaction(ev);
      else await this.handleMessage(ev);
    } catch (err) {
      this.log.warn({ event: 'slack.event_failed', type, error: errMessage(err) });
    }
  }

  /** @param {string} userId */
  isOwnBot(userId) {
    for (const b of this.bots.values()) if (b.identity?.userId === userId) return true;
    return false;
  }

  /** @param {SubRecord} rec @param {string} userId */
  allowed(rec, userId) {
    if (typeof rec.sub.isAuthorAllowed !== 'function') return true;
    try {
      return rec.sub.isAuthorAllowed(userId) === true;
    } catch {
      return false;
    }
  }

  /** Cached display name (sync), or undefined. @param {string} id */
  cachedName(id) {
    return this.users.get(id)?.name;
  }

  /** Display name of a user (`users.info`, cached 1 h). Falls back to the id. @param {WebLike} web @param {string} id */
  async userName(web, id) {
    const hit = this.users.get(id);
    if (hit && this.now() - hit.at < USER_TTL_MS) return hit.name;
    try {
      const r = await withTimeout(Promise.resolve(web.users.info({ user: id })), 10_000, 'users.info');
      const u = r?.user ?? {};
      const name = str(u.profile?.display_name) || str(u.real_name) || str(u.profile?.real_name) || str(u.name) || id;
      this.users.set(id, { name, at: this.now() });
      return name;
    } catch {
      // No scope / transient: remember the id for a few minutes, never block delivery.
      this.users.set(id, { name: id, at: this.now() - USER_TTL_MS + 300_000 });
      return id;
    }
  }

  /** @param {any} ev */
  async handleMessage(ev) {
    const channel = str(ev?.channel);
    const recs = this.byChannel.get(channel);
    if (!recs || recs.size === 0) return;
    const ts = str(ev.ts);
    if (!isTs(ts)) return;
    const threadTs = isTs(ev.thread_ts) && ev.thread_ts !== ts ? String(ev.thread_ts) : undefined;
    for (const rec of recs) {
      rec.roots.set(ts, threadTs ?? ts);
      if (!rec.lastSeenTs || compareTs(ts, rec.lastSeenTs) > 0) rec.lastSeenTs = ts;
    }
    // Our bot was just invited: re-check the connections of this channel.
    if ((ev.subtype === 'channel_join' || ev.subtype === 'group_join') && this.isOwnBot(str(ev.user))) {
      for (const rec of recs) if (rec.state === 'error') void this.verify(rec);
      return;
    }
    if (!this.seen.add(`msg:${channel}:${ts}`)) return; // `message` + `app_mention`, retries, catch-up
    if (ev.hidden || !HUMAN_SUBTYPES.has(ev.subtype)) return;
    // Loop guard (§6.5): our own bot, other bots, apps, webhooks.
    if (ev.bot_id || ev.app_id || ev.bot_profile) return;
    const user = str(ev.user);
    if (!USER_ID_RE.test(user) || this.isOwnBot(user)) return;

    // Early reject (before users.info and the rest): the host re-checks anyway.
    const candidates = [...recs].filter((r) => !r.detached && r.bot && this.allowed(r, user));
    if (candidates.length === 0) {
      this.log.info({ event: 'slack.author_not_allowed', channelId: channel, authorId: user });
      return;
    }
    const web = /** @type {BotEntry} */ (/** @type {SubRecord} */ (candidates[0]).bot).web;
    const authorName = await this.userName(web, user);
    const mentions = mentionedUserIds(ev.text).slice(0, 10);
    await Promise.all(mentions.map((id) => this.userName(web, id)));
    const text = renderInboundText(ev.text, (id) => this.cachedName(id));
    const files = describeFiles(ev.files);
    const content = [text.trim(), files.lines.length > 0 ? `Attachments:\n${files.lines.join('\n')}` : '']
      .filter(Boolean)
      .join('\n\n');
    if (!content) return;

    /** @type {SubRecord | null} */
    let acked = null;
    for (const rec of candidates) {
      if (rec.detached) continue;
      // A reply in the thread of an approval card may DECIDE it.
      if (threadTs) {
        const d = this.decide(rec, { via: 'reply', messageId: threadTs, text, authorId: user, authorName });
        if (d.consumed) {
          await this.afterDecision(rec, { cardTs: threadTs, user, authorName, result: d, via: 'reply' });
          continue; // a consumed decision never reaches the lead
        }
      }
      let delivered = false;
      try {
        const res = rec.sub.pushToLeadInbox(content, {
          from: `slack:${authorName}`,
          messageId: ts,
          ...(threadTs ? { threadId: threadTs } : {}),
          authorId: user,
          authorName,
          ...(files.attachments.length > 0 ? { attachments: files.attachments } : {}),
        });
        delivered = res?.delivered === true;
      } catch (err) {
        this.log.warn({ event: 'slack.push_failed', orchId: rec.orchId, connectorId: rec.connectorId, error: errMessage(err) });
      }
      if (delivered) {
        acked ??= rec;
        this.log.info({
          event: 'slack.message_received',
          orchId: rec.orchId,
          connectorId: rec.connectorId,
          channelId: channel,
          threadId: threadTs,
          authorId: user,
          length: content.length,
        });
      }
    }
    if (acked && (this.deps.ackReaction?.() ?? true)) {
      const rec = acked;
      void Promise.resolve()
        .then(() => /** @type {BotEntry} */ (rec.bot).web.reactions.add({ channel, timestamp: ts, name: HOURGLASS }))
        .catch((/** @type {unknown} */ err) => {
          if (slackErrorCode(err) !== 'already_reacted') {
            this.log.warn({ event: 'slack.ack_reaction_failed', channelId: channel, code: slackErrorCode(err) });
          }
        });
    }
  }

  /** ✅ ♾️ ❌ on an approval card. @param {any} ev */
  async handleReaction(ev) {
    const item = ev?.item ?? {};
    if (item.type !== 'message') return;
    const channel = str(item.channel);
    const recs = this.byChannel.get(channel);
    if (!recs || recs.size === 0) return;
    const user = str(ev.user);
    if (!USER_ID_RE.test(user) || this.isOwnBot(user)) return;
    const emoji = decisionEmojiForReaction(ev.reaction);
    const cardTs = str(item.ts);
    if (!emoji || !isTs(cardTs)) return;
    if (!this.seen.add(`react:${channel}:${cardTs}:${user}:${ev.reaction}`)) return;
    const first = [...recs].find((r) => r.bot);
    if (!first?.bot) return;
    const authorName = await this.userName(first.bot.web, user);
    for (const rec of recs) {
      if (rec.detached) continue;
      const d = this.decide(rec, { via: 'reaction', messageId: cardTs, emoji, authorId: user, authorName });
      if (d.consumed) {
        await this.afterDecision(rec, { cardTs, user, authorName, result: d, via: 'reaction' });
        return;
      }
    }
  }

  /** Button click on an approval card (Block Kit, Socket Mode `interactive`). @param {any} args */
  async onInteractive(args) {
    try {
      await args?.ack?.(); // < 3 s, before anything else
    } catch {
      /* retried by Slack; dedupe below */
    }
    if (this.stopped) return;
    try {
      const body = args?.body ?? {};
      if (body.type !== 'block_actions') return;
      const action = (Array.isArray(body.actions) ? body.actions : []).find(
        (/** @type {any} */ a) => typeof a?.action_id === 'string' && a.action_id.startsWith(ACTION_PREFIX),
      );
      if (!action) return;
      const actionId = action.action_id.slice(ACTION_PREFIX.length);
      const approvalId = str(action.value);
      const channel = str(body.channel?.id) || str(body.container?.channel_id);
      const cardTs = str(body.message?.ts) || str(body.container?.message_ts);
      const user = str(body.user?.id);
      if (!approvalId || !isTs(cardTs) || !USER_ID_RE.test(user)) return;
      if (!this.seen.add(`click:${channel}:${cardTs}:${user}:${str(action.action_ts)}`)) return;
      const recs = this.byChannel.get(channel);
      if (!recs || recs.size === 0) return;
      const first = [...recs].find((r) => r.bot);
      if (!first?.bot) return;
      const authorName = (await this.userName(first.bot.web, user)) || str(body.user?.username) || user;
      for (const rec of recs) {
        if (rec.detached) continue;
        const d = this.decide(rec, { via: 'button', approvalId, messageId: cardTs, actionId, authorId: user, authorName });
        if (d.consumed) {
          await this.afterDecision(rec, { cardTs, user, authorName, result: d, via: 'button' });
          return;
        }
      }
      // No connection recognised the card (decided and forgotten, or a card of a
      // team that is gone): tell the clicker, quietly.
      await this.ephemeral(first, user, "Cette approbation n'est plus en attente sur ce canal.");
    } catch (err) {
      this.log.warn({ event: 'slack.interactive_failed', error: errMessage(err) });
    }
  }

  /**
   * The host's resolver (allow-list, correlation to THIS connection, first
   * decision wins). Never throws.
   * @param {SubRecord} rec @param {ApprovalDecisionInput} input @returns {ApprovalDecisionResult}
   */
  decide(rec, input) {
    if (typeof rec.sub.tryResolveApproval !== 'function') return { consumed: false };
    try {
      return rec.sub.tryResolveApproval(input) ?? { consumed: false };
    } catch (err) {
      this.log.warn({ event: 'slack.resolve_failed', orchId: rec.orchId, connectorId: rec.connectorId, error: errMessage(err) });
      return { consumed: false };
    }
  }

  /**
   * After a consumed decision: refused → tell the clicker (ephemeral); decided
   * → replace the card's buttons by « Approuvé/Refusé par X »; already decided
   * → tell the clicker.
   * @param {SubRecord} rec
   * @param {{ cardTs: string, user: string, authorName: string, result: ApprovalDecisionResult, via: 'reply' | 'reaction' | 'button' }} o
   */
  async afterDecision(rec, o) {
    const web = rec.bot?.web;
    if (!web) return;
    if (o.result.refused) {
      this.log.info({ event: 'slack.approval_refused', orchId: rec.orchId, connectorId: rec.connectorId, authorId: o.user, via: o.via });
      await this.ephemeral(
        rec,
        o.user,
        "⛔ Décision refusée : tu n'es pas dans la liste blanche de cette connexion, ou elle ne prend pas de décision. Décide depuis le web.",
        o.via === 'reply' ? o.cardTs : undefined,
      );
      return;
    }
    const line = decisionOutcomeLine(o.result.confirmation, o.authorName);
    if (!line) {
      if (o.result.confirmation) await this.ephemeral(rec, o.user, o.result.confirmation, o.via === 'reply' ? o.cardTs : undefined);
      return;
    }
    this.log.info({ event: 'slack.approval_decided', orchId: rec.orchId, connectorId: rec.connectorId, via: o.via });
    try {
      const card = rec.cards.get(o.cardTs);
      await web.chat.update({ channel: rec.channelId, ts: o.cardTs, ...settledCard(card?.head, line) });
      rec.cards.delete(o.cardTs);
    } catch (err) {
      this.log.warn({ event: 'slack.card_update_failed', connectorId: rec.connectorId, code: slackErrorCode(err) });
    }
    if (o.via === 'reply' && o.result.confirmation) {
      try {
        await web.chat.postMessage({ channel: rec.channelId, thread_ts: o.cardTs, text: plainToMrkdwn(o.result.confirmation) });
      } catch (err) {
        this.log.warn({ event: 'slack.confirmation_failed', connectorId: rec.connectorId, code: slackErrorCode(err) });
      }
    }
  }

  /** @param {SubRecord} rec @param {string} user @param {string} text @param {string} [threadTs] */
  async ephemeral(rec, user, text, threadTs) {
    try {
      await rec.bot?.web.chat.postEphemeral({
        channel: rec.channelId,
        user,
        text: plainToMrkdwn(text),
        ...(threadTs ? { thread_ts: threadTs } : {}),
      });
    } catch (err) {
      this.log.debug?.({ event: 'slack.ephemeral_failed', code: slackErrorCode(err) });
    }
  }
}
