// Outbound: agent → Slack, through the host's generic connector.* tools.
//
// Pins: Markdown → mrkdwn, no mass mention ever reaches Slack, threads via
// thread_ts, replyTo → the thread of that message, every id an agent hands us
// is checked against the connection's channel and refused otherwise with a
// `connectorRefusal` error (the agent reads the reason, the plugin is not
// charged a crash), Unicode → Slack reaction names, threads created as replies.

import { describe, it, expect } from 'vitest';
import { harness, fakeSub, binding, CFG_A, slackError } from './fakes.js';

async function setup() {
  const h = harness();
  await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
  return { h, p: h.provider, web: h.web('xoxb-bot-A') };
}

describe('send', () => {
  it('converts Markdown to mrkdwn and neutralises every mass mention', async () => {
    const { p, web } = await setup();
    const r = await p.send('o1', 'cn_a', { text: '**Fait** : voir [PR](https://git.example/pr/1) <!channel> <!here> <!everyone> @here <!subteam^S1|@devs> merci <@UALICE001>' });
    const call = web.chat.postMessage.mock.calls.at(-1)[0];
    expect(call.channel).toBe('C0000AAAA');
    expect(call.text).toContain('*Fait*');
    expect(call.text).toContain('<https://git.example/pr/1|PR>');
    expect(call.text).not.toMatch(/<!(channel|here|everyone|subteam)/);
    expect(call.text).toContain('&lt;!channel&gt;');
    expect(call.text).not.toMatch(/(^|\s)@here/);
    expect(call.text).toContain('<@UALICE001>');
    expect(call.thread_ts).toBeUndefined();
    expect(r).toEqual({ messageId: expect.stringMatching(/^\d+\.\d+$/) });
  });

  it('posts in a thread (thread_ts) and returns the thread id', async () => {
    const { p, web } = await setup();
    const root = await p.send('o1', 'cn_a', { text: 'racine' });
    const r = await p.send('o1', 'cn_a', { text: 'suite', threadId: root.messageId });
    expect(web.chat.postMessage.mock.calls.at(-1)[0].thread_ts).toBe(root.messageId);
    expect(r.threadId).toBe(root.messageId);
  });

  it('replyTo a message answers in ITS thread (thread root resolved by conversations.replies)', async () => {
    const { p, web } = await setup();
    web.conversations.replies.mockResolvedValueOnce({ ok: true, messages: [{ ts: '1700000000.000100', thread_ts: '1700000000.000100' }] });
    const r = await p.send('o1', 'cn_a', { text: 'ok', replyTo: '1700000000.000222' });
    expect(web.conversations.replies).toHaveBeenCalledWith({ channel: 'C0000AAAA', ts: '1700000000.000222', limit: 1 });
    expect(web.chat.postMessage.mock.calls.at(-1)[0].thread_ts).toBe('1700000000.000100');
    expect(r.threadId).toBe('1700000000.000100');
  });

  it('refuses a thread id that is not a message ts of the channel (the channel id, garbage, another channel)', async () => {
    const { p, web } = await setup();
    for (const bad of ['C0000AAAA', 'nope', '']) {
      if (!bad) continue;
      await expect(p.send('o1', 'cn_a', { text: 'x', threadId: bad })).rejects.toMatchObject({
        connectorRefusal: true,
        message: expect.stringMatching(/^THREAD_NOT_IN_CHANNEL: /),
      });
    }
    web.conversations.replies.mockRejectedValueOnce(slackError('thread_not_found'));
    await expect(p.send('o1', 'cn_a', { text: 'x', threadId: '1600000000.000001' })).rejects.toMatchObject({
      connectorRefusal: true,
      message: expect.stringMatching(/^THREAD_NOT_IN_CHANNEL: /),
    });
    expect(web.chat.postMessage).not.toHaveBeenCalled();
  });

  it('returns null for a connection that is not bound', async () => {
    const { p } = await setup();
    expect(await p.send('o1', 'cn_unknown', { text: 'x' })).toBeNull();
  });

  it('a Slack error becomes a clear refusal and marks the connection when it is broken', async () => {
    const { p, web } = await setup();
    web.chat.postMessage.mockRejectedValueOnce(slackError('not_in_channel'));
    await expect(p.send('o1', 'cn_a', { text: 'x' })).rejects.toMatchObject({
      connectorRefusal: true,
      message: expect.stringMatching(/SLACK_NOT_IN_CHANNEL: .*not a member of channel C0000AAAA/),
    });
    expect(p.status('o1', 'cn_a')).toBe('error');
    expect(p.failure('o1', 'cn_a')).toMatch(/invite/);
    // Broken → further sends are refused with the reason, nothing posted.
    await expect(p.send('o1', 'cn_a', { text: 'y' })).rejects.toMatchObject({ message: /SLACK_CONNECTION_ERROR/ });
  });
});

describe('react', () => {
  it('maps the host emojis to Slack reaction names', async () => {
    const { p, web } = await setup();
    const m = await p.send('o1', 'cn_a', { text: 'x' });
    for (const [emoji, name] of [
      ['⏳', 'hourglass_flowing_sand'],
      ['👀', 'eyes'],
      ['🔄', 'arrows_counterclockwise'],
      ['🙏', 'pray'],
      ['🎉', 'tada'],
    ]) {
      await p.react('o1', 'cn_a', m.messageId, emoji);
      expect(web.reactions.add).toHaveBeenLastCalledWith({ channel: 'C0000AAAA', timestamp: m.messageId, name });
    }
  });

  it('refuses a message of another channel, and a message outside the given thread', async () => {
    const { p, web } = await setup();
    web.conversations.replies.mockRejectedValueOnce(slackError('thread_not_found'));
    await expect(p.react('o1', 'cn_a', '1600000000.000001', '⏳')).rejects.toMatchObject({
      connectorRefusal: true,
      message: expect.stringMatching(/^MESSAGE_NOT_IN_CHANNEL/),
    });
    const a = await p.send('o1', 'cn_a', { text: 'a' });
    const b = await p.send('o1', 'cn_a', { text: 'b' });
    await expect(p.react('o1', 'cn_a', a.messageId, '⏳', b.messageId)).rejects.toMatchObject({
      message: expect.stringMatching(/^MESSAGE_NOT_IN_CHANNEL/),
    });
    expect(web.reactions.add).not.toHaveBeenCalled();
  });

  it('already_reacted is a success', async () => {
    const { p, web } = await setup();
    const m = await p.send('o1', 'cn_a', { text: 'x' });
    web.reactions.add.mockRejectedValueOnce(slackError('already_reacted'));
    await expect(p.react('o1', 'cn_a', m.messageId, '⏳')).resolves.toBeUndefined();
  });
});

describe('createThread', () => {
  it('anchored on a message: the thread is the replies to it', async () => {
    const { p, web } = await setup();
    const m = await p.send('o1', 'cn_a', { text: 'racine' });
    const r = await p.createThread('o1', 'cn_a', { name: 'Déploiement <!here>', fromMessageId: m.messageId });
    expect(r).toEqual({ threadId: m.messageId, threadName: 'Déploiement <!here>' });
    const call = web.chat.postMessage.mock.calls.at(-1)[0];
    expect(call.thread_ts).toBe(m.messageId);
    expect(call.text).not.toContain('<!here>');
  });

  it('free-standing: a new root message becomes the thread', async () => {
    const { p, web } = await setup();
    const r = await p.createThread('o1', 'cn_a', { name: 'Incident' });
    const call = web.chat.postMessage.mock.calls.at(-1)[0];
    expect(call.thread_ts).toBeUndefined();
    expect(call.text).toBe('🧵 *Incident*');
    expect(r.threadId).toMatch(/^\d+\.\d+$/);
    // …and the lead can post in it right away (known root, no API check).
    await p.send('o1', 'cn_a', { text: 'x', threadId: r.threadId });
    expect(web.conversations.replies).not.toHaveBeenCalled();
  });
});

describe('notify', () => {
  const n = {
    kind: 'session.exit_anomaly',
    orchestrator: { id: 'o1', name: 'team <!channel>', role: 'dev', status: 'running' },
    session: { id: 's1', name: 'worker-1', role: 'dev', type: 'worker', status: 'failed', exitCode: 137 },
    message: 'killed <!here>',
  };

  it('posts a readable coloured notification, mentions neutralised', async () => {
    const { p, web } = await setup();
    expect(await p.notify('o1', 'cn_a', n)).toBe(true);
    const call = web.chat.postMessage.mock.calls.at(-1)[0];
    expect(call.text).toMatch(/Sortie anormale/);
    expect(call.attachments[0].color).toBe('#dc2626');
    const json = JSON.stringify(call);
    expect(json).not.toMatch(/<!(channel|here)>/);
    expect(json).toContain('Code de sortie');
    expect(json).toContain('137');
  });

  it('after the team was detached, uses the binding config', async () => {
    const { h, p } = await setup();
    await p.unsubscribe('o1', 'cn_a');
    const ok = await p.notify('o1', 'cn_a', { ...n, kind: 'orchestrator.ended' }, binding('o1', 'cn_a', CFG_A));
    expect(ok).toBe(true);
    expect(h.web('xoxb-bot-A').chat.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'C0000AAAA' }));
  });

  it('returns false (host falls back) when nothing could be delivered', async () => {
    const { p, web } = await setup();
    web.chat.postMessage.mockRejectedValueOnce(slackError('channel_not_found'));
    expect(await p.notify('o1', 'cn_a', n)).toBe(false);
    expect(await p.notify('o9', 'cn_none', n)).toBe(false);
  });
});
