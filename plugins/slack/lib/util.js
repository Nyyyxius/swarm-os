/**
 * Small shared helpers: bounded caches, ids, timeouts and Slack error → clear
 * operator message. No Slack SDK import here (tests run without the deps).
 */

/** Subscription key of one connection: `orchId:connectorId`. */
export function subKey(orchId, connectorId) {
  return `${orchId}:${connectorId}`;
}

/** @param {unknown} v @returns {string} trimmed string, or '' */
export function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

/** Slack message timestamp (`1712345678.123456`). */
const TS_RE = /^\d{9,11}\.\d{1,7}$/;
export function isTs(v) {
  return typeof v === 'string' && TS_RE.test(v);
}

/** Public (`C…`) or private (`G…`, older) channel id. DMs (`D…`) are not supported. */
export const CHANNEL_ID_RE = /^[CG][A-Z0-9]{6,}$/;

/**
 * The Slack app id carried by an app-level token: `xapp-<n>-<APP_ID>-<n>-<secret>`.
 * Null when the token does not have that shape (the pool then keys by token).
 * @param {string} appToken
 */
export function appIdFromToken(appToken) {
  const m = /^xapp-\d+-(A[A-Z0-9]{4,})-/.exec(String(appToken ?? ''));
  return m ? (m[1] ?? null) : null;
}

/** The `app_id` query parameter of an `apps.connections.open` URL, or null. @param {unknown} url */
export function appIdFromSocketUrl(url) {
  const m = /[?&]app_id=(A[A-Z0-9]{4,})/.exec(String(url ?? ''));
  return m ? (m[1] ?? null) : null;
}

/** Error for a bot token that belongs to another Slack app than the app token. */
export function appMismatchError(botAppId, appId) {
  return Object.assign(new Error('app_mismatch'), {
    data: { error: 'app_mismatch' },
    slackReason: `Slack: the bot token and the app token do not belong to the same Slack app (bot token: app ${botAppId}, app token: app ${appId}) — use the tokens of one app`,
  });
}

/**
 * Remember what was already logged: a missing scope on an optional call is
 * worth ONE warning, not one per message.
 */
export class OnceLog {
  constructor(max = 500) {
    this.seen = new BoundedSet(max);
  }
  /** True the first time `key` is seen. @param {string} key */
  first(key) {
    return this.seen.add(key);
  }
}

/** Slack user ids: `U…` or (Enterprise Grid) `W…`. */
export const USER_ID_RE = /^[UW][A-Z0-9]{6,}$/;

/**
 * A deliberate refusal: the host forwards the message to the agent and does
 * NOT count it as a plugin crash (docs/plugins.md §6.5).
 * @param {string} code @param {string} message
 */
export function refusal(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { connectorRefusal: true, code });
}

/**
 * Race `p` against a timer. Never leaves the timer running.
 * @template T @param {Promise<T>} p @param {number} ms @param {string} what
 * @returns {Promise<T>}
 */
export function withTimeout(p, ms, what) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const t = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    if (typeof timer === 'object' && timer && 'unref' in timer) timer.unref();
  });
  return /** @type {Promise<T>} */ (Promise.race([p, t])).finally(() => clearTimeout(timer));
}

/** Insertion-ordered set with a size cap (oldest evicted). */
export class BoundedSet {
  /** @param {number} max */
  constructor(max) {
    this.max = max;
    /** @type {Set<string>} */
    this.items = new Set();
  }
  /** @param {string} v */
  has(v) {
    return this.items.has(v);
  }
  /** Add; returns false when it was already there. @param {string} v */
  add(v) {
    if (this.items.has(v)) return false;
    this.items.add(v);
    if (this.items.size > this.max) {
      const oldest = this.items.values().next().value;
      if (oldest !== undefined) this.items.delete(oldest);
    }
    return true;
  }
  get size() {
    return this.items.size;
  }
}

/** Insertion-ordered map with a size cap (oldest evicted). @template V */
export class BoundedMap {
  /** @param {number} max */
  constructor(max) {
    this.max = max;
    /** @type {Map<string, V>} */
    this.items = new Map();
  }
  /** @param {string} k */
  get(k) {
    return this.items.get(k);
  }
  /** @param {string} k */
  has(k) {
    return this.items.has(k);
  }
  /** @param {string} k @param {V} v */
  set(k, v) {
    this.items.delete(k);
    this.items.set(k, v);
    if (this.items.size > this.max) {
      const oldest = this.items.keys().next().value;
      if (oldest !== undefined) this.items.delete(oldest);
    }
  }
  /** @param {string} k */
  delete(k) {
    return this.items.delete(k);
  }
  get size() {
    return this.items.size;
  }
}

/**
 * The Slack error code of a Web API / Socket Mode failure: `data.error` for a
 * platform error (`invalid_auth`, `missing_scope`…), else the SDK code
 * (`slack_webapi_request_error`…), else null.
 * @param {unknown} err @returns {string | null}
 */
export function slackErrorCode(err) {
  if (!err || typeof err !== 'object') return null;
  const e = /** @type {{ data?: { error?: unknown }, code?: unknown }} */ (err);
  if (e.data && typeof e.data.error === 'string') return e.data.error;
  return typeof e.code === 'string' ? e.code : null;
}

/** The scope Slack reports as missing (`data.needed`), if any. @param {unknown} err */
function neededScope(err) {
  const d = /** @type {{ data?: { needed?: unknown } }} */ (err ?? {}).data;
  return d && typeof d.needed === 'string' ? d.needed : null;
}

/** Errors that a retry will not fix (the operator must change the config). */
const PERMANENT = new Set([
  'app_mismatch',
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'user_removed_from_team',
  'team_disabled',
  'not_allowed_token_type',
  'missing_scope',
  'no_permission',
  'ekm_access_denied',
]);

/** @param {unknown} err */
export function isPermanentSlackError(err) {
  const code = slackErrorCode(err);
  return code != null && PERMANENT.has(code);
}

/**
 * Operator-facing reason, never a secret. `which` names the token involved.
 * @param {unknown} err
 * @param {{ which?: 'app token' | 'bot token', channelId?: string }} [ctx]
 * @returns {string}
 */
export function describeSlackError(err, ctx = {}) {
  const own = /** @type {{ slackReason?: unknown }} */ (err ?? {}).slackReason;
  if (typeof own === 'string') return own;
  const code = slackErrorCode(err);
  const which = ctx.which ?? 'token';
  const ch = ctx.channelId ? ` ${ctx.channelId}` : '';
  switch (code) {
    case 'invalid_auth':
    case 'not_authed':
      return `Slack: the ${which} is invalid (${code})`;
    case 'account_inactive':
    case 'token_revoked':
    case 'token_expired':
      return `Slack: the ${which} was revoked or the app was uninstalled (${code})`;
    case 'not_allowed_token_type':
      return which === 'app token'
        ? 'Slack: the app token must be an app-level token (xapp-) with the connections:write scope'
        : 'Slack: the bot token must be a bot token (xoxb-)';
    case 'missing_scope': {
      const needed = neededScope(err);
      return `Slack: missing scope${needed ? ` ${needed}` : ''} on the ${which} — add it in the app settings and reinstall the app`;
    }
    case 'channel_not_found':
      return `Slack: channel${ch} not found — check the id; for a private channel, invite the bot first (/invite @bot)`;
    case 'not_in_channel':
      return `Slack: the bot is not a member of channel${ch} — run /invite @bot in the channel`;
    case 'is_archived':
      return `Slack: channel${ch} is archived`;
    case 'ratelimited':
    case 'slack_webapi_rate_limited_error': {
      const after = /** @type {{ retryAfter?: unknown }} */ (err ?? {}).retryAfter;
      return typeof after === 'number' ? `Slack: rate limited, retry in ${after} s` : 'Slack: rate limited, retry later';
    }
    case 'team_disabled':
    case 'user_removed_from_team':
      return `Slack: the workspace or the bot user is disabled (${code})`;
    case 'slack_webapi_request_error':
      return `Slack: network error (${errMessage(err)})`;
    default:
      return `Slack: ${code ?? errMessage(err)}`;
  }
}

/** @param {unknown} err */
export function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/** Is this a missing-scope / permission error (an optional feature is off, the connection is fine)? @param {unknown} err */
export function isScopeError(err) {
  const code = slackErrorCode(err);
  return code === 'missing_scope' || code === 'no_permission';
}

/** Errors that mean the CONNECTION is broken (token, channel), not just one call. @param {unknown} err */
export function isConnectionBreaking(err) {
  const code = slackErrorCode(err);
  return (
    code === 'invalid_auth' ||
    code === 'not_authed' ||
    code === 'account_inactive' ||
    code === 'token_revoked' ||
    code === 'token_expired' ||
    code === 'not_allowed_token_type' ||
    code === 'team_disabled' ||
    code === 'user_removed_from_team' ||
    code === 'not_in_channel' ||
    code === 'channel_not_found' ||
    code === 'is_archived'
  );
}
