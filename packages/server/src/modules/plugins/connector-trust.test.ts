/**
 * Review I1 — connections a PLUGIN writes without an id through `api.roles.*`
 * (e.g. `discord-agent` provisioning its own role) are trusted (`allowAll`)
 * unless their type is a registered v2 provider, which stays fail-closed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { buildPluginApi } from './api.js';
import { ConnectorRegistry } from './connector-registry.js';
import { DisposableStore } from './api-types.js';
import type { PluginStore } from './store.js';
import { eventBus } from '../../events.js';
import { withModule } from '../../logger.js';
import { SwarmDb } from '../db/index.js';
import { RoleStore, type Connector } from '../roles/index.js';

let dir: string;
let db: SwarmDb;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-trust-'));
  db = new SwarmDb(dir);
});
afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function api(registry: ConnectorRegistry, roles: RoleStore) {
  return buildPluginApi(
    {
      store: {} as unknown as PluginStore,
      eventBus,
      log: withModule('test.trust'),
      zod: z,
      granted: new Set(['roles']),
      guard: (_h, fn) => fn,
      currentEpoch: () => 0,
      onConfigChange: [],
      connectorRegistry: registry,
      roleStore: roles,
    },
    'discord-agent',
    new DisposableStore(),
    0,
  );
}

describe('api.roles — trusted plugin connections', () => {
  it('id-less v1 connection → allowAll; v2 type → fail-closed; explicit access kept', () => {
    const registry = new ConnectorRegistry();
    registry.register('discord-agent', { subscribeOrch: async () => {}, unsubscribeOrch: async () => {}, stopAll: async () => {} }, { label: 'DA', schema: null });
    registry.register(
      'chat',
      { apiVersion: 2, capabilities: { maxMessageLength: 2000 }, subscribe: async () => {}, unsubscribe: async () => {}, stopAll: async () => {}, send: async () => null },
      { label: 'Chat', schema: null },
    );
    const roles = new RoleStore(db);
    const role = api(registry, roles).roles.create({
      label: 'provisioned',
      connectors: [
        { type: 'discord-agent', config: {} },
        { type: 'chat', config: {} },
        { type: 'discord-agent', config: {}, access: { allowedUserIds: 'U1' } },
      ] as unknown as Connector[],
    });
    expect(role.connectors.map((c) => c.access)).toEqual([{ allowAll: true }, {}, { allowedUserIds: 'U1' }]);
  });
});
