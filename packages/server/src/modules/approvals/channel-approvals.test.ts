/**
 * Approvals on several connections (connectors v2 step 7, decision 3):
 *  - the card is posted on every connection with `approvals` on, rendered per
 *    capability (buttons > reactions > reply), each id recorded;
 *  - a decision on one card resolves the approval; the OTHER cards are settled;
 *  - a second decision answers `already_resolved` and changes nothing;
 *  - an author outside the connection's allow-list cannot decide;
 *  - a role whose connections all have `approvals: false` posts nothing.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SwarmDb } from '../db/index.js';
import { SwarmEventBus } from '../../events.js';
import { ApprovalStore, type ApprovalRequest } from './store.js';
import { notifyApprovalRequested, approvalRenderFor } from './channel-notify.js';
import { buildChannelApprovalResolver } from './channel-resolver.js';
import { startApprovalSettlement, settleApprovalCards, settlementText, neutralizeMentions } from './settle.js';
import { ConnectorRegistry } from '../plugins/connector-registry.js';
import type {
  ApprovalPrompt,
  ApprovalSettlement,
  ChannelConnectorProviderV2,
  ConnectorCapabilities,
  PluginOrchSubscription,
} from '../plugins/api-types.js';
import type { Connector } from '../roles/index.js';
import type { Spawner } from '../spawner/index.js';
import type { Orchestrator } from '../orchestrator/index.js';
import type { Session } from '../orchestrator/session.js';

const ORCH = 'orch-a';

let dir: string;
let db: SwarmDb;
let bus: SwarmEventBus;
let store: ApprovalStore;

class CardProvider implements ChannelConnectorProviderV2 {
  readonly apiVersion = 2 as const;
  readonly posted: Array<{ cid: string; p: ApprovalPrompt }> = [];
  readonly settled: Array<{ cid: string; messageId: string; s: ApprovalSettlement }> = [];
  constructor(
    readonly name: string,
    readonly capabilities: ConnectorCapabilities = { maxMessageLength: 2000 },
  ) {}
  async subscribe(): Promise<void> {}
  async unsubscribe(): Promise<void> {}
  async stopAll(): Promise<void> {}
  async send() {
    return { messageId: 'x' };
  }
  async postApproval(_o: string, cid: string, p: ApprovalPrompt) {
    this.posted.push({ cid, p });
    return { messageId: `${this.name}-card` };
  }
  async settleApproval(_o: string, cid: string, messageId: string, s: ApprovalSettlement) {
    this.settled.push({ cid, messageId, s });
  }
}

const flush = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'approvals-channels-'));
  db = new SwarmDb(dir);
  bus = new SwarmEventBus();
  db.db
    .prepare(
      `INSERT INTO orchestrators (id, name, role, status, default_model, default_effort, default_permission_mode, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ORCH, 'Team', 'lead', 'running', 'm', 'high', 'default', new Date().toISOString());
  store = new ApprovalStore(db, { eventBus: bus });
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function setup(connections: Connector[]) {
  const registry = new ConnectorRegistry();
  const slack = new CardProvider('slack', { maxMessageLength: 3000, buttons: true });
  const discord = new CardProvider('discord');
  registry.register('slack', slack, { label: 'Slack', schema: null });
  registry.register('discord', discord, { label: 'Discord', schema: null });
  for (const c of connections) {
    await registry.subscribe({ orchId: ORCH, connectorId: c.id, type: c.type, config: c.config }, {} as PluginOrchSubscription);
  }
  const globalNotify = vi.fn(async () => {});
  const orchNotify = vi.fn(async () => {});
  const spawner = {
    roleStore: { get: () => ({ connectors: connections }) },
    connectorRegistry: registry,
    notifier: { notify: globalNotify },
    // No live session: resolveApproval records the decision as session_gone,
    // which is all these tests need (the keystroke path has its own suite).
    findSession: () => null,
    wiredConnection: (_o: string, id: string) => connections.find((c) => c.id === id) ?? null,
  } as unknown as Spawner;
  const orch = {
    id: ORCH,
    name: 'Team',
    role: 'lead',
    roleId: 'role-1',
    status: 'running',
    notifier: { notify: orchNotify },
  } as unknown as Orchestrator;
  const session = { id: 'sess-1', name: 'worker', role: 'w', type: 'worker', status: 'waiting' } as unknown as Session;
  const approval = store.createRequest({
    orchestratorId: ORCH,
    sessionId: 'sess-1',
    category: 'permission',
    requestedSummary: 'run deploy?',
    rawMessage: 'x',
    permissionMode: 'default',
    provider: 'claude',
  }) as ApprovalRequest;
  return { spawner, orch, session, approval, slack, discord, globalNotify, orchNotify };
}

const SLACK: Connector = { id: 'cn_slack00001', type: 'slack', config: {}, access: { allowedUserIds: 'U1' } };
const DISCORD: Connector = { id: 'cn_disc000001', type: 'discord', config: {}, access: { allowedUserIds: '42' } };

describe('approvals on several connections', () => {
  it('posts on both, a decision on one settles the other, a 2nd decision is already_resolved', async () => {
    const t = await setup([SLACK, DISCORD]);
    const stop = startApprovalSettlement({ spawner: t.spawner, store, onEvent: (cb) => bus.onEvent(cb) });

    const posted = await notifyApprovalRequested({ ...t, store });
    expect(posted.map((r) => r.outcome)).toEqual(['card', 'card']);
    // Render follows the capabilities; the approval id reaches the provider.
    expect(t.slack.posted[0]!.p).toMatchObject({ render: 'buttons', approvalId: t.approval.id });
    expect(t.slack.posted[0]!.p.actions.map((a) => a.id)).toEqual(['approve', 'approve_always', 'deny']);
    expect(t.discord.posted[0]!.p.render).toBe('reply');
    expect(store.listApprovalMessages(t.approval.id)).toHaveLength(2);

    // Button click on Slack by an allowed user.
    const slackResolver = buildChannelApprovalResolver({
      spawner: t.spawner,
      store,
      orchestratorId: ORCH,
      getConnector: () => SLACK,
    });
    const r1 = slackResolver({ via: 'button', approvalId: t.approval.id, actionId: 'approve', authorId: 'U1', authorName: 'alice' });
    expect(r1.consumed).toBe(true);
    expect(store.getRequest(t.approval.id)!.status).not.toBe('pending');
    expect(store.getRequest(t.approval.id)!.resolvedBy).toBe('slack:alice');
    await flush();

    // The Discord card was settled; the Slack one (where the decision came
    // from) was not re-settled.
    expect(t.discord.settled).toHaveLength(1);
    expect(t.discord.settled[0]!.messageId).toBe('discord-card');
    expect(t.slack.settled).toHaveLength(0);

    // A late reply on Discord → already resolved, nothing changes.
    const discordResolver = buildChannelApprovalResolver({
      spawner: t.spawner,
      store,
      orchestratorId: ORCH,
      getConnector: () => DISCORD,
    });
    const before = store.getRequest(t.approval.id)!;
    const r2 = discordResolver({ via: 'reply', messageId: 'discord-card', text: 'non', authorId: '42', authorName: 'bob' });
    expect(r2).toMatchObject({ consumed: true });
    expect(r2.confirmation).toMatch(/déjà traitée/);
    expect(store.getRequest(t.approval.id)!.status).toBe(before.status);
    expect(store.getRequest(t.approval.id)!.resolvedBy).toBe('slack:alice');

    // Settling twice is a no-op (cards already claimed).
    expect(await settleApprovalCards(t.spawner, store, t.approval.id)).toBe(0);
    stop();
  });

  it('refuses a decision from an author outside the allow-list (nothing resolved)', async () => {
    const t = await setup([SLACK, DISCORD]);
    await notifyApprovalRequested({ ...t, store });
    const resolver = buildChannelApprovalResolver({
      spawner: t.spawner,
      store,
      orchestratorId: ORCH,
      getConnector: () => DISCORD,
    });
    const r = resolver({ via: 'reply', messageId: 'discord-card', text: 'oui', authorId: 'intruder', authorName: 'eve' });
    expect(r).toEqual({ consumed: true, refused: true });
    expect(store.getRequest(t.approval.id)!.status).toBe('pending');
    // Same without an author id at all (a v1 façade) on a non-allowAll connection.
    expect(resolver({ via: 'reply', messageId: 'discord-card', text: 'oui' }).refused).toBe(true);
  });

  it("a card id from another connection does not correlate (scoped by connection)", async () => {
    const t = await setup([SLACK, DISCORD]);
    await notifyApprovalRequested({ ...t, store });
    const discordResolver = buildChannelApprovalResolver({
      spawner: t.spawner,
      store,
      orchestratorId: ORCH,
      getConnector: () => DISCORD,
    });
    // `slack-card` was posted on Slack, not on this Discord connection.
    expect(discordResolver({ via: 'reply', messageId: 'slack-card', text: 'oui', authorId: '42' })).toEqual({
      consumed: false,
    });
    // And a button payload naming the approval is refused on a connection the card was not posted on.
    const strangers = buildChannelApprovalResolver({
      spawner: t.spawner,
      store,
      orchestratorId: ORCH,
      getConnector: () => ({ id: 'cn_other0001', type: 'slack', config: {}, access: { allowAll: true } }),
    });
    expect(strangers({ via: 'button', approvalId: t.approval.id, actionId: 'approve' }).consumed).toBe(false);
  });

  it('posts nothing when every connection has approvals:false; role without connections → team notifier', async () => {
    const t = await setup([{ ...SLACK, approvals: false }]);
    const res = await notifyApprovalRequested({ ...t, store });
    expect(res).toEqual([]);
    expect(t.slack.posted).toHaveLength(0);
    expect(t.globalNotify).not.toHaveBeenCalled();
    expect(t.orchNotify).not.toHaveBeenCalled();

    const u = await setup([]);
    await notifyApprovalRequested({ ...u, store });
    expect(u.orchNotify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'session.approval_requested' }));
  });

  it('I6: a button naming its card is decided by the connection that POSTED that card only', async () => {
    const A: Connector = { id: 'cn_slacka0001', type: 'slack', config: {}, access: { allowedUserIds: 'U1' } };
    const B: Connector = { id: 'cn_slackb0001', type: 'slack', config: {}, inbound: false, access: { allowAll: true } };
    const t = await setup([B, A]);
    t.slack.postApproval = async (_o: string, cid: string, p: ApprovalPrompt) => {
      t.slack.posted.push({ cid, p });
      return { messageId: `card-${cid}` };
    };
    await notifyApprovalRequested({ ...t, store });
    const resolverFor = (c: Connector) =>
      buildChannelApprovalResolver({ spawner: t.spawner, store, orchestratorId: ORCH, getConnector: () => c });
    const click = { via: 'button' as const, approvalId: t.approval.id, messageId: `card-${A.id}`, actionId: 'approve', authorId: 'U1', authorName: 'alice' };
    // B (inbound:false) carries the same approval, but not this card: not its decision.
    expect(resolverFor(B)(click)).toEqual({ consumed: false });
    expect(store.getRequest(t.approval.id)!.status).toBe('pending');
    // A reaction on A's card is not B's either.
    expect(resolverFor(B)({ via: 'reaction', messageId: `card-${A.id}`, emoji: '✅', authorId: 'U1' })).toEqual({ consumed: false });
    // The card's own connection decides.
    expect(resolverFor(A)(click).consumed).toBe(true);
    expect(store.getRequest(t.approval.id)!.resolvedBy).toBe('slack:alice');
  });

  it('approvalRenderFor: buttons > reactions > reply', () => {
    expect(approvalRenderFor({ maxMessageLength: 1, buttons: true, reactionDecisions: true })).toBe('buttons');
    expect(approvalRenderFor({ maxMessageLength: 1, reactionDecisions: true })).toBe('reactions');
    expect(approvalRenderFor({ maxMessageLength: 1, reactions: true })).toBe('reply');
  });
});

describe('post-review fixes (security M1, F1, F5; correctness M3, M5)', () => {
  it('inbound:false → informational card (no controls) and NO decision accepted', async () => {
    const quiet: Connector = { ...SLACK, inbound: false, access: { allowAll: true } };
    const t = await setup([quiet]);
    await notifyApprovalRequested({ ...t, store });
    expect(t.slack.posted[0]!.p.render).toBe('none');
    expect(t.slack.posted[0]!.p.actions).toEqual([]);
    expect(t.slack.posted[0]!.p.text).toMatch(/décide depuis le web/);
    const r = buildChannelApprovalResolver({ spawner: t.spawner, store, orchestratorId: ORCH, getConnector: () => quiet })({
      via: 'button',
      approvalId: t.approval.id,
      actionId: 'approve',
      authorId: 'anyone',
    });
    expect(r).toEqual({ consumed: true, refused: true });
    expect(store.getRequest(t.approval.id)!.status).toBe('pending');
  });

  it('F1: a v2 card cannot be decided through ANOTHER Discord connection via the legacy column', async () => {
    const A: Connector = { id: 'cn_aaaaaaaaaa', type: 'discord', config: {}, access: { allowedUserIds: '42' } };
    const B: Connector = { id: 'cn_bbbbbbbbbb', type: 'discord', config: {}, access: { allowAll: true }, approvals: false };
    const t = await setup([A, B]);
    await notifyApprovalRequested({ ...t, store });
    const rb = buildChannelApprovalResolver({ spawner: t.spawner, store, orchestratorId: ORCH, getConnector: () => B })({
      via: 'reply',
      messageId: 'discord-card',
      text: 'oui',
      authorId: 'mallory',
    });
    expect(rb).toEqual({ consumed: false });
    expect(store.getRequest(t.approval.id)!.status).toBe('pending');
  });

  it('M3: a PRE-migration card of a v1 plugin (discord-agent) still resolves through the legacy column', async () => {
    const t = await setup([]);
    const registry = t.spawner.connectorRegistry!;
    registry.register(
      'discord-agent',
      { subscribeOrch: async () => {}, unsubscribeOrch: async () => {}, stopAll: async () => {} },
      { label: 'DA', schema: null },
    );
    store.setDiscordMessageId(t.approval.id, 'old-card'); // written by the pre-v2 code
    const da: Connector = { id: 'cn_dagent0001', type: 'discord-agent', config: {}, access: { allowAll: true } };
    const r = buildChannelApprovalResolver({ spawner: t.spawner, store, orchestratorId: ORCH, getConnector: () => da })({
      via: 'reply',
      messageId: 'old-card',
      text: 'oui',
      authorName: 'op',
    });
    expect(r.consumed).toBe(true);
    expect(store.getRequest(t.approval.id)!.status).not.toBe('pending');
  });

  it('M5: a card posted AFTER the decision is settled right away', async () => {
    const t = await setup([SLACK]);
    // The operator decides from the web while the card is being posted.
    t.slack.postApproval = async (_o, cid, p) => {
      store.resolveRequest(t.approval.id, { decision: 'approved', by: 'web' });
      t.slack.posted.push({ cid, p });
      return { messageId: 'late-card' };
    };
    await notifyApprovalRequested({ ...t, store });
    await flush();
    expect(t.slack.settled.map((s) => s.messageId)).toEqual(['late-card']);
  });

  it('F5: the settlement text defuses mass mentions relayed from another platform', () => {
    expect(settlementText('approved', 'telegram:@everyone')).not.toMatch(/@everyone/);
    expect(neutralizeMentions('<!channel> @here')).not.toMatch(/<!channel>|@here/);
  });
});
