/**
 * ChatPull — ONE Pub/Sub streaming pull per subscription, shared by every
 * connection (team × space) that uses that subscription.
 *
 * Why one: Pub/Sub hands each message to ONE of the subscribers of a
 * subscription. Two subscribers on the same subscription (two teams, two
 * spaces of the same Chat app) would each see about half of the messages. So
 * the pool keys pulls by subscription and this class routes every event
 * itself: by space, then to every connection bound to that space (fan-out —
 * two teams on one space both get it).
 *
 * Responsibilities:
 *  - lifecycle of the pull: permission check (`testIamPermissions`), open,
 *    status, restart with backoff when the stream ends, clear errors; switch
 *    to another configured service account when the current one is rejected
 *    or no longer configured;
 *  - per connection: the service account works (access token) and the app is
 *    a member of the space (`spaces.get`), re-checked later when it fails for
 *    a reason the operator can fix (and at once when the app is added back);
 *  - inbound: every message is acked FIRST (Pub/Sub would redeliver it), then
 *    deduplicated (delivery is at-least-once), aged out when older than the
 *    backlog limit, parsed; app/bot authors ignored, early allow-list reject,
 *    attachments described;
 *  - approvals: buttons (`CARD_CLICKED`) and replies in the card's thread →
 *    `sub.tryResolveApproval` (the connection that posted the card first),
 *    then the card is patched.
 *
 * Nothing here may throw into the SDK's event emitter or the host. A message
 * received while the pull is stopping is NACKED, so Pub/Sub redelivers it.
 */

import {
  BoundedMap,
  BoundedSet,
  GRPC,
  OnceLog,
  describeGoogleError,
  errMessage,
  googleError,
  isAuthError,
  isMessageOf,
  isProjectSetupError,
  later,
  withTimeout,
} from './util.js';
import { APPROVAL_FUNCTION, decisionOutcomeLine, describeAttachments, plainToChat, settledCard } from './format.js';
import { decodePubSubData, parseChatEvent } from './events.js';

/**
 * @typedef {import('@swarm-os/plugin-sdk').PluginOrchSubscription} PluginOrchSubscription
 * @typedef {import('@swarm-os/plugin-sdk').ApprovalDecisionInput} ApprovalDecisionInput
 * @typedef {import('@swarm-os/plugin-sdk').ApprovalDecisionResult} ApprovalDecisionResult
 * @typedef {import('@swarm-os/plugin-sdk').Logger} Logger
 * @typedef {import('./events.js').ChatEvent} ChatEvent
 *
 * Service account credentials (from the JSON key).
 * @typedef {{ client_email: string, private_key: string, project_id?: string, private_key_id?: string }} Credentials
 *
 * The Chat REST client the plugin uses (lib/chat.js; tests mock it).
 * @typedef {{
 *   token(): Promise<unknown>,
 *   getSpace(space: string): Promise<any>,
 *   getMessage(name: string): Promise<any>,
 *   createMessage(space: string, body: Record<string, unknown>, o?: { requestId?: string, replyOption?: string, threadKey?: string }): Promise<any>,
 *   patchMessage(name: string, body: Record<string, unknown>, updateMask: string): Promise<any>,
 * }} ChatLike
 *
 * A received Pub/Sub message (subset of @google-cloud/pubsub `Message`).
 * @typedef {{ id: string, data: unknown, publishTime?: { getTime(): number } | Date, attributes?: Record<string, string>, ack(): void, nack(): void }} PubSubMessageLike
 *
 * An open streaming pull (subset of @google-cloud/pubsub `Subscription`).
 * Pulling starts when a `message` listener is attached.
 * @typedef {{ on(event: string, cb: (...a: any[]) => unknown): unknown, close(): Promise<void> }} SubscriptionLike
 *
 * @typedef {{
 *   log: Logger,
 *   createChat(credentials: Credentials): ChatLike,
 *   openSubscription(name: string, credentials: Credentials): SubscriptionLike,
 *   checkSubscription(name: string, credentials: Credentials): Promise<{ canConsume: boolean }>,
 *   maxBacklogMinutes?: () => number,
 *   unknownUserNotice?: () => boolean,
 *   now?: () => number,
 *   reverifyMs?: number,
 *   restartBaseMs?: number,
 * }} GChatDeps
 *
 * One service account as the pull sees it (shared by its connections).
 * @typedef {{
 *   key: string,
 *   account: string,
 *   credentials: Credentials,
 *   chat: ChatLike,
 *   ok: boolean,
 *   pending: Promise<unknown> | null,
 *   error: unknown,
 * }} BotEntry
 *
 * One connection (team × space).
 * @typedef {{
 *   key: string,
 *   orchId: string,
 *   connectorId: string,
 *   subscription: string,
 *   space: string,
 *   credentials: Credentials,
 *   credKey: string,
 *   sub: PluginOrchSubscription,
 *   state: 'connecting' | 'ready' | 'error',
 *   error: string | null,
 *   authFailed?: boolean,
 *   detached: boolean,
 *   isDm: boolean,
 *   spaceDisplay?: string,
 *   threads: BoundedMap<string>,
 *   cards: BoundedMap<{ head: string, approvalId: string, threadName: string }>,
 *   cardThreads: BoundedMap<string>,
 *   bot: BotEntry | null,
 *   verifyTimer: ReturnType<typeof setTimeout> | null,
 * }} SubRecord
 */

const CALL_TIMEOUT_MS = 20_000;
const CHECK_TIMEOUT_MS = 30_000;
const NOTICE_EVERY_MS = 6 * 60 * 60 * 1000;
const DECISIONS = new Set(['approve', 'approve_always', 'deny']);
/**
 * An event for a space no connection is attached to YET is held this long:
 * the host subscribes each team on its own (server start, hot re-wire), so
 * the pull may already run for one space while another space's team is still
 * being wired. Its connection replays it on attach.
 */
const UNROUTED_GRACE_MS = 120_000;
const UNROUTED_MAX = 500;
/** Consecutive transient stream failures before the status turns to `error`. */
const TRANSIENT_TOLERANCE = 3;

/** Connections of a space, the one that posted card `card` first. @param {SubRecord[]} recs @param {string} card */
function cardOwnerFirst(recs, card) {
  return [...recs.filter((r) => r.cards.has(card)), ...recs.filter((r) => !r.cards.has(card))];
}

/** @param {PubSubMessageLike} m */
function publishedAt(m) {
  const t = m.publishTime;
  if (!t) return null;
  const ms = typeof t.getTime === 'function' ? t.getTime() : NaN;
  return Number.isFinite(ms) ? ms : null;
}

export class ChatPull {
  /**
   * @param {string} subscription `projects/<p>/subscriptions/<s>`
   * @param {GChatDeps} deps
   */
  constructor(subscription, deps) {
    this.subscription = subscription;
    this.deps = deps;
    this.log = deps.log;
    this.now = deps.now ?? (() => Date.now());
    /** @type {'idle' | 'connecting' | 'ready' | 'error'} */
    this.state = 'idle';
    /** @type {string | null} */
    this.error = null;
    /** Only a new key fixes it: no automatic retry. */
    this.authError = false;
    /** @type {SubscriptionLike | null} */
    this.stream = null;
    /** Credentials key the stream runs with. @type {string | null} */
    this.credKey = null;
    /** @type {Set<string>} credential keys Google rejected for good */
    this.rejected = new Set();
    this.stopped = false;
    /** @type {Promise<void> | null} */
    this.startPromise = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.retryTimer = null;
    this.retryDelay = 0;
    /** @type {Map<string, SubRecord>} */
    this.subs = new Map();
    /** @type {Map<string, Set<SubRecord>>} */
    this.bySpace = new Map();
    /** @type {Map<string, BotEntry>} */
    this.bots = new Map();
    /** Dedupe: Pub/Sub ids, message names, clicks. */
    this.seen = new BoundedSet(5000);
    /** Last « you are not allowed » notice per space:user. @type {BoundedMap<number>} */
    this.notices = new BoundedMap(1000);
    this.once = new OnceLog();
    this.staleDropped = 0;
    /** Keys that were denied the subscription in this round (tried before waiting). @type {Set<string>} */
    this.denied = new Set();
    /** Transient failures in a row, and when the last stream opened. */
    this.transientFailures = 0;
    this.openedAt = 0;
    /** Events of spaces with no connection yet. @type {Array<{ ev: ChatEvent, at: number }>} */
    this.unrouted = [];
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.unroutedTimer = null;
  }

  // -------------------------------------------------------------------------
  // Connections
  // -------------------------------------------------------------------------

  /** @param {SubRecord} rec */
  addSub(rec) {
    this.subs.set(rec.key, rec);
    let set = this.bySpace.get(rec.space);
    if (!set) {
      set = new Set();
      this.bySpace.set(rec.space, set);
    }
    set.add(rec);
    rec.bot = this.botFor(rec.credKey, rec.credentials);
    // A re-subscribed key gets a new chance (fixed clock, re-enabled account…);
    // this only happens on a host (re)subscribe, never in a loop.
    if (this.rejected.delete(rec.credKey) && rec.bot.error && isAuthError(rec.bot.error)) rec.bot.error = null;
    this.denied.delete(rec.credKey);
    if (this.authError) void this.restart('new credentials');
    this.replayUnrouted(rec.space);
  }

  /**
   * Hold an event of a space nobody listens to yet (see UNROUTED_GRACE_MS).
   * @param {ChatEvent} ev
   */
  holdUnrouted(ev) {
    this.unrouted.push({ ev, at: this.now() });
    if (this.unrouted.length > UNROUTED_MAX) this.unrouted.shift();
    if (!this.unroutedTimer) {
      this.unroutedTimer = later(() => {
        this.unroutedTimer = null;
        void this.expireUnrouted();
      }, UNROUTED_GRACE_MS);
    }
  }

  /** Drop the held events that waited long enough (welcome the spaces the app was added to). */
  async expireUnrouted() {
    if (this.stopped) return;
    const limit = this.now() - UNROUTED_GRACE_MS;
    const expired = this.unrouted.filter((u) => u.at <= limit);
    this.unrouted = this.unrouted.filter((u) => u.at > limit);
    if (this.unrouted.length > 0 && !this.unroutedTimer) {
      this.unroutedTimer = later(() => {
        this.unroutedTimer = null;
        void this.expireUnrouted();
      }, UNROUTED_GRACE_MS);
    }
    for (const { ev } of expired) {
      if (this.recsFor(ev.space).length > 0) continue;
      if (ev.kind === 'added') await this.welcome(ev);
      else this.log.debug?.({ event: 'google_chat.event_unrouted', space: ev.space, kind: ev.kind });
    }
  }

  /** A connection of `space` attached: deliver what was held for it. @param {string} space */
  replayUnrouted(space) {
    const mine = this.unrouted.filter((u) => u.ev.space === space);
    if (mine.length === 0) return;
    this.unrouted = this.unrouted.filter((u) => u.ev.space !== space);
    this.log.info({ event: 'google_chat.unrouted_replayed', space, count: mine.length });
    void (async () => {
      for (const { ev } of mine) {
        try {
          await this.handleEvent(ev);
        } catch (err) {
          this.log.warn({ event: 'google_chat.event_failed', error: errMessage(err) });
        }
      }
    })();
  }

  /** @param {string} key */
  removeSub(key) {
    const rec = this.subs.get(key);
    if (!rec) return;
    this.subs.delete(key);
    rec.detached = true;
    if (rec.verifyTimer) clearTimeout(rec.verifyTimer);
    rec.verifyTimer = null;
    const set = this.bySpace.get(rec.space);
    set?.delete(rec);
    if (set && set.size === 0) this.bySpace.delete(rec.space);
    if (![...this.subs.values()].some((r) => r.credKey === rec.credKey)) this.bots.delete(rec.credKey);
    // The stream's key is no longer configured anywhere: move to one that is.
    if (this.subs.size > 0 && this.credKey && ![...this.subs.values()].some((r) => r.credKey === this.credKey)) {
      void this.restart('credentials removed');
    }
  }

  /** @param {string} key @param {Credentials} credentials @returns {BotEntry} */
  botFor(key, credentials) {
    let entry = this.bots.get(key);
    if (!entry) {
      entry = {
        key,
        account: credentials.client_email,
        credentials,
        chat: this.deps.createChat(credentials),
        ok: false,
        pending: null,
        error: null,
      };
      this.bots.set(key, entry);
    }
    return entry;
  }

  /**
   * An access token once per key (shared by its connections). A rejected key
   * is remembered; a transient failure is retried.
   * @param {BotEntry} bot
   */
  identify(bot) {
    if (bot.ok) return Promise.resolve();
    if (bot.error && isAuthError(bot.error)) return Promise.reject(bot.error);
    if (!bot.pending) {
      bot.pending = withTimeout(Promise.resolve(bot.chat.token()), CALL_TIMEOUT_MS, 'access token')
        .then(() => {
          bot.ok = true;
          bot.error = null;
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
   * The key works and the app is a member of the space. Never throws: the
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
      const sp = await withTimeout(Promise.resolve(bot.chat.getSpace(rec.space)), CALL_TIMEOUT_MS, 'spaces.get');
      if (rec.detached) return;
      const type = typeof sp?.spaceType === 'string' ? sp.spaceType : typeof sp?.type === 'string' ? sp.type : '';
      rec.isDm = type === 'DIRECT_MESSAGE' || type === 'DM' || sp?.singleUserBotDm === true;
      rec.spaceDisplay = typeof sp?.displayName === 'string' && sp.displayName ? sp.displayName : undefined;
      rec.state = 'ready';
      rec.error = null;
      rec.authFailed = false;
      this.log.info({ event: 'google_chat.connection_ready', orchId: rec.orchId, connectorId: rec.connectorId, space: rec.space });
    } catch (err) {
      if (rec.detached) return;
      this.markError(rec, err);
    }
  }

  /**
   * A connection is broken (bad key, project not set up, app not in the
   * space…): status `error` with a clear reason, re-checked later unless only
   * a new key can fix it.
   * @param {SubRecord} rec @param {unknown} err
   */
  markError(rec, err) {
    rec.state = 'error';
    rec.error = describeGoogleError(err, { space: rec.space, account: rec.bot?.account });
    rec.authFailed = isAuthError(err);
    this.log.warn({
      event: 'google_chat.connection_error',
      orchId: rec.orchId,
      connectorId: rec.connectorId,
      space: rec.space,
      error: rec.error,
    });
    if (isAuthError(err)) return;
    const g = googleError(err);
    const fixable = g.http === 404 || g.http === 403 || isProjectSetupError(err);
    this.scheduleVerify(rec, this.deps.reverifyMs ?? (fixable ? 300_000 : 30_000));
  }

  /** @param {SubRecord} rec @param {number} delay */
  scheduleVerify(rec, delay) {
    if (delay <= 0 || rec.detached) return;
    if (rec.verifyTimer) clearTimeout(rec.verifyTimer);
    rec.verifyTimer = later(() => {
      rec.verifyTimer = null;
      void this.verify(rec);
    }, delay);
  }

  /** Live status of one connection. @param {SubRecord} rec @returns {'connecting' | 'ready' | 'error'} */
  statusOf(rec) {
    if (rec.state === 'error' || this.state === 'error') return 'error';
    if (this.state !== 'ready' || rec.state !== 'ready') return 'connecting';
    return 'ready';
  }

  /** Why a connection is in `error`, or null (both reasons when both fail). @param {SubRecord} rec */
  failureOf(rec) {
    const reasons = [];
    if (rec.state === 'error' && rec.error) reasons.push(rec.error);
    // The same rejected key, seen by both: say it once.
    const sameKey = this.authError && rec.authFailed && rec.state === 'error';
    if (this.state === 'error' && this.error && !sameKey) reasons.push(this.error);
    return reasons.length > 0 ? reasons.join(' · ') : null;
  }

  // -------------------------------------------------------------------------
  // Pull lifecycle
  // -------------------------------------------------------------------------

  /** @param {'idle' | 'connecting' | 'ready' | 'error'} s */
  setState(s) {
    this.state = s;
  }

  /** The credentials to pull with: the current ones while configured, else the first not rejected. */
  pickCredentials() {
    const recs = [...this.subs.values()].filter((r) => !this.rejected.has(r.credKey));
    const fresh = recs.filter((r) => !this.denied.has(r.credKey));
    const pool = fresh.length > 0 ? fresh : recs;
    return pool.find((r) => r.credKey === this.credKey) ?? pool[0] ?? null;
  }

  /** Open the pull if it is not running. Resolves after the attempt (never rejects). */
  ensureStarted() {
    if (this.stopped || this.stream || this.authError) return Promise.resolve();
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
    const owner = this.pickCredentials();
    if (!owner) return;
    this.setState('connecting');
    const account = owner.credentials.client_email;
    try {
      const check = await withTimeout(
        Promise.resolve(this.deps.checkSubscription(this.subscription, owner.credentials)),
        CHECK_TIMEOUT_MS,
        'testIamPermissions',
      );
      if (this.stopped) return;
      if (!check?.canConsume) {
        throw Object.assign(new Error('missing pubsub.subscriptions.consume'), {
          code: GRPC.PERMISSION_DENIED,
          gchatReason:
            `Pub/Sub: the service account (${account}) may not pull from ${this.subscription} — ` +
            'check that the subscription exists and grant the account the role Pub/Sub Subscriber on it',
        });
      }
      const stream = this.deps.openSubscription(this.subscription, owner.credentials);
      this.stream = stream;
      this.credKey = owner.credKey;
      this.wire(stream);
      this.retryDelay = 0;
      this.error = null;
      this.authError = false;
      this.denied.clear();
      this.openedAt = this.now();
      this.setState('ready');
      this.log.info({ event: 'google_chat.pull_started', subscription: this.subscription, connections: this.subs.size });
    } catch (err) {
      if (this.stopped) return;
      this.onFailure(err, owner.credKey, account);
    }
  }

  /**
   * A start or the stream failed. A rejected key → another configured key, or
   * a stop until the config changes; anything else → retry with backoff
   * (5 min for what the operator must fix in GCP).
   * @param {unknown} err @param {string | null} credKey @param {string} [account]
   */
  onFailure(err, credKey, account) {
    this.error = describeGoogleError(err, { subscription: this.subscription, account });
    if (isAuthError(err) && credKey) {
      this.rejected.add(credKey);
      if (this.pickCredentials()) {
        this.log.warn({ event: 'google_chat.pull_credentials_rejected_switching', subscription: this.subscription });
        void this.restart('credentials rejected');
        return;
      }
      this.authError = true;
      this.setState('error');
      this.log.warn({ event: 'google_chat.pull_failed', subscription: this.subscription, error: this.error });
      return;
    }
    const g = googleError(err);
    if (g.grpc === GRPC.PERMISSION_DENIED && credKey) {
      // Another configured key may hold the role: try each before waiting.
      this.denied.add(credKey);
      const next = this.pickCredentials();
      if (next && !this.denied.has(next.credKey)) {
        this.log.warn({ event: 'google_chat.pull_permission_denied_switching', subscription: this.subscription });
        this.setState('error');
        void this.restart('permission denied');
        return;
      }
      this.denied.clear();
    }
    const fixable = g.grpc === GRPC.NOT_FOUND || g.grpc === GRPC.PERMISSION_DENIED || g.grpc === GRPC.FAILED_PRECONDITION;
    if (fixable) {
      this.setState('error');
      this.log.warn({ event: 'google_chat.pull_failed', subscription: this.subscription, error: this.error });
      this.scheduleRetry(300_000);
      return;
    }
    // Transient (network, quota…): a blip shows `connecting`; it becomes an
    // `error` only when it keeps failing.
    if (this.openedAt && this.now() - this.openedAt > 60_000) this.transientFailures = 0;
    this.transientFailures += 1;
    this.error += ' — retrying';
    this.setState(this.transientFailures >= TRANSIENT_TOLERANCE ? 'error' : 'connecting');
    this.log.warn({ event: 'google_chat.pull_failed', subscription: this.subscription, error: this.error, attempt: this.transientFailures });
    this.scheduleRetry();
  }

  /** @param {number} [fixed] */
  scheduleRetry(fixed) {
    if (this.stopped || this.retryTimer) return;
    // Never a tight loop, even with a misconfigured base.
    const base = Math.max(1, this.deps.restartBaseMs ?? 5000);
    this.retryDelay = fixed ?? Math.min(this.retryDelay ? this.retryDelay * 2 : base, 300_000);
    this.retryTimer = later(() => {
      this.retryTimer = null;
      if (this.stopped || this.stream) return;
      void this.ensureStarted();
    }, this.retryDelay);
  }

  /**
   * The configured credentials changed: make sure the pull runs with usable
   * ones. A stream that already runs with them (opened meanwhile by a
   * concurrent subscribe) is kept.
   * @param {string} why
   */
  async restart(why) {
    if (this.stopped) return;
    this.authError = false;
    if (this.startPromise) await this.startPromise.catch(() => undefined);
    const want = this.pickCredentials();
    if (this.stream && want && this.credKey === want.credKey) return;
    this.log.info({ event: 'google_chat.pull_restart', subscription: this.subscription, why });
    await this.closeStream();
    await this.ensureStarted();
  }

  async closeStream() {
    const s = this.stream;
    this.stream = null;
    this.credKey = null;
    if (!s) return;
    try {
      await withTimeout(Promise.resolve(s.close()), 5000, 'subscription close');
    } catch (err) {
      this.log.warn({ event: 'google_chat.pull_close_failed', error: errMessage(err) });
    }
  }

  /** @param {SubscriptionLike} stream */
  wire(stream) {
    // Events of a stream we replaced (restart) are ignored.
    const current = () => !this.stopped && this.stream === stream;
    // `message` last: attaching it starts the pull.
    stream.on('error', (/** @type {unknown} */ err) => {
      if (!current()) return;
      // The client retries transient errors itself; an `error` means it gave
      // up (or a non-retryable status): the stream is closing.
      const credKey = this.credKey;
      const account = [...this.subs.values()].find((r) => r.credKey === credKey)?.credentials.client_email;
      this.stream = null;
      this.credKey = null;
      void Promise.resolve(stream.close()).catch(() => undefined);
      this.onFailure(err, credKey, account);
    });
    stream.on('close', () => {
      if (!current()) return;
      // Closed without an error and without us: open it again.
      this.stream = null;
      this.credKey = null;
      this.error = 'Pub/Sub: the stream was closed — reopening';
      this.setState('connecting');
      this.log.warn({ event: 'google_chat.pull_closed', subscription: this.subscription });
      this.scheduleRetry();
    });
    stream.on('message', (/** @type {PubSubMessageLike} */ m) => this.onMessage(m));
  }

  async stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.unroutedTimer) clearTimeout(this.unroutedTimer);
    this.unroutedTimer = null;
    this.unrouted = [];
    for (const rec of this.subs.values()) {
      if (rec.verifyTimer) clearTimeout(rec.verifyTimer);
      rec.verifyTimer = null;
    }
    this.state = 'idle';
    await this.closeStream();
  }

  // -------------------------------------------------------------------------
  // Inbound
  // -------------------------------------------------------------------------

  /** @param {PubSubMessageLike} m */
  async onMessage(m) {
    // Stopping: NACK — Pub/Sub redelivers it to the next pull.
    if (this.stopped) {
      try {
        m?.nack?.();
      } catch {
        /* nothing to do */
      }
      return;
    }
    try {
      m?.ack?.();
    } catch {
      /* redelivered later; the dedupe catches it */
    }
    try {
      if (m?.id && !this.seen.add(`ps:${m.id}`)) return;
      const maxAgeMin = this.deps.maxBacklogMinutes?.() ?? 60;
      const at = publishedAt(m);
      if (maxAgeMin > 0 && at !== null && this.now() - at > maxAgeMin * 60_000) {
        this.staleDropped += 1;
        if (this.once.first(`stale:${Math.floor(this.now() / 60_000)}`)) {
          this.log.info({
            event: 'google_chat.stale_events_dropped',
            subscription: this.subscription,
            total: this.staleDropped,
            maxBacklogMinutes: maxAgeMin,
          });
        }
        return;
      }
      const raw = decodePubSubData(m?.data);
      if (!raw) {
        this.log.debug?.({ event: 'google_chat.event_not_json', subscription: this.subscription });
        return;
      }
      await this.handleEvent(parseChatEvent(raw));
    } catch (err) {
      this.log.warn({ event: 'google_chat.event_failed', error: errMessage(err) });
    }
  }

  /** Live connections bound to `space`. @param {string} space */
  recsFor(space) {
    const set = this.bySpace.get(space);
    return set ? [...set].filter((r) => !r.detached) : [];
  }

  /** @param {ChatEvent} ev */
  async handleEvent(ev) {
    if (ev.kind === 'ignored') return;
    const recs = this.recsFor(ev.space);
    if (recs.length === 0) {
      // Maybe its team is being wired right now: hold it (and welcome a space
      // the app was added to only if nobody claims it).
      if (ev.kind === 'added') this.log.info({ event: 'google_chat.added_to_space', space: ev.space, spaceType: ev.spaceType, bound: false });
      this.holdUnrouted(ev);
      return;
    }
    if (ev.kind === 'added') {
      this.log.info({ event: 'google_chat.added_to_space', space: ev.space, spaceType: ev.spaceType, bound: true });
      for (const rec of recs) if (rec.state === 'error') void this.verify(rec);
      // Added by an @mention: that message is a message too.
      if (ev.messageName) await this.handleMessage(ev, recs);
      return;
    }
    if (ev.kind === 'removed') {
      for (const rec of recs) {
        this.markError(
          rec,
          Object.assign(new Error('removed'), {
            response: { status: 404 },
            gchatReason: `Google Chat: the Chat app was removed from space ${rec.space} — add it back to the space`,
          }),
        );
      }
      return;
    }
    if (ev.kind === 'click') await this.handleClick(ev, recs);
    else await this.handleMessage(ev, recs);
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

  /** @param {ChatEvent} ev @param {SubRecord[]} all */
  async handleMessage(ev, all) {
    if (!isMessageOf(ev.space, ev.messageName)) return;
    for (const rec of all) if (ev.threadName) rec.threads.set(ev.messageName, ev.threadName);
    if (!this.seen.add(`msg:${ev.messageName}`)) return; // redelivery
    const user = ev.user;
    // Loop guard (§6.5): apps and bots, our own included.
    if (!user || user.isBot || !user.id) return;

    // Early reject (before anything else): the host re-checks anyway.
    const candidates = all.filter((r) => r.bot && this.allowed(r, /** @type {string} */ (user.id)));
    if (candidates.length === 0) {
      this.log.info({ event: 'google_chat.author_not_allowed', space: ev.space, authorId: user.id });
      await this.noticeUnknown(all, ev);
      return;
    }
    const authorId = user.id;
    const authorName = user.displayName || user.email || authorId;
    const threadName = ev.threadReply ? ev.threadName : '';

    // A reply in the thread of an approval card may DECIDE it. A consumed
    // decision reaches NO lead inbox, through no connection.
    if (threadName) {
      for (const rec of candidates) {
        const card = rec.cardThreads.get(threadName);
        if (!card || rec.detached) continue;
        const d = this.decide(rec, { via: 'reply', messageId: card, text: ev.text, authorId, authorName });
        if (d.consumed) {
          await this.afterDecision(rec, ev, { card, authorName, result: d, via: 'reply' });
          return;
        }
      }
    }

    const files = describeAttachments(ev.message?.attachment);
    const content = [ev.text, files.lines.length > 0 ? `Attachments:\n${files.lines.join('\n')}` : '']
      .filter(Boolean)
      .join('\n\n');
    if (!content) return;

    for (const rec of candidates) {
      if (rec.detached) continue;
      try {
        const res = rec.sub.pushToLeadInbox(content, {
          from: `gchat:${authorName}`,
          messageId: ev.messageName,
          ...(threadName ? { threadId: threadName } : {}),
          authorId,
          authorName,
          ...(files.attachments.length > 0 ? { attachments: files.attachments } : {}),
        });
        if (res?.delivered === true) {
          this.log.info({
            event: 'google_chat.message_received',
            orchId: rec.orchId,
            connectorId: rec.connectorId,
            space: ev.space,
            threadId: threadName || undefined,
            authorId,
            length: content.length,
          });
        }
      } catch (err) {
        this.log.warn({ event: 'google_chat.push_failed', orchId: rec.orchId, connectorId: rec.connectorId, error: errMessage(err) });
      }
    }
  }

  /**
   * Tell an author who is not on the allow-list their Google user id (what the
   * operator must add), privately, at most every 6 h per space and user.
   * @param {SubRecord[]} recs @param {ChatEvent} ev
   */
  async noticeUnknown(recs, ev) {
    if (!(this.deps.unknownUserNotice?.() ?? true)) return;
    const user = ev.user;
    if (!user?.id) return;
    const k = `${ev.space}:${user.id}`;
    const last = this.notices.get(k);
    if (last !== undefined && this.now() - last < NOTICE_EVERY_MS) return;
    const rec = recs.find((r) => r.bot && r.state !== 'error');
    if (!rec) return;
    this.notices.set(k, this.now());
    await this.privateNote(
      rec,
      ev,
      `⛔ swarm-os : tu n'es pas autorisé à parler à l'équipe liée à cet espace. Ton identifiant Google Chat est ${user.id} : ` +
        "demande à l'opérateur de l'ajouter à la liste blanche de la connexion.",
    );
  }

  /** The app was added to a space no connection uses yet: give its id. @param {ChatEvent} ev */
  async welcome(ev) {
    const bot = [...this.bots.values()][0];
    if (!bot || !ev.user || ev.user.isBot) return;
    try {
      await withTimeout(
        Promise.resolve(
          bot.chat.createMessage(ev.space, {
            text: plainToChat(
              `👋 swarm-os : identifiant de cet espace : ${ev.space}. Renseigne-le dans une connexion Google Chat d'un rôle` +
                `${ev.user.id ? ` ; ton identifiant Google Chat (liste blanche) est ${ev.user.id}` : ''}.`,
            ),
          }),
        ),
        CALL_TIMEOUT_MS,
        'messages.create',
      );
    } catch (err) {
      this.log.debug?.({ event: 'google_chat.welcome_failed', error: describeGoogleError(err, { space: ev.space }) });
    }
  }

  /** Button click on an approval card. @param {ChatEvent} ev @param {SubRecord[]} recs */
  async handleClick(ev, recs) {
    const a = ev.action;
    if (!a || a.fn !== APPROVAL_FUNCTION) return;
    const approvalId = a.params.approvalId ?? '';
    const decision = a.params.decision ?? '';
    const card = ev.messageName;
    const user = ev.user;
    if (!approvalId || !DECISIONS.has(decision) || !isMessageOf(ev.space, card)) return;
    if (!user || user.isBot || !user.id) return;
    if (!this.seen.add(`click:${card}:${user.id}:${decision}:${ev.eventTime}`)) return;
    const authorName = user.displayName || user.email || user.id;
    // The connection that posted THIS card decides.
    for (const rec of cardOwnerFirst(recs, card)) {
      if (rec.detached) continue;
      const d = this.decide(rec, { via: 'button', approvalId, messageId: card, actionId: decision, authorId: user.id, authorName });
      if (d.consumed) {
        await this.afterDecision(rec, ev, { card, authorName, result: d, via: 'button' });
        return;
      }
    }
    const first = recs.find((r) => r.bot);
    if (first) await this.privateNote(first, ev, "Cette approbation n'est plus en attente sur cet espace.");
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
      this.log.warn({ event: 'google_chat.resolve_failed', orchId: rec.orchId, connectorId: rec.connectorId, error: errMessage(err) });
      return { consumed: false };
    }
  }

  /**
   * After a consumed decision: refused → tell the author privately; decided →
   * patch the card to « Approuvé/Refusé par X »; already decided → tell them.
   * @param {SubRecord} rec @param {ChatEvent} ev
   * @param {{ card: string, authorName: string, result: ApprovalDecisionResult, via: 'reply' | 'button' }} o
   */
  async afterDecision(rec, ev, o) {
    const bot = rec.bot;
    if (!bot) return;
    if (o.result.refused) {
      this.log.info({ event: 'google_chat.approval_refused', orchId: rec.orchId, connectorId: rec.connectorId, authorId: ev.user?.id, via: o.via });
      await this.privateNote(
        rec,
        ev,
        "⛔ Décision refusée : tu n'es pas dans la liste blanche de cette connexion, ou elle ne prend pas de décision. Décide depuis le web.",
      );
      return;
    }
    const line = decisionOutcomeLine(o.result.confirmation, o.authorName);
    if (!line) {
      if (o.result.confirmation) await this.privateNote(rec, ev, o.result.confirmation);
      return;
    }
    this.log.info({ event: 'google_chat.approval_decided', orchId: rec.orchId, connectorId: rec.connectorId, via: o.via });
    const info = rec.cards.get(o.card);
    try {
      await withTimeout(Promise.resolve(bot.chat.patchMessage(o.card, settledCard(info?.head, line), 'cardsV2')), CALL_TIMEOUT_MS, 'messages.patch');
      rec.cards.delete(o.card);
      if (info?.threadName) rec.cardThreads.delete(info.threadName);
    } catch (err) {
      this.log.warn({ event: 'google_chat.card_update_failed', connectorId: rec.connectorId, error: describeGoogleError(err) });
    }
    if (o.via === 'reply' && o.result.confirmation && ev.threadName) {
      try {
        await withTimeout(
          Promise.resolve(
            bot.chat.createMessage(
              rec.space,
              { text: plainToChat(o.result.confirmation), thread: { name: ev.threadName } },
              { replyOption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' },
            ),
          ),
          CALL_TIMEOUT_MS,
          'messages.create',
        );
      } catch (err) {
        this.log.warn({ event: 'google_chat.confirmation_failed', connectorId: rec.connectorId, error: describeGoogleError(err) });
      }
    }
  }

  /**
   * A message only `ev.user` sees (a « private message » of the app). In a DM
   * the conversation is already private: a plain message, in the same thread.
   * @param {SubRecord} rec @param {ChatEvent} ev @param {string} text
   */
  async privateNote(rec, ev, text) {
    const bot = rec.bot;
    const viewer = ev.user?.resource;
    if (!bot || !viewer) return;
    const dm = ev.isDm || rec.isDm;
    try {
      await withTimeout(
        Promise.resolve(
          bot.chat.createMessage(
            ev.space,
            {
              text: plainToChat(text),
              ...(dm ? {} : { privateMessageViewer: { name: viewer } }),
              ...(ev.threadReply && ev.threadName ? { thread: { name: ev.threadName } } : {}),
            },
            ev.threadReply && ev.threadName ? { replyOption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' } : {},
          ),
        ),
        CALL_TIMEOUT_MS,
        'messages.create',
      );
    } catch (err) {
      this.log.debug?.({ event: 'google_chat.private_note_failed', error: describeGoogleError(err, { space: ev.space }) });
    }
  }
}
