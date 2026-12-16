/**
 * Connectors v2 — the role-level data model (docs/internal/analyses/connecteurs/
 * 00-architecture.md §4.1/§4.2, step 1).
 *
 * Pins:
 *  1. read-side normalisation of legacy rows (flat Discord → `config`, ids);
 *  2. the boot migration is idempotent and the ids it persists are the SAME
 *     ones the read path exposed before it ran (stable from one boot to the
 *     next, even across a downgrade that skipped the migration);
 *  3. legacy connections keep today's behaviour (`allowAll`, bot-only Discord
 *     notifications stay on the instance notifier) while NEW ones are
 *     fail-closed;
 *  4. `approval.discordNotify:false` folds into per-connection `approvals:false`;
 *  5. the host allow-list verdict.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SwarmDb, type RoleRow } from '../db/index.js';
import {
  RoleStore,
  CONNECTORS_V2_MIGRATION_BIT,
  normalizeConnectors,
  isAuthorAllowed,
  connectorWantsNotification,
  type Connector,
} from './index.js';

let dir: string;
let db: SwarmDb;
let roles: RoleStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-connectors-v2-'));
  db = new SwarmDb(dir);
  roles = new RoleStore(db);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Write a raw legacy row straight into SQLite, bypassing the store. */
function writeLegacyRow(id: string, connectors: unknown, approvalJson: string | null = null): void {
  const created = roles.create({ label: id });
  const row = db.getRole(created.id) as RoleRow;
  db.deleteRole(created.id);
  db.insertRole({
    ...row,
    id,
    connectors_json: JSON.stringify(connectors),
    approval_json: approvalJson,
  });
}

const LEGACY = [
  { type: 'discord', webhookUrl: 'https://discord.com/api/webhooks/1/x', channelId: '123456789012345678', botToken: 'tok-A' },
  { type: 'discord', channelId: '223456789012345678', botToken: 'tok-B' },
  { type: 'slack', config: { channel: 'C1', botToken: 'xoxb' } },
];

describe('normalizeConnectors (read side)', () => {
  it('converts flat Discord into the generic envelope with deterministic ids', () => {
    const a = normalizeConnectors('role-1', LEGACY);
    const b = normalizeConnectors('role-1', LEGACY);
    expect(a.changed).toBe(true);
    expect(a.connectors.map((c) => c.id)).toEqual(b.connectors.map((c) => c.id));
    expect(new Set(a.connectors.map((c) => c.id)).size).toBe(3);
    expect(a.connectors[0]!.config).toEqual({
      webhookUrl: 'https://discord.com/api/webhooks/1/x',
      channelId: '123456789012345678',
      botToken: 'tok-A',
    });
    expect(a.connectors[0]!.id).toMatch(/^cn_[A-Za-z0-9_-]{10}$/);
  });

  it('keeps legacy behaviour: allowAll + bot-only Discord notifications on the instance notifier', () => {
    const { connectors } = normalizeConnectors('role-1', LEGACY);
    for (const c of connectors) expect(c.access).toEqual({ allowAll: true });
    // Webhook-bearing Discord keeps receiving notifications…
    expect(connectorWantsNotification(connectors[0]!, 'session.waiting')).toBe(true);
    // …a bot-only one never posted them in its channel pre-v2.
    expect(connectors[1]!.notify).toBe('none');
  });

  it('is a no-op on an already-v2 array', () => {
    const v2: Connector[] = [{ id: 'cn_abcdefghij', type: 'discord', config: { webhookUrl: 'https://x' }, access: {} }];
    const r = normalizeConnectors('role-1', v2);
    expect(r.changed).toBe(false);
    expect(r.connectors).toEqual(v2);
  });
});

describe('RoleStore.migrateConnectorsV2 (boot migration)', () => {
  it('persists the ids the read path exposed, and is idempotent', () => {
    writeLegacyRow('legacy-role', LEGACY);
    const before = roles.get('legacy-role')!.connectors.map((c) => c.id);

    expect(roles.migrateConnectorsV2()).toBe(1);
    const raw = JSON.parse(db.getRole('legacy-role')!.connectors_json!) as Array<{ id: string; config: unknown }>;
    expect(raw.map((c) => c.id)).toEqual(before);
    expect(raw[0]!.config).toBeDefined();

    // Second boot: nothing to do, ids unchanged.
    expect(roles.migrateConnectorsV2()).toBe(0);
    expect(roles.get('legacy-role')!.connectors.map((c) => c.id)).toEqual(before);
    // A fresh store (= next process) reads the very same ids.
    expect(new RoleStore(db).get('legacy-role')!.connectors.map((c) => c.id)).toEqual(before);
  });

  it('folds approval.discordNotify:false into approvals:false on every connection', () => {
    writeLegacyRow('quiet-role', LEGACY, JSON.stringify({ enabled: true, discordNotify: false }));
    roles.migrateConnectorsV2();
    const role = roles.get('quiet-role')!;
    expect(role.connectors.every((c) => c.approvals === false)).toBe(true);
    expect(role.approval).toEqual({ enabled: true });
    expect(roles.migrateConnectorsV2()).toBe(0);
  });
});

describe('RoleStore writes', () => {
  it('mints fresh ids and fail-closed access for id-less connectors (plugin façade path)', () => {
    const role = roles.create({
      label: 'from-plugin',
      connectors: [{ type: 'slack', config: { channel: 'C1' } } as unknown as Connector],
    });
    expect(role.connectors[0]!.id).toMatch(/^cn_/);
    expect(role.connectors[0]!.access).toEqual({});
  });

  it('fires the connectors-changed listener only when connectors change (shared across store instances)', () => {
    const fired: string[] = [];
    roles.onConnectorsChanged((id) => fired.push(id));
    const role = roles.create({ label: 'x' });
    const other = new RoleStore(db);
    other.update(role.id, { label: 'y' });
    expect(fired).toEqual([]);
    other.update(role.id, {
      connectors: [{ id: 'cn_aaaaaaaaaa', type: 'discord', config: { webhookUrl: 'https://x' } }],
    });
    expect(fired).toEqual([role.id]);
  });
});

describe('isAuthorAllowed (host allow-list)', () => {
  const base: Connector = { id: 'cn_x', type: 'slack', config: {} };
  it('refuses everything by default', () => {
    expect(isAuthorAllowed({ ...base, access: {} }, 'U1')).toBe(false);
    expect(isAuthorAllowed(base, 'U1')).toBe(false);
  });
  it('honours allowAll, including for an unknown author', () => {
    expect(isAuthorAllowed({ ...base, access: { allowAll: true } }, 'U1')).toBe(true);
    expect(isAuthorAllowed({ ...base, access: { allowAll: true } }, undefined)).toBe(true);
  });
  it('matches the comma-separated list, trimmed', () => {
    const c = { ...base, access: { allowedUserIds: ' U1 , U2,,' } };
    expect(isAuthorAllowed(c, 'U2')).toBe(true);
    expect(isAuthorAllowed(c, 'U3')).toBe(false);
    expect(isAuthorAllowed(c, undefined)).toBe(false);
  });
});

describe('one-shot migration (review F3, M2)', () => {
  it('after the migration, an id-less entry is repaired FAIL-CLOSED (not allowAll)', () => {
    roles.migrateConnectorsV2(); // first run on an empty base → sets the bit
    writeLegacyRow('late-role', [{ type: 'discord', webhookUrl: 'https://x.test/h' }]);
    // Read path: closed.
    expect(roles.get('late-role')!.connectors[0]!.access).toEqual({});
    expect(roles.migrateConnectorsV2()).toBe(1);
    const c = roles.get('late-role')!.connectors[0]!;
    expect(c.id).toMatch(/^cn_/);
    expect(c.access).toEqual({});
  });

  it('folds discordNotify only on the first run, and keeps it for a role WITHOUT connections', () => {
    writeLegacyRow('no-conn', [], JSON.stringify({ discordNotify: false }));
    roles.migrateConnectorsV2();
    expect(roles.get('no-conn')!.approval).toEqual({ discordNotify: false });
    // Set AFTER the migration on a role with connections → never folded again.
    writeLegacyRow(
      'later',
      [{ id: 'cn_later00001', type: 'discord', config: { webhookUrl: 'https://x.test/h' }, access: {} }],
      JSON.stringify({ discordNotify: false }),
    );
    expect(roles.migrateConnectorsV2()).toBe(0);
    expect(roles.get('later')!.approval).toEqual({ discordNotify: false });
    expect(roles.get('later')!.connectors[0]!.approvals).toBeUndefined();
  });
});

describe('migration bit (second and third reviews)', () => {
  it('N8: an UNREADABLE row is quarantined — kept as is, flagged — and does not hold the bit back', () => {
    writeLegacyRow('good', LEGACY);
    const created = roles.create({ label: 'broken' });
    db.updateRole({ ...(db.getRole(created.id) as RoleRow), connectors_json: '{not json' });

    roles.migrateConnectorsV2();
    expect(db.hasMigrationBit(CONNECTORS_V2_MIGRATION_BIT)).toBe(true);
    expect(db.getRole(created.id)!.connectors_json).toBe('{not json'); // left untouched
    const broken = roles.get(created.id)!;
    expect(broken.connectors).toEqual([]);
    expect(broken.connectorsUnreadable).toBe(true);
    expect(roles.get('good')!.connectors[0]!.access).toEqual({ allowAll: true });
  });

  it('a failed WRITE keeps the bit unset; the retry completes it (idempotent)', () => {
    writeLegacyRow('good', LEGACY);
    writeLegacyRow('flaky', LEGACY);
    const real = db.updateRole.bind(db);
    let failOnce = true;
    db.updateRole = ((row: RoleRow) => {
      if (row.id === 'flaky' && failOnce) {
        failOnce = false;
        throw new Error('SQLITE_BUSY');
      }
      return real(row);
    }) as typeof db.updateRole;

    roles.migrateConnectorsV2();
    expect(db.hasMigrationBit(CONNECTORS_V2_MIGRATION_BIT)).toBe(false);
    const ids = roles.get('good')!.connectors.map((c) => c.id);

    roles.migrateConnectorsV2(); // next boot
    expect(db.hasMigrationBit(CONNECTORS_V2_MIGRATION_BIT)).toBe(true);
    expect(roles.get('good')!.connectors.map((c) => c.id)).toEqual(ids);
    expect(roles.get('flaky')!.connectors[0]!.access).toEqual({ allowAll: true });
  });

  it('N8: while the bit is unset, discordNotify:false set on a role saved by v2 is NOT folded again', () => {
    // A role saved by v2: its connections already have ids.
    const v2 = roles.create({
      label: 'v2',
      connectors: [{ id: 'cn_v2v2v2v2v2', type: 'discord', config: { channelId: '1', botToken: 't' }, access: {} }],
    });
    db.updateRole({ ...(db.getRole(v2.id) as RoleRow), approval_json: JSON.stringify({ discordNotify: false }) });
    writeLegacyRow('flaky', LEGACY);
    const real = db.updateRole.bind(db);
    db.updateRole = ((row: RoleRow) => {
      if (row.id === 'flaky') throw new Error('SQLITE_BUSY');
      return real(row);
    }) as typeof db.updateRole;

    roles.migrateConnectorsV2();
    roles.migrateConnectorsV2();
    expect(db.hasMigrationBit(CONNECTORS_V2_MIGRATION_BIT)).toBe(false);
    expect(JSON.parse(db.getRole(v2.id)!.approval_json!)).toEqual({ discordNotify: false });
    expect(roles.get(v2.id)!.connectors[0]!.approvals).toBeUndefined();
  });
});

describe('quarantined row vs role edits (fourth review R1)', () => {
  const RAW = '{not json "botToken":"secret"';
  function quarantined(): string {
    const created = roles.create({ label: 'broken' });
    db.updateRole({ ...(db.getRole(created.id) as RoleRow), connectors_json: RAW });
    roles.migrateConnectorsV2();
    return created.id;
  }

  it('an edit WITHOUT connectors keeps the unreadable JSON verbatim (and the flag)', () => {
    const id = quarantined();
    const updated = roles.update(id, { label: 'renamed', leadPrompt: 'hi' })!;
    expect(db.getRole(id)!.connectors_json).toBe(RAW);
    expect(db.getRole(id)!.label).toBe('renamed');
    expect(updated.connectorsUnreadable).toBe(true);
    expect(roles.get(id)!.connectorsUnreadable).toBe(true);
  });

  it('an explicit connectors update replaces it on purpose', () => {
    const id = quarantined();
    const updated = roles.update(id, {
      connectors: [{ id: 'cn_fixfixfix1', type: 'discord', config: { channelId: '1', botToken: 't' }, access: {} }],
    })!;
    expect(updated.connectorsUnreadable).toBeUndefined();
    expect(roles.get(id)!.connectorsUnreadable).toBeUndefined();
    expect(roles.get(id)!.connectors.map((c) => c.id)).toEqual(['cn_fixfixfix1']);
  });
});
