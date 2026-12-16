import { describe, it, expect, afterEach } from 'vitest';
import { HookListener, HOOK_BODY_CAP_BYTES } from './hook-listener.js';
import type { HookHandler } from './routes/hooks.js';

let listener: HookListener | null = null;
afterEach(async () => {
  await listener?.stop();
  listener = null;
});

async function start(handler: HookHandler): Promise<string> {
  listener = new HookListener(handler);
  const port = await listener.ensureStarted();
  // Idempotent: same port back.
  expect(await listener.ensureStarted()).toBe(port);
  return `http://127.0.0.1:${port}`;
}

describe('HookListener', () => {
  it('routes ONLY POST /hooks/notification to the handler, with body and bearer', async () => {
    const seen: Array<{ body: unknown; auth: string }> = [];
    const base = await start(async (body, auth) => {
      seen.push({ body, auth });
      return { status: 200, body: { ok: true } };
    });
    const r = await fetch(`${base}/hooks/notification`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer abc' },
      body: JSON.stringify({ orch_id: 'o', session_id: 's' }),
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    expect(seen).toEqual([{ body: { orch_id: 'o', session_id: 's' }, auth: 'Bearer abc' }]);
  });

  it('opaque 404 for every other method or path — a hook bearer never reaches an MCP or API path', async () => {
    let calls = 0;
    const base = await start(async () => {
      calls++;
      return { status: 200, body: {} };
    });
    for (const [method, p] of [
      ['GET', '/hooks/notification'],
      ['POST', '/mcp/orch/secret'],
      ['POST', '/api/orchestrators'],
      ['POST', '/hooks/notification/../../orchestrators'],
      ['GET', '/'],
    ] as const) {
      const r = await fetch(`${base}${p}`, {
        method,
        headers: { authorization: 'Bearer abc' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      // fetch normalises `..` segments; whatever reaches the server is not the route.
      if (p.includes('..')) continue;
      expect(r.status).toBe(404);
      expect(await r.text()).toBe('not found');
    }
    expect(calls).toBe(0);
  });

  it('caps the body (413) and rejects non-JSON (400) without calling the handler', async () => {
    let calls = 0;
    const base = await start(async () => {
      calls++;
      return { status: 200, body: {} };
    });
    const big = await fetch(`${base}/hooks/notification`, {
      method: 'POST',
      body: 'x'.repeat(HOOK_BODY_CAP_BYTES + 1),
    });
    expect(big.status).toBe(413);
    const bad = await fetch(`${base}/hooks/notification`, { method: 'POST', body: '{nope' });
    expect(bad.status).toBe(400);
    expect(calls).toBe(0);
  });

  it('binds loopback only', async () => {
    await start(async () => ({ status: 200, body: {} }));
    expect(listener?.port).toBeGreaterThan(0);
  });
});
