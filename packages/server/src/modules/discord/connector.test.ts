/**
 * Built-in Discord connector on contract v2 (connectors v2 step 3): bindings
 * keyed by (orchId, connectorId), outbound through the bot of THAT connection,
 * notifications webhook-first, settlement as a native reply.
 */

import { describe, it, expect, vi } from 'vitest';
import { DiscordConnectorProvider } from './connector.js';
import type { DiscordBotPool } from './pool.js';
import type { OrchSubscription } from './bot.js';
import type { PluginOrchSubscription } from '../plugins/api-types.js';
import type { NotificationInput } from '../notify/index.js';

function fakeBot(name: string) {
  return {
    name,
    isReady: () => true,
    sendMessage: vi.fn(async (_ch: string, _text: string) => ({ messageId: `${name}-m`, channelId: _ch })),
    addReaction: vi.fn(async () => ({ reacted: true })),
    createThread: vi.fn(async () => ({ threadId: 't1', threadName: 'n' })),
  };
}

function fakePool() {
  const bots = new Map<string, ReturnType<typeof fakeBot>>();
  const subs: OrchSubscription[] = [];
  const pool = {
    subscribeOrch: vi.fn(async (token: string, sub: OrchSubscription) => {
      subs.push(sub);
      const bot = fakeBot(token);
      bots.set(`${sub.orchestratorId}:${sub.connectorId}`, bot);
      return bot;
    }),
    unsubscribe: vi.fn(async (orchId: string, cid: string) => {
      bots.delete(`${orchId}:${cid}`);
    }),
    botFor: (orchId: string, cid: string) => bots.get(`${orchId}:${cid}`) ?? null,
    stopAll: vi.fn(async () => {}),
  };
  return { pool: pool as unknown as DiscordBotPool, bots, subs };
}

function sub(): PluginOrchSubscription {
  return {
    orchestratorId: 'o1',
    getLeadSessionId: () => 'lead',
    pushToLeadInbox: vi.fn(() => ({ delivered: true })),
    notifyLead: () => {},
    isAuthorAllowed: (id) => id === 'U1',
  };
}

const notif: NotificationInput = {
  kind: 'orchestrator.ended',
  orchestrator: { id: 'o1', name: 'team', role: 'r', status: 'stopped' },
  message: 'done',
};

describe('DiscordConnectorProvider (v2)', () => {
  it('routes send/react/createThread through the bot of the right connection', async () => {
    const { pool, bots, subs } = fakePool();
    const p = new DiscordConnectorProvider(pool);
    await p.subscribe({ orchId: 'o1', connectorId: 'cn_a', type: 'discord', config: { botToken: 'A', channelId: '111' } }, sub());
    await p.subscribe({ orchId: 'o1', connectorId: 'cn_b', type: 'discord', config: { botToken: 'B', channelId: '222' } }, sub());
    // The host allow-list reaches the bot subscription.
    expect(subs[0]!.isAuthorAllowed!('U1')).toBe(true);
    expect(subs[0]!.isAuthorAllowed!('U9')).toBe(false);

    expect(await p.send('o1', 'cn_b', { text: 'hi', threadId: 'th', replyTo: 'm0' })).toEqual({
      messageId: 'B-m',
      threadId: 'th',
    });
    expect(bots.get('o1:cn_b')!.sendMessage).toHaveBeenCalledWith('222', 'hi', { threadId: 'th', replyToMessageId: 'm0' });
    expect(bots.get('o1:cn_a')!.sendMessage).not.toHaveBeenCalled();

    await p.react('o1', 'cn_a', 'm1', '⏳');
    expect(bots.get('o1:cn_a')!.addReaction).toHaveBeenCalledWith('111', 'm1', '⏳', {});
    expect(await p.createThread('o1', 'cn_a', { name: 'x' })).toEqual({ threadId: 't1', threadName: 'n' });
    expect(p.status('o1', 'cn_a')).toBe('ready');

    await p.unsubscribe('o1', 'cn_a');
    expect(p.status('o1', 'cn_a')).toBe('unbound');
    expect(await p.send('o1', 'cn_a', { text: 'x' })).toBeNull();
  });

  it('notify: webhook embed first, bot text second, false when neither', async () => {
    const { pool, bots } = fakePool();
    const webhook = { notify: vi.fn(async () => {}) };
    const p = new DiscordConnectorProvider(pool, { createWebhookNotifier: () => webhook });
    await p.subscribe({ orchId: 'o1', connectorId: 'cn_w', type: 'discord', config: { webhookUrl: 'https://h' } }, sub());
    await p.subscribe({ orchId: 'o1', connectorId: 'cn_b', type: 'discord', config: { botToken: 'B', channelId: '222' } }, sub());
    expect(await p.notify('o1', 'cn_w', notif)).toBe(true);
    expect(webhook.notify).toHaveBeenCalledWith(notif);
    expect(await p.notify('o1', 'cn_b', notif)).toBe(true);
    expect(bots.get('o1:cn_b')!.sendMessage.mock.calls[0]![1]).toContain('team');
    expect(await p.notify('o1', 'cn_unknown', notif)).toBe(false);
    // Webhook-only connection: no Gateway, cannot post an approval card.
    expect(p.status('o1', 'cn_w')).toBe('ready');
    expect(
      await p.postApproval('o1', 'cn_w', {
        approvalId: 'a',
        orchestratorName: 't',
        sessionName: 's',
        summary: 'x',
        text: 'card',
        render: 'reply',
        actions: [],
      }),
    ).toBeNull();
  });

  it('settleApproval replies under the card', async () => {
    const { pool, bots } = fakePool();
    const p = new DiscordConnectorProvider(pool);
    await p.subscribe({ orchId: 'o1', connectorId: 'cn_a', type: 'discord', config: { botToken: 'A', channelId: '111' } }, sub());
    await p.settleApproval('o1', 'cn_a', 'card-1', { approvalId: 'a', status: 'approved', by: 'web', text: 'Réglé' });
    expect(bots.get('o1:cn_a')!.sendMessage).toHaveBeenCalledWith('111', 'Réglé', { replyToMessageId: 'card-1' });
  });
});
