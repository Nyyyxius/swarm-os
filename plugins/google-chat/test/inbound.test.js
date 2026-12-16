// Inbound: Pub/Sub message → lead inbox.
//
//  - acked FIRST, deduplicated (Pub/Sub id and message name);
//  - authorId = the numeric Google user id, messageId = message name,
//    threadId only for a reply in a thread;
//  - loop guard: apps / bots never reach the lead;
//  - early allow-list reject, with a private notice giving the author's id;
//  - events older than the backlog limit are dropped;
//  - attachments are described, never downloaded.

import { describe, it, expect, vi } from 'vitest';
import { harness, fakeSub, binding, CFG_1, ALICE, BOB, SPACE_1, SPACE_2, messageEvent, flush } from './fakes.js';

async function setup(opts = {}, subOpts = {}) {
  const h = harness(opts);
  const s = fakeSub('o1', 'cn_a', subOpts);
  await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), s.sub);
  return { h, s, stream: h.streams[0], chat: h.chat() };
}

describe('inbound', () => {
  it('pushes the text with a stable author id and the message name', async () => {
    const { s, stream } = await setup();
    const ev = messageEvent({ text: '@swarm déploie', argumentText: ' déploie' });
    const m = await stream.deliver(ev);
    expect(m.ack).toHaveBeenCalled();
    expect(s.pushes).toHaveLength(1);
    expect(s.pushes[0].content).toBe('déploie');
    expect(s.pushes[0].meta).toEqual({
      from: 'gchat:Alice',
      messageId: ev.message.name,
      authorId: ALICE.id,
      authorName: 'Alice',
    });
  });

  it('a reply in a thread carries the thread; a top-level message does not', async () => {
    const { s, stream } = await setup();
    const thread = `${SPACE_1}/threads/abc`;
    await stream.deliver(messageEvent({ text: 'top', thread }));
    await stream.deliver(messageEvent({ text: 'reply', thread, threadReply: true }));
    expect(s.pushes[0].meta.threadId).toBeUndefined();
    expect(s.pushes[1].meta.threadId).toBe(thread);
  });

  it('ignores apps and bots (loop guard)', async () => {
    const { s, stream } = await setup({}, { allowed: [ALICE.id] });
    await stream.deliver(messageEvent({ bot: true }));
    expect(s.pushes).toHaveLength(0);
    expect(s.sub.isAuthorAllowed).not.toHaveBeenCalled();
  });

  it('deduplicates a redelivered message (same Pub/Sub id, or same message name)', async () => {
    const { s, stream } = await setup();
    const ev = messageEvent();
    await stream.deliver(ev, { id: 'p1' });
    await stream.deliver(ev, { id: 'p1' });
    await stream.deliver(ev, { id: 'p2' });
    expect(s.pushes).toHaveLength(1);
  });

  it('an author outside the allow-list is rejected early and told their id, privately, once', async () => {
    const { s, stream, chat } = await setup();
    await stream.deliver(messageEvent({ user: BOB, text: 'yo' }));
    await stream.deliver(messageEvent({ user: BOB, text: 'yo encore' }));
    expect(s.sub.pushToLeadInbox).not.toHaveBeenCalled();
    expect(chat.createMessage).toHaveBeenCalledTimes(1);
    const [space, body] = chat.createMessage.mock.calls[0];
    expect(space).toBe(SPACE_1);
    expect(body.privateMessageViewer).toEqual({ name: `users/${BOB.id}` });
    expect(body.text).toContain(BOB.id);
  });

  it('in a DM the notice is a plain message (already private)', async () => {
    const { stream, chat } = await setup();
    await stream.deliver(messageEvent({ user: BOB, spaceType: 'DIRECT_MESSAGE' }));
    expect(chat.createMessage.mock.calls[0][1].privateMessageViewer).toBeUndefined();
  });

  it('the notice can be turned off', async () => {
    const { stream, chat } = await setup({ unknownUserNotice: () => false });
    await stream.deliver(messageEvent({ user: BOB }));
    expect(chat.createMessage).not.toHaveBeenCalled();
  });

  it('drops events older than the backlog limit (acked, not delivered)', async () => {
    const { s, stream } = await setup({ maxBacklogMinutes: () => 30 });
    const m = await stream.deliver(messageEvent({ text: 'vieux' }), { publishTime: new Date(Date.now() - 31 * 60_000) });
    expect(m.ack).toHaveBeenCalled();
    expect(s.pushes).toHaveLength(0);
    await stream.deliver(messageEvent({ text: 'récent' }), { publishTime: new Date(Date.now() - 29 * 60_000) });
    expect(s.pushes.map((p) => p.content)).toEqual(['récent']);
  });

  it('0 = no age limit', async () => {
    const { s, stream } = await setup({ maxBacklogMinutes: () => 0 });
    await stream.deliver(messageEvent({ text: 'très vieux' }), { publishTime: new Date(Date.now() - 7 * 24 * 3600_000) });
    expect(s.pushes).toHaveLength(1);
  });

  it('describes attachments (Drive link), never downloads', async () => {
    const { s, stream, chat } = await setup();
    await stream.deliver(
      messageEvent({
        text: 'voici',
        attachment: [{ contentName: 'plan.pdf', contentType: 'application/pdf', driveDataRef: { driveFileId: '1AbCdEfGhIjKlMnOp' } }],
      }),
    );
    expect(s.pushes[0].content).toContain('Attachments:');
    expect(s.pushes[0].content).toContain('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view');
    expect(s.pushes[0].meta.attachments).toEqual([
      { name: 'plan.pdf', url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view', contentType: 'application/pdf' },
    ]);
    expect(chat.getMessage).not.toHaveBeenCalled();
  });

  it('ignores non-JSON messages, unknown spaces and events of no interest, without throwing', async () => {
    const { s, stream } = await setup();
    await stream.deliver('not json');
    await stream.deliver(messageEvent({ space: 'spaces/AAAAother' }));
    await stream.deliver({ type: 'WIDGET_UPDATED', space: { name: SPACE_1 } });
    expect(s.pushes).toHaveLength(0);
  });

  it('a push that throws is contained', async () => {
    const { s, stream, h } = await setup();
    s.sub.pushToLeadInbox.mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(stream.deliver(messageEvent())).resolves.toBeDefined();
    expect(h.deps.log.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'google_chat.push_failed' }));
  });

  it('added to a space nobody claims (after a grace period): the app posts the space id', async () => {
    let t = Date.now();
    const { h, stream, chat } = await setup({ now: () => t });
    await stream.deliver({ type: 'ADDED_TO_SPACE', space: { name: 'spaces/AAAAnew01', spaceType: 'SPACE' }, user: { name: `users/${ALICE.id}`, type: 'HUMAN' } });
    expect(chat.createMessage).not.toHaveBeenCalled();
    t += 121_000;
    await h.provider.bound.get('o1:cn_a').pull.expireUnrouted();
    expect(chat.createMessage).toHaveBeenCalledWith('spaces/AAAAnew01', expect.objectContaining({ text: expect.stringContaining('spaces/AAAAnew01') }));
  });

  it('a message for a space whose team is not wired yet is delivered when it subscribes (server start)', async () => {
    const { h, stream } = await setup();
    const m = await stream.deliver(messageEvent({ space: SPACE_2, text: 'en attente' }));
    expect(m.ack).toHaveBeenCalled();
    const b = fakeSub('o2', 'cn_b');
    await h.provider.subscribe(binding('o2', 'cn_b', { ...CFG_1, space: SPACE_2 }), b.sub);
    await flush();
    expect(b.pushes.map((p) => p.content)).toEqual(['en attente']);
    expect(h.streams).toHaveLength(1);
  });

  it('a space the app was added to that a team claims within the grace period gets no welcome', async () => {
    let t = Date.now();
    const { h, stream, chat } = await setup({ now: () => t });
    await stream.deliver({ type: 'ADDED_TO_SPACE', space: { name: SPACE_2, spaceType: 'SPACE' }, user: { name: `users/${ALICE.id}`, type: 'HUMAN' } });
    await h.provider.subscribe(binding('o2', 'cn_b', { ...CFG_1, space: SPACE_2 }), fakeSub('o2', 'cn_b').sub);
    t += 121_000;
    await h.provider.bound.get('o1:cn_a').pull.expireUnrouted();
    expect(chat.createMessage).not.toHaveBeenCalled();
  });

  it('added by an @mention to a bound space: the message is delivered too', async () => {
    const { s, stream } = await setup();
    const ev = messageEvent({ text: '@swarm salut', argumentText: 'salut' });
    await stream.deliver({ ...ev, type: 'ADDED_TO_SPACE' });
    expect(s.pushes.map((p) => p.content)).toEqual(['salut']);
  });

  it('logs nothing secret', async () => {
    const { h, stream } = await setup();
    await stream.deliver(messageEvent());
    const all = JSON.stringify([...h.deps.log.info.mock.calls, ...h.deps.log.warn.mock.calls]);
    expect(all).not.toContain('PRIVATE KEY');
    expect(vi.isMockFunction(h.deps.log.info)).toBe(true);
  });
});
