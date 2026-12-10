import { describe, it, expect, vi } from 'vitest';
import { ConnectorRegistry, ConnectorTypeConflictError, V1ProviderAdapter } from './connector-registry.js';
import type {
  ChannelConnectorProvider,
  ChannelConnectorProviderV2,
  ConnectorBinding,
  PluginOrchSubscription,
} from './api-types.js';
import type { PluginConfigSchema } from './config-schema.js';

/**
 * Unit tests for the J4 `ConnectorRegistry`: registration inventory, retroactive
 * wiring hook, blanket unsubscribe, dispose→stopAll teardown, and the built-in
 * override guard. No Spawner / real providers — a recording fake stands in.
 */

class FakeProvider implements ChannelConnectorProvider {
  readonly subscribed: Array<{ config: Record<string, unknown>; sub: PluginOrchSubscription }> = [];
  readonly unsubscribed: string[] = [];
  stopAllCalls = 0;

  async subscribeOrch(config: Record<string, unknown>, sub: PluginOrchSubscription): Promise<void> {
    this.subscribed.push({ config, sub });
  }
  async unsubscribeOrch(orchId: string): Promise<void> {
    this.unsubscribed.push(orchId);
  }
  async stopAll(): Promise<void> {
    this.stopAllCalls += 1;
  }
}

const emptySchema: PluginConfigSchema = { type: 'object', properties: {} };
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('ConnectorRegistry', () => {
  it('registers a provider and exposes it in the inventory', () => {
    const reg = new ConnectorRegistry();
    const p = new FakeProvider();
    reg.register('fake', p, { label: 'Fake', schema: emptySchema });

    expect(reg.has('fake')).toBe(true);
    // A v1 provider is wrapped into the v2 contract.
    const got = reg.get('fake');
    expect(got).toBeInstanceOf(V1ProviderAdapter);
    expect((got as V1ProviderAdapter).inner).toBe(p);
    expect(reg.schemaFor('fake')).toBe(emptySchema);
    const types = reg.types();
    expect(types).toHaveLength(1);
    expect(types[0]).toMatchObject({ type: 'fake', label: 'Fake', builtin: false });
  });

  it('a type owned by another plugin cannot be taken over; the owner keeps it, even after the refusal', async () => {
    const reg = new ConnectorRegistry();
    const a = new FakeProvider();
    const b = new FakeProvider();
    const da = reg.register('slack', a, { label: 'A', schema: null, owner: 'slack' });
    expect(() => reg.register('slack', b, { label: 'B', schema: null, owner: 'slack-bridge' })).toThrow(ConnectorTypeConflictError);
    expect(() => reg.register('slack', b, { label: 'B', schema: null, owner: 'slack-bridge' })).toThrow(
      /already provided by plugin 'slack'/,
    );
    expect((reg.get('slack') as V1ProviderAdapter).inner).toBe(a);
    expect(reg.info('slack')?.label).toBe('A');
    // The same plugin re-registering (reload) replaces its own provider.
    const a2 = new FakeProvider();
    reg.register('slack', a2, { label: 'A2', schema: null, owner: 'slack' });
    expect((reg.get('slack') as V1ProviderAdapter).inner).toBe(a2);
    da.dispose(); // stale disposable of the replaced entry: no effect
    expect(reg.has('slack')).toBe(true);
    await flush();
    expect(a2.stopAllCalls).toBe(0);
  });

  it('fires the retroactive wirer when a provider registers', () => {
    const reg = new ConnectorRegistry();
    const wired: string[] = [];
    reg.setRetroactiveWirer((type) => wired.push(type));
    reg.register('fake', new FakeProvider(), { label: 'Fake', schema: null });
    expect(wired).toEqual(['fake']);
  });

  it('a throwing retroactive wirer never escapes register()', () => {
    const reg = new ConnectorRegistry();
    reg.setRetroactiveWirer(() => {
      throw new Error('boom');
    });
    // Must not throw despite the wirer blowing up.
    expect(() => reg.register('fake', new FakeProvider(), { label: 'Fake', schema: null })).not.toThrow();
    expect(reg.has('fake')).toBe(true);
  });

  it('unsubscribeAll detaches the orch from every provider', async () => {
    const reg = new ConnectorRegistry();
    const a = new FakeProvider();
    const b = new FakeProvider();
    reg.register('a', a, { label: 'A', schema: null });
    reg.register('b', b, { label: 'B', schema: null });
    await reg.unsubscribeAll('orch-1');
    expect(a.unsubscribed).toEqual(['orch-1']);
    expect(b.unsubscribed).toEqual(['orch-1']);
  });

  it('dispose removes the type and tears down its subscriptions (stopAll)', async () => {
    const reg = new ConnectorRegistry();
    const p = new FakeProvider();
    const d = reg.register('fake', p, { label: 'Fake', schema: null });
    d.dispose();
    expect(reg.has('fake')).toBe(false);
    expect(reg.get('fake')).toBeNull();
    await flush();
    expect(p.stopAllCalls).toBe(1);
  });

  it('dispose is a no-op if the type was re-registered by someone else', async () => {
    const reg = new ConnectorRegistry();
    const first = new FakeProvider();
    const second = new FakeProvider();
    const d1 = reg.register('fake', first, { label: 'F1', schema: null });
    reg.register('fake', second, { label: 'F2', schema: null });
    d1.dispose(); // stale — must NOT drop the fresh registration
    await flush();
    expect((reg.get('fake') as V1ProviderAdapter).inner).toBe(second);
    expect(first.stopAllCalls).toBe(0);
  });

  it('refuses to override a built-in connector type', () => {
    const reg = new ConnectorRegistry();
    reg.register('discord', new FakeProvider(), { label: 'Discord', schema: null, builtin: true });
    expect(() =>
      reg.register('discord', new FakeProvider(), { label: 'Evil', schema: null }),
    ).toThrow(/reserved/);
  });

  it('unsubscribeAll swallows a provider that rejects', async () => {
    const reg = new ConnectorRegistry();
    const good = new FakeProvider();
    const bad: ChannelConnectorProvider = {
      subscribeOrch: vi.fn(),
      unsubscribeOrch: vi.fn(async () => {
        throw new Error('detach failed');
      }),
      stopAll: vi.fn(),
    };
    reg.register('good', good, { label: 'G', schema: null });
    reg.register('bad', bad, { label: 'B', schema: null });
    await expect(reg.unsubscribeAll('o1')).resolves.toBeUndefined();
    expect(good.unsubscribed).toEqual(['o1']);
  });
});

// ---------------------------------------------------------------------------
// Connectors v2 — per-connection bindings (§4.3)
// ---------------------------------------------------------------------------

function fakeSub(orchId: string, connectorId: string): PluginOrchSubscription {
  return {
    orchestratorId: orchId,
    connectorId,
    getLeadSessionId: () => 'lead',
    pushToLeadInbox: () => ({ delivered: true }),
    notifyLead: () => {},
  };
}

function binding(orchId: string, connectorId: string, type: string): ConnectorBinding {
  return { orchId, connectorId, type, config: { channel: connectorId } };
}

class FakeV2 implements ChannelConnectorProviderV2 {
  readonly apiVersion = 2 as const;
  readonly capabilities = { maxMessageLength: 3000, threads: true };
  readonly subs = new Map<string, ConnectorBinding>();
  readonly unsubscribed: string[] = [];
  async subscribe(b: ConnectorBinding): Promise<void> {
    this.subs.set(`${b.orchId}:${b.connectorId}`, b);
  }
  async unsubscribe(orchId: string, connectorId: string): Promise<void> {
    this.subs.delete(`${orchId}:${connectorId}`);
    this.unsubscribed.push(`${orchId}:${connectorId}`);
  }
  async stopAll(): Promise<void> {
    this.subs.clear();
  }
  async send(): Promise<{ messageId: string }> {
    return { messageId: 'm1' };
  }
}

describe('ConnectorRegistry — contract v2 bindings', () => {
  it('v1 provider: a second connection of the same type on one orch is refused (status error)', async () => {
    const reg = new ConnectorRegistry();
    const p = new FakeProvider();
    reg.register('v1', p, { label: 'V1', schema: null });
    await reg.subscribe(binding('o1', 'cn_a', 'v1'), fakeSub('o1', 'cn_a'));
    await reg.subscribe(binding('o1', 'cn_b', 'v1'), fakeSub('o1', 'cn_b'));
    // Only the first one reached the plugin — the second never displaced it.
    expect(p.subscribed).toHaveLength(1);
    expect(p.subscribed[0]!.config).toEqual({ channel: 'cn_a' });
    expect(reg.status('o1', 'cn_a', 'v1')).toBe('ready');
    expect(reg.status('o1', 'cn_b', 'v1')).toBe('error');
    // The refused one leaves NO phantom binding (it must not count as live — I5).
    expect(reg.isBound('o1', 'cn_b')).toBe(false);
    expect(reg.failure('o1', 'cn_b')).toMatch(/mono-connexion/);
    expect(reg.info('v1')).toMatchObject({ apiVersion: 1 });
    // Unsubscribing the refused one does not detach the bound one.
    await reg.unsubscribe('o1', 'cn_b');
    expect(p.unsubscribed).toEqual([]);
    await reg.unsubscribe('o1', 'cn_a');
    expect(p.unsubscribed).toEqual(['o1']);
  });

  it('v2 provider: two subscriptions for the same orch coexist; unsubscribe is targeted', async () => {
    const reg = new ConnectorRegistry();
    const p = new FakeV2();
    reg.register('chat', p, { label: 'Chat', schema: null });
    await reg.subscribe(binding('o1', 'cn_a', 'chat'), fakeSub('o1', 'cn_a'));
    await reg.subscribe(binding('o1', 'cn_b', 'chat'), fakeSub('o1', 'cn_b'));
    expect([...p.subs.keys()].sort()).toEqual(['o1:cn_a', 'o1:cn_b']);
    expect(reg.boundConnectors('o1').map((b) => b.connectorId).sort()).toEqual(['cn_a', 'cn_b']);
    expect(reg.info('chat')).toMatchObject({ apiVersion: 2, capabilities: { maxMessageLength: 3000, threads: true } });

    await reg.unsubscribe('o1', 'cn_a');
    expect([...p.subs.keys()]).toEqual(['o1:cn_b']);
    expect(reg.isBound('o1', 'cn_a')).toBe(false);
    expect(reg.isBound('o1', 'cn_b')).toBe(true);

    await reg.unsubscribeAll('o1');
    expect(p.subs.size).toBe(0);
    expect(reg.boundConnectors('o1')).toEqual([]);
  });

  it('a throwing v2 subscribe never escapes the registry', async () => {
    const reg = new ConnectorRegistry();
    const p = new FakeV2();
    p.subscribe = async () => {
      throw new Error('gateway down');
    };
    reg.register('chat', p, { label: 'Chat', schema: null });
    await expect(reg.subscribe(binding('o1', 'cn_a', 'chat'), fakeSub('o1', 'cn_a'))).resolves.toBeUndefined();
  });

  it('dispose drops the bindings of the type', async () => {
    const reg = new ConnectorRegistry();
    const d = reg.register('chat', new FakeV2(), { label: 'Chat', schema: null });
    await reg.subscribe(binding('o1', 'cn_a', 'chat'), fakeSub('o1', 'cn_a'));
    d.dispose();
    expect(reg.isBound('o1', 'cn_a')).toBe(false);
  });
});

describe('ConnectorRegistry — post-review races (B1, I5)', () => {
  function v1Recorder() {
    const bound = new Map<string, unknown>();
    const p: ChannelConnectorProvider = {
      async subscribeOrch(_cfg, s) {
        bound.set(s.orchestratorId, s);
      },
      async unsubscribeOrch(orchId) {
        // A real plugin awaits I/O before forgetting the binding.
        await new Promise((r) => setTimeout(r, 5));
        bound.delete(orchId);
      },
      async stopAll() {
        bound.clear();
      },
    };
    return { bound, p };
  }

  it('v1: RESTART (unsubscribeAll then subscribe, same tick) keeps the fresh plugin binding', async () => {
    const { bound, p } = v1Recorder();
    const reg = new ConnectorRegistry();
    reg.register('slack', p, { label: 'Slack', schema: null });
    await reg.subscribe(binding('o1', 'c1', 'slack'), fakeSub('o1', 'c1'));
    expect(bound.has('o1')).toBe(true);
    void reg.unsubscribeAll('o1');
    void reg.subscribe(binding('o1', 'c1', 'slack'), fakeSub('o1', 'c1'));
    await new Promise((r) => setTimeout(r, 40));
    expect(bound.has('o1')).toBe(true);
    expect(reg.isBound('o1', 'c1')).toBe(true);
    expect(reg.status('o1', 'c1', 'slack')).toBe('ready');
  });

  it('v1: the refused second connection is wired once the first one is removed', async () => {
    const { bound, p } = v1Recorder();
    const reg = new ConnectorRegistry();
    reg.register('slack', p, { label: 'Slack', schema: null });
    await reg.subscribe(binding('o1', 'cn_a', 'slack'), fakeSub('o1', 'cn_a'));
    await reg.subscribe(binding('o1', 'cn_b', 'slack'), fakeSub('o1', 'cn_b'));
    expect(reg.status('o1', 'cn_b', 'slack')).toBe('error');
    // The spawner's re-wire: drop A, retry B (same tick).
    void reg.unsubscribe('o1', 'cn_a');
    void reg.subscribe(binding('o1', 'cn_b', 'slack'), fakeSub('o1', 'cn_b'));
    await new Promise((r) => setTimeout(r, 40));
    expect(bound.has('o1')).toBe(true);
    expect(reg.status('o1', 'cn_b', 'slack')).toBe('ready');
    expect(reg.boundConnectors('o1').map((b) => b.connectorId)).toEqual(['cn_b']);
  });

  it('a queued subscribe superseded before it runs never reaches the provider', async () => {
    const reg = new ConnectorRegistry();
    const p = new FakeV2();
    let release!: () => void;
    p.unsubscribe = () => new Promise<void>((r) => (release = r));
    reg.register('chat', p, { label: 'Chat', schema: null });
    await reg.subscribe(binding('o1', 'c1', 'chat'), fakeSub('o1', 'c1'));
    void reg.unsubscribe('o1', 'c1'); // slow
    void reg.subscribe({ ...binding('o1', 'c1', 'chat'), config: { v: 'old' } }, fakeSub('o1', 'c1'));
    void reg.subscribe({ ...binding('o1', 'c1', 'chat'), config: { v: 'new' } }, fakeSub('o1', 'c1'));
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(p.subs.get('o1:c1')?.config).toEqual({ v: 'new' });
  });

  it('isCurrent=false skips the bind and drops the binding', async () => {
    const reg = new ConnectorRegistry();
    const p = new FakeV2();
    reg.register('chat', p, { label: 'Chat', schema: null });
    await reg.subscribe(binding('o1', 'c1', 'chat'), fakeSub('o1', 'c1'), { isCurrent: () => false });
    expect(p.subs.size).toBe(0);
    expect(reg.isBound('o1', 'c1')).toBe(false);
  });
});

describe('ConnectorRegistry — second review (N1, N3, generations)', () => {
  it('N1 v1: a FAILED first connection does not keep the type "bound"; the second takes over once it is removed', async () => {
    const bound = new Map<string, unknown>();
    const unsubscribed: string[] = [];
    const reg = new ConnectorRegistry();
    reg.register(
      'slack',
      {
        async subscribeOrch(cfg, s) {
          if ((cfg as { bad?: boolean }).bad) throw new Error('bad token');
          bound.set(s.orchestratorId, cfg);
        },
        async unsubscribeOrch(orchId) {
          unsubscribed.push(orchId);
          bound.delete(orchId);
        },
        async stopAll() {},
      },
      { label: 'Slack', schema: null },
    );
    await reg.subscribe({ ...binding('o1', 'c1', 'slack'), config: { bad: true } }, fakeSub('o1', 'c1'));
    // The plugin was asked to release its partial state.
    expect(unsubscribed).toEqual(['o1']);
    expect(reg.status('o1', 'c1', 'slack')).toBe('error');
    // c2 is NOT refused: the failed c1 no longer holds the type.
    await reg.subscribe(binding('o1', 'c2', 'slack'), fakeSub('o1', 'c2'));
    expect(reg.status('o1', 'c2', 'slack')).toBe('ready');
    expect(bound.has('o1')).toBe(true);
  });

  it('N1 v2: a subscribe that throws gets a best-effort unsubscribe so the plugin frees its partial state', async () => {
    const reg = new ConnectorRegistry();
    const p = new FakeV2();
    p.subscribe = async () => {
      throw new Error('socket opened, then auth failed');
    };
    reg.register('chat', p, { label: 'Chat', schema: null });
    await reg.subscribe(binding('o1', 'c1', 'chat'), fakeSub('o1', 'c1'));
    expect(p.unsubscribed).toEqual(['o1:c1']);
    expect(reg.status('o1', 'c1', 'chat')).toBe('error');
  });

  it('N3: an operation that never settles is timed out, marked failed, and the queue moves on', async () => {
    const reg = new ConnectorRegistry({ opTimeoutMs: 30 });
    const p = new FakeV2();
    let calls = 0;
    p.subscribe = (b) => {
      calls++;
      if (calls === 1) return new Promise<void>(() => {}); // hangs forever
      p.subs.set(`${b.orchId}:${b.connectorId}`, b);
      return Promise.resolve();
    };
    reg.register('chat', p, { label: 'Chat', schema: null });
    void reg.subscribe(binding('o1', 'c1', 'chat'), fakeSub('o1', 'c1'));
    const second = reg.subscribe({ ...binding('o1', 'c1', 'chat'), config: { v: 2 } }, fakeSub('o1', 'c1'));
    await second;
    expect(p.subs.get('o1:c1')?.config).toEqual({ v: 2 });
    expect(reg.status('o1', 'c1', 'chat')).toBe('ready');

    const reg2 = new ConnectorRegistry({ opTimeoutMs: 30 });
    const hang = new FakeV2();
    hang.subscribe = () => new Promise<void>(() => {});
    reg2.register('chat', hang, { label: 'Chat', schema: null });
    await reg2.subscribe(binding('o1', 'c1', 'chat'), fakeSub('o1', 'c1'));
    expect(reg2.status('o1', 'c1', 'chat')).toBe('error');
    expect(reg2.failure('o1', 'c1')).toMatch(/timed out/);
  });

  it('generations are purged when a connection is unsubscribed or the team is destroyed', async () => {
    const reg = new ConnectorRegistry();
    reg.register('chat', new FakeV2(), { label: 'Chat', schema: null });
    const gens = (reg as unknown as { gens: Map<string, number> }).gens;
    await reg.subscribe(binding('o1', 'c1', 'chat'), fakeSub('o1', 'c1'));
    await reg.subscribe(binding('o1', 'c2', 'chat'), fakeSub('o1', 'c2'));
    await reg.unsubscribe('o1', 'c1');
    expect(gens.has('o1:c1')).toBe(false);
    await reg.unsubscribeAll('o1');
    expect([...gens.keys()].filter((k) => k.startsWith('o1:'))).toEqual([]);
  });
});

describe('ConnectorRegistry — subscribe finishing AFTER the op timeout (review 3: N5, N6)', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('N5 v1: the late bind is released after it really ends; the second connection can take over', async () => {
    const bound = new Map<string, unknown>();
    const reg = new ConnectorRegistry({ opTimeoutMs: 30 });
    reg.register(
      'slack',
      {
        async subscribeOrch(cfg, s) {
          if ((cfg as { slow?: boolean }).slow) await wait(100);
          bound.set(s.orchestratorId, cfg);
        },
        async unsubscribeOrch(orchId) {
          bound.delete(orchId);
        },
        async stopAll() {},
      },
      { label: 'Slack', schema: null },
    );
    void reg.subscribe({ ...binding('o1', 'c1', 'slack'), config: { slow: true } }, fakeSub('o1', 'c1'));
    void reg.subscribe(binding('o1', 'c2', 'slack'), fakeSub('o1', 'c2'));
    await wait(250); // c1 timed out at 30 ms, finished at 100 ms, then released
    expect(reg.status('o1', 'c1', 'slack')).toBe('error');
    expect(bound.has('o1')).toBe(false); // no phantom on the plugin side
    // Operator removes c1: the re-wire retries c2, which is no longer refused.
    void reg.unsubscribe('o1', 'c1');
    void reg.unsubscribe('o1', 'c2');
    await reg.subscribe(binding('o1', 'c2', 'slack'), fakeSub('o1', 'c2'));
    expect(reg.status('o1', 'c2', 'slack')).toBe('ready');
    expect(bound.has('o1')).toBe(true);
  });

  it('N6 v2: the plugin is unsubscribed AFTER the late subscribe completes (no leak past destroy)', async () => {
    const held = new Set<string>();
    const calls: string[] = [];
    const p = new FakeV2();
    p.subscribe = async (b) => {
      await wait(100);
      calls.push(`sub:${b.connectorId}`);
      held.add(b.connectorId);
    };
    p.unsubscribe = async (_o, cid) => {
      calls.push(`unsub:${cid}`);
      held.delete(cid);
    };
    const reg = new ConnectorRegistry({ opTimeoutMs: 30 });
    reg.register('chat', p, { label: 'Chat', schema: null });
    void reg.subscribe(binding('o1', 'c1', 'chat'), fakeSub('o1', 'c1'));
    await wait(40);
    await reg.unsubscribeAll('o1'); // team destroyed while the plugin call still runs
    await wait(150);
    expect(held.has('c1')).toBe(false);
    expect(calls).toEqual(['sub:c1', 'unsub:c1']); // unsubscribe AFTER the real end
  });

  it('R2: an old subscribe landing AFTER a newer one of the same connection never wins (last generation wins)', async () => {
    const held = new Map<string, string>(); // the plugin keeps ONE subscription per connection
    let n = 0;
    const p = new FakeV2();
    p.subscribe = async (b) => {
      const me = `sub${++n}`;
      if ((b.config as { slow?: boolean }).slow) await wait(100);
      held.set(b.connectorId, `${me}:${JSON.stringify(b.config)}`);
    };
    p.unsubscribe = async (_o, cid) => {
      held.delete(cid);
    };
    const reg = new ConnectorRegistry({ opTimeoutMs: 30 });
    reg.register('chat', p, { label: 'Chat', schema: null });
    void reg.subscribe({ ...binding('o1', 'c1', 'chat'), config: { slow: true } }, fakeSub('o1', 'c1'));
    await wait(40); // timed out, still running in the plugin
    // Role edit → re-wire: unsubscribe + subscribe with the new config.
    void reg.unsubscribe('o1', 'c1');
    void reg.subscribe({ ...binding('o1', 'c1', 'chat'), config: { v: 'new' } }, fakeSub('o1', 'c1'));
    await wait(200);
    expect(reg.status('o1', 'c1', 'chat')).toBe('ready');
    expect(held.get('c1')).toContain('"v":"new"');
  });
});
