/**
 * Connectors v2 — post-review races on the built-in Discord connector
 * (review B1, I4). Reproductions turned into regression tests:
 *  - RESTART (unsubscribeAll then subscribe under the same orch id, same tick)
 *    must keep the NEW binding alive;
 *  - an unsubscribe while the Gateway is starting must not leak a reference;
 *  - two quick token changes must not leave the intermediate bot running.
 */

import { describe, it, expect } from 'vitest';
import { DiscordBotPool } from './pool.js';
import { DiscordBotService, type OrchSubscription } from './bot.js';
import { DiscordConnectorProvider } from './connector.js';
import { ConnectorRegistry, DISCORD_CONNECTOR_SCHEMA } from '../plugins/connector-registry.js';
import type { PluginOrchSubscription } from '../plugins/api-types.js';

class FakeBot extends DiscordBotService {
  started = false;
  stopped = false;
  readonly subs = new Set<string>();
  constructor(
    readonly tok: string,
    private readonly delay = 0,
  ) {
    super({ token: tok });
  }
  override async start(): Promise<void> {
    if (this.delay) await new Promise((r) => setTimeout(r, this.delay));
    this.started = true;
  }
  override async stop(): Promise<void> {
    this.stopped = true;
  }
  override isReady(): boolean {
    return this.started && !this.stopped;
  }
  override subscribeOrchestrator(s: OrchSubscription): void {
    this.subs.add(`${s.orchestratorId}:${s.connectorId}`);
  }
  override unsubscribeOrchestrator(o: string, c?: string): void {
    this.subs.delete(`${o}:${c}`);
  }
}

class TestPool extends DiscordBotPool {
  readonly bots: FakeBot[] = [];
  delay = 0;
  protected override createBot(token: string): DiscordBotService {
    const b = new FakeBot(token, this.delay);
    this.bots.push(b);
    return b;
  }
}

const sub = (orchId: string, cid: string): PluginOrchSubscription => ({
  orchestratorId: orchId,
  connectorId: cid,
  connectorType: 'discord',
  getLeadSessionId: () => 'lead',
  pushToLeadInbox: () => ({ delivered: true }),
  notifyLead: () => {},
});
const binding = (orchId: string, cid: string, token: string) => ({
  orchId,
  connectorId: cid,
  type: 'discord',
  config: { botToken: token, channelId: '123456789012345678' },
});
const flush = (ms = 60) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const pool = new TestPool();
  const provider = new DiscordConnectorProvider(pool);
  const reg = new ConnectorRegistry();
  reg.register('discord', provider, { label: 'Discord', schema: DISCORD_CONNECTOR_SCHEMA, builtin: true });
  return { pool, provider, reg };
}

describe('Discord connector — restart under the same orch id (B1)', () => {
  it('keeps the new subscription alive (sole and shared bot)', async () => {
    const { pool, provider, reg } = setup();
    await reg.subscribe(binding('o1', 'c1', 'T'), sub('o1', 'c1'));
    expect(provider.status('o1', 'c1')).toBe('ready');
    // Spawner.restartOrchestrator: unsubscribeConnectors(id) then create() → wire, same tick.
    void reg.unsubscribeAll('o1');
    void reg.subscribe(binding('o1', 'c1', 'T'), sub('o1', 'c1'));
    await flush();
    expect(provider.status('o1', 'c1')).toBe('ready');
    expect(reg.isBound('o1', 'c1')).toBe(true);
    const bot = pool.botFor('o1', 'c1') as FakeBot | null;
    expect(bot).not.toBeNull();
    expect(bot!.stopped).toBe(false);
    expect(bot!.subs.has('o1:c1')).toBe(true);
    expect(pool.refCount('T')).toBe(1);
  });
});

describe('Discord pool — unsubscribe during the Gateway start (I4)', () => {
  it('does not leak the reference nor leave the bot subscribed', async () => {
    const pool = new TestPool();
    pool.delay = 30;
    const p = pool.subscribeOrch('T', {
      orchestratorId: 'o1',
      connectorId: 'c1',
      channelId: '1',
      getLeadSessionId: () => null,
      notifyLead: () => {},
    });
    await pool.unsubscribe('o1', 'c1');
    expect(await p).toBeNull();
    expect(pool.refCount('T')).toBe(0);
    expect(pool.size()).toBe(0);
    expect(pool.bots[0]!.stopped).toBe(true);
    expect(pool.bots[0]!.subs.size).toBe(0);
  });

  it('A→B then B→C while B starts: only C remains, B is stopped', async () => {
    const { pool, reg } = setup();
    await reg.subscribe(binding('o1', 'c1', 'A'), sub('o1', 'c1'));
    pool.delay = 30;
    void reg.unsubscribe('o1', 'c1');
    void reg.subscribe(binding('o1', 'c1', 'B'), sub('o1', 'c1'));
    await flush(5);
    void reg.unsubscribe('o1', 'c1');
    void reg.subscribe(binding('o1', 'c1', 'C'), sub('o1', 'c1'));
    await flush(150);
    expect(pool.refCount('A')).toBe(0);
    expect(pool.refCount('B')).toBe(0);
    expect(pool.refCount('C')).toBe(1);
    const live = pool.bots.filter((b) => !b.stopped && b.subs.has('o1:c1')).map((b) => b.tok);
    expect(live).toEqual(['C']);
  });
});

describe('Discord connector — Gateway start longer than the op timeout (review 3)', () => {
  it('the late start is released: no reference, bot stopped, no subscription', async () => {
    const pool = new TestPool();
    pool.delay = 120;
    const reg = new ConnectorRegistry({ opTimeoutMs: 30 });
    reg.register('discord', new DiscordConnectorProvider(pool), {
      label: 'Discord',
      schema: DISCORD_CONNECTOR_SCHEMA,
      builtin: true,
    });
    await reg.subscribe(binding('o1', 'c1', 'T'), sub('o1', 'c1'));
    expect(reg.status('o1', 'c1', 'discord')).toBe('error');
    await flush(250);
    expect(pool.refCount('T')).toBe(0);
    expect(pool.bots[0]!.stopped).toBe(true);
    expect([...pool.bots[0]!.subs]).toEqual([]);
  });
});

describe('Discord connector — Gateway start failure (invalid token)', () => {
  it('the connection is in error with the clear reason', async () => {
    class FailingPool extends TestPool {
      protected override createBot(token: string): DiscordBotService {
        const b = new FakeBot(token);
        b.start = async () => {
          throw new Error('Discord login failed: the bot token is invalid (check it in the Discord developer portal)');
        };
        this.bots.push(b);
        return b;
      }
    }
    const pool = new FailingPool();
    const reg = new ConnectorRegistry();
    reg.register('discord', new DiscordConnectorProvider(pool), {
      label: 'Discord',
      schema: DISCORD_CONNECTOR_SCHEMA,
      builtin: true,
    });
    await reg.subscribe(binding('o1', 'c1', 'BAD'), sub('o1', 'c1'));
    expect(reg.status('o1', 'c1', 'discord')).toBe('error');
    expect(reg.failure('o1', 'c1')).toMatch(/bot token is invalid/);
    expect(pool.refCount('BAD')).toBe(0);
  });
});
