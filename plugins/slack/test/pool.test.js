// The pool: ONE Socket Mode connection per app token, shared and refcounted.
//
// Slack hands each event to ONE socket of an app, so two sockets on the same
// app token would each lose about half of the messages (the v1 slack-bridge
// bug). These tests pin: one socket per app token whatever the number of
// connections / teams / channels, routing by channel, fan-out to every
// connection of a channel, release of the reference on unsubscribe, socket
// stopped by the last one, stopAll.

import { describe, it, expect } from 'vitest';
import { harness, fakeSub, binding, CFG_A, CFG_A2, CFG_B, flush } from './fakes.js';

const msg = (channel, extra = {}) => ({ type: 'message', channel, user: 'UALICE001', text: 'salut', ts: `1800000000.${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`, ...extra });

describe('SlackAppPool — one socket per app token', () => {
  it('two connections on the same app token and two channels share ONE socket, routed by channel', async () => {
    const h = harness();
    const a = fakeSub('o1', 'cn_a');
    const b = fakeSub('o2', 'cn_b');
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), a.sub);
    await h.provider.subscribe(binding('o2', 'cn_b', CFG_A2), b.sub);

    expect(h.deps.createSocket).toHaveBeenCalledTimes(1);
    expect(h.sockets).toHaveLength(1);
    expect(h.provider.pool.size()).toBe(1);
    expect(h.provider.pool.refCount('xapp-1-A')).toBe(2);
    expect(h.provider.status('o1', 'cn_a')).toBe('ready');
    expect(h.provider.status('o2', 'cn_b')).toBe('ready');

    await h.sockets[0].deliver('message', msg('C0000AAAA', { text: 'pour A' }));
    await h.sockets[0].deliver('message', msg('C0000BBBB', { text: 'pour B' }));
    await h.sockets[0].deliver('message', msg('C0000ZZZZ', { text: 'personne' }));
    expect(a.pushes.map((p) => p.content)).toEqual(['pour A']);
    expect(b.pushes.map((p) => p.content)).toEqual(['pour B']);
  });

  it('two app tokens → two sockets', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    await h.provider.subscribe(binding('o1', 'cn_b', CFG_B), fakeSub('o1', 'cn_b').sub);
    expect(h.sockets.map((s) => s.appToken).sort()).toEqual(['xapp-1-A', 'xapp-1-B']);
  });

  it('fan-out: two connections on the SAME channel each receive the message, ⏳ posted once', async () => {
    const h = harness();
    const a = fakeSub('o1', 'cn_a');
    const b = fakeSub('o2', 'cn_b');
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), a.sub);
    await h.provider.subscribe(binding('o2', 'cn_b', CFG_A), b.sub);
    const m = msg('C0000AAAA');
    const ack = await h.sockets[0].deliver('message', m);
    await flush();
    expect(ack).toHaveBeenCalledTimes(1);
    expect(a.pushes).toHaveLength(1);
    expect(b.pushes).toHaveLength(1);
    expect(h.web('xoxb-bot-A').reactions.add).toHaveBeenCalledTimes(1);
    expect(h.web('xoxb-bot-A').reactions.add).toHaveBeenCalledWith({
      channel: 'C0000AAAA',
      timestamp: m.ts,
      name: 'hourglass_flowing_sand',
    });
  });

  it('unsubscribe releases the reference; the LAST one stops the socket; a new subscribe opens a fresh one', async () => {
    const h = harness();
    const a = fakeSub('o1', 'cn_a');
    const b = fakeSub('o2', 'cn_b');
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), a.sub);
    await h.provider.subscribe(binding('o2', 'cn_b', CFG_A2), b.sub);

    await h.provider.unsubscribe('o1', 'cn_a');
    expect(h.provider.pool.refCount('xapp-1-A')).toBe(1);
    expect(h.sockets[0].disconnect).not.toHaveBeenCalled();
    expect(h.provider.status('o1', 'cn_a')).toBe('unbound');
    // A detached connection receives nothing any more.
    await h.sockets[0].deliver('message', msg('C0000AAAA'));
    expect(a.pushes).toHaveLength(0);

    await h.provider.unsubscribe('o2', 'cn_b');
    expect(h.sockets[0].disconnect).toHaveBeenCalledTimes(1);
    expect(h.provider.pool.size()).toBe(0);

    await h.provider.subscribe(binding('o3', 'cn_c', CFG_A), fakeSub('o3', 'cn_c').sub);
    expect(h.sockets).toHaveLength(2);
    expect(h.sockets[1].start).toHaveBeenCalledTimes(1);
  });

  it('unsubscribe of an unknown connection is a no-op; re-subscribing the same key does not leak a reference', async () => {
    const h = harness();
    await h.provider.unsubscribe('nope', 'cn_x');
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    expect(h.provider.pool.refCount('xapp-1-A')).toBe(1);
  });

  it('a token change on the same connection moves it to the other app and stops the old socket', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_B), fakeSub('o1', 'cn_a').sub);
    expect(h.sockets[0].disconnect).toHaveBeenCalledTimes(1);
    expect(h.provider.pool.refCount('xapp-1-B')).toBe(1);
    expect(h.provider.pool.refCount('xapp-1-A')).toBe(0);
  });

  it('stopAll disconnects every socket and unbinds everything', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    await h.provider.subscribe(binding('o1', 'cn_b', CFG_B), fakeSub('o1', 'cn_b').sub);
    await h.provider.stopAll();
    expect(h.sockets.every((s) => s.disconnect.mock.calls.length === 1)).toBe(true);
    expect(h.provider.pool.size()).toBe(0);
    expect(h.provider.status('o1', 'cn_a')).toBe('unbound');
    expect(await h.provider.send('o1', 'cn_a', { text: 'x' })).toBeNull();
  });

  it('concurrent subscribes on a brand-new app token start ONE socket', async () => {
    const h = harness();
    await Promise.all([
      h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub),
      h.provider.subscribe(binding('o2', 'cn_b', CFG_A2), fakeSub('o2', 'cn_b').sub),
    ]);
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0].start).toHaveBeenCalledTimes(1);
  });
});
