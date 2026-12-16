/**
 * Hook host binding (docs/internal/plans/plan_exec_hosts.md §4.5): each exec
 * host's agents carry that host's own bearer, and an event is accepted only for
 * a session that runs on the token's host. Driven through the pure
 * `createHookHandler` the main route and the hook-only listener share.
 */

import { describe, it, expect } from 'vitest';
import { createHookHandler } from './hooks.js';
import type { Spawner } from '../../modules/spawner/index.js';
import type { Notifier } from '../../modules/notify/index.js';

const INSTANCE_TOKEN = 'instance-token';
const HOST_TOKEN = 'exec-1-token';

function stack(sessionHost: string | undefined): { spawner: Spawner; transcripts: string[] } {
  const transcripts: string[] = [];
  const session = {
    id: 's1',
    ...(sessionHost !== undefined ? { execHostId: sessionHost } : {}),
    providerCapabilities: { notificationHook: false },
    toView: () => ({ provider: 'claude' }),
    setTranscriptPath: (p: string) => transcripts.push(p),
    setAgentThreadId: () => undefined,
    markContextStale: () => undefined,
  };
  const orch = { id: 'o1', getSession: (id: string) => (id === 's1' ? session : null) };
  const spawner = {
    get: (id: string) => (id === 'o1' ? orch : null),
    execHosts: {
      hostIdForHookToken: (b: string) => (b === HOST_TOKEN ? 'exec-1' : null),
    },
  } as unknown as Spawner;
  return { spawner, transcripts };
}

const notifier: Notifier = {
  notify: async () => undefined,
  notifyCustom: async () => undefined,
} as unknown as Notifier;

function handler(spawner: Spawner) {
  return createHookHandler(spawner, INSTANCE_TOKEN, notifier, {
    compactOnWaiting: false,
    idleThresholdMs: 2000,
  });
}

const body = {
  orch_id: 'o1',
  session_id: 's1',
  kind: 'session.transcript',
  message: JSON.stringify({ transcript_path: '/x/projects/p/t.jsonl', source: 'startup' }),
};

describe('hook host binding', () => {
  it('accepts a remote session event carrying ITS host token', async () => {
    const { spawner, transcripts } = stack('exec-1');
    const out = await handler(spawner)(body, `Bearer ${HOST_TOKEN}`);
    expect(out.status).toBe(200);
    expect(transcripts).toEqual(['/x/projects/p/t.jsonl']);
  });

  it('ignores (200, no side effect) a remote session event carrying the INSTANCE token', async () => {
    const { spawner, transcripts } = stack('exec-1');
    const out = await handler(spawner)(body, `Bearer ${INSTANCE_TOKEN}`);
    expect(out).toEqual({ status: 200, body: { ok: true, ignored: 'host_mismatch' } });
    expect(transcripts).toEqual([]);
  });

  it('a remote host token cannot act on a built-in session', async () => {
    const { spawner, transcripts } = stack(undefined); // legacy double ⇒ builtin
    const out = await handler(spawner)(body, `Bearer ${HOST_TOKEN}`);
    expect(out.body).toEqual({ ok: true, ignored: 'host_mismatch' });
    expect(transcripts).toEqual([]);
  });

  it('the instance token still works for built-in sessions; unknown tokens are 401', async () => {
    const { spawner, transcripts } = stack('builtin');
    expect((await handler(spawner)(body, `Bearer ${INSTANCE_TOKEN}`)).status).toBe(200);
    expect(transcripts).toHaveLength(1);
    expect((await handler(spawner)(body, 'Bearer forged')).status).toBe(401);
    expect((await handler(spawner)(body, '')).status).toBe(401);
  });
});
