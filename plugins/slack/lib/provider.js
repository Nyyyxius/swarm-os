/**
 * `slack` connector type — contract v2 (docs/plugins.md §6), same shape as the
 * built-in Discord connector (`packages/server/src/modules/discord/connector.ts`).
 *
 * One connection = `{ appToken, botToken, channelId }`. Access list, inbound
 * switch, notifications and approvals switches are host fields: the host
 * applies them, this provider only reports stable Slack user ids.
 *
 * Outbound ids come from agents and are checked against the connection's
 * channel (`THREAD_NOT_IN_CHANNEL`, `MESSAGE_NOT_IN_CHANNEL`), as refusals
 * (`connectorRefusal: true`): the agent gets the reason, the plugin is not
 * charged a crash.
 */

import { SlackAppPool } from './pool.js';
import {
  BoundedMap,
  CHANNEL_ID_RE,
  OnceLog,
  appIdFromSocketUrl,
  appIdFromToken,
  appMismatchError,
  describeSlackError,
  errMessage,
  isConnectionBreaking,
  isScopeError,
  isTs,
  refusal,
  slackErrorCode,
  str,
  subKey,
  withTimeout,
} from './util.js';
import {
  approvalCard,
  chunkMrkdwn,
  markdownToMrkdwn,
  notificationMessage,
  plainToMrkdwn,
  settledCard,
  slackReactionName,
} from './format.js';

/**
 * @typedef {import('@swarm-os/plugin-sdk').ChannelConnectorProviderV2} ChannelConnectorProviderV2
 * @typedef {import('@swarm-os/plugin-sdk').ConnectorBinding} ConnectorBinding
 * @typedef {import('@swarm-os/plugin-sdk').PluginOrchSubscription} PluginOrchSubscription
 * @typedef {import('@swarm-os/plugin-sdk').ConnectorSendInput} ConnectorSendInput
 * @typedef {import('@swarm-os/plugin-sdk').ConnectorSendResult} ConnectorSendResult
 * @typedef {import('@swarm-os/plugin-sdk').ApprovalPrompt} ApprovalPrompt
 * @typedef {import('@swarm-os/plugin-sdk').ApprovalSettlement} ApprovalSettlement
 * @typedef {import('@swarm-os/plugin-sdk').NotificationInput} NotificationInput
 * @typedef {import('@swarm-os/plugin-sdk').ConnectorStatus} ConnectorStatus
 * @typedef {import('@swarm-os/plugin-sdk').ConnectorValidateResult} ConnectorValidateResult
 * @typedef {import('./app.js').SlackDeps} SlackDeps
 * @typedef {import('./app.js').SubRecord} SubRecord
 * @typedef {import('./app.js').SlackApp} SlackApp
 * @typedef {import('./app.js').WebLike} WebLike
 */

/**
 * The host chunks the agent's Markdown at this length; the plugin chunks
 * again AFTER the mrkdwn conversion (escaping `& < >` can lengthen a text),
 * so a Slack message never exceeds SLACK_POST_MAX real characters.
 */
export const SLACK_MAX_MESSAGE_LENGTH = 3900;
export const SLACK_POST_MAX = 4000;
/** How long `subscribe` waits for the first checks before returning (status says the rest). */
const SUBSCRIBE_WAIT_MS = 20_000;
const CALL_TIMEOUT_MS = 20_000;

/**
 * Read a connection config. `channel` is accepted as an alias of `channelId`
 * (roles written for the v1 `slack-bridge` example).
 * @param {Record<string, unknown>} config
 * @returns {{ ok: true, appToken: string, botToken: string, channelId: string } | { ok: false, error: string }}
 */
export function parseConfig(config) {
  const c = config ?? {};
  const appToken = str(c.appToken);
  const botToken = str(c.botToken);
  const channelId = str(c.channelId) || str(c.channel);
  if (!appToken || !botToken || !channelId) {
    return { ok: false, error: 'Slack: appToken, botToken and channelId are all required' };
  }
  // Never echo a token: only say which one is malformed.
  if (appToken.length > 512 || !/^[A-Za-z0-9-]+$/.test(appToken)) {
    return { ok: false, error: 'Slack: the app token is malformed (unexpected characters or length) — copy it again from Basic Information › App-Level Tokens' };
  }
  if (botToken.length > 512 || !/^[A-Za-z0-9-]+$/.test(botToken)) {
    return { ok: false, error: 'Slack: the bot token is malformed (unexpected characters or length) — copy it again from OAuth & Permissions' };
  }
  if (!appToken.startsWith('xapp-')) {
    return { ok: false, error: 'Slack: the app token must start with xapp- (Basic Information › App-Level Tokens, scope connections:write)' };
  }
  if (!botToken.startsWith('xoxb-')) {
    return { ok: false, error: 'Slack: the bot token must start with xoxb- (OAuth & Permissions › Bot User OAuth Token)' };
  }
  if (!CHANNEL_ID_RE.test(channelId)) {
    // The value itself is never echoed (a token pasted in the wrong field).
    return {
      ok: false,
      error: 'Slack: the channel id is not a channel id (C… or G…; right-click the channel › Copy link, the id ends the URL)',
    };
  }
  return { ok: true, appToken, botToken, channelId };
}

/** mrkdwn → approximately the text the agent wrote (for error snippets). @param {string} s */
function unescapeMrkdwn(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/**
 * A long text was split into several Slack messages and one failed after
 * others were posted: tell the agent exactly what is already in the channel
 * (how many parts, their ts) and where the unposted rest starts, so it
 * resends ONLY the rest instead of duplicating the beginning (review N3).
 * Kept short: the host caps a refusal message at 500 characters.
 * @param {string[]} posted @param {string[]} parts @param {unknown} err
 */
function partialSendRefusal(posted, parts, err) {
  const rest = unescapeMrkdwn(parts[posted.length] ?? '').replace(/\s+/g, ' ').trim();
  const reason = err instanceof Error ? err.message.replace(/^[A-Z_]+: /, '') : String(err);
  return refusal(
    'SLACK_PARTIAL_SEND',
    `${posted.length} of ${parts.length} part(s) already posted (ts ${posted.join(', ')}); ` +
      `do NOT resend them. Resend only the rest, which starts with: «${rest.slice(0, 120)}${rest.length > 120 ? '…' : ''}». ` +
      `Cause: ${reason.slice(0, 120)}`,
  );
}

/** @implements {ChannelConnectorProviderV2} */
export class SlackConnectorProvider {
  /** @param {SlackDeps} deps */
  constructor(deps) {
    /** @type {2} */
    this.apiVersion = 2;
    this.capabilities = {
      threads: true,
      reactions: true,
      buttons: true,
      reactionDecisions: true,
      attachmentsIn: true,
      maxMessageLength: SLACK_MAX_MESSAGE_LENGTH,
    };
    this.deps = deps;
    this.log = deps.log;
    this.pool = new SlackAppPool(deps);
    /** @type {Map<string, { rec: SubRecord, app: SlackApp | null }>} */
    this.bound = new Map();
    /** Bot clients for notifications sent after a team was detached. @type {BoundedMap<WebLike>} */
    this.spareWebs = new BoundedMap(20);
    /** Set by stopAll (plugin disabled): no new socket is ever opened after it. */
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
    // Disabled while the previous binding was being released: open nothing.
    if (this.stopped) return;
    const cfg = parseConfig(b.config);
    /** @type {SubRecord} */
    const rec = {
      key,
      orchId: b.orchId,
      connectorId: b.connectorId,
      appToken: cfg.ok ? cfg.appToken : '',
      botToken: cfg.ok ? cfg.botToken : '',
      channelId: cfg.ok ? cfg.channelId : '',
      sub,
      state: 'connecting',
      error: null,
      detached: false,
      lastSeenTs: null,
      roots: new BoundedMap(2000),
      cards: new BoundedMap(500),
      bot: null,
      verifyTimer: null,
    };
    if (!cfg.ok) {
      // Bound but broken: status `error` with the reason (a throw would count
      // as a plugin crash and lose the message).
      rec.state = 'error';
      rec.error = cfg.error;
      this.bound.set(key, { rec, app: null });
      this.log.warn({ event: 'slack.config_invalid', orchId: b.orchId, connectorId: b.connectorId, error: cfg.error });
      return;
    }
    const app = this.pool.attach(rec);
    this.bound.set(key, { rec, app });
    this.log.info({ event: 'slack.subscribed', orchId: b.orchId, connectorId: b.connectorId, channelId: rec.channelId, connections: app.subs.size });
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    await Promise.race([
      Promise.allSettled([app.verify(rec), app.ensureStarted()]),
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
    await this.pool.detach(entry.rec, entry.app);
  }

  async stopAll() {
    this.stopped = true;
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
    if (!e || e.rec.detached) throw refusal('SLACK_NOT_CONNECTED', 'this Slack connection is not bound to the team');
    if (e.rec.state === 'error' || !e.rec.bot) {
      throw refusal('SLACK_CONNECTION_ERROR', e.rec.error ?? 'the Slack connection is in error');
    }
    return e.rec;
  }

  /**
   * Run a Web API call for a connection; a Slack error becomes a refusal
   * carrying a clear reason (and marks the connection when it is broken).
   * @template T @param {SubRecord} rec @param {() => Promise<T>} fn @returns {Promise<T>}
   */
  async call(rec, fn, what = 'Slack call') {
    try {
      return await withTimeout(Promise.resolve(fn()), CALL_TIMEOUT_MS, what);
    } catch (err) {
      throw this.refusalFor(rec, err, what);
    }
  }

  /**
   * A Slack error → a refusal with a clear reason. Only an error that breaks
   * the CONNECTION (token, channel) marks it in `error`; a missing scope or
   * permission for one optional call (reactions, replies…) is returned to the
   * caller, naming the scope, and logged once (review I3).
   * @param {SubRecord} rec @param {unknown} err @param {string} what
   */
  refusalFor(rec, err, what) {
    const code = slackErrorCode(err);
    const app = this.bound.get(rec.key)?.app;
    if (app && !rec.detached && isConnectionBreaking(err)) app.markError(rec, err);
    const reason = describeSlackError(err, { which: 'bot token', channelId: rec.channelId });
    if (isScopeError(err)) {
      const needed = /** @type {{ data?: { needed?: unknown } }} */ (err ?? {}).data?.needed;
      if (this.once.first(`${what}:${code}:${String(needed ?? '')}`)) {
        this.log.warn({ event: 'slack.optional_call_failed', call: what, code, error: reason });
      }
    }
    return refusal(`SLACK_${String(code ?? 'error').toUpperCase()}`, reason);
  }

  /**
   * Root ts of the thread `ts` belongs to, if `ts` is a message of THIS
   * connection's channel; refusal otherwise (§6.5: an agent may forge ids).
   * @param {SubRecord} rec @param {string} ts @param {string} code
   */
  async threadRoot(rec, ts, code) {
    if (!isTs(ts)) throw refusal(code, `${String(ts).slice(0, 40)} is not a Slack message ts of this connection's channel`);
    const known = rec.roots.get(ts);
    if (known) return known;
    /** @type {any} */
    let res;
    try {
      res = await withTimeout(
        Promise.resolve(/** @type {any} */ (rec.bot).web.conversations.replies({ channel: rec.channelId, ts, limit: 1 })),
        CALL_TIMEOUT_MS,
        'conversations.replies',
      );
    } catch (err) {
      const c = slackErrorCode(err);
      if (c === 'thread_not_found' || c === 'message_not_found' || c === 'invalid_ts_latest' || c === 'invalid_ts_oldest') {
        throw refusal(code, `${ts} is not a message of this connection's channel`);
      }
      throw this.refusalFor(rec, err, 'conversations.replies');
    }
    const first = Array.isArray(res?.messages) ? res.messages[0] : null;
    if (!first || !isTs(first.ts)) throw refusal(code, `${ts} is not a message of this connection's channel`);
    const root = isTs(first.thread_ts) ? String(first.thread_ts) : String(first.ts);
    rec.roots.set(ts, root);
    return root;
  }

  /**
   * @param {string} orchId @param {string} connectorId @param {ConnectorSendInput} m
   * @returns {Promise<{ messageId: string, threadId?: string } | null>}
   */
  async send(orchId, connectorId, m) {
    if (!this.bound.has(subKey(orchId, connectorId))) return null;
    const rec = this.usable(orchId, connectorId);
    let threadTs;
    if (m.threadId) threadTs = await this.threadRoot(rec, m.threadId, 'THREAD_NOT_IN_CHANNEL');
    else if (m.replyTo) threadTs = await this.threadRoot(rec, m.replyTo, 'MESSAGE_NOT_IN_CHANNEL');
    const bot = /** @type {NonNullable<SubRecord['bot']>} */ (rec.bot);
    // Chunk the CONVERTED text: escaping can make it longer than what the host
    // chunked. Posted with the no-retry client: a local timeout never turns
    // into a duplicate message posted later by an SDK retry.
    const parts = chunkMrkdwn(markdownToMrkdwn(m.text), SLACK_POST_MAX);
    /** @type {string[]} */
    const posted = [];
    for (const text of parts) {
      /** @type {any} */
      let r;
      try {
        r = await this.call(
          rec,
          () =>
            bot.post.chat.postMessage({
              channel: rec.channelId,
              text,
              ...(threadTs ? { thread_ts: threadTs } : {}),
              unfurl_links: false,
              unfurl_media: false,
            }),
          'chat.postMessage',
        );
      } catch (err) {
        if (posted.length === 0) throw err;
        throw partialSendRefusal(posted, parts, err);
      }
      const ts = str(r?.ts);
      if (!isTs(ts)) {
        if (posted.length === 0) return null;
        throw partialSendRefusal(posted, parts, new Error('Slack returned no message ts'));
      }
      rec.roots.set(ts, threadTs ?? ts);
      posted.push(ts);
    }
    if (posted.length === 0) return null;
    return { messageId: /** @type {string} */ (posted[0]), ...(threadTs ? { threadId: threadTs } : {}) };
  }

  /**
   * @param {string} orchId @param {string} connectorId @param {string} messageId
   * @param {string} emoji @param {string} [threadId]
   */
  async react(orchId, connectorId, messageId, emoji, threadId) {
    const rec = this.usable(orchId, connectorId);
    const name = slackReactionName(emoji);
    if (!name) throw refusal('EMOJI_NOT_SUPPORTED', `no Slack reaction for ${String(emoji).slice(0, 10)}`);
    if (threadId) {
      const root = await this.threadRoot(rec, threadId, 'THREAD_NOT_IN_CHANNEL');
      const own = await this.threadRoot(rec, messageId, 'MESSAGE_NOT_IN_CHANNEL');
      if (own !== root) throw refusal('MESSAGE_NOT_IN_CHANNEL', `${messageId} is not in thread ${threadId}`);
    } else {
      await this.threadRoot(rec, messageId, 'MESSAGE_NOT_IN_CHANNEL');
    }
    const bot = /** @type {NonNullable<SubRecord['bot']>} */ (rec.bot);
    try {
      await this.call(rec, () => bot.web.reactions.add({ channel: rec.channelId, timestamp: messageId, name }), 'reactions.add');
    } catch (err) {
      if (/already_reacted/i.test(errMessage(err))) return;
      throw err;
    }
  }

  /**
   * A Slack thread is the replies to a message: anchored on `fromMessageId`
   * (its thread when it is already a reply), or on a new root message.
   * @param {string} orchId @param {string} connectorId
   * @param {{ name: string, fromMessageId?: string }} opts
   */
  async createThread(orchId, connectorId, opts) {
    const rec = this.usable(orchId, connectorId);
    const bot = /** @type {NonNullable<SubRecord['bot']>} */ (rec.bot);
    const title = `🧵 *${plainToMrkdwn(String(opts.name ?? '').slice(0, 100))}*`;
    if (opts.fromMessageId) {
      const root = await this.threadRoot(rec, opts.fromMessageId, 'MESSAGE_NOT_IN_CHANNEL');
      const r = await this.call(
        rec,
        () => bot.post.chat.postMessage({ channel: rec.channelId, thread_ts: root, text: title, unfurl_links: false }),
        'chat.postMessage',
      );
      if (isTs(r?.ts)) rec.roots.set(String(r.ts), root);
      return { threadId: root, threadName: opts.name };
    }
    const r = await this.call(
      rec,
      () => bot.post.chat.postMessage({ channel: rec.channelId, text: title, unfurl_links: false }),
      'chat.postMessage',
    );
    const ts = str(r?.ts);
    if (!isTs(ts)) throw refusal('SLACK_ERROR', 'Slack returned no message ts');
    rec.roots.set(ts, ts);
    return { threadId: ts, threadName: opts.name };
  }

  /**
   * System notification: coloured attachment with Block Kit sections. After the
   * team was detached (`orchestrator.ended`), the binding's config is used.
   * @param {string} orchId @param {string} connectorId @param {NotificationInput} n @param {ConnectorBinding} [binding]
   */
  async notify(orchId, connectorId, n, binding) {
    /** @type {WebLike | null} */
    let web = null;
    let channel = '';
    const rec = this.live(orchId, connectorId);
    if (rec && rec.state !== 'error' && rec.bot) {
      web = rec.bot.post;
      channel = rec.channelId;
    } else if (!rec && binding) {
      const cfg = parseConfig(binding.config);
      if (!cfg.ok) return false;
      web = this.spareWebs.get(cfg.botToken) ?? null;
      if (!web) {
        web = this.deps.createWeb(cfg.botToken, { posting: true });
        this.spareWebs.set(cfg.botToken, web);
      }
      channel = cfg.channelId;
    }
    if (!web) return false;
    const msg = notificationMessage(n);
    const w = web;
    try {
      await withTimeout(
        Promise.resolve(w.chat.postMessage({ channel, text: msg.text, attachments: msg.attachments, unfurl_links: false })),
        CALL_TIMEOUT_MS,
        'chat.postMessage',
      );
      return true;
    } catch (err) {
      this.log.warn({ event: 'slack.notify_failed', orchId, connectorId, error: describeSlackError(err, { which: 'bot token', channelId: channel }) });
      return false;
    }
  }

  /**
   * Approval card: Block Kit buttons (render `buttons`), or an informational
   * card without controls (render `none`, connection with `inbound: false`).
   * @param {string} orchId @param {string} connectorId @param {ApprovalPrompt} prompt
   */
  async postApproval(orchId, connectorId, prompt) {
    const rec = this.live(orchId, connectorId);
    if (!rec || rec.state === 'error' || !rec.bot) return null;
    const card = approvalCard(prompt);
    const web = rec.bot.post;
    try {
      const r = await withTimeout(
        Promise.resolve(web.chat.postMessage({ channel: rec.channelId, text: card.text, blocks: card.blocks, unfurl_links: false })),
        CALL_TIMEOUT_MS,
        'chat.postMessage',
      );
      const ts = str(r?.ts);
      if (!isTs(ts)) return null;
      rec.cards.set(ts, { head: card.head, approvalId: prompt.approvalId });
      rec.roots.set(ts, ts);
      return { messageId: ts };
    } catch (err) {
      this.log.warn({
        event: 'slack.approval_post_failed',
        orchId,
        connectorId,
        error: describeSlackError(err, { which: 'bot token', channelId: rec.channelId }),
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
    if (!rec || !rec.bot || !isTs(messageId)) return;
    const card = rec.cards.get(messageId);
    try {
      await withTimeout(
        Promise.resolve(rec.bot.web.chat.update({ channel: rec.channelId, ts: messageId, ...settledCard(card?.head, outcome.text) })),
        CALL_TIMEOUT_MS,
        'chat.update',
      );
    } catch (err) {
      this.log.warn({ event: 'slack.settle_failed', orchId, connectorId, code: slackErrorCode(err) });
    }
    rec.cards.delete(messageId);
  }

  /** @param {string} orchId @param {string} connectorId @returns {ConnectorStatus} */
  status(orchId, connectorId) {
    const e = this.bound.get(subKey(orchId, connectorId));
    if (!e) return 'unbound';
    if (!e.app) return e.rec.state === 'error' ? 'error' : 'connecting';
    return e.app.statusOf(e.rec);
  }

  /** @param {string} orchId @param {string} connectorId */
  failure(orchId, connectorId) {
    const e = this.bound.get(subKey(orchId, connectorId));
    if (!e) return null;
    return e.app ? e.app.failureOf(e.rec) : e.rec.error;
  }

  /**
   * « Tester »: bot token (`auth.test`), app token (`apps.connections.open`,
   * the only method an app-level token may call — it also proves the
   * `connections:write` scope; the URL it returns is never used), channel
   * (`conversations.info`) and bot membership. Binds nothing.
   * @param {Record<string, unknown>} config @returns {Promise<ConnectorValidateResult>}
   */
  async validate(config) {
    const cfg = parseConfig(config);
    if (!cfg.ok) return { ok: false, error: cfg.error };
    const bot = this.deps.createWeb(cfg.botToken);
    // Both tokens are checked, and both failures reported: an invalid app
    // token must not hide behind an invalid bot token.
    /** @type {string[]} */
    const errors = [];
    /** @type {any} */
    let id = null;
    try {
      id = await withTimeout(Promise.resolve(bot.auth.test()), CALL_TIMEOUT_MS, 'auth.test');
    } catch (err) {
      errors.push(describeSlackError(err, { which: 'bot token' }));
    }
    const shaped = appIdFromToken(cfg.appToken);
    /** @type {string | null} */
    let appId = shaped;
    try {
      const open = await withTimeout(
        Promise.resolve(this.deps.createWeb(cfg.appToken).apps.connections.open({})),
        CALL_TIMEOUT_MS,
        'apps.connections.open',
      );
      appId = appIdFromSocketUrl(open?.url) ?? appId;
    } catch (err) {
      const why = describeSlackError(err, { which: 'app token' });
      errors.push(shaped ? why : `${why} (the app token does not have the usual xapp-<n>-A…-<n>-<secret> shape)`);
    }
    if (errors.length > 0) return { ok: false, error: errors.join(' · ') };
    // Both tokens must belong to the same app (else the socket of the app
    // token never sees this bot's channel).
    if (appId && id?.bot_id) {
      try {
        const info = await withTimeout(Promise.resolve(bot.bots.info({ bot: id.bot_id })), CALL_TIMEOUT_MS, 'bots.info');
        const botApp = str(info?.bot?.app_id);
        if (botApp && botApp !== appId) return { ok: false, error: describeSlackError(appMismatchError(botApp, appId)) };
      } catch (err) {
        if (!isScopeError(err)) return { ok: false, error: describeSlackError(err, { which: 'bot token' }) };
        // users:read missing: the app check is skipped (reported below by the status of a live connection).
      }
    }
    /** @type {any} */
    let ch;
    try {
      ch = (await withTimeout(Promise.resolve(bot.conversations.info({ channel: cfg.channelId })), CALL_TIMEOUT_MS, 'conversations.info'))
        ?.channel;
    } catch (err) {
      return { ok: false, error: describeSlackError(err, { which: 'bot token', channelId: cfg.channelId }) };
    }
    const botName = str(id?.user) || 'bot';
    const chName = str(ch?.name) || cfg.channelId;
    if (ch?.is_archived) return { ok: false, error: `Slack: channel #${chName} is archived` };
    if (ch?.is_member === false) {
      return { ok: false, error: `Slack: the bot @${botName} is not a member of #${chName} — run /invite @${botName} in the channel` };
    }
    return { ok: true, identity: `bot @${botName} · workspace ${str(id?.team) || '?'} · #${chName}` };
  }
}
