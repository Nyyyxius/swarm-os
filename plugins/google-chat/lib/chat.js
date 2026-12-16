/**
 * Minimal Google Chat REST client (app authentication, scope `chat.bot`).
 *
 * It sits on an injected `request(opts)` (index.js passes a google-auth-library
 * `JWT.request`) so that tests run without the SDK. Only the five calls the
 * connector needs, every resource name validated before it becomes a URL
 * path (an id handed by an agent can never escape `spaces/<id>/…`).
 *
 * Retries: a create carries a `requestId` (Chat returns the SAME message for a
 * repeated id), so 429 / 5xx / network failures are retried without risk of a
 * duplicate post; reads and patches are idempotent too. A retry is only
 * started if it can END within `budgetMs` (one attempt may last
 * `attemptTimeoutMs`): the provider's own deadline is longer, so a request
 * never posts after the caller was told it failed.
 */

import { SPACE_RE, isTransient, later, str } from './util.js';

const BASE = 'https://chat.googleapis.com/v1/';
const MESSAGE_RE = /^spaces\/[A-Za-z0-9_-]{4,64}\/messages\/[A-Za-z0-9_.-]{1,128}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The plugin writes `text` in the Chat syntax (`*bold*`, `_italic_`,
 * `<url|label>`). A Chat app's default syntax is a console setting, and
 * newly created apps default to Markdown (where `*x*` is italic, a label
 * with a space breaks `<url|label>` and single newlines are joined): the
 * syntax is therefore always stated.
 */
export const MARKUP_SYNTAX = 'MARKUP_SYNTAX_CHAT';

/** @param {Record<string, unknown>} body */
function withSyntax(body) {
  return typeof body.text === 'string' && body.markupSyntax === undefined ? { ...body, markupSyntax: MARKUP_SYNTAX } : body;
}

/**
 * @typedef {{ url: string, method: 'GET' | 'POST' | 'PATCH', params?: Record<string, string>, data?: unknown }} RequestOpts
 * @typedef {(opts: RequestOpts) => Promise<{ data?: any }>} RequestFn
 */

/** @param {string} what @param {string} name */
function badName(what, name) {
  return Object.assign(new Error(`invalid ${what} name ${String(name).slice(0, 80)}`), { badName: true });
}

export class ChatClient {
  /**
   * @param {RequestFn} request
   * @param {{ token?: () => Promise<unknown>, retries?: number, retryDelaysMs?: number[], budgetMs?: number, attemptTimeoutMs?: number, now?: () => number }} [opts]
   */
  constructor(request, opts = {}) {
    this.request = request;
    this.getToken = opts.token ?? null;
    this.retries = opts.retries ?? 2;
    this.delays = opts.retryDelaysMs ?? [1000, 3000];
    this.budgetMs = opts.budgetMs ?? 25_000;
    this.attemptTimeoutMs = opts.attemptTimeoutMs ?? 15_000;
    this.now = opts.now ?? (() => Date.now());
  }

  /** @param {RequestOpts} o */
  async call(o) {
    const start = this.now();
    for (let attempt = 0; ; attempt += 1) {
      try {
        const r = await this.request(o);
        return r?.data ?? {};
      } catch (err) {
        if (attempt >= this.retries || !isTransient(err)) throw err;
        const ms = this.delays[attempt] ?? this.delays[this.delays.length - 1] ?? 1000;
        // No retry that could still be running when the caller gives up.
        if (this.now() - start + ms + this.attemptTimeoutMs > this.budgetMs) throw err;
        await new Promise((resolve) => later(() => resolve(undefined), ms));
      }
    }
  }

  /** Proves the key: an access token for `chat.bot` (Google checks the signature). */
  async token() {
    if (!this.getToken) return true;
    await this.getToken();
    return true;
  }

  /** @param {string} space `spaces/X` */
  getSpace(space) {
    if (!SPACE_RE.test(space)) throw badName('space', space);
    return this.call({ url: BASE + space, method: 'GET' });
  }

  /** @param {string} name `spaces/X/messages/Y` */
  getMessage(name) {
    if (!MESSAGE_RE.test(name)) throw badName('message', name);
    return this.call({ url: BASE + name, method: 'GET' });
  }

  /**
   * @param {string} space
   * @param {Record<string, unknown>} body Message resource (`text`, `cardsV2`, `thread`, `privateMessageViewer`…)
   * @param {{ requestId?: string, replyOption?: string, threadKey?: string }} [o]
   */
  createMessage(space, body, o = {}) {
    if (!SPACE_RE.test(space)) throw badName('space', space);
    /** @type {Record<string, string>} */
    const params = {};
    if (o.requestId && REQUEST_ID_RE.test(o.requestId)) params.requestId = o.requestId;
    if (o.replyOption) params.messageReplyOption = o.replyOption;
    const b = withSyntax(body);
    const data = o.threadKey ? { ...b, thread: { ...(/** @type {object} */ (b.thread) ?? {}), threadKey: o.threadKey } } : b;
    return this.call({ url: `${BASE}${space}/messages`, method: 'POST', params, data });
  }

  /**
   * @param {string} name `spaces/X/messages/Y`
   * @param {Record<string, unknown>} body
   * @param {string} updateMask e.g. `cardsV2` or `text,cardsV2`
   */
  patchMessage(name, body, updateMask) {
    if (!MESSAGE_RE.test(name)) throw badName('message', name);
    // `markupSyntax` goes in the body with `text`, never in the mask (refused).
    return this.call({ url: BASE + name, method: 'PATCH', params: { updateMask: str(updateMask) || 'text' }, data: withSyntax(body) });
  }
}

/** A short random id for `requestId` / `threadKey`. */
export function randomId(prefix = 'swarm') {
  const r = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  return `${prefix}-${r}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}
