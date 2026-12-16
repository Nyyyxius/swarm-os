// Test doubles for the Google SDKs and the host subscription.
//
// The plugin takes `createChat(credentials)`, `openSubscription(name, creds)`
// and `checkSubscription(name, creds)` factories (index.js passes the real
// google-auth-library / @google-cloud/pubsub ones), so the tests never load
// the Google SDKs: a FakeStream is an event emitter whose `deliver()` plays a
// Pub/Sub message exactly like the SDK does (`data` Buffer, `ack`, `nack`),
// and a fake Chat client is a set of vi.fn() returning Chat-shaped resources.

import { vi } from 'vitest';
import { GoogleChatConnectorProvider } from '../lib/provider.js';

let counter = 0;
export function nextId() {
  counter += 1;
  return counter;
}

/** A gaxios-shaped REST error. */
export function httpError(status, message = 'error', extra = {}) {
  return Object.assign(new Error(message), {
    status,
    response: { status, data: { error: { code: status, message, status: extra.status ?? '' } } },
    ...extra,
  });
}

/** An OAuth token error (key deleted, account gone). */
export function grantError() {
  return Object.assign(new Error('invalid_grant: Invalid grant: account not found'), {
    status: 400,
    response: { status: 400, data: { error: 'invalid_grant', error_description: 'Invalid grant: account not found' } },
  });
}

/** A gRPC-shaped Pub/Sub error. */
export function grpcError(code, details = 'grpc error') {
  return Object.assign(new Error(`${code} ${details}`), { code, details });
}

/**
 * A deleted key / disabled account on a gRPC call, as grpc-js really reports
 * it: status 2 UNKNOWN « Getting metadata from plugin failed … invalid_grant ».
 */
export function grpcTokenError() {
  return grpcError(2, 'Getting metadata from plugin failed with error: invalid_grant: Invalid grant: account not found');
}

export class FakeStream {
  constructor(name, credentials) {
    this.name = name;
    this.credentials = credentials;
    /** @type {Map<string, Function[]>} */
    this.handlers = new Map();
    this.close = vi.fn(async () => {});
  }
  on(ev, cb) {
    if (!this.handlers.has(ev)) this.handlers.set(ev, []);
    this.handlers.get(ev).push(cb);
  }
  emit(ev, ...a) {
    return (this.handlers.get(ev) ?? []).map((cb) => cb(...a));
  }
  /** Play a Pub/Sub message carrying `event` (an object, or a raw string). Resolves when handled. */
  async deliver(event, { id, publishTime } = {}) {
    const m = {
      id: id ?? `ps-${nextId()}`,
      data: Buffer.from(typeof event === 'string' ? event : JSON.stringify(event)),
      publishTime: publishTime ?? new Date(),
      attributes: {},
      ack: vi.fn(),
      nack: vi.fn(),
    };
    await Promise.all(this.emit('message', m));
    return m;
  }
}

export function fakeChat() {
  return {
    token: vi.fn(async () => 'access-token'),
    getSpace: vi.fn(async (s) => ({ name: s, spaceType: 'SPACE', displayName: `Space ${s.slice(7)}` })),
    getMessage: vi.fn(async (n) => ({ name: n, thread: { name: `${n.split('/messages/')[0]}/threads/T${n.split('/messages/')[1]}` } })),
    createMessage: vi.fn(async (space, body) => {
      const id = nextId();
      return { name: `${space}/messages/M${id}`, thread: { name: body?.thread?.name ?? `${space}/threads/T${id}` } };
    }),
    patchMessage: vi.fn(async () => ({})),
  };
}

export function silentLog() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** Provider + recorded fakes. One fake Chat client per service account e-mail. */
export function harness(overrides = {}) {
  /** @type {FakeStream[]} */
  const streams = [];
  /** @type {Map<string, ReturnType<typeof fakeChat>>} */
  const chats = new Map();
  const deps = {
    log: silentLog(),
    createChat: vi.fn((c) => {
      let w = chats.get(c.client_email);
      if (!w) {
        w = fakeChat();
        chats.set(c.client_email, w);
      }
      return w;
    }),
    openSubscription: vi.fn((name, c) => {
      const s = new FakeStream(name, c);
      streams.push(s);
      return s;
    }),
    checkSubscription: vi.fn(async () => ({ canConsume: true })),
    reverifyMs: 0,
    restartBaseMs: 60_000,
    maxBacklogMinutes: () => 60,
    unknownUserNotice: () => true,
    ...overrides,
  };
  const provider = new GoogleChatConnectorProvider(deps);
  return { deps, streams, chats, provider, chat: (email = SA_A_EMAIL) => chats.get(email) };
}

/** A host subscription: allow-list `allowed`, records every push. */
export function fakeSub(orchId, connectorId, { allowed = [ALICE.id], decide } = {}) {
  const pushes = [];
  const sub = {
    orchestratorId: orchId,
    connectorId,
    connectorType: 'google_chat',
    getLeadSessionId: () => 'lead',
    notifyLead: vi.fn(),
    isAuthorAllowed: vi.fn((id) => allowed.includes(id)),
    pushToLeadInbox: vi.fn((content, meta) => {
      if (!allowed.includes(meta?.authorId)) return { delivered: false, reason: 'not_allowed' };
      pushes.push({ content, meta });
      return { delivered: true };
    }),
    tryResolveApproval: vi.fn(decide ?? (() => ({ consumed: false }))),
  };
  return { sub, pushes };
}

export function binding(orchId, connectorId, config) {
  return { orchId, connectorId, type: 'google_chat', config };
}

const PEM = '-----BEGIN PRIVATE KEY-----\nMIIBfake\n-----END PRIVATE KEY-----\n';
export const SA_A_EMAIL = 'swarm-bot@proj-a.iam.gserviceaccount.com';
export const SA_B_EMAIL = 'other-bot@proj-b.iam.gserviceaccount.com';
export const SA_A = JSON.stringify({ type: 'service_account', project_id: 'proj-a', private_key_id: 'kA', private_key: PEM, client_email: SA_A_EMAIL });
export const SA_B = JSON.stringify({ type: 'service_account', project_id: 'proj-b', private_key_id: 'kB', private_key: PEM, client_email: SA_B_EMAIL });

export const SUB_A = 'projects/proj-a/subscriptions/chat-events';
export const SUB_B = 'projects/proj-b/subscriptions/chat-events';
export const SPACE_1 = 'spaces/AAAAspace1';
export const SPACE_2 = 'spaces/AAAAspace2';

export const CFG_1 = { serviceAccountJson: SA_A, subscription: SUB_A, space: SPACE_1 };
export const CFG_2 = { serviceAccountJson: SA_A, subscription: SUB_A, space: SPACE_2 };
export const CFG_B = { serviceAccountJson: SA_B, subscription: SUB_B, space: SPACE_1 };

export const ALICE = { id: '111111111111111111111', name: 'Alice' };
export const BOB = { id: '222222222222222222222', name: 'Bob' };

/** A classic Chat MESSAGE event. */
export function messageEvent({
  space = SPACE_1,
  user = ALICE,
  text = 'hello',
  argumentText,
  name,
  thread,
  threadReply = false,
  bot = false,
  attachment,
  spaceType = 'SPACE',
} = {}) {
  const id = nextId();
  const msgName = name ?? `${space}/messages/m${id}.m${id}`;
  return {
    type: 'MESSAGE',
    eventTime: new Date().toISOString(),
    space: { name: space, spaceType, displayName: 'Ops' },
    user: { name: `users/${user.id}`, displayName: user.name, type: bot ? 'BOT' : 'HUMAN' },
    message: {
      name: msgName,
      sender: { name: `users/${user.id}`, displayName: user.name, email: `${user.name.toLowerCase()}@acme.test`, type: bot ? 'BOT' : 'HUMAN' },
      text,
      ...(argumentText !== undefined ? { argumentText } : {}),
      thread: { name: thread ?? `${space}/threads/m${id}` },
      threadReply,
      space: { name: space },
      ...(attachment ? { attachment } : {}),
    },
  };
}

/** A classic CARD_CLICKED event on `card`. */
export function clickEvent(card, decision, { user = ALICE, approvalId = 'ap_1', space = SPACE_1, fn = 'swarm_approval', bot = false } = {}) {
  return {
    type: 'CARD_CLICKED',
    eventTime: `${new Date().toISOString()}#${nextId()}`,
    space: { name: space, spaceType: 'SPACE' },
    user: { name: `users/${user.id}`, displayName: user.name, type: bot ? 'BOT' : 'HUMAN' },
    message: { name: card, thread: { name: `${space}/threads/approval` } },
    action: {
      actionMethodName: fn,
      parameters: [
        { key: 'approvalId', value: approvalId },
        { key: 'decision', value: decision },
      ],
    },
    common: { invokedFunction: fn, parameters: { approvalId, decision } },
  };
}

/** Let fire-and-forget promises settle. */
export const flush = () => new Promise((r) => setTimeout(r, 0));
