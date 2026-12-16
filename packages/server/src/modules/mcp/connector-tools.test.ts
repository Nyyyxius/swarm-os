/**
 * `connector.*` MCP tools (connectors v2 step 5): implicit single target,
 * AMBIGUOUS_CONNECTOR, host-side chunking, capability gating, permissions.
 */

import { describe, it, expect } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { chunkMessage, registerConnectorTools } from './connector-tools.js';
import type { ToolContext } from './tools.js';
import { ConnectorRegistry } from '../plugins/connector-registry.js';
import type {
  ChannelConnectorProviderV2,
  ConnectorBinding,
  ConnectorSendInput,
  PluginOrchSubscription,
} from '../plugins/api-types.js';
import type { Connector } from '../roles/index.js';

describe('chunkMessage', () => {
  it('returns the text as-is when it fits', () => {
    expect(chunkMessage('hello', 100)).toEqual(['hello']);
  });

  it('splits on paragraph, then line, then space, never exceeding the limit', () => {
    const para = 'a'.repeat(60);
    const text = `${para}\n\n${para}\n\n${para}`;
    const chunks = chunkMessage(text, 100);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(100);
    expect(chunks.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''));
  });

  it('never leaves a code fence open across chunks', () => {
    const code = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
    const text = `intro\n\`\`\`ts\n${code}\n\`\`\`\noutro`;
    const chunks = chunkMessage(text, 120);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(120);
      expect((c.match(/```/g) ?? []).length % 2).toBe(0);
    }
  });

  it('hard-cuts a text without separators and produces no empty chunk', () => {
    const chunks = chunkMessage('x'.repeat(450), 100);
    expect(chunks.every((c) => c.length > 0 && c.length <= 100)).toBe(true);
    expect(chunks.join('')).toBe('x'.repeat(450));
  });
});

// ---------------------------------------------------------------------------

class ChatProvider implements ChannelConnectorProviderV2 {
  readonly apiVersion = 2 as const;
  readonly sent: Array<{ cid: string; m: ConnectorSendInput }> = [];
  constructor(readonly capabilities = { maxMessageLength: 100, reactions: true, threads: false }) {}
  async subscribe(_b: ConnectorBinding, _s: PluginOrchSubscription): Promise<void> {}
  async unsubscribe(): Promise<void> {}
  async stopAll(): Promise<void> {}
  async send(_o: string, cid: string, m: ConnectorSendInput) {
    this.sent.push({ cid, m });
    return { messageId: `m${this.sent.length}` };
  }
  async react(): Promise<void> {}
}

type Handler = (args: Record<string, unknown>) => Promise<{ structuredContent: Record<string, unknown> }>;

async function setup(connections: Connector[], opts: { isLead?: boolean } = {}) {
  const registry = new ConnectorRegistry();
  const provider = new ChatProvider();
  registry.register('chat', provider, { label: 'Chat', schema: null });
  for (const c of connections) {
    await registry.subscribe({ orchId: 'o1', connectorId: c.id, type: c.type, config: c.config }, {} as PluginOrchSubscription);
  }
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool: (name: string, _def: unknown, h: Handler) => handlers.set(name, h),
  } as unknown as McpServer;
  const ctx = {
    orchestrator: { id: 'o1', leadSessionId: 'lead', roleId: 'r1' },
    session: { id: opts.isLead === false ? 'worker' : 'lead' },
    spawner: {
      connectorRegistry: registry,
      wiredConnections: () => connections,
      wiredConnection: (_o: string, id: string) => connections.find((c) => c.id === id) ?? null,
      roleStore: { get: () => ({ connectors: connections }) },
    },
  } as unknown as ToolContext;
  registerConnectorTools(server, () => ctx);
  return { handlers, provider };
}

const conn = (id: string, label?: string): Connector => ({ id, type: 'chat', config: {}, ...(label ? { label } : {}) });

describe('connector.send', () => {
  it('targets the single connection implicitly and chunks long text', async () => {
    const { handlers, provider } = await setup([conn('cn_one')]);
    const text = `${'a'.repeat(80)}\n\n${'b'.repeat(80)}`;
    const res = await handlers.get('connector.send')!({ text, reply_to: 'm0' });
    expect(res.structuredContent).toMatchObject({ delivered: true, connector_id: 'cn_one', chunks: 2 });
    expect(provider.sent).toHaveLength(2);
    // Only the first chunk is a native reply.
    expect(provider.sent[0]!.m.replyTo).toBe('m0');
    expect(provider.sent[1]!.m.replyTo).toBeUndefined();
  });

  it('a send that fails after some chunks says which are posted and where the rest starts', async () => {
    const { handlers, provider } = await setup([conn('cn_one')]);
    const orig = provider.send.bind(provider);
    provider.send = async (o: string, cid: string, m: ConnectorSendInput) => {
      if (provider.sent.length >= 1) throw new Error('rate limited');
      return orig(o, cid, m);
    };
    const text = `${'a'.repeat(80)}

${'b'.repeat(80)}`;
    await expect(handlers.get('connector.send')!({ text })).rejects.toThrow(
      /CONNECTOR_SEND_FAILED: 1\/2 chunk\(s\) already posted \(message ids: m1\).*resend only the rest, which starts with: «b{80}».*rate limited/,
    );
  });

  it('AMBIGUOUS_CONNECTOR with several connections and no connector_id', async () => {
    const { handlers } = await setup([conn('cn_a', 'ops'), conn('cn_b', 'dev')]);
    await expect(handlers.get('connector.send')!({ text: 'hi' })).rejects.toThrow(/AMBIGUOUS_CONNECTOR.*cn_a.*cn_b/);
  });

  it('routes to the named connection; unknown id → UNKNOWN_CONNECTOR', async () => {
    const { handlers, provider } = await setup([conn('cn_a'), conn('cn_b')]);
    await handlers.get('connector.send')!({ connector_id: 'cn_b', text: 'hi', thread_id: 't1' });
    expect(provider.sent[0]).toMatchObject({ cid: 'cn_b', m: { text: 'hi', threadId: 't1' } });
    await expect(handlers.get('connector.send')!({ connector_id: 'cn_zz', text: 'hi' })).rejects.toThrow(
      /UNKNOWN_CONNECTOR/,
    );
  });

  it('a worker may only post inside a thread', async () => {
    const { handlers } = await setup([conn('cn_a')], { isLead: false });
    await expect(handlers.get('connector.send')!({ text: 'hi' })).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(handlers.get('connector.send')!({ text: 'hi', thread_id: 't' })).resolves.toBeDefined();
  });

  it('NO_CONNECTOR when the team has none', async () => {
    const { handlers } = await setup([]);
    await expect(handlers.get('connector.send')!({ text: 'hi' })).rejects.toThrow(/NO_CONNECTOR/);
  });
});

describe('connector.react / create_thread', () => {
  it('react goes through; reserved emojis are refused', async () => {
    const { handlers } = await setup([conn('cn_a')]);
    const r = await handlers.get('connector.react')!({ message_id: 'm1' });
    expect(r.structuredContent).toMatchObject({ reacted: true, emoji: '⏳' });
    await expect(handlers.get('connector.react')!({ message_id: 'm1', emoji: '✅' })).rejects.toThrow(
      /CONNECTOR_EMOJI_NOT_ALLOWED/,
    );
  });

  it('create_thread on a type without threads → UNSUPPORTED_CAPABILITY', async () => {
    const { handlers } = await setup([conn('cn_a')]);
    await expect(handlers.get('connector.create_thread')!({ name: 'x' })).rejects.toThrow(/UNSUPPORTED_CAPABILITY/);
  });

  it('connector.list reports status and capabilities', async () => {
    const { handlers } = await setup([conn('cn_a', 'ops')]);
    const r = await handlers.get('connector.list')!({});
    expect(r.structuredContent.connectors).toEqual([
      expect.objectContaining({
        id: 'cn_a',
        label: 'ops',
        status: 'ready',
        can_send: true,
        capabilities: expect.objectContaining({ reactions: true, threads: false, max_message_length: 100 }),
      }),
    ]);
  });
});
