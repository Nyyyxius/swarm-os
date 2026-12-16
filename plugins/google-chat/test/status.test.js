// Status and reliability: `ready` / `connecting` / `error` with a clear
// `failure()`, retries with backoff for what can recover, no retry storm for
// a rejected key, stream errors and closes, membership of the space, and the
// « Tester » button.

import { describe, it, expect, vi } from 'vitest';
import {
  harness,
  fakeSub,
  binding,
  CFG_1,
  SA_A,
  SA_A_EMAIL,
  SA_B,
  SUB_A,
  SPACE_1,
  grantError,
  grpcError,
  grpcTokenError,
  httpError,
  flush,
} from './fakes.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('status', () => {
  it('ready once the key, the space and the subscription are fine', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    expect(h.provider.status('o1', 'cn_a')).toBe('ready');
    expect(h.provider.failure('o1', 'cn_a')).toBeNull();
    expect(h.deps.checkSubscription).toHaveBeenCalledWith(SUB_A, expect.objectContaining({ client_email: expect.any(String) }));
  });

  it('an invalid config is bound in error, without throwing and without echoing it', async () => {
    const h = harness();
    await expect(
      h.provider.subscribe(binding('o1', 'cn_a', { serviceAccountJson: 'secret-value-123', subscription: SUB_A, space: SPACE_1 }), fakeSub('o1', 'cn_a').sub),
    ).resolves.toBeUndefined();
    expect(h.provider.status('o1', 'cn_a')).toBe('error');
    expect(h.provider.failure('o1', 'cn_a')).toMatch(/not valid JSON/);
    expect(h.provider.failure('o1', 'cn_a')).not.toContain('secret-value-123');
    expect(h.streams).toHaveLength(0);
  });

  it('a rejected key: error with the reason, no retry storm', async () => {
    const h = harness({ checkSubscription: vi.fn(async () => Promise.reject(grpcTokenError())) });
    h.deps.createChat({ client_email: SA_A_EMAIL }).token.mockRejectedValue(grantError());
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    expect(h.provider.status('o1', 'cn_a')).toBe('error');
    expect(h.provider.failure('o1', 'cn_a')).toMatch(/invalid_grant/);
    // One cause, said once (the pull saw the same rejected key).
    expect(h.provider.failure('o1', 'cn_a')).not.toMatch(/not accepted/);
    await wait(20);
    expect(h.deps.checkSubscription).toHaveBeenCalledTimes(1);
    expect(h.streams).toHaveLength(0);
  });

  it('the account may not consume the subscription → error naming the role', async () => {
    const h = harness({ checkSubscription: async () => ({ canConsume: false }) });
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    expect(h.provider.status('o1', 'cn_a')).toBe('error');
    expect(h.provider.failure('o1', 'cn_a')).toMatch(/Pub\/Sub Subscriber/);
    expect(h.streams).toHaveLength(0);
  });

  it('a network error → « retrying », then the pull opens', async () => {
    let fail = true;
    const h = harness({
      restartBaseMs: 5,
      checkSubscription: async () => {
        if (fail) throw grpcError(14, 'connect ECONNREFUSED');
        return { canConsume: true };
      },
    });
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    // A blip is `connecting`, not an error.
    expect(h.provider.status('o1', 'cn_a')).toBe('connecting');
    fail = false;
    await wait(30);
    expect(h.provider.status('o1', 'cn_a')).toBe('ready');
    expect(h.streams).toHaveLength(1);
  });

  it('a network error that keeps failing turns into an error with the reason', async () => {
    const h = harness({ restartBaseMs: 2, checkSubscription: async () => Promise.reject(grpcError(14, 'connect ECONNREFUSED')) });
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    await wait(60);
    expect(h.provider.status('o1', 'cn_a')).toBe('error');
    expect(h.provider.failure('o1', 'cn_a')).toMatch(/network error .* retrying/);
    await h.provider.stopAll();
  });

  it('a key without the Subscriber role: the other configured key is tried at once', async () => {
    const h = harness({
      checkSubscription: async (_name, c) => ({ canConsume: !c.client_email.startsWith('swarm-bot') }),
    });
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    expect(h.streams).toHaveLength(0);
    await h.provider.subscribe(binding('o2', 'cn_b', { serviceAccountJson: SA_B, subscription: SUB_A, space: SPACE_1 }), fakeSub('o2', 'cn_b').sub);
    await flush();
    await flush();
    expect(h.streams).toHaveLength(1);
    expect(h.streams[0].credentials.client_email).toMatch(/^other-bot/);
    expect(h.provider.status('o2', 'cn_b')).toBe('ready');
  });

  it('a gRPC token failure (status 2, invalid_grant) is a rejected key', async () => {
    const h = harness({ checkSubscription: vi.fn(async () => Promise.reject(grpcTokenError())) });
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    const pull = h.provider.bound.get('o1:cn_a').pull;
    expect(pull.authError).toBe(true);
    expect(pull.retryTimer).toBeNull();
    expect(pull.error).toMatch(/was rejected \(invalid_grant/);
  });

  it('a stream error (permission removed) → error, then a new pull later', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    const pull = h.provider.bound.get('o1:cn_a').pull;
    h.streams[0].emit('error', grpcError(7, 'User not authorized to perform this action.'));
    expect(h.provider.status('o1', 'cn_a')).toBe('error');
    expect(h.provider.failure('o1', 'cn_a')).toMatch(/may not pull/);
    expect(h.streams[0].close).toHaveBeenCalled();
    expect(pull.retryDelay).toBe(300_000);
    // The operator fixed it: the retry reopens.
    clearTimeout(pull.retryTimer);
    pull.retryTimer = null;
    await pull.ensureStarted();
    expect(h.streams).toHaveLength(2);
    expect(h.provider.status('o1', 'cn_a')).toBe('ready');
  });

  it('a stream closed by the SDK without an error is reopened', async () => {
    const h = harness({ restartBaseMs: 5 });
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    h.streams[0].emit('close');
    expect(h.provider.status('o1', 'cn_a')).toBe('connecting');
    await wait(30);
    expect(h.streams).toHaveLength(2);
    expect(h.provider.status('o1', 'cn_a')).toBe('ready');
  });

  it('the app is not a member of the space → error, re-checked when it is added back', async () => {
    const h = harness();
    const chat = () => h.chat();
    await h.provider.subscribe(binding('o1', 'cn_a', { ...CFG_1 }), fakeSub('o1', 'cn_a').sub);
    chat().getSpace.mockRejectedValueOnce(httpError(404, 'Requested entity was not found.'));
    const { rec, pull } = h.provider.bound.get('o1:cn_a');
    await pull.verify(rec);
    expect(h.provider.failure('o1', 'cn_a')).toMatch(/not a member of it/);
    await h.streams[0].deliver({ type: 'ADDED_TO_SPACE', space: { name: SPACE_1, spaceType: 'SPACE' } });
    await flush();
    expect(h.provider.status('o1', 'cn_a')).toBe('ready');
  });

  it('REMOVED_FROM_SPACE → error with the reason', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    await h.streams[0].deliver({ type: 'REMOVED_FROM_SPACE', space: { name: SPACE_1 } });
    expect(h.provider.status('o1', 'cn_a')).toBe('error');
    expect(h.provider.failure('o1', 'cn_a')).toMatch(/removed from space/);
  });

  it('the pull switches to another configured key when its own is rejected', async () => {
    const h = harness({
      checkSubscription: async (_name, c) => {
        if (c.client_email.startsWith('swarm-bot')) throw grpcTokenError();
        return { canConsume: true };
      },
    });
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    expect(h.streams).toHaveLength(0);
    // Another connection of the same subscription with a working key.
    await h.provider.subscribe(binding('o2', 'cn_b', { serviceAccountJson: SA_B, subscription: SUB_A, space: SPACE_1 }), fakeSub('o2', 'cn_b').sub);
    await flush();
    expect(h.streams).toHaveLength(1);
    expect(h.streams[0].credentials.client_email).toMatch(/^other-bot/);
  });
});

describe('validate (« Tester »)', () => {
  it('ok: account, space and subscription', async () => {
    const h = harness();
    const r = await h.provider.validate(CFG_1);
    expect(r).toEqual({ ok: true, identity: `account swarm-bot@proj-a.iam.gserviceaccount.com · space "Space AAAAspace1" (${SPACE_1}) · subscription ${SUB_A}` });
    expect(h.streams).toHaveLength(0);
  });

  it('a rejected key stops there', async () => {
    const h = harness();
    h.deps.createChat = () => ({ token: async () => Promise.reject(grantError()) });
    const r = await h.provider.validate(CFG_1);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/invalid_grant/);
  });

  it('both the space and the subscription problems are reported', async () => {
    const h = harness({ checkSubscription: async () => Promise.reject(grpcError(5, 'Resource not found')) });
    const chat = await h.provider.validate({ ...CFG_1, serviceAccountJson: SA_A }).then(() => h.chat());
    chat.getSpace.mockRejectedValueOnce(httpError(404, 'Requested entity was not found.'));
    const r = await h.provider.validate(CFG_1);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not a member of it/);
    expect(r.error).toMatch(/subscription .* not found/);
  });

  it('an invalid config', async () => {
    const h = harness();
    expect((await h.provider.validate({ serviceAccountJson: SA_A, subscription: 'x', space: SPACE_1 })).error).toMatch(/full name/);
  });
});
