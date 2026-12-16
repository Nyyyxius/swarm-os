// Outbound: connector.send / connector.create_thread / notifications.
//
//  - Markdown converted, mass mentions defused, a requestId on every post;
//  - every id an agent hands is checked against the connection's space
//    (THREAD_NOT_IN_SPACE, MESSAGE_NOT_IN_SPACE) as a refusal, never a crash;
//  - a split text that fails midway says what is already posted;
//  - notifications are cards, also after the team was detached.

import { describe, it, expect } from 'vitest';
import { harness, fakeSub, binding, CFG_1, SPACE_1, SPACE_2, httpError, messageEvent, grantError } from './fakes.js';

async function setup() {
  const h = harness();
  const s = fakeSub('o1', 'cn_a');
  await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), s.sub);
  return { h, s, chat: h.chat(), stream: h.streams[0] };
}

const NOTE = {
  kind: 'orchestrator.ended',
  orchestrator: { id: 'o1', name: 'team', role: 'dev', status: 'stopped' },
  message: 'terminé',
};

describe('send', () => {
  it('posts converted text with a requestId, no mass mention', async () => {
    const { h, chat } = await setup();
    const r = await h.provider.send('o1', 'cn_a', { text: '**fait** <users/all>' });
    const [space, body, o] = chat.createMessage.mock.calls[0];
    expect(space).toBe(SPACE_1);
    expect(body.text).toBe('*fait* <\u200busers/all>');
    expect(body.thread).toBeUndefined();
    expect(o.requestId).toMatch(/^m-/);
    expect(r.messageId).toMatch(/^spaces\/AAAAspace1\/messages\//);
    expect(r.threadId).toBeUndefined();
  });

  it('threadId of the space → posted in the thread, failing rather than opening a new one', async () => {
    const { h, chat } = await setup();
    const thread = `${SPACE_1}/threads/t1`;
    const r = await h.provider.send('o1', 'cn_a', { text: 'x', threadId: thread });
    const [, body, o] = chat.createMessage.mock.calls[0];
    expect(body.thread).toEqual({ name: thread });
    expect(o.replyOption).toBe('REPLY_MESSAGE_OR_FAIL');
    expect(r.threadId).toBe(thread);
  });

  it('refuses a thread of another space, the space itself, or garbage', async () => {
    const { h, chat } = await setup();
    for (const threadId of [`${SPACE_2}/threads/t1`, SPACE_1, 'abc', `${SPACE_1}/threads/../x`]) {
      await expect(h.provider.send('o1', 'cn_a', { text: 'x', threadId })).rejects.toMatchObject({
        connectorRefusal: true,
        message: expect.stringMatching(/^THREAD_NOT_IN_SPACE/),
      });
    }
    expect(chat.createMessage).not.toHaveBeenCalled();
  });

  it('a thread Chat does not know → THREAD_NOT_IN_SPACE, the connection stays ready', async () => {
    const { h, chat } = await setup();
    chat.createMessage.mockRejectedValueOnce(httpError(404, 'Requested entity was not found.'));
    await expect(h.provider.send('o1', 'cn_a', { text: 'x', threadId: `${SPACE_1}/threads/gone` })).rejects.toMatchObject({
      connectorRefusal: true,
      message: expect.stringMatching(/^THREAD_NOT_IN_SPACE/),
    });
    expect(h.provider.status('o1', 'cn_a')).toBe('ready');
  });

  it('replyTo → the thread of that message (from the inbound cache, else messages.get)', async () => {
    const { h, chat, stream } = await setup();
    const ev = messageEvent({ thread: `${SPACE_1}/threads/known` });
    await stream.deliver(ev);
    await h.provider.send('o1', 'cn_a', { text: 'a', replyTo: ev.message.name });
    expect(chat.createMessage.mock.calls[0][1].thread).toEqual({ name: `${SPACE_1}/threads/known` });
    expect(chat.getMessage).not.toHaveBeenCalled();
    await h.provider.send('o1', 'cn_a', { text: 'b', replyTo: `${SPACE_1}/messages/older` });
    expect(chat.getMessage).toHaveBeenCalledWith(`${SPACE_1}/messages/older`);
    expect(chat.createMessage.mock.calls[1][1].thread).toEqual({ name: `${SPACE_1}/threads/Tolder` });
  });

  it('replyTo of another space, or unknown to Chat → MESSAGE_NOT_IN_SPACE', async () => {
    const { h, chat } = await setup();
    await expect(h.provider.send('o1', 'cn_a', { text: 'x', replyTo: `${SPACE_2}/messages/m1` })).rejects.toMatchObject({
      message: expect.stringMatching(/^MESSAGE_NOT_IN_SPACE/),
    });
    chat.getMessage.mockRejectedValueOnce(httpError(404, 'not found'));
    await expect(h.provider.send('o1', 'cn_a', { text: 'x', replyTo: `${SPACE_1}/messages/nope` })).rejects.toMatchObject({
      connectorRefusal: true,
      message: expect.stringMatching(/^MESSAGE_NOT_IN_SPACE/),
    });
  });

  it('a reply_to the app may not read (403) is a refusal; the connection stays ready', async () => {
    const { h, chat } = await setup();
    chat.getMessage.mockRejectedValueOnce(httpError(403, 'The caller does not have permission'));
    await expect(h.provider.send('o1', 'cn_a', { text: 'x', replyTo: `${SPACE_1}/messages/secret` })).rejects.toMatchObject({
      connectorRefusal: true,
      message: expect.stringMatching(/^MESSAGE_NOT_IN_SPACE/),
    });
    expect(h.provider.status('o1', 'cn_a')).toBe('ready');
  });

  it('a 403 on a post re-checks the space instead of breaking the connection', async () => {
    const { h, chat } = await setup();
    chat.createMessage.mockRejectedValueOnce(httpError(403, 'The caller does not have permission'));
    await expect(h.provider.send('o1', 'cn_a', { text: 'x' })).rejects.toMatchObject({ connectorRefusal: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(chat.getSpace).toHaveBeenCalledTimes(2);
    expect(h.provider.status('o1', 'cn_a')).toBe('ready');
  });

  it('a long text is split; a failure midway names what is posted and where the rest starts', async () => {
    const { h, chat } = await setup();
    const text = Array.from({ length: 300 }, (_, i) => `ligne ${i} ${'x'.repeat(20)}`).join('\n');
    chat.createMessage.mockImplementationOnce(async (space) => ({ name: `${space}/messages/P1`, thread: { name: `${space}/threads/P1` } }));
    chat.createMessage.mockRejectedValueOnce(httpError(500, 'backend error'));
    const err = await h.provider.send('o1', 'cn_a', { text }).catch((e) => e);
    expect(err.connectorRefusal).toBe(true);
    expect(err.message).toMatch(/^GCHAT_PARTIAL_SEND: 1 of \d+ part\(s\) already posted \(spaces\/AAAAspace1\/messages\/P1\)/);
    expect(err.message).toContain('Resend only the rest');
    for (const call of chat.createMessage.mock.calls) expect(call[1].text.length).toBeLessThanOrEqual(4000);
  });

  it('a revoked key marks the connection in error with the reason', async () => {
    const { h, chat } = await setup();
    chat.createMessage.mockRejectedValueOnce(grantError());
    await expect(h.provider.send('o1', 'cn_a', { text: 'x' })).rejects.toMatchObject({ connectorRefusal: true });
    expect(h.provider.status('o1', 'cn_a')).toBe('error');
    expect(h.provider.failure('o1', 'cn_a')).toMatch(/invalid_grant/);
    await expect(h.provider.send('o1', 'cn_a', { text: 'x' })).rejects.toMatchObject({ message: expect.stringMatching(/^GCHAT_CONNECTION_ERROR/) });
  });

  it('an unbound connection → null', async () => {
    const { h } = await setup();
    expect(await h.provider.send('o9', 'cn_x', { text: 'x' })).toBeNull();
  });
});

describe('createThread', () => {
  it('anchored on a message: in its thread', async () => {
    const { h, chat } = await setup();
    const r = await h.provider.createThread('o1', 'cn_a', { name: 'Suivi', fromMessageId: `${SPACE_1}/messages/abc` });
    expect(r).toEqual({ threadId: `${SPACE_1}/threads/Tabc`, threadName: 'Suivi' });
    expect(chat.createMessage.mock.calls[0][1]).toMatchObject({ text: '🧵 *Suivi*', thread: { name: `${SPACE_1}/threads/Tabc` } });
  });

  it('free: a new message with its own thread key', async () => {
    const { h, chat } = await setup();
    const r = await h.provider.createThread('o1', 'cn_a', { name: 'Nouveau *sujet*' });
    const [, body, o] = chat.createMessage.mock.calls[0];
    expect(body.text).toBe('🧵 *Nouveau sujet*');
    expect(o.threadKey).toMatch(/^thread-/);
    expect(o.replyOption).toBe('REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD');
    expect(r.threadId).toMatch(/^spaces\/AAAAspace1\/threads\//);
  });

  it('anchored on a message of another space → refused', async () => {
    const { h } = await setup();
    await expect(h.provider.createThread('o1', 'cn_a', { name: 'x', fromMessageId: `${SPACE_2}/messages/a` })).rejects.toMatchObject({
      message: expect.stringMatching(/^MESSAGE_NOT_IN_SPACE/),
    });
  });
});

describe('notify', () => {
  it('a card on a live connection', async () => {
    const { h, chat } = await setup();
    expect(await h.provider.notify('o1', 'cn_a', NOTE)).toBe(true);
    const [space, body] = chat.createMessage.mock.calls[0];
    expect(space).toBe(SPACE_1);
    expect(body.cardsV2[0].card.header.title).toBe('■ Équipe terminée');
  });

  it('after the team was detached: from the binding config', async () => {
    const { h, chat } = await setup();
    await h.provider.unsubscribe('o1', 'cn_a');
    expect(await h.provider.notify('o1', 'cn_a', NOTE, binding('o1', 'cn_a', CFG_1))).toBe(true);
    expect(chat.createMessage).toHaveBeenCalledTimes(1);
  });

  it('false when nothing was delivered (the host falls back)', async () => {
    const { h, chat } = await setup();
    chat.createMessage.mockRejectedValueOnce(httpError(403, 'denied'));
    expect(await h.provider.notify('o1', 'cn_a', NOTE)).toBe(false);
    expect(await h.provider.notify('o9', 'cn_x', NOTE)).toBe(false);
  });
});
