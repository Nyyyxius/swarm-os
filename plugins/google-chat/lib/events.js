/**
 * Google Chat interaction events, as published on the app's Pub/Sub topic,
 * normalized into one shape. Two envelopes exist:
 *
 *  - a classic Chat app: `{ type: 'MESSAGE' | 'CARD_CLICKED' | 'ADDED_TO_SPACE'
 *    | 'REMOVED_FROM_SPACE' | 'APP_COMMAND', eventTime, space, message, user,
 *    action: { actionMethodName, parameters: [{ key, value }] },
 *    common: { invokedFunction, parameters: { k: v } } }`;
 *  - a Google Workspace add-on that extends Chat: `{ commonEventObject:
 *    { invokedFunction, parameters }, chat: { user, eventTime, messagePayload
 *    | buttonClickedPayload | addedToSpacePayload | removedFromSpacePayload
 *    | appCommandPayload: { space, message } } }`.
 *
 * Nothing here trusts the payload: every field is type-checked, an unknown
 * shape is `ignored`.
 */

import { SPACE_RE, str, userIdOf } from './util.js';

/**
 * @typedef {{
 *   id: string | null,
 *   resource: string,
 *   displayName: string,
 *   email: string,
 *   isBot: boolean,
 * }} ChatUser
 *
 * @typedef {{
 *   kind: 'message' | 'click' | 'added' | 'removed' | 'ignored',
 *   eventTime: string,
 *   space: string,
 *   spaceType: string,
 *   spaceName: string,
 *   isDm: boolean,
 *   user: ChatUser | null,
 *   message: any,
 *   messageName: string,
 *   threadName: string,
 *   threadReply: boolean,
 *   text: string,
 *   action: { fn: string, params: Record<string, string> } | null,
 * }} ChatEvent
 */

/** @param {any} u @returns {ChatUser | null} */
function userOf(u) {
  if (!u || typeof u !== 'object') return null;
  const resource = str(u.name);
  return {
    id: userIdOf(resource),
    resource,
    displayName: str(u.displayName),
    email: str(u.email),
    isBot: u.type === 'BOT',
  };
}

/** `[{ key, value }]` or `{ k: v }` → `{ k: v }` (strings only). @param {unknown} p */
function paramsOf(p) {
  /** @type {Record<string, string>} */
  const out = {};
  if (Array.isArray(p)) {
    for (const kv of p) if (kv && typeof kv.key === 'string' && typeof kv.value === 'string') out[kv.key] = kv.value;
  } else if (p && typeof p === 'object') {
    for (const [k, v] of Object.entries(p)) if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/** @param {any} space */
function spaceTypeOf(space) {
  const t = str(space?.spaceType) || str(space?.type);
  return t;
}

/**
 * @param {unknown} raw the parsed JSON of a Pub/Sub message
 * @returns {ChatEvent}
 */
export function parseChatEvent(raw) {
  const e = /** @type {any} */ (raw && typeof raw === 'object' ? raw : {});
  /** @type {ChatEvent} */
  const ev = {
    kind: 'ignored',
    eventTime: '',
    space: '',
    spaceType: '',
    spaceName: '',
    isDm: false,
    user: null,
    message: null,
    messageName: '',
    threadName: '',
    threadReply: false,
    text: '',
    action: null,
  };

  /** @type {any} */
  let space = null;
  /** @type {any} */
  let message = null;
  /** @type {any} */
  let user = null;
  let type = '';
  /** @type {{ fn: string, params: Record<string, string> } | null} */
  let action = null;

  if (e.chat && typeof e.chat === 'object') {
    // Workspace add-on envelope.
    const c = e.chat;
    user = c.user;
    ev.eventTime = str(c.eventTime);
    const payload =
      (c.messagePayload && ['MESSAGE', c.messagePayload]) ||
      (c.appCommandPayload && ['MESSAGE', c.appCommandPayload]) ||
      (c.buttonClickedPayload && ['CARD_CLICKED', c.buttonClickedPayload]) ||
      (c.addedToSpacePayload && ['ADDED_TO_SPACE', c.addedToSpacePayload]) ||
      (c.removedFromSpacePayload && ['REMOVED_FROM_SPACE', c.removedFromSpacePayload]) ||
      null;
    if (payload) {
      type = payload[0];
      space = payload[1]?.space;
      message = payload[1]?.message ?? null;
    }
    if (type === 'CARD_CLICKED') {
      const fn = str(e.commonEventObject?.invokedFunction);
      action = { fn, params: paramsOf(e.commonEventObject?.parameters) };
    }
  } else {
    // Classic Chat app envelope.
    type = str(e.type);
    space = e.space;
    message = e.message ?? null;
    user = e.user;
    ev.eventTime = str(e.eventTime);
    if (type === 'CARD_CLICKED') {
      const fn = str(e.common?.invokedFunction) || str(e.action?.actionMethodName);
      const params = { ...paramsOf(e.action?.parameters), ...paramsOf(e.common?.parameters) };
      action = { fn, params };
    }
  }

  const spaceName = str(space?.name) || str(message?.space?.name);
  if (!SPACE_RE.test(spaceName)) return ev;
  ev.space = spaceName;
  ev.spaceType = spaceTypeOf(space ?? message?.space);
  ev.spaceName = str(space?.displayName);
  ev.isDm = ev.spaceType === 'DIRECT_MESSAGE' || ev.spaceType === 'DM' || space?.singleUserBotDm === true;

  const msg = message && typeof message === 'object' ? message : null;
  ev.message = msg;
  ev.messageName = str(msg?.name);
  ev.threadName = str(msg?.thread?.name);
  ev.threadReply = msg?.threadReply === true;
  // `argumentText` is the text without the app's own @mention.
  const arg = typeof msg?.argumentText === 'string' ? msg.argumentText : null;
  ev.text = (arg !== null && arg.trim() ? arg : typeof msg?.text === 'string' ? msg.text : '').trim();
  // The author of a message is its sender; for a click, the clicker (`user`).
  ev.user = type === 'CARD_CLICKED' || !msg ? userOf(user) : (userOf(msg.sender) ?? userOf(user));

  switch (type) {
    case 'MESSAGE':
    case 'APP_COMMAND':
      ev.kind = 'message';
      break;
    case 'CARD_CLICKED':
      ev.kind = 'click';
      ev.action = action;
      break;
    case 'ADDED_TO_SPACE':
      ev.kind = 'added';
      break;
    case 'REMOVED_FROM_SPACE':
      ev.kind = 'removed';
      break;
    default:
      ev.kind = 'ignored';
  }
  return ev;
}

/**
 * Decode a Pub/Sub message body. Null when it is not a JSON object (an
 * unrelated publisher on the topic, a test message…).
 * @param {unknown} data Buffer | string
 */
export function decodePubSubData(data) {
  try {
    const s = Buffer.isBuffer(data) ? data.toString('utf8') : typeof data === 'string' ? data : '';
    if (!s || s.length > 1_000_000) return null;
    const j = JSON.parse(s);
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}
