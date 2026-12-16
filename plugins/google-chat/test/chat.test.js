// The REST client: resource names validated before they become a URL path,
// requestId / reply option / thread key passed, retries only for transient
// errors and only within the time budget.

import { describe, it, expect, vi } from 'vitest';
import { ChatClient } from '../lib/chat.js';
import { httpError } from './fakes.js';

const fast = { retryDelaysMs: [1, 1] };

describe('ChatClient', () => {
  it('builds the create request: params, thread key, body', async () => {
    const request = vi.fn(async () => ({ data: { name: 'spaces/AAAA1/messages/m1' } }));
    const c = new ChatClient(request, fast);
    await c.createMessage('spaces/AAAA1', { text: 'hi' }, { requestId: 'm-1', replyOption: 'REPLY_MESSAGE_OR_FAIL', threadKey: 'k1' });
    expect(request).toHaveBeenCalledWith({
      url: 'https://chat.googleapis.com/v1/spaces/AAAA1/messages',
      method: 'POST',
      params: { requestId: 'm-1', messageReplyOption: 'REPLY_MESSAGE_OR_FAIL' },
      data: { text: 'hi', markupSyntax: 'MARKUP_SYNTAX_CHAT', thread: { threadKey: 'k1' } },
    });
  });

  it('always states the Chat syntax for text (new apps default to Markdown), never for a card alone', async () => {
    const request = vi.fn(async () => ({ data: {} }));
    const c = new ChatClient(request, fast);
    await c.createMessage('spaces/AAAA1', { cardsV2: [], fallbackText: 'x' });
    await c.patchMessage('spaces/AAAA1/messages/m1', { text: 'edited' }, 'text');
    await c.patchMessage('spaces/AAAA1/messages/m1', { cardsV2: [] }, 'cardsV2');
    expect(request.mock.calls.map(([r]) => r.data.markupSyntax)).toEqual([undefined, 'MARKUP_SYNTAX_CHAT', undefined]);
    expect(request.mock.calls[1][0].params).toEqual({ updateMask: 'text' });
  });

  it('refuses names that could escape the space path', () => {
    const c = new ChatClient(vi.fn(), fast);
    expect(() => c.getSpace('spaces/../projects')).toThrow(/invalid space/);
    expect(() => c.getMessage('spaces/AAAA1/messages/../../x')).toThrow(/invalid message/);
    expect(() => c.patchMessage('spaces/AAAA1', {}, 'text')).toThrow(/invalid message/);
  });

  it('retries 429 / 5xx with the same request, not a 400', async () => {
    const request = vi.fn().mockRejectedValueOnce(httpError(503, 'unavailable')).mockResolvedValueOnce({ data: { ok: 1 } });
    expect(await new ChatClient(request, fast).getSpace('spaces/AAAA1')).toEqual({ ok: 1 });
    expect(request).toHaveBeenCalledTimes(2);
    const bad = vi.fn().mockRejectedValue(httpError(400, 'bad'));
    await expect(new ChatClient(bad, fast).getSpace('spaces/AAAA1')).rejects.toMatchObject({ status: 400 });
    expect(bad).toHaveBeenCalledTimes(1);
  });

  it('never starts a retry that could end after the budget', async () => {
    let t = 0;
    const request = vi.fn(async () => {
      t += 14_000; // a slow attempt that ends in a 503
      throw httpError(503, 'slow');
    });
    const c = new ChatClient(request, { ...fast, now: () => t, budgetMs: 25_000, attemptTimeoutMs: 15_000 });
    await expect(c.getSpace('spaces/AAAA1')).rejects.toMatchObject({ status: 503 });
    expect(request).toHaveBeenCalledTimes(1);
  });
});
