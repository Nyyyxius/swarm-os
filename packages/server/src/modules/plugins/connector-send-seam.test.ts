/**
 * api.connectors.register — the guarded provider must FORWARD the optional P5
 * `sendToOrchChannel` seam.
 *
 * The host reconstructs a fresh `guarded` provider object around the plugin's
 * provider (crash isolation). That reconstruction historically listed only the
 * 3 mandatory methods, so any new method would be SILENTLY dropped — it would
 * compile and run, but the call would never reach the plugin. These tests pin
 * the forward: the seam reaches the underlying provider (through the guard) when
 * present, and stays `undefined` when the plugin doesn't implement it.
 */

import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { buildPluginApi, type PluginGuard } from './api.js';
import { ConnectorRegistry, V1ProviderAdapter } from './connector-registry.js';
import {
  DisposableStore,
  type ChannelConnectorProvider,
  type ChannelConnectorProviderV2,
  type PluginCapability,
} from './api-types.js';
import type { PluginStore } from './store.js';
import { eventBus } from '../../events.js';
import { withModule } from '../../logger.js';

/** Guard that records each hook label so we can prove the wrap happened. */
function recordingGuard(seen: string[]): PluginGuard {
  return <A extends unknown[]>(hook: string, fn: (...a: A) => unknown) =>
    (...a: A): unknown => {
      seen.push(hook);
      return fn(...a);
    };
}

function buildApi(caps: PluginCapability[], guard: PluginGuard, registry: ConnectorRegistry) {
  return buildPluginApi(
    {
      store: {} as unknown as PluginStore,
      eventBus,
      log: withModule('test.connectors'),
      zod: z,
      granted: new Set(caps),
      guard,
      currentEpoch: () => 0,
      onConfigChange: [],
      connectorRegistry: registry,
      connectorDecls: [{ type: 'discord-agent', label: 'Discord Agent' }],
    },
    'discord-agent',
    new DisposableStore(),
    0,
  );
}

describe('connectors.register — sendToOrchChannel forward', () => {
  it('forwards sendToOrchChannel to the plugin through the guard', async () => {
    const seen: string[] = [];
    const registry = new ConnectorRegistry();
    const api = buildApi(['connectors'], recordingGuard(seen), registry);

    const impl = vi.fn(async (orchId: string, _text: string) =>
      orchId === 'o1' ? { messageId: 'm-99' } : null,
    );
    const provider: ChannelConnectorProvider = {
      subscribeOrch: vi.fn(),
      unsubscribeOrch: vi.fn(),
      stopAll: vi.fn(),
      sendToOrchChannel: impl,
    };
    api.connectors.register('discord-agent', provider);

    const adapter = registry.get('discord-agent') as V1ProviderAdapter;
    expect(adapter).toBeInstanceOf(V1ProviderAdapter);
    const guarded = adapter.inner;
    expect(typeof guarded.sendToOrchChannel).toBe('function');

    const res = await guarded.sendToOrchChannel!('o1', 'coucou');
    expect(res).toEqual({ messageId: 'm-99' });
    expect(impl).toHaveBeenCalledWith('o1', 'coucou');
    // Proof the call went through the crash-isolating guard.
    expect(seen).toContain('connector.sendToOrchChannel');
  });

  it('leaves sendToOrchChannel undefined when the plugin omits it', () => {
    const registry = new ConnectorRegistry();
    const api = buildApi(['connectors'], recordingGuard([]), registry);

    const provider: ChannelConnectorProvider = {
      subscribeOrch: vi.fn(),
      unsubscribeOrch: vi.fn(),
      stopAll: vi.fn(),
    };
    api.connectors.register('discord-agent', provider);

    const adapter = registry.get('discord-agent') as V1ProviderAdapter;
    expect(adapter.inner.sendToOrchChannel).toBeUndefined();
    // The v2 face of a v1 provider without the seam cannot post.
    return adapter.send('o1', 'cn_x', { text: 'x' }).then((r) => expect(r).toBeNull());
  });
});

describe('connectors.register — contract v2 generic forwarding', () => {
  it('forwards EVERY implemented v2 method through the guard and leaves the others undefined', async () => {
    const seen: string[] = [];
    const registry = new ConnectorRegistry();
    const api = buildApi(['connectors'], recordingGuard(seen), registry);
    const provider: ChannelConnectorProviderV2 = {
      apiVersion: 2,
      capabilities: { maxMessageLength: 4000, reactions: true },
      subscribe: vi.fn(async () => {}),
      unsubscribe: vi.fn(async () => {}),
      stopAll: vi.fn(async () => {}),
      send: vi.fn(async () => ({ messageId: 'm1' })),
      react: vi.fn(async () => {}),
      postApproval: vi.fn(async () => ({ messageId: 'card' })),
      status: vi.fn(() => 'ready' as const),
    };
    api.connectors.register('chat', provider);
    const guarded = registry.get('chat')!;
    expect(guarded).not.toBeInstanceOf(V1ProviderAdapter);
    expect(registry.info('chat')).toMatchObject({ apiVersion: 2, capabilities: { reactions: true, maxMessageLength: 4000 } });

    expect(await guarded.send('o1', 'cn_a', { text: 'hi' })).toEqual({ messageId: 'm1' });
    await guarded.react!('o1', 'cn_a', 'm1', '⏳');
    expect(guarded.status!('o1', 'cn_a')).toBe('ready');
    expect(provider.react).toHaveBeenCalledWith('o1', 'cn_a', 'm1', '⏳');
    expect(seen).toEqual(expect.arrayContaining(['connector.send', 'connector.react', 'connector.status']));
    // Not implemented by the plugin → stays undefined (capability detection).
    expect(guarded.createThread).toBeUndefined();
    expect(guarded.settleApproval).toBeUndefined();
    expect(guarded.notify).toBeUndefined();
  });

  it('a throwing plugin method is contained by the guard and reads as FAILED (review M1)', async () => {
    const registry = new ConnectorRegistry();
    // Guard that swallows like the host's: returns undefined on throw/reject.
    const swallowing: PluginGuard = <A extends unknown[]>(_h: string, fn: (...a: A) => unknown) =>
      (...a: A): unknown => {
        try {
          const r = fn(...a);
          return r instanceof Promise ? r.catch(() => undefined) : r;
        } catch {
          return undefined;
        }
      };
    const api = buildApi(['connectors'], swallowing, registry);
    api.connectors.register('chat', {
      apiVersion: 2,
      capabilities: { maxMessageLength: 2000 },
      subscribe: async () => {},
      unsubscribe: async () => {},
      stopAll: async () => {},
      send: async () => {
        throw new Error('boom');
      },
    });
    // Never the plugin's own error (the guard swallowed and charged it): a
    // host-side ConnectorCallFailedError, so callers count it as not delivered.
    await expect(registry.get('chat')!.send('o1', 'cn', { text: 'x' })).rejects.toThrow(/plugin connector send failed/);
  });

  it('forwards `failure` (sync) so the registry can report WHY a plugin connection is in error', async () => {
    const seen: string[] = [];
    const registry = new ConnectorRegistry();
    const api = buildApi(['connectors'], recordingGuard(seen), registry);
    api.connectors.register('chat', {
      apiVersion: 2,
      capabilities: { maxMessageLength: 2000 },
      subscribe: async () => {},
      unsubscribe: async () => {},
      stopAll: async () => {},
      send: async () => null,
      status: () => 'error',
      failure: (_o: string, c: string) => (c === 'cn_bad' ? 'the bot token is invalid' : null),
    });
    const guarded = registry.get('chat')!;
    expect(guarded.failure!('o1', 'cn_bad')).toBe('the bot token is invalid');
    expect(seen).toContain('connector.failure');
    await registry.subscribe(
      { orchId: 'o1', connectorId: 'cn_bad', type: 'chat', config: {} },
      { orchestratorId: 'o1', getLeadSessionId: () => null, pushToLeadInbox: () => ({ delivered: false }), notifyLead: () => {} },
    );
    expect(registry.status('o1', 'cn_bad', 'chat')).toBe('error');
    expect(registry.failure('o1', 'cn_bad')).toBe('the bot token is invalid');
  });

  it('a throwing `failure` reads as « no reason », never escapes', () => {
    const registry = new ConnectorRegistry();
    const swallowing: PluginGuard = <A extends unknown[]>(_h: string, fn: (...a: A) => unknown) =>
      (...a: A): unknown => {
        try {
          return fn(...a);
        } catch {
          return undefined;
        }
      };
    const api = buildApi(['connectors'], swallowing, registry);
    api.connectors.register('chat', {
      apiVersion: 2,
      capabilities: { maxMessageLength: 2000 },
      subscribe: async () => {},
      unsubscribe: async () => {},
      stopAll: async () => {},
      send: async () => null,
      failure: () => {
        throw new Error('boom');
      },
    });
    expect(registry.get('chat')!.failure!('o1', 'cn')).toBeNull();
  });

  it('a `failure` that returns a non-string is ignored (never breaks the status route)', async () => {
    const registry = new ConnectorRegistry();
    const api = buildApi(['connectors'], recordingGuard([]), registry);
    api.connectors.register('chat', {
      apiVersion: 2,
      capabilities: { maxMessageLength: 2000 },
      subscribe: async () => {},
      unsubscribe: async () => {},
      stopAll: async () => {},
      send: async () => null,
      status: () => 'error',
      failure: (() => ({ boom: 1 })) as unknown as () => string,
    });
    await registry.subscribe(
      { orchId: 'o1', connectorId: 'cn', type: 'chat', config: {} },
      { orchestratorId: 'o1', getLeadSessionId: () => null, pushToLeadInbox: () => ({ delivered: false }), notifyLead: () => {} },
    );
    expect(registry.failure('o1', 'cn')).toBeNull();
  });

  it('a refusal is honoured ONLY on send / react / createThread, and its message is bounded', async () => {
    const registry = new ConnectorRegistry();
    const charged: string[] = [];
    const counting: PluginGuard = <A extends unknown[]>(h: string, fn: (...a: A) => unknown) =>
      (...a: A): unknown => {
        try {
          const r = fn(...a);
          return r instanceof Promise
            ? r.catch(() => {
                charged.push(h);
                return undefined;
              })
            : r;
        } catch {
          charged.push(h);
          return undefined;
        }
      };
    const api = buildApi(['connectors'], counting, registry);
    const refuse = (msg: string) => Object.assign(new Error(msg), { connectorRefusal: true });
    api.connectors.register('chat', {
      apiVersion: 2,
      capabilities: { maxMessageLength: 2000 },
      subscribe: async () => {},
      unsubscribe: async () => {},
      stopAll: async () => {},
      send: async () => {
        throw refuse(`THREAD_NOT_IN_CHANNEL: ${'x'.repeat(2000)}`);
      },
      postApproval: async () => {
        throw refuse('NOT_A_REFUSABLE_CALL');
      },
    });
    const guarded = registry.get('chat')!;
    const err = await guarded.send('o1', 'cn', { text: 'x' }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message.length).toBeLessThanOrEqual(500);
    expect((err as Error).message).toMatch(/^THREAD_NOT_IN_CHANNEL: /);
    await expect(guarded.postApproval!('o1', 'cn', {} as never)).rejects.toThrow(/plugin connector postApproval failed/);
    expect(charged).toEqual(['connector.postApproval']);
  });

  it('a deliberate refusal (`connectorRefusal: true`) reaches the caller verbatim and is NOT charged as a crash', async () => {
    const registry = new ConnectorRegistry();
    const charged: string[] = [];
    // Host-like guard: swallows AND counts what it swallowed.
    const counting: PluginGuard = <A extends unknown[]>(h: string, fn: (...a: A) => unknown) =>
      (...a: A): unknown => {
        try {
          const r = fn(...a);
          return r instanceof Promise
            ? r.catch(() => {
                charged.push(h);
                return undefined;
              })
            : r;
        } catch {
          charged.push(h);
          return undefined;
        }
      };
    const api = buildApi(['connectors'], counting, registry);
    api.connectors.register('chat', {
      apiVersion: 2,
      capabilities: { maxMessageLength: 2000, reactions: true },
      subscribe: async () => {},
      unsubscribe: async () => {},
      stopAll: async () => {},
      send: async () => null,
      react: async () => {
        throw Object.assign(new Error('THREAD_NOT_IN_CHANNEL: 123.456 is not a thread of this channel'), {
          connectorRefusal: true,
        });
      },
      createThread: async () => {
        throw new Error('real bug');
      },
    });
    const guarded = registry.get('chat')!;
    await expect(guarded.react!('o1', 'cn', 'm', '⏳', '123.456')).rejects.toThrow(/^THREAD_NOT_IN_CHANNEL: /);
    expect(charged).toEqual([]);
    // An ordinary throw is still contained and charged.
    await expect(guarded.createThread!('o1', 'cn', { name: 'x' })).rejects.toThrow(/plugin connector createThread failed/);
    expect(charged).toEqual(['connector.createThread']);
  });
});
