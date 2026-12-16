// Fixes of the plugin review (I1–I6, minors). Each test reproduces the
// reported failure with the SDK doubles of fakes.js, then pins the fix.

import { describe, it, expect, vi } from 'vitest';
import { harness, fakeSub, binding, slackError, flush, nextTs, BOT_USER } from './fakes.js';
import { tsFromMs, compareTs } from '../lib/app.js';
import { markdownToMrkdwn, approvalCard, chunkMrkdwn, truncateMrkdwn } from '../lib/format.js';
import { parseConfig } from '../lib/provider.js';
import { appIdFromToken, appIdFromSocketUrl } from '../lib/util.js';

const A1 = { appToken: 'xapp-1-A', botToken: 'xoxb-bot-A', channelId: 'C0000AAAA' };
const A2 = { appToken: 'xapp-1-A', botToken: 'xoxb-bot-A', channelId: 'C0000BBBB' };
const USER = 'UALICE001';

describe('I1 / I2 / M1 — catch-up', () => {
  it('I1: a live message during the catch-up of one connection does not skip the outage window of another', async () => {
    const h = harness();
    const s1 = fakeSub('o1', 'c1');
    const s2 = fakeSub('o2', 'c2');
    await h.provider.subscribe(binding('o1', 'c1', A1), s1.sub);
    await h.provider.subscribe(binding('o2', 'c2', A2), s2.sub);
    const sock = h.sockets[0];
    const web = h.web('xoxb-bot-A');
    const outage = tsFromMs(Date.now() + 5000);
    let release;
    const gate = new Promise((r) => (release = r));
    web.conversations.history.mockImplementation(async (a) => {
      if (a.channel === 'C0000AAAA') {
        await gate;
        return { ok: true, messages: [] };
      }
      return {
        ok: true,
        messages: [{ ts: outage, user: USER, text: 'during outage' }].filter((m) => compareTs(m.ts, a.oldest) > 0),
      };
    });
    sock.emit('close');
    sock.emit('connected');
    // A live message reaches C2 while C1's history is still in flight.
    await sock.deliver('message', { type: 'message', channel: 'C0000BBBB', user: USER, ts: tsFromMs(Date.now() + 9000), text: 'live' });
    release();
    await flush();
    await flush();
    expect(s2.pushes.map((p) => p.content).sort()).toEqual(['during outage', 'live']);
  });

  it('I2: the first connection after failed starts catches up from the subscription', async () => {
    const h = harness();
    const netErr = Object.assign(new Error('A request error occurred: fetch failed'), { code: 'slack_webapi_request_error' });
    const orig = h.deps.createSocket.getMockImplementation();
    h.deps.createSocket.mockImplementation((t) => {
      const s = orig(t);
      s.failWith = netErr;
      return s;
    });
    const s1 = fakeSub('o1', 'c1');
    await h.provider.subscribe(binding('o1', 'c1', A1), s1.sub);
    expect(h.provider.status('o1', 'c1')).toBe('error');
    const app = h.provider.pool.appFor('xapp-1-A');
    clearTimeout(app.retryTimer);
    app.retryTimer = null;
    const web = h.web('xoxb-bot-A');
    web.conversations.history.mockResolvedValueOnce({ ok: true, messages: [{ ts: tsFromMs(Date.now() + 1000), user: USER, text: 'posted while down' }] });
    h.sockets[0].failWith = null;
    await app.ensureStarted();
    await flush();
    expect(h.provider.status('o1', 'c1')).toBe('ready');
    expect(web.conversations.history).toHaveBeenCalledTimes(1);
    expect(s1.pushes.map((p) => p.content)).toEqual(['posted while down']);
  });

  it('a plain socket refresh (reconnecting → connected, no close of the active socket) does not catch up', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'c1', A1), fakeSub('o1', 'c1').sub);
    const sock = h.sockets[0];
    sock.websocket = { active: true }; // the SDK's current websocket
    sock.emit('reconnecting');
    sock.emit('close', { retiring: true }); // the OLD socket closing after the refresh
    sock.emit('connected');
    await flush();
    expect(h.web('xoxb-bot-A').conversations.history).not.toHaveBeenCalled();
  });

  it('warns when catchUpLimit is reached (the oldest missed messages are not replayed)', async () => {
    const h = harness({ catchUpLimit: () => 2 });
    await h.provider.subscribe(binding('o1', 'c1', A1), fakeSub('o1', 'c1').sub);
    h.web('xoxb-bot-A').conversations.history.mockResolvedValueOnce({
      ok: true,
      has_more: true,
      messages: [
        { ts: tsFromMs(Date.now() + 2000), user: USER, text: 'b' },
        { ts: tsFromMs(Date.now() + 1000), user: USER, text: 'a' },
      ],
    });
    h.sockets[0].emit('close');
    h.sockets[0].emit('connected');
    await flush();
    expect(h.deps.log.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'slack.catch_up_truncated', limit: 2 }));
  });
});

describe('I3 — a missing scope on an optional call leaves the connection alone', () => {
  it('react without reactions:write → refusal naming the scope, status stays ready, send works, logged once', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'c1', A1), fakeSub('o1', 'c1').sub);
    const web = h.web('xoxb-bot-A');
    web.reactions.add.mockRejectedValue(slackError('missing_scope', { needed: 'reactions:write' }));
    const ts = (await h.provider.send('o1', 'c1', { text: 'hi' })).messageId;
    await expect(h.provider.react('o1', 'c1', ts, '👀')).rejects.toMatchObject({
      connectorRefusal: true,
      message: expect.stringMatching(/SLACK_MISSING_SCOPE: .*missing scope reactions:write/),
    });
    await expect(h.provider.react('o1', 'c1', ts, '⏳')).rejects.toThrow(/reactions:write/);
    expect(h.provider.status('o1', 'c1')).toBe('ready');
    await expect(h.provider.send('o1', 'c1', { text: 'next' })).resolves.toMatchObject({ messageId: expect.any(String) });
    const warns = h.deps.log.warn.mock.calls.filter((c) => c[0]?.event === 'slack.optional_call_failed');
    expect(warns).toHaveLength(1);
  });

  it('the automatic ⏳ without the scope: delivery unaffected, one warning', async () => {
    const h = harness();
    const s = fakeSub('o1', 'c1');
    await h.provider.subscribe(binding('o1', 'c1', A1), s.sub);
    h.web('xoxb-bot-A').reactions.add.mockRejectedValue(slackError('missing_scope', { needed: 'reactions:write' }));
    for (let i = 0; i < 3; i++) {
      await h.sockets[0].deliver('message', { type: 'message', channel: 'C0000AAAA', user: USER, ts: nextTs(), text: `m${i}` });
    }
    await flush();
    expect(s.pushes).toHaveLength(3);
    expect(h.provider.status('o1', 'c1')).toBe('ready');
    expect(h.deps.log.warn.mock.calls.filter((c) => c[0]?.event === 'slack.optional_call_failed')).toHaveLength(1);
  });
});

describe('I4 — one socket per Slack APP', () => {
  const T1 = 'xapp-1-A0APPONE-111-secretone';
  const T2 = 'xapp-1-A0APPONE-222-secrettwo';
  const OTHER = 'xapp-1-A0APPTWO-333-secretthree';

  it('reads the app id from the token and from the socket URL', () => {
    expect(appIdFromToken(T1)).toBe('A0APPONE');
    expect(appIdFromToken('xapp-garbage')).toBeNull();
    expect(appIdFromSocketUrl('wss://wss-primary.slack.com/link/?ticket=x&app_id=A0APPONE')).toBe('A0APPONE');
  });

  it('two app tokens of the same app share ONE socket; another app gets its own', async () => {
    const h = harness();
    const s1 = fakeSub('o1', 'c1');
    const s2 = fakeSub('o2', 'c2');
    await h.provider.subscribe(binding('o1', 'c1', { appToken: T1, botToken: 'xoxb-bot-A', channelId: 'C0000AAAA' }), s1.sub);
    await h.provider.subscribe(binding('o2', 'c2', { appToken: T2, botToken: 'xoxb-bot-A', channelId: 'C0000BBBB' }), s2.sub);
    expect(h.sockets).toHaveLength(1);
    // Every event reaches its team, whatever channel: no « one out of two ».
    await h.sockets[0].deliver('message', { type: 'message', channel: 'C0000BBBB', user: USER, ts: nextTs(), text: 'b' });
    expect(s2.pushes).toHaveLength(1);
    h.deps.createWeb('xoxb-bot-C').bots.info.mockResolvedValue({ ok: true, bot: { app_id: 'A0APPTWO' } });
    await h.provider.subscribe(binding('o3', 'c3', { appToken: OTHER, botToken: 'xoxb-bot-C', channelId: 'C0000CCCC' }), fakeSub('o3', 'c3').sub);
    expect(h.sockets).toHaveLength(2);
  });

  it('when the socket token is removed, the socket moves to the other token of the app', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'c1', { appToken: T1, botToken: 'xoxb-bot-A', channelId: 'C0000AAAA' }), fakeSub('o1', 'c1').sub);
    await h.provider.subscribe(binding('o2', 'c2', { appToken: T2, botToken: 'xoxb-bot-A', channelId: 'C0000BBBB' }), fakeSub('o2', 'c2').sub);
    await h.provider.unsubscribe('o1', 'c1');
    await flush();
    expect(h.sockets).toHaveLength(2);
    expect(h.sockets[0].disconnect).toHaveBeenCalled();
    expect(h.sockets[1].appToken).toBe(T2);
    expect(h.provider.status('o2', 'c2')).toBe('ready');
  });

  it('a bot token of ANOTHER app than the app token → error, and « Tester » says the same', async () => {
    const h = harness();
    const cfg = { appToken: T1, botToken: 'xoxb-bot-X', channelId: 'C0000AAAA' };
    h.deps.createWeb('xoxb-bot-X').bots.info.mockResolvedValue({ ok: true, bot: { app_id: 'A0APPTWO' } });
    await h.provider.subscribe(binding('o1', 'c1', cfg), fakeSub('o1', 'c1').sub);
    expect(h.provider.status('o1', 'c1')).toBe('error');
    expect(h.provider.failure('o1', 'c1')).toMatch(/the bot token and the app token do not belong to the same Slack app/);
    const v = await h.provider.validate(cfg);
    expect(v.ok).toBe(false);
    expect(v.error).toMatch(/do not belong to the same Slack app/);
  });

  it('without users:read the app check is skipped (connection stays usable)', async () => {
    const h = harness();
    h.deps.createWeb('xoxb-bot-A').bots.info.mockRejectedValue(slackError('missing_scope', { needed: 'users:read' }));
    await h.provider.subscribe(binding('o1', 'c1', { appToken: T1, botToken: 'xoxb-bot-A', channelId: 'C0000AAAA' }), fakeSub('o1', 'c1').sub);
    expect(h.provider.status('o1', 'c1')).toBe('ready');
  });

  it('same app in two workspaces, different channels: each event reaches its channel only', async () => {
    const h = harness();
    h.deps.createWeb('xoxb-team-2').auth.test.mockResolvedValue({ ok: true, user_id: 'UBOT2', bot_id: 'B2', team_id: 'T0002' });
    const s1 = fakeSub('o1', 'c1');
    const s2 = fakeSub('o2', 'c2');
    await h.provider.subscribe(binding('o1', 'c1', { appToken: T1, botToken: 'xoxb-bot-A', channelId: 'C0000AAAA' }), s1.sub);
    await h.provider.subscribe(binding('o2', 'c2', { appToken: T1, botToken: 'xoxb-team-2', channelId: 'C0000BBBB' }), s2.sub);
    expect(h.sockets).toHaveLength(1);
    await h.sockets[0].deliver('message', { type: 'message', channel: 'C0000BBBB', user: USER, ts: nextTs(), text: 'ws2' }, { team_id: 'T0002' });
    expect(s2.pushes).toHaveLength(1);
    expect(s1.pushes).toHaveLength(0);
  });
});

describe('N1 — routing by channel, whatever the workspace of the bot', () => {
  it('Slack Connect: one channel id linked from two workspaces → both connections get the message once, ⏳ by the receiving installation', async () => {
    const h = harness();
    const w2 = h.deps.createWeb('xoxb-bot-W2');
    w2.auth.test.mockResolvedValue({ ok: true, user_id: 'UBOT00002', bot_id: 'B0002', team_id: 'T0002', team: 'two', user: 'bot2' });
    const s1 = fakeSub('o1', 'c1');
    const s2 = fakeSub('o2', 'c2');
    await h.provider.subscribe(binding('o1', 'c1', { appToken: 'xapp-1-A', botToken: 'xoxb-bot-A', channelId: 'C0000SHAR' }), s1.sub);
    await h.provider.subscribe(binding('o2', 'c2', { appToken: 'xapp-1-A', botToken: 'xoxb-bot-W2', channelId: 'C0000SHAR' }), s2.sub);
    const ev = { type: 'message', channel: 'C0000SHAR', user: USER, ts: nextTs(), text: 'hello' };
    await h.sockets[0].deliver('message', ev, { team_id: 'T0002', authorizations: [{ team_id: 'T0002' }] });
    // Slack may also dispatch the same message for the other installation.
    await h.sockets[0].deliver('message', ev, { team_id: 'T0001', authorizations: [{ team_id: 'T0001' }] });
    await flush();
    expect(s1.pushes).toHaveLength(1);
    expect(s2.pushes).toHaveLength(1);
    expect(w2.reactions.add).toHaveBeenCalledTimes(1);
    expect(h.web('xoxb-bot-A').reactions.add).not.toHaveBeenCalled();
  });

  it('Enterprise Grid (hypothesis, untested on a real Grid): bot team E…, envelope team T… → still delivered', async () => {
    const h = harness();
    h.deps.createWeb('xoxb-bot-A').auth.test.mockResolvedValue({
      ok: true,
      user_id: 'UBOT000001',
      bot_id: 'B0001',
      team_id: 'E0001',
      enterprise_id: 'E0001',
      is_enterprise_install: true,
    });
    const s = fakeSub('o3', 'c3');
    await h.provider.subscribe(binding('o3', 'c3', { appToken: 'xapp-1-A', botToken: 'xoxb-bot-A', channelId: 'C0000GRID' }), s.sub);
    await h.sockets[0].deliver(
      'message',
      { type: 'message', channel: 'C0000GRID', user: USER, ts: nextTs(), text: 'grid' },
      { team_id: 'T0009', enterprise_id: 'E0001', context_team_id: 'T0009' },
    );
    expect(s.pushes).toHaveLength(1);
  });
});

describe('item 3 — a bad app token is named, not hidden by a bad bot token', () => {
  it('status and TEST report BOTH tokens when both fail, with a hint for an unexpected xapp shape', async () => {
    const h = harness({
      createSocket: vi.fn((t) => {
        const s = { appToken: t, on: vi.fn(), start: vi.fn(async () => Promise.reject(slackError('invalid_auth'))), disconnect: vi.fn(async () => {}) };
        return s;
      }),
    });
    const cfg = { appToken: 'xapp-unexpected-format', botToken: 'xoxb-bot-A', channelId: 'C0000AAAA' };
    h.deps.createWeb('xoxb-bot-A').auth.test.mockRejectedValue(slackError('invalid_auth'));
    h.deps.createWeb('xapp-unexpected-format').apps.connections.open.mockRejectedValue(slackError('invalid_auth'));
    await h.provider.subscribe(binding('o1', 'c1', cfg), fakeSub('o1', 'c1').sub);
    const why = h.provider.failure('o1', 'c1');
    expect(why).toMatch(/the bot token is invalid/);
    expect(why).toMatch(/the app token is invalid \(invalid_auth\) \(the app token does not have the usual xapp-/);
    const v = await h.provider.validate(cfg);
    expect(v.error).toMatch(/bot token is invalid.*app token is invalid/);
  });

  it('a malformed app token (control characters, absurd length) is refused locally, naming the app token, never echoed', () => {
    const r1 = parseConfig({ appToken: 'xapp-1-A\u0007🙂', botToken: 'xoxb-1', channelId: 'C0000AAAA' });
    expect(r1).toEqual({ ok: false, error: expect.stringMatching(/the app token is malformed/) });
    const r2 = parseConfig({ appToken: `xapp-${'a'.repeat(4000)}`, botToken: 'xoxb-1', channelId: 'C0000AAAA' });
    expect(r2.ok).toBe(false);
    expect(JSON.stringify(r2)).not.toContain('aaaa');
    expect(parseConfig({ appToken: 'xapp-1', botToken: 'xoxb-1 2', channelId: 'C0000AAAA' })).toEqual({
      ok: false,
      error: expect.stringMatching(/the bot token is malformed/),
    });
  });
});

describe('N3 — a split send failing midway', () => {
  it('tells the agent how many parts are posted (ts) and where the unposted rest starts', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'c1', A1), fakeSub('o1', 'c1').sub);
    const post = h.web('xoxb-bot-A').chat.postMessage;
    let n = 0;
    post.mockImplementation(async (a) => {
      n += 1;
      if (n === 2) throw slackError('ratelimited');
      return { ok: true, ts: nextTs(), channel: a.channel };
    });
    const text = `${'<'.repeat(1500)}\nSECOND-PART-START ${'x'.repeat(100)}`;
    const err = await h.provider.send('o1', 'c1', { text }).catch((e) => e);
    expect(err.connectorRefusal).toBe(true);
    expect(err.message).toMatch(/^SLACK_PARTIAL_SEND: 1 of 2 part\(s\) already posted \(ts \d+\.\d+\); do NOT resend them\. Resend only the rest, which starts with: «/);
    expect(err.message).toContain('starts with: «<<<<');
    expect(err.message.length).toBeLessThanOrEqual(500);
  });

  it('a failure on the first part is the plain Slack refusal', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'c1', A1), fakeSub('o1', 'c1').sub);
    h.web('xoxb-bot-A').chat.postMessage.mockRejectedValueOnce(slackError('ratelimited'));
    await expect(h.provider.send('o1', 'c1', { text: 'hi' })).rejects.toThrow(/^SLACK_RATELIMITED: /);
  });
});

describe('I5 — an app being stopped does not ack', () => {
  it('an event delivered to a stopping socket is NOT acked (Slack redelivers it)', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'c1', A1), fakeSub('o1', 'c1').sub);
    const sock = h.sockets[0];
    let finish;
    sock.disconnect.mockImplementation(() => new Promise((r) => (finish = r)));
    const p = h.provider.unsubscribe('o1', 'c1');
    const s2 = fakeSub('o2', 'c2');
    await h.provider.subscribe(binding('o2', 'c2', A1), s2.sub);
    const ack = await sock.deliver('message', { type: 'message', channel: 'C0000AAAA', user: USER, ts: nextTs(), text: 'late' });
    expect(ack).not.toHaveBeenCalled();
    const click = await sock.interact({ type: 'block_actions', user: { id: USER }, channel: { id: 'C0000AAAA' }, message: { ts: nextTs() }, actions: [] });
    expect(click).not.toHaveBeenCalled();
    finish();
    await p;
  });
});

describe('I6 / M2 / M3 — approvals with two connections on one channel', () => {
  function twoConnections() {
    const posted = { c1: new Set(), c2: new Set() };
    const mk = (cid, inbound) =>
      fakeSub('o1', cid, {
        decide: (input) => {
          if (!(input.approvalId ? posted[cid].has(input.approvalId) : posted[cid].has(input.messageId))) return { consumed: false };
          if (!inbound) return { consumed: true, refused: true };
          return { consumed: true, confirmation: 'Approuvé ✅.' };
        },
      });
    return { posted, s2: mk('c2', false), s1: mk('c1', true) };
  }
  const prompt = (render) => ({
    approvalId: 'ap1',
    orchestratorName: 'o',
    sessionName: 's',
    summary: 'x',
    text: 't',
    render,
    actions: render === 'none' ? [] : [{ id: 'approve', label: 'Approuver', emoji: '✅' }],
  });

  it('I6: the button is resolved by the connection that posted the card, not the first subscribed', async () => {
    const h = harness();
    const { posted, s1, s2 } = twoConnections();
    await h.provider.subscribe(binding('o1', 'c2', A1), s2.sub); // inbound:false, subscribed first
    await h.provider.subscribe(binding('o1', 'c1', A1), s1.sub);
    const card1 = await h.provider.postApproval('o1', 'c1', prompt('buttons'));
    posted.c1.add('ap1').add(card1.messageId);
    const card2 = await h.provider.postApproval('o1', 'c2', prompt('none'));
    posted.c2.add('ap1').add(card2.messageId);
    await h.sockets[0].interact({
      type: 'block_actions',
      user: { id: USER },
      channel: { id: 'C0000AAAA' },
      message: { ts: card1.messageId },
      actions: [{ action_id: 'swarm_approval:approve', value: 'ap1', action_ts: '1' }],
    });
    expect(s1.sub.tryResolveApproval).toHaveBeenCalledTimes(1);
    expect(s2.sub.tryResolveApproval).not.toHaveBeenCalled();
    expect(h.web('xoxb-bot-A').chat.postEphemeral).not.toHaveBeenCalled();
    expect(h.web('xoxb-bot-A').chat.update.mock.calls.at(-1)[0].text).toMatch(/Approuvé par/);
  });

  it('M2: a « oui » consumed as a decision reaches no inbox through the other connection', async () => {
    const h = harness();
    const { posted, s1, s2 } = twoConnections();
    await h.provider.subscribe(binding('o1', 'c1', A1), s1.sub);
    await h.provider.subscribe(binding('o1', 'c2', { ...A1 }), s2.sub);
    s2.sub.tryResolveApproval.mockReturnValue({ consumed: false });
    const card = await h.provider.postApproval('o1', 'c1', prompt('buttons'));
    posted.c1.add(card.messageId);
    await h.sockets[0].deliver('message', { type: 'message', channel: 'C0000AAAA', user: USER, ts: nextTs(), thread_ts: card.messageId, text: 'oui' });
    await flush();
    expect(s1.pushes).toHaveLength(0);
    expect(s2.pushes).toHaveLength(0);
  });

  it('M3: a reaction from another bot never decides', async () => {
    const h = harness();
    const s = fakeSub('o1', 'c1', { allowed: [USER, 'UOTHERBOT'], decide: () => ({ consumed: true, confirmation: 'Approuvé ✅.' }) });
    await h.provider.subscribe(binding('o1', 'c1', A1), s.sub);
    const card = await h.provider.postApproval('o1', 'c1', prompt('buttons'));
    h.web('xoxb-bot-A').users.info.mockImplementation(async ({ user }) => ({ ok: true, user: { id: user, name: 'bot', is_bot: user === 'UOTHERBOT' } }));
    await h.sockets[0].deliver('reaction_added', {
      type: 'reaction_added',
      user: 'UOTHERBOT',
      reaction: 'white_check_mark',
      item: { type: 'message', channel: 'C0000AAAA', ts: card.messageId },
    });
    expect(s.sub.tryResolveApproval).not.toHaveBeenCalled();
    await h.sockets[0].deliver('reaction_added', {
      type: 'reaction_added',
      user: BOT_USER,
      reaction: 'white_check_mark',
      item: { type: 'message', channel: 'C0000AAAA', ts: card.messageId },
    });
    expect(s.sub.tryResolveApproval).not.toHaveBeenCalled();
  });
});

describe('M4 / M5 / M6 / M11 — outbound limits, duplicates, teardown, config echo', () => {
  it('M4: a text that grows when escaped is split AFTER conversion (≤ 4000 real chars per message)', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'c1', A1), fakeSub('o1', 'c1').sub);
    const r = await h.provider.send('o1', 'c1', { text: '<'.repeat(3900) });
    const posts = h.web('xoxb-bot-A').chat.postMessage.mock.calls.map((c) => c[0].text);
    expect(markdownToMrkdwn('<'.repeat(3900)).length).toBeGreaterThan(4000);
    expect(posts.length).toBeGreaterThan(1);
    for (const p of posts) {
      expect(p.length).toBeLessThanOrEqual(4000);
      expect(p).not.toMatch(/&[a-z]*$/);
    }
    expect(posts.join('')).toBe(markdownToMrkdwn('<'.repeat(3900)));
    expect(r.messageId).toBeTruthy();
  });

  it('M4: chunks keep code fences balanced; truncation never cuts an entity or leaves a fence open', () => {
    const md = `\`\`\`\n${Array.from({ length: 400 }, (_, i) => `x${i} &amp; <y>`).join('\n')}\n\`\`\``;
    for (const c of chunkMrkdwn(md, 1000)) {
      expect(c.length).toBeLessThanOrEqual(1000);
      expect((c.match(/^\s*```/gm) ?? []).length % 2).toBe(0);
    }
    const t = truncateMrkdwn('```\nabc &amp; def', 14);
    expect(t).not.toMatch(/&[a-z]*…/);
    expect((t.match(/```/g) ?? []).length % 2).toBe(0);
    const card = approvalCard({ approvalId: 'a', orchestratorName: 'o', sessionName: 's', summary: 's', text: `${'&'.repeat(1000)}`, render: 'none', actions: [] });
    expect(card.blocks[0].text.text.length).toBeLessThanOrEqual(2900);
    expect(card.blocks[0].text.text).not.toMatch(/&[a-z]*…/);
  });

  it('M5: messages are posted with the no-retry client', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'c1', A1), fakeSub('o1', 'c1').sub);
    expect(h.deps.createWeb).toHaveBeenCalledWith('xoxb-bot-A', { posting: true });
  });

  it('M6: no orphan socket when the plugin is disabled during a re-subscribe', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'c1', A1), fakeSub('o1', 'c1').sub);
    let finish;
    h.sockets[0].disconnect.mockImplementation(() => new Promise((r) => (finish = r)));
    const resub = h.provider.subscribe(binding('o1', 'c1', A1), fakeSub('o1', 'c1').sub);
    await flush();
    const stop = h.provider.stopAll();
    finish();
    await resub;
    await stop;
    expect(h.sockets).toHaveLength(1);
    expect(h.provider.pool.size()).toBe(0);
  });

  it('M11: an invalid channel id is not echoed back', () => {
    const r = parseConfig({ appToken: 'xapp-1', botToken: 'xoxb-1', channelId: 'xoxb-secret-pasted-here' });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('secret');
  });
});
