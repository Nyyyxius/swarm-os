// Reliability: statuses with a clear reason, retries, watchdog, catch-up,
// « Tester ». Nothing here may throw into the host.

import { describe, it, expect, vi } from 'vitest';
import { harness, fakeSub, binding, CFG_A, slackError, flush } from './fakes.js';

describe('connection status', () => {
  it('ready when the socket is connected and the channel checks pass', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    expect(h.provider.status('o1', 'cn_a')).toBe('ready');
    expect(h.provider.failure('o1', 'cn_a')).toBeNull();
  });

  it('invalid app token → error « app token is invalid », no retry storm', async () => {
    const h = harness({
      createSocket: vi.fn((t) => {
        const s = { appToken: t, on: vi.fn(), start: vi.fn(async () => Promise.reject(slackError('invalid_auth'))), disconnect: vi.fn(async () => {}) };
        h.sockets.push(s);
        return s;
      }),
    });
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    expect(h.provider.status('o1', 'cn_a')).toBe('error');
    expect(h.provider.failure('o1', 'cn_a')).toBe('Slack: the app token is invalid (invalid_auth)');
    const app = h.provider.pool.apps.get('xapp-1-A');
    app.tick();
    expect(app.retryTimer).toBeNull();
    expect(h.sockets[0].start).toHaveBeenCalledTimes(1);
  });

  it('invalid bot token → error « bot token is invalid »', async () => {
    const h = harness();
    h.deps.createWeb('xoxb-bot-A').auth.test.mockRejectedValue(slackError('invalid_auth'));
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    expect(h.provider.status('o1', 'cn_a')).toBe('error');
    expect(h.provider.failure('o1', 'cn_a')).toBe('Slack: the bot token is invalid (invalid_auth)');
  });

  it('missing scope → names the scope', async () => {
    const h = harness();
    h.deps.createWeb('xoxb-bot-A').conversations.info.mockRejectedValue(slackError('missing_scope', { needed: 'channels:read' }));
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    expect(h.provider.failure('o1', 'cn_a')).toMatch(/missing scope channels:read on the bot token/);
  });

  it('bot not in the channel → error with /invite, recovered when the bot joins', async () => {
    const h = harness();
    const web = h.deps.createWeb('xoxb-bot-A');
    web.conversations.info.mockResolvedValueOnce({ ok: true, channel: { id: 'C0000AAAA', name: 'ops', is_member: false } });
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    expect(h.provider.status('o1', 'cn_a')).toBe('error');
    expect(h.provider.failure('o1', 'cn_a')).toMatch(/not a member of channel C0000AAAA .*\/invite/);
    // `/invite @swarm-os` → Slack posts our bot's channel_join in the channel.
    await h.sockets[0].deliver('message', { type: 'message', subtype: 'channel_join', channel: 'C0000AAAA', user: 'UBOT000001', ts: '1800000000.000001' });
    await flush();
    expect(h.provider.status('o1', 'cn_a')).toBe('ready');
  });

  it('a config with the wrong token kinds is bound in error with a clear reason (never throws)', async () => {
    const h = harness();
    await expect(
      h.provider.subscribe(binding('o1', 'cn_a', { appToken: 'xoxb-oops', botToken: 'xoxb-b', channelId: 'C0000AAAA' }), fakeSub('o1', 'cn_a').sub),
    ).resolves.toBeUndefined();
    expect(h.provider.status('o1', 'cn_a')).toBe('error');
    expect(h.provider.failure('o1', 'cn_a')).toMatch(/must start with xapp-/);
    expect(h.sockets).toHaveLength(0);
    await h.provider.subscribe(binding('o1', 'cn_b', { appToken: 'xapp-a', botToken: 'xoxp-user', channelId: 'C0000AAAA' }), fakeSub('o1', 'cn_b').sub);
    expect(h.provider.failure('o1', 'cn_b')).toMatch(/must start with xoxb-/);
    await h.provider.subscribe(binding('o1', 'cn_c', { appToken: 'xapp-a', botToken: 'xoxb-b', channelId: 'general' }), fakeSub('o1', 'cn_c').sub);
    expect(h.provider.failure('o1', 'cn_c')).toMatch(/not a channel id/);
    // The v1 slack-bridge alias `channel` is accepted.
    await h.provider.subscribe(binding('o1', 'cn_d', { appToken: 'xapp-a', botToken: 'xoxb-b', channel: 'C0000DDDD' }), fakeSub('o1', 'cn_d').sub);
    expect(h.provider.status('o1', 'cn_d')).toBe('ready');
  });

  it('a network failure at start → error « retrying », then the retry connects', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      const fail = Object.assign(new Error('getaddrinfo ENOTFOUND slack.com'), { code: 'slack_webapi_request_error' });
      const origCreate = h.deps.createSocket.getMockImplementation();
      h.deps.createSocket.mockImplementation((t) => {
        const s = origCreate(t);
        s.failWith = fail;
        return s;
      });
      await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
      expect(h.provider.status('o1', 'cn_a')).toBe('error');
      expect(h.provider.failure('o1', 'cn_a')).toMatch(/network error .* retrying/);
      h.sockets[0].failWith = null;
      await vi.advanceTimersByTimeAsync(5000);
      expect(h.sockets[0].start).toHaveBeenCalledTimes(2);
      expect(h.provider.status('o1', 'cn_a')).toBe('ready');
    } finally {
      vi.useRealTimers();
    }
  });

  it('watchdog: a reconnection the SDK abandoned is restarted after 90 s', async () => {
    let now = 1_000_000;
    const h = harness({ now: () => now });
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    const app = h.provider.pool.apps.get('xapp-1-A');
    h.sockets[0].emit('reconnecting');
    expect(h.provider.status('o1', 'cn_a')).toBe('connecting');
    now += 30_000;
    app.tick();
    expect(h.sockets[0].start).toHaveBeenCalledTimes(1);
    now += 61_000;
    app.tick();
    await flush();
    expect(h.sockets[0].start).toHaveBeenCalledTimes(2);
    expect(h.provider.status('o1', 'cn_a')).toBe('ready');
  });
});

describe('catch-up after a reconnection', () => {
  it('replays the messages missed since the last seen ts, per connection, bounded, without duplicates', async () => {
    const h = harness({ catchUpLimit: () => 7 });
    const s = fakeSub('o1', 'cn_a');
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), s.sub);
    const web = h.web('xoxb-bot-A');
    const socket = h.sockets[0];
    const seenTs = '2000000000.000100';
    await socket.deliver('message', { type: 'message', channel: 'C0000AAAA', user: 'UALICE001', text: 'avant', ts: seenTs });
    expect(s.pushes).toHaveLength(1);

    web.conversations.history.mockResolvedValueOnce({
      ok: true,
      // newest first, as Slack returns them; one bot message, one already seen
      messages: [
        { type: 'message', user: 'UALICE001', text: 'manqué 2', ts: '2000000000.000300' },
        { type: 'message', bot_id: 'B1', text: 'bot', ts: '2000000000.000250' },
        { type: 'message', user: 'UALICE001', text: 'manqué 1', ts: '2000000000.000200' },
        { type: 'message', user: 'UALICE001', text: 'avant', ts: seenTs },
      ],
    });
    socket.emit('reconnecting');
    socket.emit('connected');
    await flush();
    await flush();
    expect(web.conversations.history).toHaveBeenCalledWith({ channel: 'C0000AAAA', oldest: seenTs, inclusive: false, limit: 7 });
    expect(s.pushes.map((p) => p.content)).toEqual(['avant', 'manqué 1', 'manqué 2']);
  });

  it('no catch-up on the first connection, nor on a plain re-`connected`', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    h.sockets[0].emit('connected');
    await flush();
    expect(h.web('xoxb-bot-A').conversations.history).not.toHaveBeenCalled();
  });

  it('a failing history call is contained', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    h.web('xoxb-bot-A').conversations.history.mockRejectedValueOnce(slackError('ratelimited'));
    h.sockets[0].emit('reconnecting');
    h.sockets[0].emit('connected');
    await flush();
    expect(h.deps.log.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'slack.catch_up_failed' }));
  });
});

describe('validate (« Tester »)', () => {
  it('ok: both tokens, channel and membership', async () => {
    const h = harness();
    const r = await h.provider.validate(CFG_A);
    expect(r).toEqual({ ok: true, identity: 'bot @swarm-os · workspace acme · #ch-C0000AAAA' });
    expect(h.web('xoxb-bot-A').auth.test).toHaveBeenCalled();
    expect(h.web('xapp-1-A').apps.connections.open).toHaveBeenCalled();
  });

  it('reports which part is wrong', async () => {
    const h = harness();
    expect((await h.provider.validate({ ...CFG_A, botToken: 'nope' })).error).toMatch(/xoxb-/);
    h.deps.createWeb('xoxb-bot-A').auth.test.mockRejectedValueOnce(slackError('invalid_auth'));
    expect((await h.provider.validate(CFG_A)).error).toBe('Slack: the bot token is invalid (invalid_auth)');
    h.deps.createWeb('xapp-1-A').apps.connections.open.mockRejectedValueOnce(slackError('invalid_auth'));
    expect((await h.provider.validate(CFG_A)).error).toBe('Slack: the app token is invalid (invalid_auth)');
    h.deps.createWeb('xoxb-bot-A').conversations.info.mockRejectedValueOnce(slackError('channel_not_found'));
    expect((await h.provider.validate(CFG_A)).error).toMatch(/channel C0000AAAA not found/);
    h.deps.createWeb('xoxb-bot-A').conversations.info.mockResolvedValueOnce({ ok: true, channel: { name: 'ops', is_member: false } });
    expect((await h.provider.validate(CFG_A)).error).toBe('Slack: the bot @swarm-os is not a member of #ops — run /invite @swarm-os in the channel');
  });
});
