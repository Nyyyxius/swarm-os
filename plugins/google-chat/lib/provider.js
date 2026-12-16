/**
 * `google_chat` connector type — contract v2 (docs/plugins.md §6), same shape
 * as the built-in Discord connector and the official Slack plugin.
 *
 * One connection = `{ serviceAccountJson, subscription, space }`. Access list,
 * inbound switch, notifications and approvals switches are host fields: the
 * host applies them, this provider only reports stable Google user ids (the
 * numeric id of `users/<id>`).
 *
 * Outbound ids come from agents and are checked against the connection's
 * space (`THREAD_NOT_IN_SPACE`, `MESSAGE_NOT_IN_SPACE`), as refusals
 * (`connectorRefusal: true`): the agent gets the reason, the plugin is not
 * charged a crash.
 *
 * No reactions: the Chat API only lets a USER add one (app authentication is
 * refused), so `react` is not offered and the host answers
 * `UNSUPPORTED_CAPABILITY`; approvals use buttons and replies.
 */

import { ChatPullPool } from './pool.js';
import { randomId } from './chat.js';
import {
  BoundedMap,
  OnceLog,
  SUBSCRIPTION_RE,
  credentialsKey,
  describeGoogleError,
  googleError,
  isAuthError,
  isMessageOf,
  isProjectSetupError,
  isThreadOf,
  normalizeSpace,
  parseServiceAccount,
  refusal,
  str,
  subKey,
  withTimeout,
} from './util.js';
import { CHAT_TEXT_MAX, approvalCard, chunkChatText, markdownToChat, notificationMessage, plainToChat, settledCard } from './format.js';

/**
 * @typedef {import('@swarm-os/plugin-sdk').ChannelConnectorProviderV2} ChannelConnectorProviderV2
 * @typedef {import('@swarm-os/plugin-sdk').ConnectorBinding} ConnectorBinding
 * @typedef {import('@swarm-os/plugin-sdk').PluginOrchSubscription} PluginOrchSubscription
 * @typedef {import('@swarm-os/plugin-sdk').ConnectorSendInput} ConnectorSendInput
 * @typedef {import('@swarm-os/plugin-sdk').ApprovalPrompt} ApprovalPrompt
 * @typedef {import('@swarm-os/plugin-sdk').ApprovalSettlement} ApprovalSettlement
 * @typedef {import('@swarm-os/plugin-sdk').NotificationInput} NotificationInput
 * @typedef {import('@swarm-os/plugin-sdk').ConnectorStatus} ConnectorStatus
 * @typedef {import('@swarm-os/plugin-sdk').ConnectorValidateResult} ConnectorValidateResult
 * @typedef {import('./pull.js').GChatDeps} GChatDeps
 * @typedef {import('./pull.js').SubRecord} SubRecord
 * @typedef {import('./pull.js').ChatPull} ChatPull
 * @typedef {import('./pull.js').ChatLike} ChatLike
 * @typedef {import('./pull.js').Credentials} Credentials
 */

/**
 * The host chunks the agent's Markdown at this length; the plugin chunks
 * again AFTER the conversion (defusing adds characters), so a Chat message
 * never exceeds CHAT_TEXT_MAX (Chat's own limit is 4096).
 */
export const GCHAT_MAX_MESSAGE_LENGTH = 3900;
/** How long `subscribe` waits for the first checks before returning (status says the rest). */
const SUBSCRIBE_WAIT_MS = 20_000;
const CALL_TIMEOUT_MS = 30_000;

/**
 * Read a connection config.
 * @param {Record<string, unknown>} config
 * @returns {{ ok: true, credentials: Credentials, credKey: string, subscription: string, space: string } | { ok: false, error: string }}
 */
export function parseConfig(config) {
  const c = config ?? {};
  const rawSub = str(c.subscription);
  const rawSpace = str(c.space);
  if (!str(c.serviceAccountJson) || !rawSub || !rawSpace) {
    return { ok: false, error: 'Google Chat: serviceAccountJson, subscription and space are all required' };
  }
  const sa = parseServiceAccount(c.serviceAccountJson);
  if (!sa.ok) return sa;
  if (!SUBSCRIPTION_RE.test(rawSub)) {
    return {
      ok: false,
      error: 'Google Chat: the subscription must be its full name, projects/<project>/subscriptions/<name> (Pub/Sub › Subscriptions › copy the name)',
    };
  }
  const space = normalizeSpace(rawSpace);
  if (!space) {
    // The value itself is never echoed (a key pasted in the wrong field).
    return {
      ok: false,
      error: 'Google Chat: the space is not a space id — spaces/AAAA…, or the space URL (chat.google.com/room/AAAA…)',
    };
  }
  return { ok: true, credentials: sa.credentials, credKey: credentialsKey(sa.credentials), subscription: rawSub, space };
}

/** Chat text → approximately what the agent wrote (for error snippets). @param {string} s */
function plain(s) {
  return s.replace(/\u200b/g, '');
}

/**
 * A long text was split into several Chat messages and one failed after
 * others were posted: tell the agent what is already in the space and where
 * the unposted rest starts, so it resends ONLY the rest.
 * @param {string[]} posted @param {string[]} parts @param {unknown} err
 */
function partialSendRefusal(posted, parts, err) {
  const rest = plain(parts[posted.length] ?? '').replace(/\s+/g, ' ').trim();
  const reason = err instanceof Error ? err.message.replace(/^[A-Z_]+: /, '') : String(err);
  return refusal(
    'GCHAT_PARTIAL_SEND',
    `${posted.length} of ${parts.length} part(s) already posted (${posted.join(', ')}); ` +
      `do NOT resend them. Resend only the rest, which starts with: «${rest.slice(0, 100)}${rest.length > 100 ? '…' : ''}». ` +
      `Cause: ${reason.slice(0, 100)}`,
  );
}

/** @implements {ChannelConnectorProviderV2} */
export class GoogleChatConnectorProvider {
  /** @param {GChatDeps} deps */
  constructor(deps) {
    /** @type {2} */
    this.apiVersion = 2;
    this.capabilities = {
      threads: true,
      reactions: false,
      buttons: true,
      reactionDecisions: false,
      attachmentsIn: true,
      maxMessageLength: GCHAT_MAX_MESSAGE_LENGTH,
    };
    this.deps = deps;
    this.log = deps.log;
    this.pool = new ChatPullPool(deps);
    /** @type {Map<string, { rec: SubRecord, pull: ChatPull | null }>} */
    this.bound = new Map();
    /** Chat clients for notifications sent after a team was detached. @type {BoundedMap<ChatLike>} */
    this.spareChats = new BoundedMap(20);
    /**
     * Approval cards and known threads of each connection, kept across a
     * re-subscribe (hot re-wire, resumed team) so that a reply in a pending
     * card's thread still decides it. Lost on a plugin reload.
     * @type {BoundedMap<{ threads: SubRecord['threads'], cards: SubRecord['cards'], cardThreads: SubRecord['cardThreads'] }>}
     */
    this.memory = new BoundedMap(500);
    /** Set by stopAll (plugin disabled): no new pull is ever opened after it. */
    this.stopped = false;
    this.once = new OnceLog();
  }

  /**
   * @param {ConnectorBinding} b
   * @param {PluginOrchSubscription} sub
   */
  async subscribe(b, sub) {
    const key = subKey(b.orchId, b.connectorId);
    if (this.stopped) return;
    if (this.bound.has(key)) await this.unsubscribe(b.orchId, b.connectorId);
    if (this.stopped) return;
    const cfg = parseConfig(b.config);
    let mem = this.memory.get(key);
    if (!mem) {
      mem = { threads: new BoundedMap(2000), cards: new BoundedMap(500), cardThreads: new BoundedMap(500) };
      this.memory.set(key, mem);
    }
    /** @type {SubRecord} */
    const rec = {
      key,
      orchId: b.orchId,
      connectorId: b.connectorId,
      subscription: cfg.ok ? cfg.subscription : '',
      space: cfg.ok ? cfg.space : '',
      credentials: cfg.ok ? cfg.credentials : { client_email: '', private_key: '' },
      credKey: cfg.ok ? cfg.credKey : '',
      sub,
      state: 'connecting',
      error: null,
      detached: false,
      isDm: false,
      threads: mem.threads,
      cards: mem.cards,
      cardThreads: mem.cardThreads,
      bot: null,
      verifyTimer: null,
    };
    if (!cfg.ok) {
      // Bound but broken: status `error` with the reason (a throw would count
      // as a plugin crash).
      rec.state = 'error';
      rec.error = cfg.error;
      this.bound.set(key, { rec, pull: null });
      this.log.warn({ event: 'google_chat.config_invalid', orchId: b.orchId, connectorId: b.connectorId, error: cfg.error });
      return;
    }
    const pull = this.pool.attach(rec);
    this.bound.set(key, { rec, pull });
    this.log.info({
      event: 'google_chat.subscribed',
      orchId: b.orchId,
      connectorId: b.connectorId,
      space: rec.space,
      subscription: rec.subscription,
      connections: pull.subs.size,
    });
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    await Promise.race([
      Promise.allSettled([pull.verify(rec), pull.ensureStarted()]),
      new Promise((r) => {
        timer = setTimeout(r, SUBSCRIBE_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  /** @param {string} orchId @param {string} connectorId */
  async unsubscribe(orchId, connectorId) {
    const key = subKey(orchId, connectorId);
    const entry = this.bound.get(key);
    if (!entry) return;
    this.bound.delete(key);
    entry.rec.detached = true;
    await this.pool.detach(entry.rec, entry.pull);
  }

  async stopAll() {
    this.stopped = true;
    this.memory = new BoundedMap(500);
    for (const { rec } of this.bound.values()) rec.detached = true;
    this.bound.clear();
    await this.pool.stopAll();
  }

  /** The record of a live, bound connection, or null. @param {string} orchId @param {string} connectorId */
  live(orchId, connectorId) {
    const e = this.bound.get(subKey(orchId, connectorId));
    if (!e || e.rec.detached || !e.rec.bot) return null;
    return e.rec;
  }

  /**
   * Same as `live`, but a broken connection is a refusal with its reason.
   * @param {string} orchId @param {string} connectorId
   */
  usable(orchId, connectorId) {
    const e = this.bound.get(subKey(orchId, connectorId));
    if (!e || e.rec.detached) throw refusal('GCHAT_NOT_CONNECTED', 'this Google Chat connection is not bound to the team');
    if (e.rec.state === 'error' || !e.rec.bot) {
      throw refusal('GCHAT_CONNECTION_ERROR', e.rec.error ?? 'the Google Chat connection is in error');
    }
    return e.rec;
  }

  /**
   * Run a Chat call for a connection; a Google error becomes a refusal with a
   * clear reason, and marks the connection when the error breaks it (key,
   * project, membership of the space).
   * @template T @param {SubRecord} rec @param {() => Promise<T>} fn @param {string} what
   * @param {{ inThread?: boolean }} [o]
   * @returns {Promise<T>}
   */
  async call(rec, fn, what, o = {}) {
    try {
      return await withTimeout(Promise.resolve(fn()), CALL_TIMEOUT_MS, what);
    } catch (err) {
      const g = googleError(err);
      // Key or project: the connection is broken. A 403 / 404 may be about
      // this one request (or the app left the space): `spaces.get` decides.
      const breaking = isAuthError(err) || isProjectSetupError(err);
      const pull = this.bound.get(rec.key)?.pull;
      if (breaking && pull && !rec.detached) pull.markError(rec, err);
      else if (!o.inThread && (g.http === 404 || g.http === 403) && pull && !rec.detached) void pull.verify(rec);
      if (o.inThread && (g.http === 404 || g.http === 400)) {
        throw refusal('THREAD_NOT_IN_SPACE', `Google Chat refused to post in that thread (${describeGoogleError(err, { space: rec.space })})`);
      }
      const reason = describeGoogleError(err, { space: rec.space, account: rec.bot?.account });
      if (!breaking && this.once.first(`${what}:${g.http ?? g.grpc ?? 'x'}`)) {
        this.log.warn({ event: 'google_chat.call_failed', call: what, error: reason });
      }
      throw refusal(g.http === 429 ? 'GCHAT_RATE_LIMITED' : 'GCHAT_ERROR', reason);
    }
  }

  /**
   * The thread `messageName` belongs to, if it is a message of THIS
   * connection's space; refusal otherwise (§6.5: an agent may forge ids).
   * @param {SubRecord} rec @param {string} messageName
   */
  async threadOf(rec, messageName) {
    if (!isMessageOf(rec.space, messageName)) {
      throw refusal('MESSAGE_NOT_IN_SPACE', `${String(messageName).slice(0, 80)} is not a message of this connection's space (${rec.space}/messages/…)`);
    }
    const known = rec.threads.get(messageName);
    if (known) return known;
    const chat = /** @type {NonNullable<SubRecord['bot']>} */ (rec.bot).chat;
    /** @type {any} */
    let m;
    try {
      m = await withTimeout(Promise.resolve(chat.getMessage(messageName)), CALL_TIMEOUT_MS, 'messages.get');
    } catch (err) {
      const g = googleError(err);
      if (g.http === 404 || g.http === 400 || g.http === 403) {
        throw refusal('MESSAGE_NOT_IN_SPACE', `${messageName} was not found in this connection's space, or the app may not read it`);
      }
      return this.call(rec, () => Promise.reject(err), 'messages.get');
    }
    const thread = str(m?.thread?.name);
    if (!isThreadOf(rec.space, thread)) throw refusal('MESSAGE_NOT_IN_SPACE', `${messageName} has no thread in this connection's space`);
    rec.threads.set(messageName, thread);
    return thread;
  }

  /**
   * @param {string} orchId @param {string} connectorId @param {ConnectorSendInput} m
   * @returns {Promise<{ messageId: string, threadId?: string } | null>}
   */
  async send(orchId, connectorId, m) {
    if (!this.bound.has(subKey(orchId, connectorId))) return null;
    const rec = this.usable(orchId, connectorId);
    /** @type {string | undefined} */
    let thread;
    if (m.threadId) {
      if (!isThreadOf(rec.space, m.threadId)) {
        throw refusal('THREAD_NOT_IN_SPACE', `${String(m.threadId).slice(0, 80)} is not a thread of this connection's space (${rec.space}/threads/…)`);
      }
      thread = m.threadId;
    } else if (m.replyTo) {
      thread = await this.threadOf(rec, m.replyTo);
    }
    const chat = /** @type {NonNullable<SubRecord['bot']>} */ (rec.bot).chat;
    // Chunk the CONVERTED text. Each part carries a requestId: a retry after
    // a timeout returns the message already created instead of a duplicate.
    const parts = chunkChatText(markdownToChat(m.text), CHAT_TEXT_MAX);
    /** @type {string[]} */
    const posted = [];
    for (const text of parts) {
      /** @type {any} */
      let r;
      try {
        r = await this.call(
          rec,
          () =>
            chat.createMessage(
              rec.space,
              { text, ...(thread ? { thread: { name: thread } } : {}) },
              { requestId: randomId('m'), ...(thread ? { replyOption: 'REPLY_MESSAGE_OR_FAIL' } : {}) },
            ),
          'messages.create',
          { inThread: Boolean(thread) },
        );
      } catch (err) {
        if (posted.length === 0) throw err;
        throw partialSendRefusal(posted, parts, err);
      }
      const name = str(r?.name);
      if (!isMessageOf(rec.space, name)) {
        if (posted.length === 0) return null;
        throw partialSendRefusal(posted, parts, new Error('Google Chat returned no message name'));
      }
      const t = str(r?.thread?.name);
      if (t) rec.threads.set(name, t);
      posted.push(name);
    }
    if (posted.length === 0) return null;
    return { messageId: /** @type {string} */ (posted[0]), ...(thread ? { threadId: thread } : {}) };
  }

  /**
   * A Chat thread is the replies to a message: in the thread of
   * `fromMessageId`, or a new thread (a new message with an app-defined
   * thread key).
   * @param {string} orchId @param {string} connectorId
   * @param {{ name: string, fromMessageId?: string }} opts
   */
  async createThread(orchId, connectorId, opts) {
    const rec = this.usable(orchId, connectorId);
    const chat = /** @type {NonNullable<SubRecord['bot']>} */ (rec.bot).chat;
    const title = `🧵 *${plainToChat(String(opts.name ?? '').replace(/\*/g, '').slice(0, 100))}*`;
    if (opts.fromMessageId) {
      const thread = await this.threadOf(rec, opts.fromMessageId);
      const r = await this.call(
        rec,
        () => chat.createMessage(rec.space, { text: title, thread: { name: thread } }, { requestId: randomId('t'), replyOption: 'REPLY_MESSAGE_OR_FAIL' }),
        'messages.create',
        { inThread: true },
      );
      if (isMessageOf(rec.space, r?.name)) rec.threads.set(String(r.name), thread);
      return { threadId: thread, threadName: opts.name };
    }
    const r = await this.call(
      rec,
      () =>
        chat.createMessage(
          rec.space,
          { text: title },
          { requestId: randomId('t'), threadKey: randomId('thread'), replyOption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' },
        ),
      'messages.create',
    );
    const thread = str(r?.thread?.name);
    if (!isThreadOf(rec.space, thread)) throw refusal('GCHAT_ERROR', 'Google Chat returned no thread (is threading enabled in this space?)');
    if (isMessageOf(rec.space, r?.name)) rec.threads.set(String(r.name), thread);
    return { threadId: thread, threadName: opts.name };
  }

  /**
   * System notification as a card. After the team was detached
   * (`orchestrator.ended`), the binding's config is used.
   * @param {string} orchId @param {string} connectorId @param {NotificationInput} n @param {ConnectorBinding} [binding]
   */
  async notify(orchId, connectorId, n, binding) {
    /** @type {ChatLike | null} */
    let chat = null;
    let space = '';
    const rec = this.live(orchId, connectorId);
    if (rec && rec.state !== 'error' && rec.bot) {
      chat = rec.bot.chat;
      space = rec.space;
    } else if (!rec && binding) {
      const cfg = parseConfig(binding.config);
      if (!cfg.ok) return false;
      chat = this.spareChats.get(cfg.credKey) ?? null;
      if (!chat) {
        chat = this.deps.createChat(cfg.credentials);
        this.spareChats.set(cfg.credKey, chat);
      }
      space = cfg.space;
    }
    if (!chat) return false;
    const c = chat;
    try {
      await withTimeout(Promise.resolve(c.createMessage(space, notificationMessage(n), { requestId: randomId('n') })), CALL_TIMEOUT_MS, 'messages.create');
      return true;
    } catch (err) {
      this.log.warn({ event: 'google_chat.notify_failed', orchId, connectorId, error: describeGoogleError(err, { space }) });
      return false;
    }
  }

  /**
   * Approval card in its own thread (so a reply in that thread can decide):
   * buttons (render `buttons`), or informational (render `none`).
   * @param {string} orchId @param {string} connectorId @param {ApprovalPrompt} prompt
   */
  async postApproval(orchId, connectorId, prompt) {
    const rec = this.live(orchId, connectorId);
    if (!rec || rec.state === 'error' || !rec.bot) return null;
    const card = approvalCard(prompt, { connectorId });
    // Same id for a repeated post of the same approval on this connection.
    const key = `approval-${prompt.approvalId}-${connectorId}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    const chat = rec.bot.chat;
    try {
      const r = await withTimeout(
        Promise.resolve(chat.createMessage(rec.space, card.message, { requestId: key, threadKey: key, replyOption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' })),
        CALL_TIMEOUT_MS,
        'messages.create',
      );
      const name = str(r?.name);
      if (!isMessageOf(rec.space, name)) return null;
      const threadName = str(r?.thread?.name);
      rec.cards.set(name, { head: card.head, approvalId: prompt.approvalId, threadName });
      if (threadName) {
        rec.cardThreads.set(threadName, name);
        rec.threads.set(name, threadName);
      }
      return { messageId: name };
    } catch (err) {
      this.log.warn({
        event: 'google_chat.approval_post_failed',
        orchId,
        connectorId,
        error: describeGoogleError(err, { space: rec.space }),
      });
      return null;
    }
  }

  /**
   * A card decided elsewhere (web, another connection, TTL): its buttons are
   * replaced by the outcome.
   * @param {string} orchId @param {string} connectorId @param {string} messageId @param {ApprovalSettlement} outcome
   */
  async settleApproval(orchId, connectorId, messageId, outcome) {
    const rec = this.live(orchId, connectorId);
    if (!rec || !rec.bot || !isMessageOf(rec.space, messageId)) return;
    const card = rec.cards.get(messageId);
    try {
      await withTimeout(
        Promise.resolve(rec.bot.chat.patchMessage(messageId, settledCard(card?.head, outcome.text), 'cardsV2')),
        CALL_TIMEOUT_MS,
        'messages.patch',
      );
    } catch (err) {
      this.log.warn({ event: 'google_chat.settle_failed', orchId, connectorId, error: describeGoogleError(err, { space: rec.space }) });
    }
    rec.cards.delete(messageId);
    if (card?.threadName) rec.cardThreads.delete(card.threadName);
  }

  /** @param {string} orchId @param {string} connectorId @returns {ConnectorStatus} */
  status(orchId, connectorId) {
    const e = this.bound.get(subKey(orchId, connectorId));
    if (!e) return 'unbound';
    if (!e.pull) return e.rec.state === 'error' ? 'error' : 'connecting';
    return e.pull.statusOf(e.rec);
  }

  /** @param {string} orchId @param {string} connectorId */
  failure(orchId, connectorId) {
    const e = this.bound.get(subKey(orchId, connectorId));
    if (!e) return null;
    return e.pull ? e.pull.failureOf(e.rec) : e.rec.error;
  }

  /**
   * « Tester »: the key (an access token), the space (`spaces.get`: the app
   * is a member) and the subscription (`testIamPermissions`: it exists and
   * the account may pull from it). Binds nothing, pulls nothing.
   * @param {Record<string, unknown>} config @returns {Promise<ConnectorValidateResult>}
   */
  async validate(config) {
    const cfg = parseConfig(config);
    if (!cfg.ok) return { ok: false, error: cfg.error };
    const account = cfg.credentials.client_email;
    const chat = this.deps.createChat(cfg.credentials);
    try {
      await withTimeout(Promise.resolve(chat.token()), CALL_TIMEOUT_MS, 'access token');
    } catch (err) {
      return { ok: false, error: describeGoogleError(err, { account }) };
    }
    // The space and the subscription are both checked, both failures reported.
    /** @type {string[]} */
    const errors = [];
    /** @type {any} */
    let space = null;
    try {
      space = await withTimeout(Promise.resolve(chat.getSpace(cfg.space)), CALL_TIMEOUT_MS, 'spaces.get');
    } catch (err) {
      errors.push(describeGoogleError(err, { space: cfg.space, account }));
    }
    try {
      const r = await withTimeout(
        Promise.resolve(this.deps.checkSubscription(cfg.subscription, cfg.credentials)),
        CALL_TIMEOUT_MS,
        'testIamPermissions',
      );
      if (!r?.canConsume) {
        errors.push(
          `Pub/Sub: the service account (${account}) may not pull from ${cfg.subscription} — check that the subscription exists and grant the account the role Pub/Sub Subscriber on it`,
        );
      }
    } catch (err) {
      errors.push(describeGoogleError(err, { subscription: cfg.subscription, account }));
    }
    if (errors.length > 0) return { ok: false, error: errors.join(' · ') };
    const display = str(space?.displayName) || (str(space?.spaceType) === 'DIRECT_MESSAGE' ? 'direct message' : cfg.space);
    return { ok: true, identity: `account ${account} · space "${display}" (${cfg.space}) · subscription ${cfg.subscription}` };
  }
}
