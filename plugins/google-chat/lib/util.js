/**
 * Small shared helpers: config parsing (service account, subscription, space),
 * ids, bounded caches, timeouts, and Google error → clear operator message.
 * No Google SDK import here (tests run without the deps).
 */

/** Subscription key of one connection: `orchId:connectorId`. @param {string} orchId @param {string} connectorId */
export function subKey(orchId, connectorId) {
  return `${orchId}:${connectorId}`;
}

/** @param {unknown} v @returns {string} trimmed string, or '' */
export function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

/** @param {unknown} err */
export function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Resource names
// ---------------------------------------------------------------------------

/** `spaces/<id>`. Ids are URL-safe base64-ish (`AAAAbCdEfGh`). */
export const SPACE_RE = /^spaces\/[A-Za-z0-9_-]{4,64}$/;
/** `projects/<project>/subscriptions/<subscription>` (domain-scoped projects `example.com:p` included). */
export const SUBSCRIPTION_RE = /^projects\/[a-z0-9.:-]{4,100}\/subscriptions\/[A-Za-z][A-Za-z0-9._~+%-]{2,254}$/;

/**
 * A space as the operator may paste it: `spaces/AAAA…`, the bare id, or a
 * Chat URL (`https://chat.google.com/room/AAAA…`, `…/dm/…`,
 * `https://mail.google.com/chat/u/0/#chat/space/AAAA…`). Null when no space
 * id can be read.
 * @param {unknown} v
 */
export function normalizeSpace(v) {
  const s = str(v);
  if (!s) return null;
  if (SPACE_RE.test(s)) return s;
  if (/^[A-Za-z0-9_-]{4,64}$/.test(s)) return `spaces/${s}`;
  const m = /(?:\/room\/|\/dm\/|\/space\/|\/spaces\/|\/app\/chat\/|#chat\/(?:space|dm)\/)([A-Za-z0-9_-]{4,64})(?:[/?#]|$)/.exec(s);
  return m ? `spaces/${m[1]}` : null;
}

/** `spaces/X/messages/Y` of THIS space. @param {string} space @param {unknown} name */
export function isMessageOf(space, name) {
  const n = str(name);
  return n.startsWith(`${space}/messages/`) && /^[A-Za-z0-9_.-]{1,128}$/.test(n.slice(space.length + 10));
}

/** `spaces/X/threads/Y` of THIS space. @param {string} space @param {unknown} name */
export function isThreadOf(space, name) {
  const n = str(name);
  return n.startsWith(`${space}/threads/`) && /^[A-Za-z0-9_.-]{1,128}$/.test(n.slice(space.length + 9));
}

/** The numeric id of `users/123…` (the stable Google user id), or null. @param {unknown} name */
export function userIdOf(name) {
  const m = /^users\/([0-9]{5,40})$/.exec(str(name));
  return m ? (m[1] ?? null) : null;
}

/**
 * Service account key, as pasted: the JSON file's content (newlines lost in
 * a single-line field are harmless: `private_key` carries escaped `\n`), or
 * the same JSON base64-encoded. The values are never echoed in an error.
 * @param {unknown} v
 * @returns {{ ok: true, credentials: { client_email: string, private_key: string, project_id?: string, private_key_id?: string } } | { ok: false, error: string }}
 */
export function parseServiceAccount(v) {
  let s = str(v);
  if (!s) return { ok: false, error: 'Google Chat: the service account key (JSON) is required' };
  if (!s.startsWith('{')) {
    try {
      const decoded = Buffer.from(s, 'base64').toString('utf8').trim();
      if (decoded.startsWith('{')) s = decoded;
    } catch {
      /* not base64: reported below */
    }
  }
  /** @type {any} */
  let j;
  try {
    j = JSON.parse(s);
  } catch {
    return {
      ok: false,
      error: 'Google Chat: the service account key is not valid JSON — paste the whole content of the .json key file (IAM › Service accounts › Keys)',
    };
  }
  if (!j || typeof j !== 'object' || (j.type !== undefined && j.type !== 'service_account')) {
    return { ok: false, error: 'Google Chat: the JSON is not a service account key ("type": "service_account" expected)' };
  }
  const email = str(j.client_email);
  let key = typeof j.private_key === 'string' ? j.private_key : '';
  // A key whose escaped newlines were doubled on the way (`\\n`) still parses.
  if (key && !key.includes('\n') && key.includes('\\n')) key = key.replace(/\\n/g, '\n');
  if (!email || !/@/.test(email)) return { ok: false, error: 'Google Chat: the service account key has no client_email' };
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) {
    return { ok: false, error: 'Google Chat: the service account key has no private_key (download a new JSON key)' };
  }
  return {
    ok: true,
    credentials: {
      client_email: email,
      private_key: key,
      ...(str(j.project_id) ? { project_id: str(j.project_id) } : {}),
      ...(str(j.private_key_id) ? { private_key_id: str(j.private_key_id) } : {}),
    },
  };
}

/**
 * Identity of a key for the caches (never the secret itself): the account
 * and the key id.
 * @param {{ client_email: string, private_key_id?: string, private_key: string }} c
 */
export function credentialsKey(c) {
  if (c.private_key_id) return `${c.client_email}#${c.private_key_id}`;
  // No key id (hand-built JSON): a short, non-reversible digest of the key.
  let h = 0;
  for (let i = 0; i < c.private_key.length; i += 1) h = (Math.imul(h, 31) + c.private_key.charCodeAt(i)) | 0;
  return `${c.client_email}#h${(h >>> 0).toString(36)}`;
}

/** The project of a subscription path. @param {string} subscription */
export function projectOf(subscription) {
  return /^projects\/([^/]+)\//.exec(subscription)?.[1] ?? '';
}

// ---------------------------------------------------------------------------
// Refusals, timeouts, caches
// ---------------------------------------------------------------------------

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
    timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out after ${ms} ms`), { code: 'ETIMEDOUT' })), ms);
    if (typeof timer === 'object' && timer && 'unref' in timer) timer.unref();
  });
  return /** @type {Promise<T>} */ (Promise.race([p, t])).finally(() => clearTimeout(timer));
}

/** `setTimeout` that does not keep the process alive. @param {() => void} fn @param {number} ms */
export function later(fn, ms) {
  const t = setTimeout(fn, ms);
  if (typeof t === 'object' && t && 'unref' in t) t.unref();
  return t;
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

/** Remember what was already logged: one warning per kind, not one per message. */
export class OnceLog {
  constructor(max = 500) {
    this.seen = new BoundedSet(max);
  }
  /** True the first time `key` is seen. @param {string} key */
  first(key) {
    return this.seen.add(key);
  }
}

// ---------------------------------------------------------------------------
// Google errors → clear reasons
// ---------------------------------------------------------------------------

/** gRPC status codes (Pub/Sub). */
export const GRPC = Object.freeze({
  CANCELLED: 1,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  UNAUTHENTICATED: 16,
});

/**
 * A normalized view of a Google failure, from either transport:
 *  - REST (gaxios): HTTP status + `error: { status, message }` body, or an
 *    OAuth token error (`invalid_grant`, `invalid_client`…);
 *  - gRPC (Pub/Sub): numeric `code` + `details`.
 * @param {unknown} err
 * @returns {{ http: number | null, grpc: number | null, status: string, oauth: string, message: string, net: string }}
 */
export function googleError(err) {
  const e = /** @type {any} */ (err ?? {});
  const data = e.response?.data;
  const body = data && typeof data === 'object' ? data : null;
  const apiErr = body && typeof body.error === 'object' && body.error ? body.error : null;
  const oauth = body && typeof body.error === 'string' ? body.error : '';
  const httpStatus = typeof e.response?.status === 'number' ? e.response.status : typeof e.status === 'number' ? e.status : null;
  const grpc = typeof e.code === 'number' && !e.response && httpStatus === null ? e.code : null;
  const net = typeof e.code === 'string' && /^(E[A-Z_]+|UND_ERR\w*|TimeoutError|AbortError)$/.test(e.code) ? e.code : '';
  const message = str(apiErr?.message) || str(body?.error_description) || str(e.details) || errMessage(err);
  return { http: grpc === null ? httpStatus : null, grpc, status: str(apiErr?.status), oauth, message, net };
}

/** Is the private key itself unreadable (bad PEM)? @param {unknown} err */
function isBadKey(err) {
  const e = /** @type {any} */ (err ?? {});
  return /^ERR_OSSL/.test(String(e.code ?? '')) || /DECODER routines|PEM|asn1|private key/i.test(errMessage(err));
}

/** @param {string} s @param {number} n */
function clip(s, n = 160) {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/**
 * A gRPC call whose credentials could not be minted: grpc-js reports the
 * token refresh failure (`invalid_grant`…) as status 2 UNKNOWN « Getting
 * metadata from plugin failed with error: invalid_grant: … ».
 * @param {ReturnType<typeof googleError>} g
 */
function grpcTokenFailure(g) {
  return g.grpc !== null && /invalid_grant|invalid_client|unauthorized_client|Getting metadata from plugin failed/i.test(g.message);
}

/**
 * Credentials that Google rejects for good: the key is unreadable, deleted,
 * or the service account is gone/disabled. Only a new key fixes it.
 * @param {unknown} err
 */
export function isAuthError(err) {
  const g = googleError(err);
  return (
    isBadKey(err) ||
    g.oauth === 'invalid_grant' ||
    g.oauth === 'invalid_client' ||
    g.oauth === 'unauthorized_client' ||
    g.http === 401 ||
    g.grpc === GRPC.UNAUTHENTICATED ||
    grpcTokenFailure(g)
  );
}

/** The Chat API answered « app not found » / « API disabled »: the GCP project is not set up. @param {unknown} err */
export function isProjectSetupError(err) {
  const g = googleError(err);
  return (g.http === 403 && /Chat app not found|has not been used|is disabled|SERVICE_DISABLED/i.test(g.message)) || g.status === 'SERVICE_DISABLED';
}

/** Rate limited (HTTP 429 / RESOURCE_EXHAUSTED). @param {unknown} err */
export function isRateLimited(err) {
  const g = googleError(err);
  return g.http === 429 || g.status === 'RESOURCE_EXHAUSTED' || g.grpc === GRPC.RESOURCE_EXHAUSTED;
}

/** Worth retrying the same request (idempotent calls only). @param {unknown} err */
export function isTransient(err) {
  const g = googleError(err);
  if (isRateLimited(err)) return true;
  if (g.http !== null) return g.http === 500 || g.http === 502 || g.http === 503 || g.http === 504;
  if (g.grpc !== null) return /** @type {number[]} */ ([GRPC.UNAVAILABLE, GRPC.DEADLINE_EXCEEDED, GRPC.INTERNAL, GRPC.CANCELLED]).includes(g.grpc);
  return Boolean(g.net);
}

/**
 * Operator-facing reason, never a secret.
 * @param {unknown} err
 * @param {{ space?: string, subscription?: string, account?: string }} [ctx]
 * @returns {string}
 */
export function describeGoogleError(err, ctx = {}) {
  const own = /** @type {{ gchatReason?: unknown }} */ (err ?? {}).gchatReason;
  if (typeof own === 'string') return own;
  const g = googleError(err);
  const who = ctx.account ? ` (${ctx.account})` : '';
  if (isBadKey(err)) {
    return 'Google Chat: the private_key of the service account JSON cannot be read — download a new JSON key';
  }
  if (g.oauth === 'invalid_grant' || g.oauth === 'invalid_client' || g.oauth === 'unauthorized_client') {
    return `Google Chat: the service account key${who} was rejected (${g.oauth}: ${clip(g.message, 100)}) — the key was deleted, the account disabled, or the server clock is wrong`;
  }
  if (grpcTokenFailure(g)) {
    const why = /(invalid_grant|invalid_client|unauthorized_client)[^]*$/i.exec(g.message)?.[0] ?? g.message;
    return `Google Chat: the service account key${who} was rejected (${clip(why, 100)}) — the key was deleted, the account disabled, or the server clock is wrong`;
  }
  if (g.http === 401 || g.grpc === GRPC.UNAUTHENTICATED) {
    return `Google Chat: the service account key${who} is not accepted (unauthenticated) — create a new JSON key`;
  }
  if (g.grpc !== null) {
    const sub = ctx.subscription ? ` ${ctx.subscription}` : '';
    switch (g.grpc) {
      case GRPC.NOT_FOUND:
        return `Pub/Sub: subscription${sub} not found — check its full name (projects/<project>/subscriptions/<name>)`;
      case GRPC.PERMISSION_DENIED:
        return `Pub/Sub: the service account${who} may not pull from subscription${sub} — grant it the role Pub/Sub Subscriber on the subscription (${clip(g.message, 100)})`;
      case GRPC.RESOURCE_EXHAUSTED:
        return 'Pub/Sub: quota exceeded, retrying later';
      case GRPC.UNAVAILABLE:
      case GRPC.DEADLINE_EXCEEDED:
        return `Pub/Sub: network error (${clip(g.message, 100)})`;
      case GRPC.FAILED_PRECONDITION:
        return `Pub/Sub: ${clip(g.message)} — is the Pub/Sub API enabled and billing active on the project?`;
      default:
        return `Pub/Sub: ${clip(g.message)}`;
    }
  }
  if (isProjectSetupError(err)) {
    return /Chat app not found/i.test(g.message)
      ? "Google Chat: no Chat app is configured in this service account's project — Google Chat API › Configuration (name, avatar, Cloud Pub/Sub connection)"
      : `Google Chat: the Google Chat API is not enabled in this service account's project (${clip(g.message, 100)})`;
  }
  if (isRateLimited(err)) return 'Google Chat: rate limited, retry in a few seconds';
  if (g.http === 404) {
    const sp = ctx.space ? ` ${ctx.space}` : '';
    return `Google Chat: space${sp} not found, or the Chat app is not a member of it — add the app to the space (@mention it, or Apps & integrations)`;
  }
  if (g.http === 403) {
    return `Google Chat: permission denied${ctx.space ? ` on ${ctx.space}` : ''} (${clip(g.message, 120)})`;
  }
  if (g.http !== null) return `Google Chat: HTTP ${g.http} (${clip(g.message)})`;
  if (g.net) return `Google Chat: network error (${clip(g.message, 100)})`;
  return `Google Chat: ${clip(g.message)}`;
}
