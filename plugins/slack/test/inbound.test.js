// Inbound: Slack → lead inbox.
//
// Pins the obligations of docs/plugins.md §6.5 on the way in: never push our
// own bot's messages nor other bots' (an agent could otherwise approve its own
// card through connector.send), report the immutable Slack user id as
// `authorId` (the host allow-list compares it verbatim), carry the origin
// (message ts, thread_ts → threadId), list attachments without any token, and
// ack ⏳ only when the host actually delivered.

import { describe, it, expect } from 'vitest';
import { harness, fakeSub, binding, CFG_A, BOT_USER, flush, slackError } from './fakes.js';

async function setup(opts = {}) {
  const h = harness(opts.deps);
  const s = fakeSub('o1', 'cn_a', opts.sub);
  await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), s.sub);
  const socket = h.sockets[0];
  const web = h.web('xoxb-bot-A');
  return { h, s, socket, web };
}

let n = 0;
const ts = () => `1800000${String(100 + ++n).padStart(3, '0')}.000${String(n).padStart(3, '0')}`;
const human = (extra = {}) => ({ type: 'message', channel: 'C0000AAAA', user: 'UALICE001', text: 'bonjour', ts: ts(), ...extra });

describe('inbound messages', () => {
  it('delivers a human message with authorId = Slack user id, the resolved name and the message ts', async () => {
    const { s, socket, web } = await setup();
    const m = human({ text: 'déploie <@UBOB00001> stp' });
    await socket.deliver('message', m);
    expect(s.pushes).toHaveLength(1);
    const { content, meta } = s.pushes[0];
    expect(content).toBe('déploie @name-UBOB00001 stp');
    expect(meta).toMatchObject({
      from: 'slack:name-UALICE001',
      messageId: m.ts,
      authorId: 'UALICE001',
      authorName: 'name-UALICE001',
    });
    expect(meta.threadId).toBeUndefined();
    expect(web.users.info).toHaveBeenCalledWith({ user: 'UALICE001' });
  });

  it('resolves user names once (cache)', async () => {
    const { socket, web } = await setup();
    await socket.deliver('message', human());
    await socket.deliver('message', human());
    expect(web.users.info.mock.calls.filter((c) => c[0].user === 'UALICE001')).toHaveLength(1);
  });

  it('a thread reply carries threadId = thread_ts; a thread root has none', async () => {
    const { s, socket } = await setup();
    const root = human();
    await socket.deliver('message', root);
    await socket.deliver('message', human({ thread_ts: root.ts, text: 'dans le fil' }));
    expect(s.pushes[0].meta.threadId).toBeUndefined();
    expect(s.pushes[1].meta.threadId).toBe(root.ts);
  });

  it('loop guard: own bot, bot_id, app_id, bot_profile and edits / deletes / joins are ignored', async () => {
    const { s, socket } = await setup();
    await socket.deliver('message', human({ user: BOT_USER, text: 'oui' }));
    await socket.deliver('message', human({ bot_id: 'B999', text: 'oui' }));
    await socket.deliver('message', human({ app_id: 'A999', text: 'oui' }));
    await socket.deliver('message', human({ bot_profile: { id: 'B1' } }));
    await socket.deliver('message', human({ subtype: 'bot_message', bot_id: 'B1' }));
    await socket.deliver('message', human({ subtype: 'message_changed', message: { text: 'x' } }));
    await socket.deliver('message', human({ subtype: 'message_deleted' }));
    await socket.deliver('message', human({ subtype: 'channel_join' }));
    await socket.deliver('message', human({ subtype: 'channel_topic' }));
    await socket.deliver('message', human({ hidden: true }));
    expect(s.pushes).toHaveLength(0);
  });

  it('file_share and thread_broadcast are human messages', async () => {
    const { s, socket } = await setup();
    await socket.deliver('message', human({ subtype: 'thread_broadcast', thread_ts: '1700000000.000001' }));
    await socket.deliver(
      'message',
      human({
        subtype: 'file_share',
        text: 'voici',
        files: [{ id: 'F123', name: 'plan.pdf', mimetype: 'application/pdf', size: 2048, url_private: 'https://files.slack.com/files-pri/T1-F123/plan.pdf' }],
      }),
    );
    expect(s.pushes).toHaveLength(2);
    const { content, meta } = s.pushes[1];
    expect(content).toContain('voici');
    expect(content).toContain('plan.pdf (application/pdf, 2.0 KB) — https://files.slack.com/files-pri/T1-F123/plan.pdf');
    expect(content).not.toMatch(/xox[bp]-/);
    expect(meta.attachments).toEqual([
      { name: 'plan.pdf', url: 'https://files.slack.com/files-pri/T1-F123/plan.pdf', contentType: 'application/pdf', size: 2048 },
    ]);
  });

  it('message + app_mention of the same ts, and a retried envelope, are delivered once', async () => {
    const { s, socket } = await setup();
    const m = human({ text: '<@UBOT000001> salut' });
    await socket.deliver('message', m, { event_id: 'Ev1' });
    await socket.deliver('app_mention', { ...m, type: 'app_mention' }, { event_id: 'Ev2' });
    await socket.deliver('message', m, { event_id: 'Ev1' });
    expect(s.pushes).toHaveLength(1);
  });

  it('every envelope is acked, even ignored ones', async () => {
    const { socket } = await setup();
    const ack = await socket.deliver('message', human({ bot_id: 'B1' }));
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it('an author outside the allow-list is rejected early: no users.info, no push, no ⏳', async () => {
    const { s, socket, web } = await setup({ sub: { allowed: [] } });
    await socket.deliver('message', human());
    await flush();
    expect(s.sub.pushToLeadInbox).not.toHaveBeenCalled();
    expect(web.users.info).not.toHaveBeenCalled();
    expect(web.reactions.add).not.toHaveBeenCalled();
  });

  it('⏳ only when the host delivered; never when ackReaction is off', async () => {
    const a = await setup();
    a.s.sub.pushToLeadInbox.mockReturnValueOnce({ delivered: false, reason: 'no_lead' });
    await a.socket.deliver('message', human());
    await flush();
    expect(a.web.reactions.add).not.toHaveBeenCalled();

    const b = await setup({ deps: { ackReaction: () => false } });
    await b.socket.deliver('message', human());
    await flush();
    expect(b.s.pushes).toHaveLength(1);
    expect(b.web.reactions.add).not.toHaveBeenCalled();
  });

  it('a failing ⏳ or users.info never blocks delivery nor throws', async () => {
    const { s, socket, web } = await setup();
    web.users.info.mockRejectedValue(slackError('missing_scope', { needed: 'users:read' }));
    web.reactions.add.mockRejectedValue(slackError('missing_scope', { needed: 'reactions:write' }));
    await socket.deliver('message', human());
    await flush();
    expect(s.pushes).toHaveLength(1);
    expect(s.pushes[0].meta.authorName).toBe('UALICE001');
  });

  it('a push that throws is contained', async () => {
    const { s, socket } = await setup();
    s.sub.pushToLeadInbox.mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(socket.deliver('message', human())).resolves.toBeDefined();
  });

  it('Slack markup is rendered readable (links, channels, broadcasts, entities, shortcodes)', async () => {
    const { s, socket } = await setup();
    await socket.deliver('message', human({ text: 'voir <https://a.example/x|la doc> dans <#C0000AAAA|ops> &lt;ok&gt; :white_check_mark: <!here>' }));
    expect(s.pushes[0].content).toBe('voir la doc (https://a.example/x) dans #ops <ok> ✅ @here');
  });

  it('messages of other channels are not delivered', async () => {
    const { s, socket } = await setup();
    await socket.deliver('message', human({ channel: 'C0000OTHER' }));
    expect(s.pushes).toHaveLength(0);
  });
});
