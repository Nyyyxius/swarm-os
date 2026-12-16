/**
 * Connectors v2 — spawner wiring keyed by `(orchId, connectorId)` (step 2).
 *
 * Pins:
 *  - every enabled connection of a role is subscribed, several of the same
 *    type included (v2 provider);
 *  - a provider registered LATE retro-wires ALL connections of its type (the
 *    pre-v2 `find` wired only the first);
 *  - a role edit hot-rewires live teams differentially: new → subscribe,
 *    removed/disabled → unsubscribe, config changed → unsubscribe +
 *    re-subscribe, live-only fields (allow-list) → no re-subscribe but applied;
 *  - the host allow-list gates inbound delivery.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { bootTestStack, type TestStack } from './helpers.js';
import { RoleStore, type Connector } from '../../src/modules/roles/index.js';
import type {
  ChannelConnectorProviderV2,
  ConnectorBinding,
  PluginOrchSubscription,
} from '../../src/modules/plugins/api-types.js';

let stack: TestStack;
let roleStore: RoleStore;

class RecordingV2 implements ChannelConnectorProviderV2 {
  readonly apiVersion = 2 as const;
  readonly capabilities = { maxMessageLength: 2000 };
  readonly log: string[] = [];
  readonly subs = new Map<string, { b: ConnectorBinding; sub: PluginOrchSubscription }>();
  async subscribe(b: ConnectorBinding, sub: PluginOrchSubscription): Promise<void> {
    this.log.push(`sub:${b.connectorId}:${JSON.stringify(b.config)}`);
    this.subs.set(b.connectorId, { b, sub });
  }
  async unsubscribe(_orchId: string, connectorId: string): Promise<void> {
    this.log.push(`unsub:${connectorId}`);
    this.subs.delete(connectorId);
  }
  async stopAll(): Promise<void> {
    this.subs.clear();
  }
  async send(): Promise<null> {
    return null;
  }
}

const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function conn(id: string, config: Record<string, unknown>, extra: Partial<Connector> = {}): Connector {
  return { id, type: 'chat', config, access: { allowAll: true }, ...extra };
}

function createTeam(roleId: string): string {
  const { orchestrator } = stack.spawner.create(
    {
      name: 'team',
      role: 'r',
      roleId,
      defaultModel: stack.config.defaultModel,
      defaultEffort: stack.config.defaultEffort,
      defaultPermissionMode: stack.config.defaultPermissionMode,
      leadPreamble: null,
      workerPreamble: null,
      lead: { cwd: stack.workspaceRoot, prompt: 'noop', preamble: null },
    },
    { skipSpawn: true },
  );
  return orchestrator.id;
}

beforeEach(async () => {
  stack = await bootTestStack({ skipMcp: true, skipMainHttp: true });
  roleStore = new RoleStore(stack.db);
});

afterEach(async () => {
  await stack.teardown();
});

describe('spawner — connections keyed by (orchId, connectorId)', () => {
  it('subscribes every enabled connection, two of the same type included', async () => {
    const p = new RecordingV2();
    stack.connectorRegistry.register('chat', p, { label: 'Chat', schema: null });
    const role = roleStore.create({
      label: 'r',
      connectors: [
        conn('cn_a000000001', { ch: 'A' }),
        conn('cn_b000000001', { ch: 'B' }),
        conn('cn_c000000001', { ch: 'C' }, { enabled: false }),
      ],
    });
    const orchId = createTeam(role.id);
    await flush();
    expect([...p.subs.keys()].sort()).toEqual(['cn_a000000001', 'cn_b000000001']);
    expect(p.subs.get('cn_a000000001')!.sub.connectorId).toBe('cn_a000000001');
    expect(stack.spawner.wiredConnections(orchId).map((c) => c.id).sort()).toEqual([
      'cn_a000000001',
      'cn_b000000001',
    ]);
  });

  it('a provider registered late retro-wires ALL connections of its type', async () => {
    const role = roleStore.create({
      label: 'r',
      connectors: [conn('cn_a000000002', { ch: 'A' }), conn('cn_b000000002', { ch: 'B' })],
    });
    createTeam(role.id);
    const p = new RecordingV2();
    stack.connectorRegistry.register('chat', p, { label: 'Chat', schema: null });
    await flush();
    expect([...p.subs.keys()].sort()).toEqual(['cn_a000000002', 'cn_b000000002']);
  });

  it('a role edit rewires live teams differentially', async () => {
    const p = new RecordingV2();
    stack.connectorRegistry.register('chat', p, { label: 'Chat', schema: null });
    const role = roleStore.create({
      label: 'r',
      connectors: [
        conn('cn_keep000001', { ch: 'K' }),
        conn('cn_drop000001', { ch: 'D' }),
        conn('cn_edit000001', { ch: 'E', token: 'old' }),
      ],
    });
    const orchId = createTeam(role.id);
    await flush();
    p.log.length = 0;

    roleStore.update(role.id, {
      connectors: [
        // unchanged config, new allow-list → live update only
        conn('cn_keep000001', { ch: 'K' }, { access: { allowedUserIds: 'U1' } }),
        // new token → unsubscribe + re-subscribe
        conn('cn_edit000001', { ch: 'E', token: 'new' }),
        // brand new connection → subscribe
        conn('cn_new0000001', { ch: 'N' }),
        // cn_drop removed → unsubscribe
      ],
    });
    await flush();
    expect(p.log).toContain('unsub:cn_drop000001');
    expect(p.log).toContain('unsub:cn_edit000001');
    expect(p.log).toContain('sub:cn_edit000001:{"ch":"E","token":"new"}');
    expect(p.log).toContain('sub:cn_new0000001:{"ch":"N"}');
    expect(p.log.some((l) => l.startsWith('sub:cn_keep000001') || l === 'unsub:cn_keep000001')).toBe(false);
    // The live allow-list applies to the untouched subscription immediately.
    expect(stack.spawner.wiredConnection(orchId, 'cn_keep000001')!.access).toEqual({ allowedUserIds: 'U1' });
    const keepSub = p.subs.get('cn_keep000001')!.sub;
    expect(keepSub.pushToLeadInbox('hi', { authorId: 'U2' })).toEqual({ delivered: false, reason: 'not_allowed' });

    // Disabling a connection unwires it.
    roleStore.update(role.id, {
      connectors: [
        conn('cn_keep000001', { ch: 'K' }, { enabled: false }),
        conn('cn_edit000001', { ch: 'E', token: 'new' }),
        conn('cn_new0000001', { ch: 'N' }),
      ],
    });
    await flush();
    expect(p.subs.has('cn_keep000001')).toBe(false);
  });

  it('the host allow-list gates inbound delivery (fail-closed by default)', async () => {
    const p = new RecordingV2();
    stack.connectorRegistry.register('chat', p, { label: 'Chat', schema: null });
    const role = roleStore.create({
      label: 'r',
      connectors: [
        { id: 'cn_closed0001', type: 'chat', config: {}, access: {} },
        { id: 'cn_listed0001', type: 'chat', config: {}, access: { allowedUserIds: 'U1,U2' } },
        { id: 'cn_mute000001', type: 'chat', config: {}, access: { allowAll: true }, inbound: false },
      ],
    });
    const orchId = createTeam(role.id);
    await flush();
    const closed = p.subs.get('cn_closed0001')!.sub;
    const listed = p.subs.get('cn_listed0001')!.sub;
    const mute = p.subs.get('cn_mute000001')!.sub;
    expect(closed.pushToLeadInbox('x', { authorId: 'U1' })).toEqual({ delivered: false, reason: 'not_allowed' });
    expect(listed.isAuthorAllowed!('U2')).toBe(true);
    expect(listed.pushToLeadInbox('x', { authorId: 'U3' }).delivered).toBe(false);
    expect(listed.pushToLeadInbox('hello', { authorId: 'U1', messageId: 'm1', authorName: 'alice' })).toEqual({
      delivered: true,
    });
    expect(mute.pushToLeadInbox('x', { authorId: 'U1' })).toEqual({ delivered: false, reason: 'inbound_disabled' });

    const orch = stack.spawner.get(orchId)!;
    const inbox = orch.mailbox.peek(orch.leadSessionId!);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      content: 'hello',
      sourceKind: 'chat',
      sourceMessageId: 'm1',
      connectorId: 'cn_listed0001',
      authorId: 'U1',
      authorName: 'alice',
    });
  });
});

describe('spawner — system notifications fan out to the role connections (step 6)', () => {
  it("the team's notifier reaches every connection, even after the team was destroyed", async () => {
    const notified: string[] = [];
    const p = new RecordingV2();
    (p as unknown as { notify: unknown }).notify = async (_o: string, cid: string) => {
      notified.push(cid);
      return true;
    };
    stack.connectorRegistry.register('chat', p, { label: 'Chat', schema: null });
    const role = roleStore.create({
      label: 'r',
      connectors: [conn('cn_n1', {}), conn('cn_n2', {}), conn('cn_n3', {}, { notify: 'none' })],
    });
    const orchId = createTeam(role.id);
    const orch = stack.spawner.get(orchId)!;
    stack.spawner.destroy(orchId);
    await orch.notifier.notify({
      kind: 'orchestrator.ended',
      orchestrator: { id: orchId, name: 'team', role: 'r', status: 'stopped' },
      message: 'bye',
    });
    expect(notified.sort()).toEqual(['cn_n1', 'cn_n2']);
  });
});

// ---------------------------------------------------------------------------
// Post-review races (I3 / security M2, F2, M4)
// ---------------------------------------------------------------------------

class SlowUnsub extends RecordingV2 {
  override async unsubscribe(orchId: string, connectorId: string): Promise<void> {
    await new Promise((r) => setTimeout(r, 80));
    await super.unsubscribe(orchId, connectorId);
  }
}

describe('spawner — hot re-wire races', () => {
  it('two quick edits: the LATEST config and allow-list win (no stale re-subscribe)', async () => {
    const p = new SlowUnsub();
    stack.connectorRegistry.register('chat', p, { label: 'Chat', schema: null });
    const c0 = conn('cn_race000001', { ch: 'A' });
    const role = roleStore.create({ label: 'r', connectors: [c0] });
    const orchId = createTeam(role.id);
    await flush();
    roleStore.update(role.id, { connectors: [{ ...c0, config: { ch: 'B' } }] });
    roleStore.update(role.id, { connectors: [{ ...c0, config: { ch: 'B' }, access: { allowedUserIds: 'alice' } }] });
    await new Promise((r) => setTimeout(r, 250));
    const live = stack.spawner.wiredConnection(orchId, c0.id)!;
    expect(live.access).toEqual({ allowedUserIds: 'alice' });
    const s = p.subs.get(c0.id)!;
    expect(s.b.config).toEqual({ ch: 'B' });
    expect(s.sub.pushToLeadInbox('hi', { authorId: 'mallory' })).toEqual({ delivered: false, reason: 'not_allowed' });
  });

  it('a team destroyed while a re-wire unsubscribe is pending is never re-subscribed', async () => {
    const p = new SlowUnsub();
    stack.connectorRegistry.register('chat', p, { label: 'Chat', schema: null });
    const c0 = conn('cn_dead000001', { ch: 'A' });
    const role = roleStore.create({ label: 'r', connectors: [c0] });
    const orchId = createTeam(role.id);
    await flush();
    roleStore.update(role.id, { connectors: [{ ...c0, config: { ch: 'B' } }] });
    stack.spawner.destroy(orchId);
    await new Promise((r) => setTimeout(r, 250));
    expect(p.subs.size).toBe(0);
    expect(stack.connectorRegistry.isBound(orchId, c0.id)).toBe(false);
  });

  it('a revoked subscription object passes no host gate (disabled connection, buggy provider)', async () => {
    let kept: PluginOrchSubscription | null = null;
    const p = new RecordingV2();
    const origSub = p.subscribe.bind(p);
    p.subscribe = async (b, s) => {
      kept = s;
      await origSub(b, s);
    };
    p.unsubscribe = async () => {
      /* buggy plugin: keeps listening */
    };
    stack.connectorRegistry.register('chat', p, { label: 'Chat', schema: null });
    const c0 = conn('cn_revk000001', {});
    const role = roleStore.create({ label: 'r', connectors: [c0] });
    createTeam(role.id);
    await flush();
    roleStore.update(role.id, { connectors: [{ ...c0, enabled: false, access: {} }] });
    await flush();
    const s = kept as unknown as PluginOrchSubscription;
    expect(s.pushToLeadInbox('x', { authorId: 'mallory' })).toEqual({ delivered: false, reason: 'revoked' });
    expect(s.isAuthorAllowed!('mallory')).toBe(false);
    expect(s.tryResolveApproval!({ via: 'reply', messageId: 'm', text: 'oui' })).toEqual({ consumed: false });
  });

  it('deleting the role leaves the live team connected (M4)', async () => {
    const p = new RecordingV2();
    stack.connectorRegistry.register('chat', p, { label: 'Chat', schema: null });
    const role = roleStore.create({ label: 'r', connectors: [conn('cn_keep000002', {})] });
    const orchId = createTeam(role.id);
    await flush();
    roleStore.delete(role.id);
    await flush();
    expect(p.subs.has('cn_keep000002')).toBe(true);
    expect(stack.connectorRegistry.isBound(orchId, 'cn_keep000002')).toBe(true);
  });
});

describe('spawner — v1 mono-connection (I5)', () => {
  it('the refused second v1 connection takes over when the first is removed', async () => {
    const bound = new Map<string, Record<string, unknown>>();
    stack.connectorRegistry.register(
      'legacy',
      {
        async subscribeOrch(cfg, s) {
          bound.set(s.orchestratorId, cfg);
        },
        async unsubscribeOrch(orchId) {
          bound.delete(orchId);
        },
        async stopAll() {},
      },
      { label: 'Legacy', schema: null },
    );
    const a: Connector = { id: 'cn_lega000001', type: 'legacy', config: { n: 'A' }, access: { allowAll: true } };
    const b: Connector = { id: 'cn_legb000001', type: 'legacy', config: { n: 'B' }, access: { allowAll: true } };
    const role = roleStore.create({ label: 'r', connectors: [a, b] });
    const orchId = createTeam(role.id);
    await flush();
    expect(bound.get(orchId)).toEqual({ n: 'A' });
    expect(stack.connectorRegistry.status(orchId, b.id, 'legacy')).toBe('error');
    expect(stack.connectorRegistry.isBound(orchId, b.id)).toBe(false);

    roleStore.update(role.id, { connectors: [b] });
    await flush(60);
    expect(bound.get(orchId)).toEqual({ n: 'B' });
    expect(stack.connectorRegistry.status(orchId, b.id, 'legacy')).toBe('ready');
  });
});

describe('spawner — connection status carries the provider failure reason', () => {
  it('GET /roles/:id/connectors/status lists the distinct `failure()` reasons of connections in error', async () => {
    class Failing extends RecordingV2 {
      status(_o: string, c: string) {
        return c === 'cn_bad00000001' ? ('error' as const) : ('ready' as const);
      }
      failure(_o: string, c: string) {
        return c === 'cn_bad00000001' ? 'Slack: the bot token is invalid (invalid_auth)' : null;
      }
    }
    stack.connectorRegistry.register('chat', new Failing(), { label: 'Chat', schema: null });
    const role = roleStore.create({
      label: 'r',
      connectors: [conn('cn_bad00000001', { ch: 'A' }), conn('cn_ok000000001', { ch: 'B' })],
    });
    const orchId = createTeam(role.id);
    await flush();
    const orch = stack.spawner.get(orchId)!;
    Object.defineProperty(orch, 'status', { get: () => 'running', configurable: true });
    const st = stack.spawner.connectorStatusForRole(role.id);
    expect(st['cn_bad00000001']).toEqual({
      teams: 1,
      statuses: { error: 1 },
      errors: ['Slack: the bot token is invalid (invalid_auth)'],
    });
    expect(st['cn_ok000000001']).toEqual({ teams: 1, statuses: { ready: 1 } });
  });
});
