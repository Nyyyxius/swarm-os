// Test doubles for the Slack SDKs and the host subscription.
//
// The plugin takes `createSocket(appToken)` / `createWeb(token)` factories
// (index.js passes the real SocketModeClient / WebClient), so the tests never
// load @slack/*: a FakeSocket is an event emitter whose `deliver()` plays a
// Socket Mode envelope exactly like the SDK does (`{ ack, event, body }`), and
// a fake WebClient is a tree of vi.fn() returning Slack-shaped responses.

import { vi } from 'vitest';
import { SlackConnectorProvider } from '../lib/provider.js';

let tsCounter = 0;
/** A fresh, increasing Slack ts. */
export function nextTs() {
  tsCounter += 1;
  return `1700000${String(100 + tsCounter).padStart(3, '0')}.${String(tsCounter).padStart(6, '0')}`;
}

/** A Slack Web API platform error, shaped like @slack/web-api's. */
export function slackError(code, extra = {}) {
  return Object.assign(new Error(`An API error occurred: ${code}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error: code, ...extra },
  });
}

export const BOT_USER = 'UBOT000001';

export class FakeSocket {
  constructor(appToken) {
    this.appToken = appToken;
    /** @type {Map<string, Function[]>} */
    this.handlers = new Map();
    this.failWith = null;
    this.start = vi.fn(async () => {
      if (this.failWith) throw this.failWith;
      this.emit('connected');
    });
    this.disconnect = vi.fn(async () => {});
    this.envelopes = 0;
  }
  on(ev, cb) {
    if (!this.handlers.has(ev)) this.handlers.set(ev, []);
    this.handlers.get(ev).push(cb);
  }
  emit(ev, ...a) {
    return (this.handlers.get(ev) ?? []).map((cb) => cb(...a));
  }
  /** Play an Events API envelope; resolves once every handler finished. Returns the ack spy. */
  async deliver(type, event, envelope = {}) {
    const ack = vi.fn(async () => {});
    this.envelopes += 1;
    const body = { event_id: `Ev${this.appToken}-${this.envelopes}`, event, ...envelope };
    await Promise.all(this.emit(type, { ack, event, body }));
    return ack;
  }
  /** Play an `interactive` envelope (block_actions). */
  async interact(body) {
    const ack = vi.fn(async () => {});
    await Promise.all(this.emit('interactive', { ack, body }));
    return ack;
  }
}

export function fakeWeb() {
  return {
    auth: {
      test: vi.fn(async () => ({ ok: true, user_id: BOT_USER, bot_id: 'B0001', team_id: 'T0001', team: 'acme', user: 'swarm-os' })),
    },
    apps: { connections: { open: vi.fn(async () => ({ ok: true, url: 'wss://example.invalid/socket' })) } },
    bots: { info: vi.fn(async (a) => ({ ok: true, bot: { id: a.bot, app_id: 'A0APPONE' } })) },
    chat: {
      postMessage: vi.fn(async (a) => ({ ok: true, ts: nextTs(), channel: a.channel })),
      update: vi.fn(async () => ({ ok: true })),
      postEphemeral: vi.fn(async () => ({ ok: true })),
    },
    conversations: {
      info: vi.fn(async (a) => ({ ok: true, channel: { id: a.channel, name: `ch-${a.channel}`, is_member: true } })),
      history: vi.fn(async () => ({ ok: true, messages: [] })),
      replies: vi.fn(async (a) => ({ ok: true, messages: [{ ts: a.ts }] })),
    },
    reactions: { add: vi.fn(async () => ({ ok: true })) },
    users: {
      info: vi.fn(async (a) => ({ ok: true, user: { id: a.user, name: a.user.toLowerCase(), profile: { display_name: `name-${a.user}` } } })),
    },
  };
}

export function silentLog() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** Provider + recorded fakes. One fake WebClient per token. */
export function harness(overrides = {}) {
  /** @type {FakeSocket[]} */
  const sockets = [];
  /** @type {Map<string, ReturnType<typeof fakeWeb>>} */
  const webs = new Map();
  const deps = {
    log: silentLog(),
    createSocket: vi.fn((t) => {
      const s = new FakeSocket(t);
      sockets.push(s);
      return s;
    }),
    createWeb: vi.fn((t) => {
      let w = webs.get(t);
      if (!w) {
        w = fakeWeb();
        webs.set(t, w);
      }
      return w;
    }),
    watchdogMs: 0,
    reverifyMs: 0,
    ackReaction: () => true,
    catchUpLimit: () => 50,
    ...overrides,
  };
  const provider = new SlackConnectorProvider(deps);
  return { deps, sockets, webs, provider, web: (t) => webs.get(t) };
}

/** A host subscription: allow-list `allowed`, records every push. */
export function fakeSub(orchId, connectorId, { allowed = ['UALICE001'], decide } = {}) {
  const pushes = [];
  const sub = {
    orchestratorId: orchId,
    connectorId,
    connectorType: 'slack',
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
  return { orchId, connectorId, type: 'slack', config };
}

export const CFG_A = { appToken: 'xapp-1-A', botToken: 'xoxb-bot-A', channelId: 'C0000AAAA' };
export const CFG_A2 = { appToken: 'xapp-1-A', botToken: 'xoxb-bot-A', channelId: 'C0000BBBB' };
export const CFG_B = { appToken: 'xapp-1-B', botToken: 'xoxb-bot-B', channelId: 'C0000CCCC' };

/** Let fire-and-forget promises settle. */
export const flush = () => new Promise((r) => setTimeout(r, 0));
