// One Pub/Sub pull per SUBSCRIPTION, shared by every connection that uses it.
//
// Pub/Sub hands each message to ONE subscriber of a subscription: two pulls
// on the same subscription would split the messages between two teams. The
// pool keys pulls by subscription, routes by space and fans out to every
// connection of a space; the pull stops with its last connection.

import { describe, it, expect } from 'vitest';
import { harness, fakeSub, binding, CFG_1, CFG_2, CFG_B, SUB_A, SPACE_1, SPACE_2, messageEvent, flush } from './fakes.js';

describe('pool', () => {
  it('two connections on one subscription and two spaces → one pull, routed by space', async () => {
    const h = harness();
    const a = fakeSub('o1', 'cn_a');
    const b = fakeSub('o2', 'cn_b');
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), a.sub);
    await h.provider.subscribe(binding('o2', 'cn_b', CFG_2), b.sub);
    expect(h.streams).toHaveLength(1);
    expect(h.provider.pool.refCount(SUB_A)).toBe(2);
    await h.streams[0].deliver(messageEvent({ space: SPACE_1, text: 'pour A' }));
    await h.streams[0].deliver(messageEvent({ space: SPACE_2, text: 'pour B' }));
    expect(a.pushes.map((p) => p.content)).toEqual(['pour A']);
    expect(b.pushes.map((p) => p.content)).toEqual(['pour B']);
  });

  it('two subscriptions → two pulls', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    await h.provider.subscribe(binding('o2', 'cn_b', CFG_B), fakeSub('o2', 'cn_b').sub);
    expect(h.streams).toHaveLength(2);
    expect(h.provider.pool.size()).toBe(2);
  });

  it('two connections on the same space both get the message (fan-out), once each', async () => {
    const h = harness();
    const a = fakeSub('o1', 'cn_a');
    const b = fakeSub('o2', 'cn_b');
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), a.sub);
    await h.provider.subscribe(binding('o2', 'cn_b', CFG_1), b.sub);
    const ev = messageEvent({ text: 'à tous' });
    await h.streams[0].deliver(ev);
    await h.streams[0].deliver(ev); // at-least-once: redelivered
    expect(a.pushes).toHaveLength(1);
    expect(b.pushes).toHaveLength(1);
  });

  it('unsubscribe releases one reference; the last one closes the pull; a new subscribe reopens', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    await h.provider.subscribe(binding('o2', 'cn_b', CFG_2), fakeSub('o2', 'cn_b').sub);
    await h.provider.unsubscribe('o1', 'cn_a');
    expect(h.streams[0].close).not.toHaveBeenCalled();
    expect(h.provider.status('o1', 'cn_a')).toBe('unbound');
    await h.provider.unsubscribe('o2', 'cn_b');
    expect(h.streams[0].close).toHaveBeenCalled();
    expect(h.provider.pool.size()).toBe(0);
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    expect(h.streams).toHaveLength(2);
  });

  it('re-subscribing a connection (new config) does not leak a reference', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_2), fakeSub('o1', 'cn_a').sub);
    expect(h.provider.pool.refCount(SUB_A)).toBe(1);
  });

  it('concurrent subscribes open ONE pull', async () => {
    const h = harness();
    await Promise.all([
      h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub),
      h.provider.subscribe(binding('o2', 'cn_b', CFG_2), fakeSub('o2', 'cn_b').sub),
    ]);
    expect(h.streams).toHaveLength(1);
    expect(h.deps.checkSubscription).toHaveBeenCalledTimes(1);
  });

  it('stopAll closes everything; nothing reopens after it; a late message is nacked', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    const stream = h.streams[0];
    await h.provider.stopAll();
    expect(stream.close).toHaveBeenCalled();
    const m = await stream.deliver(messageEvent());
    expect(m.nack).toHaveBeenCalled();
    expect(m.ack).not.toHaveBeenCalled();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    await flush();
    expect(h.streams).toHaveLength(1);
  });
});
