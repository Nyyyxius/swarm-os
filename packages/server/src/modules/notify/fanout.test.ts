/**
 * `ConnectorFanoutNotifier` (connectors v2 step 6): every connection of the
 * role gets the notification, a failing / slow one never blocks the others,
 * the instance notifier's boot-quiet `muteUntil` is honoured, and the instance
 * notifier stays the fallback when no connection delivers.
 */

import { describe, it, expect, vi } from 'vitest';
import { ConnectorFanoutNotifier } from './fanout.js';
import type { Notifier, NotificationInput } from './index.js';
import type { Connector } from '../roles/index.js';
import type { ChannelConnectorProviderV2 } from '../plugins/api-types.js';

const input: NotificationInput = {
  kind: 'session.waiting',
  orchestrator: { id: 'o1', name: 'team', role: 'r', status: 'running' },
  message: 'needs you',
};

function fallback(): Notifier & { notify: ReturnType<typeof vi.fn> } {
  return { notify: vi.fn(async () => {}), notifyCustom: vi.fn(async () => {}) } as never;
}

function provider(over: Partial<ChannelConnectorProviderV2> = {}): ChannelConnectorProviderV2 {
  return {
    apiVersion: 2,
    capabilities: { maxMessageLength: 2000 },
    subscribe: async () => {},
    unsubscribe: async () => {},
    stopAll: async () => {},
    send: vi.fn(async () => ({ messageId: 'm' })),
    ...over,
  };
}

function make(connectors: Connector[], providers: Record<string, ChannelConnectorProviderV2>, fb = fallback()) {
  const n = new ConnectorFanoutNotifier({
    roleId: 'r1',
    getRole: () => ({ connectors }),
    registry: { get: (t) => providers[t] ?? null },
    fallback: fb,
    timeoutMs: 50,
  });
  return { n, fb };
}

describe('ConnectorFanoutNotifier', () => {
  it('delivers to every connection; one failing or hanging connection does not block the others', async () => {
    const good = provider({ notify: vi.fn(async () => true) });
    const bad = provider({
      notify: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    const slow = provider({ notify: vi.fn(() => new Promise<boolean>(() => {})) });
    const plain = provider(); // no notify → formatted text through send
    const { n, fb } = make(
      [
        { id: 'cn_bad', type: 'bad', config: {} },
        { id: 'cn_slow', type: 'slow', config: {} },
        { id: 'cn_good', type: 'good', config: { webhookUrl: 'https://h' } },
        { id: 'cn_plain', type: 'plain', config: {} },
      ],
      { good, bad, slow, plain },
    );
    await n.notify(input);
    expect(good.notify).toHaveBeenCalledWith(
      'o1',
      'cn_good',
      input,
      expect.objectContaining({ connectorId: 'cn_good', config: { webhookUrl: 'https://h' } }),
    );
    expect(plain.send).toHaveBeenCalledWith('o1', 'cn_plain', { text: expect.stringContaining('needs you') });
    expect(fb.notify).not.toHaveBeenCalled();
  });

  it("honours 'none' and disabled connections, and falls back to the instance notifier", async () => {
    const p = provider({ notify: vi.fn(async () => true) });
    const { n, fb } = make(
      [
        { id: 'cn_none', type: 'p', config: {}, notify: 'none' },
        { id: 'cn_off', type: 'p', config: {}, enabled: false, notify: ['orchestrator.ended'] },
      ],
      { p },
    );
    await n.notify(input);
    expect(p.notify).not.toHaveBeenCalled();
    // Nobody does notifications → the instance notifier (pre-v2 behaviour).
    expect(fb.notify).toHaveBeenCalledWith(input);
  });

  it('a kind left out of an explicit list is dropped, not re-routed to the instance notifier', async () => {
    const p = provider({ notify: vi.fn(async () => true) });
    const { n, fb } = make(
      [
        { id: 'cn_none', type: 'p', config: {}, notify: 'none' },
        { id: 'cn_other', type: 'p', config: {}, notify: ['orchestrator.ended'] },
      ],
      { p },
    );
    await n.notify(input);
    expect(p.notify).not.toHaveBeenCalled();
    expect(fb.notify).not.toHaveBeenCalled();

    // The same connection still gets (and the fallback still skips) what it lists.
    await n.notify({ ...input, kind: 'orchestrator.ended' });
    expect(p.notify).toHaveBeenCalledTimes(1);
    expect(fb.notify).not.toHaveBeenCalled();
  });

  it('an explicit filter elsewhere does not cancel the fallback when the eligible connection fails', async () => {
    const p = provider({ notify: vi.fn(async () => false) });
    const { n, fb } = make(
      [
        { id: 'cn_a', type: 'p', config: {} },
        { id: 'cn_other', type: 'p', config: {}, notify: ['orchestrator.ended'] },
      ],
      { p },
    );
    await n.notify(input);
    expect(p.notify).toHaveBeenCalledTimes(1);
    expect(fb.notify).toHaveBeenCalledTimes(1);
  });

  it('falls back to the instance notifier when no connection delivered', async () => {
    const p = provider({ notify: vi.fn(async () => false) });
    const { n, fb } = make([{ id: 'cn_a', type: 'p', config: {} }], { p });
    await n.notify(input);
    expect(fb.notify).toHaveBeenCalledTimes(1);
  });

  it("respects the instance notifier's muteUntil (boot quiet window) and its own", async () => {
    const p = provider({ notify: vi.fn(async () => true) });
    const fb = fallback();
    (fb as { muteUntil?: number }).muteUntil = Date.now() + 60_000;
    const { n } = make([{ id: 'cn_a', type: 'p', config: {} }], { p }, fb);
    await n.notify(input);
    expect(p.notify).not.toHaveBeenCalled();
    expect(fb.notify).not.toHaveBeenCalled();

    (fb as { muteUntil?: number }).muteUntil = undefined;
    n.muteUntil = Date.now() + 60_000;
    await n.notify(input);
    expect(p.notify).not.toHaveBeenCalled();
  });

  it('skips v1 providers (they never had system notifications)', async () => {
    const v1 = { ...provider(), legacyV1: true } as ChannelConnectorProviderV2;
    const { n, fb } = make([{ id: 'cn_a', type: 'v1', config: {} }], { v1 });
    await n.notify(input);
    expect(v1.send).not.toHaveBeenCalled();
    expect(fb.notify).toHaveBeenCalled();
  });

  it('custom plugin notifications stay on the instance channel', async () => {
    const { n, fb } = make([], {});
    await n.notifyCustom({ pluginName: 'x', title: 't', message: 'm', level: 'info' });
    expect(fb.notifyCustom).toHaveBeenCalled();
  });
});
