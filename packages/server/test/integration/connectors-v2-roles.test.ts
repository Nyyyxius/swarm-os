/**
 * Connectors v2 — the roles route (step 1): connections are identified by a
 * server-minted `id`; secrets left as the masking sentinel are restored from
 * the connection with THAT id (bug: a second connection of the same type used
 * to inherit the first one's token); unknown ids are refused (no id
 * injection); a connection whose provider is no longer registered is kept
 * verbatim instead of being silently dropped.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { bootTestStack, authHeaders, type TestStack } from './helpers.js';
import { RoleStore } from '../../src/modules/roles/index.js';
import { PASSWORD_SENTINEL, type PluginConfigSchema } from '../../src/modules/plugins/config-schema.js';
import type { ChannelConnectorProvider } from '../../src/modules/plugins/api-types.js';

let stack: TestStack;

const schema: PluginConfigSchema = {
  type: 'object',
  properties: {
    channel: { type: 'string', title: 'Channel' },
    botToken: { type: 'string', format: 'password', title: 'Bot token' },
  },
  required: ['channel', 'botToken'],
};

const noopProvider: ChannelConnectorProvider = {
  async subscribeOrch() {},
  async unsubscribeOrch() {},
  async stopAll() {},
};

beforeEach(async () => {
  stack = await bootTestStack({ skipMcp: true });
});

afterEach(async () => {
  await stack.teardown();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${stack.mainPort}${url}`, {
    method,
    headers: authHeaders(stack.config.token),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe('REST: role connections (connectors v2)', () => {
  it('two connections of the same type: the sentinel restores the secret of the RIGHT connection', async () => {
    stack.connectorRegistry.register('chat', noopProvider, { label: 'Chat', schema });
    const created = await call('POST', '/roles', {
      label: 'two-chats',
      connectors: [
        { type: 'chat', label: 'ops', config: { channel: 'C-OPS', botToken: 'tok-ops' } },
        { type: 'chat', label: 'dev', config: { channel: 'C-DEV', botToken: 'tok-dev' } },
      ],
    });
    expect(created.status).toBe(201);
    const [ops, dev] = created.body.role.connectors as Array<{ id: string; config: Record<string, unknown> }>;
    expect(ops!.id).not.toBe(dev!.id);
    expect(ops!.config.botToken).toBe(PASSWORD_SENTINEL);

    // Echo both back masked, in REVERSE order (the old `find`-by-type code
    // would hand the first stored token to whichever entry came first).
    const patched = await call('PATCH', `/roles/${created.body.role.id}`, {
      connectors: [
        { id: dev!.id, type: 'chat', label: 'dev', config: { channel: 'C-DEV', botToken: PASSWORD_SENTINEL } },
        { id: ops!.id, type: 'chat', label: 'ops', config: { channel: 'C-OPS', botToken: PASSWORD_SENTINEL } },
      ],
    });
    expect(patched.status).toBe(200);
    const stored = new RoleStore(stack.db).get(created.body.role.id)!;
    const byId = new Map(stored.connectors.map((c) => [c.id, c]));
    expect(byId.get(ops!.id)!.config.botToken).toBe('tok-ops');
    expect(byId.get(dev!.id)!.config.botToken).toBe('tok-dev');
  });

  it('refuses an unknown connection id (no id injection) and a sentinel on a new connection', async () => {
    stack.connectorRegistry.register('chat', noopProvider, { label: 'Chat', schema });
    const created = await call('POST', '/roles', { label: 'r' });
    const roleId = created.body.role.id as string;
    const unknown = await call('PATCH', `/roles/${roleId}`, {
      connectors: [{ id: 'cn_forgedid00', type: 'chat', config: { channel: 'C', botToken: 'x' } }],
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('UNKNOWN_CONNECTOR_ID');

    const sentinel = await call('PATCH', `/roles/${roleId}`, {
      connectors: [{ type: 'chat', config: { channel: 'C', botToken: PASSWORD_SENTINEL } }],
    });
    expect(sentinel.status).toBe(400);
  });

  it('refuses a duplicated id and a type change on an existing id', async () => {
    stack.connectorRegistry.register('chat', noopProvider, { label: 'Chat', schema });
    const created = await call('POST', '/roles', {
      label: 'r',
      connectors: [{ type: 'chat', config: { channel: 'C', botToken: 't' } }],
    });
    const c = created.body.role.connectors[0] as { id: string };
    const dup = await call('PATCH', `/roles/${created.body.role.id}`, {
      connectors: [
        { id: c.id, type: 'chat', config: { channel: 'C', botToken: PASSWORD_SENTINEL } },
        { id: c.id, type: 'chat', config: { channel: 'C', botToken: PASSWORD_SENTINEL } },
      ],
    });
    expect(dup.status).toBe(400);
    expect(dup.body.code).toBe('DUPLICATE_CONNECTOR_ID');
    const retype = await call('PATCH', `/roles/${created.body.role.id}`, {
      connectors: [{ id: c.id, type: 'discord', config: { webhookUrl: 'https://x.test/h' } }],
    });
    expect(retype.status).toBe(400);
    expect(retype.body.code).toBe('CONNECTOR_TYPE_CHANGED');
  });

  it('keeps a connection whose provider is no longer registered (stored config untouched, secrets masked)', async () => {
    const reg = stack.connectorRegistry.register('chat', noopProvider, { label: 'Chat', schema });
    const created = await call('POST', '/roles', {
      label: 'orphan',
      connectors: [{ type: 'chat', config: { channel: 'C-1', botToken: 'tok-1' } }],
    });
    const roleId = created.body.role.id as string;
    reg.dispose(); // plugin disabled

    const got = await call('GET', `/roles/${roleId}`);
    const orphan = got.body.role.connectors[0] as { id: string; config: Record<string, unknown> };
    // Without the schema every string is masked — nothing secret can leak.
    expect(orphan.config.botToken).toBe(PASSWORD_SENTINEL);
    expect(orphan.config.channel).toBe(PASSWORD_SENTINEL);

    // Saving the section echoes it back as-is (plus a label edit) → kept.
    const patched = await call('PATCH', `/roles/${roleId}`, {
      connectors: [{ ...orphan, label: 'renamed' }],
    });
    expect(patched.status).toBe(200);
    const stored = new RoleStore(stack.db).get(roleId)!;
    expect(stored.connectors).toHaveLength(1);
    expect(stored.connectors[0]!.config).toEqual({ channel: 'C-1', botToken: 'tok-1' });
    expect(stored.connectors[0]!.label).toBe('renamed');

    // A NEW connection of the unregistered type is still refused.
    const fresh = await call('PATCH', `/roles/${roleId}`, {
      connectors: [{ type: 'chat', config: { channel: 'C-2', botToken: 'x' } }],
    });
    expect(fresh.status).toBe(422);
    expect(fresh.body.code).toBe('UNKNOWN_CONNECTOR_TYPE');
  });

  it('a new connection is fail-closed; access fields are validated and preserved when omitted', async () => {
    const created = await call('POST', '/roles', {
      label: 'acl',
      connectors: [{ type: 'discord', config: { webhookUrl: 'https://x.test/h' } }],
    });
    const c = created.body.role.connectors[0] as { id: string; access: unknown };
    expect(c.access).toEqual({});

    const set = await call('PATCH', `/roles/${created.body.role.id}`, {
      connectors: [
        { id: c.id, type: 'discord', config: { webhookUrl: 'https://x.test/h' }, access: { allowedUserIds: ' 1, 2 ,1' } },
      ],
    });
    expect(set.status).toBe(200);
    expect(set.body.role.connectors[0].access).toEqual({ allowedUserIds: '1,2' });

    // Omitting `access` on an existing connection keeps it.
    const keep = await call('PATCH', `/roles/${created.body.role.id}`, {
      connectors: [{ id: c.id, type: 'discord', config: { webhookUrl: 'https://x.test/h' } }],
    });
    expect(keep.body.role.connectors[0].access).toEqual({ allowedUserIds: '1,2' });

    const bad = await call('PATCH', `/roles/${created.body.role.id}`, {
      connectors: [{ id: c.id, type: 'discord', config: { webhookUrl: 'https://x.test/h' }, notify: ['nope'] }],
    });
    expect(bad.status).toBe(400);
  });
});

describe('REST: « Tester » and live status (connectors v2 step 8)', () => {
  it('validates through the provider, filling masked secrets from the stored connection', async () => {
    const seen: Array<Record<string, unknown>> = [];
    stack.connectorRegistry.register(
      'chat',
      {
        apiVersion: 2,
        capabilities: { maxMessageLength: 2000 },
        subscribe: async () => {},
        unsubscribe: async () => {},
        stopAll: async () => {},
        send: async () => null,
        validate: async (config: Record<string, unknown>) => {
          seen.push(config);
          return config.botToken === 'tok-real' ? { ok: true, identity: 'bot @x' } : { ok: false, error: 'bad token' };
        },
      },
      { label: 'Chat', schema },
    );
    const created = await call('POST', '/roles', {
      label: 'v',
      connectors: [{ type: 'chat', config: { channel: 'C', botToken: 'tok-real' } }],
    });
    const c = created.body.role.connectors[0] as { id: string };
    const ok = await call('POST', '/connector-types/chat/validate', {
      config: { channel: 'C', botToken: PASSWORD_SENTINEL },
      roleId: created.body.role.id,
      connectorId: c.id,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.result).toEqual({ ok: true, identity: 'bot @x' });
    const bad = await call('POST', '/connector-types/chat/validate', { config: { channel: 'C', botToken: 'nope' } });
    expect(bad.body.result).toEqual({ ok: false, error: 'bad token' });
    const unknown = await call('POST', '/connector-types/zzz/validate', { config: {} });
    expect(unknown.status).toBe(404);

    const st = await call('GET', `/roles/${created.body.role.id}/connectors/status`);
    expect(st.status).toBe(200);
    expect(st.body.status[c.id]).toEqual({ teams: 0, statuses: {} });
  });
});

describe('REST: post-review fixes (I2, F4, F7)', () => {
  it('DUPLICATE: copyConnectorsFrom copies the connections, secrets included, under NEW ids', async () => {
    const src = await call('POST', '/roles', {
      label: 'src',
      connectors: [
        { type: 'discord', label: 'd', config: { webhookUrl: 'https://x.test/hook', channelId: '123456789012345678', botToken: 'tok-src' }, access: { allowedUserIds: '1' } },
      ],
    });
    const masked = src.body.role.connectors as Array<{ id: string; config: Record<string, unknown> }>;
    expect(masked[0]!.config.webhookUrl).toBe(PASSWORD_SENTINEL); // F7
    const dup = await call('POST', '/roles', {
      label: 'src (copy)',
      connectors: masked,
      copyConnectorsFrom: src.body.role.id,
    });
    expect(dup.status).toBe(201);
    const copy = new RoleStore(stack.db).get(dup.body.role.id)!.connectors[0]!;
    expect(copy.id).not.toBe(masked[0]!.id);
    expect(copy.config).toEqual({ webhookUrl: 'https://x.test/hook', channelId: '123456789012345678', botToken: 'tok-src' });
    expect(copy.access).toEqual({ allowedUserIds: '1' });
    // Without copyConnectorsFrom the masked/id'd body is still refused.
    const bad = await call('POST', '/roles', { label: 'x', connectors: masked });
    expect(bad.status).toBe(400);
  });

  it('F7: the Discord webhook URL is masked on read and preserved by id on write', async () => {
    const created = await call('POST', '/roles', {
      label: 'w',
      connectors: [{ type: 'discord', config: { webhookUrl: 'https://x.test/secret-hook' } }],
    });
    const c = created.body.role.connectors[0] as { id: string };
    expect(created.body.role.connectors[0].config.webhookUrl).toBe(PASSWORD_SENTINEL);
    const patched = await call('PATCH', `/roles/${created.body.role.id}`, {
      connectors: [{ id: c.id, type: 'discord', config: { webhookUrl: PASSWORD_SENTINEL }, label: 'renamed' }],
    });
    expect(patched.status).toBe(200);
    expect(new RoleStore(stack.db).get(created.body.role.id)!.connectors[0]!.config.webhookUrl).toBe(
      'https://x.test/secret-hook',
    );
  });

  it('F4: a stored secret is only reused for the SAME destination (TEST, PATCH, duplicate)', async () => {
    const hostSchema: PluginConfigSchema = {
      type: 'object',
      properties: {
        serverUrl: { type: 'string', title: 'Server URL' },
        team: { type: 'string', title: 'Team' },
        token: { type: 'string', format: 'password', title: 'Token' },
      },
      required: ['serverUrl', 'token'],
    };
    const seen: Array<Record<string, unknown>> = [];
    stack.connectorRegistry.register(
      'mm',
      {
        apiVersion: 2,
        capabilities: { maxMessageLength: 2000 },
        subscribe: async () => {},
        unsubscribe: async () => {},
        stopAll: async () => {},
        send: async () => null,
        validate: async (config: Record<string, unknown>) => {
          seen.push(config);
          return { ok: true };
        },
      },
      { label: 'MM', schema: hostSchema },
    );
    const created = await call('POST', '/roles', {
      label: 'v',
      connectors: [{ type: 'mm', config: { serverUrl: 'https://good.test', team: 'a', token: 'tok-real' } }],
    });
    const roleId = created.body.role.id as string;
    const c = created.body.role.connectors[0] as { id: string };

    // TEST: a non-destination field may change, the destination may not.
    const okTest = await call('POST', '/connector-types/mm/validate', {
      config: { serverUrl: 'https://good.test', team: 'b', token: PASSWORD_SENTINEL },
      roleId,
      connectorId: c.id,
    });
    expect(okTest.status).toBe(200);
    expect(seen[0]!.token).toBe('tok-real');
    const evilTest = await call('POST', '/connector-types/mm/validate', {
      config: { serverUrl: 'https://evil.test', team: 'a', token: PASSWORD_SENTINEL },
      roleId,
      connectorId: c.id,
    });
    expect(evilTest.status).toBe(400);
    expect(evilTest.body.code).toBe('SECRET_REENTRY_REQUIRED');
    expect(seen).toHaveLength(1);

    // PATCH: same rule.
    const evilPatch = await call('PATCH', `/roles/${roleId}`, {
      connectors: [{ id: c.id, type: 'mm', config: { serverUrl: 'https://evil.test', team: 'a', token: PASSWORD_SENTINEL } }],
    });
    expect(evilPatch.status).toBe(400);
    expect(evilPatch.body.code).toBe('SECRET_REENTRY_REQUIRED');
    const okPatch = await call('PATCH', `/roles/${roleId}`, {
      connectors: [{ id: c.id, type: 'mm', config: { serverUrl: 'https://good.test', team: 'z', token: PASSWORD_SENTINEL } }],
    });
    expect(okPatch.status).toBe(200);
    const retyped = await call('PATCH', `/roles/${roleId}`, {
      connectors: [{ id: c.id, type: 'mm', config: { serverUrl: 'https://new.test', team: 'z', token: 'tok-new' } }],
    });
    expect(retyped.status).toBe(200);

    // Duplicate with a modified destination: refused too.
    const evilCopy = await call('POST', '/roles', {
      label: 'copy',
      copyConnectorsFrom: roleId,
      connectors: [{ id: c.id, type: 'mm', config: { serverUrl: 'https://evil.test', token: PASSWORD_SENTINEL } }],
    });
    expect(evilCopy.status).toBe(400);
    expect(evilCopy.body.code).toBe('SECRET_REENTRY_REQUIRED');
  });

  it('R1: PATCH of another field never erases a quarantined (unreadable) connectors_json', async () => {
    const created = await call('POST', '/roles', { label: 'q' });
    const id = created.body.role.id as string;
    const raw = '{not json "botToken":"secret"';
    stack.db.updateRole({ ...stack.db.getRole(id)!, connectors_json: raw });
    const res = await call('PATCH', `/roles/${id}`, { label: 'q2' });
    expect(res.status).toBe(200);
    expect(res.body.role.connectorsUnreadable).toBe(true);
    expect(stack.db.getRole(id)!.connectors_json).toBe(raw);
  });
});
