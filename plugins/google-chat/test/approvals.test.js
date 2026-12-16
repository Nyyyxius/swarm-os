// Approval cards on Google Chat.
//
//  - postApproval: a Cards v2 card in its OWN thread (thread key), three
//    buttons whose parameters carry the approval id and the decision;
//  - render `none`: informational card, no button;
//  - CARD_CLICKED → host resolver (allow-list included), then the card is
//    patched to « Approuvé/Refusé par X »;
//  - refused clicker / late click / unknown card → a PRIVATE message;
//  - a reply in the card's thread decides too and never reaches the lead;
//  - settleApproval (decided elsewhere) patches the card.

import { describe, it, expect, vi } from 'vitest';
import { harness, fakeSub, binding, CFG_1, ALICE, BOB, SPACE_1, clickEvent, messageEvent } from './fakes.js';

const ACTIONS = [
  { id: 'approve', label: 'Approuver', emoji: '✅' },
  { id: 'approve_always', label: 'Approuver (ne plus demander)', emoji: '♾️' },
  { id: 'deny', label: 'Refuser', emoji: '❌' },
];

function prompt(extra = {}) {
  return {
    approvalId: 'ap_1',
    orchestratorName: 'team',
    sessionName: 'lead',
    summary: 'Bash: `rm -rf build`',
    text: '🔐 **Approbation requise** — team :: lead\nBash: `rm -rf build`\n\nDécide avec les boutons ci-dessous.',
    render: 'buttons',
    actions: ACTIONS,
    ...extra,
  };
}

const CARD = { name: '' };

/** Host resolver stub: allow-list ALICE, first decision wins. */
function hostResolver() {
  let decided = false;
  return vi.fn((input) => {
    const card = input.approvalId === 'ap_1' || input.messageId === CARD.name;
    if (!card) return { consumed: false };
    if (input.via === 'reply' && !/^(oui|non|ok)/i.test(input.text ?? '')) return { consumed: false };
    if (input.authorId !== ALICE.id) return { consumed: true, refused: true };
    if (decided) return { consumed: true, confirmation: '⚠️ Approbation déjà traitée (approved).' };
    decided = true;
    const deny = input.actionId === 'deny' || /non/.test(input.text ?? '');
    const always = input.actionId === 'approve_always';
    return { consumed: true, confirmation: deny ? 'Refusé ❌.' : always ? 'Approuvé ✅ (ne plus demander).' : 'Approuvé ✅.' };
  });
}

async function setup(p = prompt()) {
  const h = harness();
  const s = fakeSub('o1', 'cn_a', { decide: hostResolver() });
  await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), s.sub);
  const chat = h.chat();
  const posted = await h.provider.postApproval('o1', 'cn_a', p);
  CARD.name = posted?.messageId ?? '';
  chat.createMessage.mockClear();
  return { h, s, chat, stream: h.streams[0], card: CARD.name };
}

describe('approval card', () => {
  it('posted in its own thread, idempotent, with three buttons', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    const r = await h.provider.postApproval('o1', 'cn_a', prompt());
    const [space, body, o] = h.chat().createMessage.mock.calls[0];
    expect(space).toBe(SPACE_1);
    expect(o).toMatchObject({ requestId: 'approval-ap_1-cn_a', threadKey: 'approval-ap_1-cn_a', replyOption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' });
    const buttons = body.cardsV2[0].card.sections[0].widgets.find((w) => w.buttonList).buttonList.buttons;
    expect(buttons.map((b) => b.onClick.action.parameters[1].value)).toEqual(['approve', 'approve_always', 'deny']);
    expect(r.messageId).toMatch(/^spaces\/AAAAspace1\/messages\//);
  });

  it('render none: no button', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    await h.provider.postApproval('o1', 'cn_a', prompt({ render: 'none' }));
    expect(JSON.stringify(h.chat().createMessage.mock.calls[0][1])).not.toContain('buttonList');
  });

  it('null when the connection cannot post', async () => {
    const h = harness();
    expect(await h.provider.postApproval('o1', 'cn_a', prompt())).toBeNull();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), fakeSub('o1', 'cn_a').sub);
    h.chat().createMessage.mockRejectedValueOnce(new Error('network'));
    expect(await h.provider.postApproval('o1', 'cn_a', prompt())).toBeNull();
  });
});

describe('button clicks', () => {
  it('a click decides through the host resolver; the card shows who decided', async () => {
    const { s, chat, stream, card } = await setup();
    const m = await stream.deliver(clickEvent(card, 'approve'));
    expect(m.ack).toHaveBeenCalled();
    expect(s.sub.tryResolveApproval).toHaveBeenCalledWith({
      via: 'button',
      approvalId: 'ap_1',
      messageId: card,
      actionId: 'approve',
      authorId: ALICE.id,
      authorName: 'Alice',
    });
    const [name, body, mask] = chat.patchMessage.mock.calls[0];
    expect(name).toBe(card);
    expect(mask).toBe('cardsV2');
    expect(JSON.stringify(body)).toContain('✅ Approuvé par Alice');
    expect(JSON.stringify(body)).not.toContain('buttonList');
    expect(s.pushes).toHaveLength(0);
  });

  it('deny and approve_always', async () => {
    const a = await setup();
    await a.stream.deliver(clickEvent(a.card, 'deny'));
    expect(JSON.stringify(a.chat.patchMessage.mock.calls[0][1])).toContain('❌ Refusé par Alice');
    const b = await setup();
    await b.stream.deliver(clickEvent(b.card, 'approve_always'));
    expect(JSON.stringify(b.chat.patchMessage.mock.calls[0][1])).toContain('♾️ Approuvé (ne plus demander) par Alice');
  });

  it('a clicker outside the allow-list gets a private refusal; the card is untouched', async () => {
    const { chat, stream, card } = await setup();
    await stream.deliver(clickEvent(card, 'approve', { user: BOB }));
    expect(chat.patchMessage).not.toHaveBeenCalled();
    const [, body] = chat.createMessage.mock.calls[0];
    expect(body.privateMessageViewer).toEqual({ name: `users/${BOB.id}` });
    expect(body.text).toMatch(/Décision refusée/);
  });

  it('a second click → « déjà traitée », privately', async () => {
    const { chat, stream, card } = await setup();
    await stream.deliver(clickEvent(card, 'approve'));
    await stream.deliver(clickEvent(card, 'deny'));
    expect(chat.patchMessage).toHaveBeenCalledTimes(1);
    expect(chat.createMessage.mock.calls.at(-1)[1].text).toMatch(/déjà traitée/);
  });

  it('a card no connection knows → « plus en attente », privately', async () => {
    const { s, chat, stream } = await setup();
    s.sub.tryResolveApproval.mockReturnValue({ consumed: false });
    await stream.deliver(clickEvent(`${SPACE_1}/messages/old`, 'approve', { approvalId: 'ap_old' }));
    expect(chat.createMessage.mock.calls[0][1].text).toMatch(/plus en attente/);
  });

  it('foreign functions, bad decisions and bot clickers are ignored', async () => {
    const { s, stream, card } = await setup();
    await stream.deliver(clickEvent(card, 'approve', { fn: 'other_fn' }));
    await stream.deliver(clickEvent(card, 'sudo'));
    await stream.deliver(clickEvent(card, 'approve', { bot: true }));
    expect(s.sub.tryResolveApproval).not.toHaveBeenCalled();
  });
});

describe('reply in the card thread', () => {
  it('« oui » in the thread decides; confirmed in the thread; never reaches the lead', async () => {
    const { h, s, chat, stream, card } = await setup();
    const threadName = h.provider.bound.get('o1:cn_a').rec.cards.get(card).threadName;
    await stream.deliver(messageEvent({ text: '@swarm oui', argumentText: 'oui', thread: threadName, threadReply: true }));
    expect(s.sub.tryResolveApproval).toHaveBeenCalledWith(expect.objectContaining({ via: 'reply', messageId: card, text: 'oui', authorId: ALICE.id }));
    expect(JSON.stringify(chat.patchMessage.mock.calls[0][1])).toContain('✅ Approuvé par Alice');
    const confirm = chat.createMessage.mock.calls.at(-1)[1];
    expect(confirm).toMatchObject({ text: 'Approuvé ✅.', thread: { name: threadName } });
    expect(s.pushes).toHaveLength(0);
  });

  it('still decides after the connection was re-subscribed (hot re-wire)', async () => {
    const { h, s, chat, card } = await setup();
    const threadName = h.provider.bound.get('o1:cn_a').rec.cards.get(card).threadName;
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_1), s.sub);
    await h.streams.at(-1).deliver(messageEvent({ text: 'oui', thread: threadName, threadReply: true }));
    expect(s.sub.tryResolveApproval).toHaveBeenCalledWith(expect.objectContaining({ via: 'reply', messageId: card }));
    expect(chat.patchMessage).toHaveBeenCalledTimes(1);
    expect(s.pushes).toHaveLength(0);
  });

  it('a reply that is not a decision goes to the lead', async () => {
    const { h, s, stream, card } = await setup();
    const threadName = h.provider.bound.get('o1:cn_a').rec.cards.get(card).threadName;
    await stream.deliver(messageEvent({ text: 'pourquoi ?', thread: threadName, threadReply: true }));
    expect(s.pushes.map((p) => p.content)).toEqual(['pourquoi ?']);
  });
});

describe('settleApproval', () => {
  it('patches the card with the outcome decided elsewhere', async () => {
    const { h, chat, card } = await setup();
    await h.provider.settleApproval('o1', 'cn_a', card, { approvalId: 'ap_1', status: 'approved', by: 'web', text: '✔️ Approbation approuvée depuis le web' });
    expect(chat.patchMessage).toHaveBeenCalledWith(card, expect.anything(), 'cardsV2');
    expect(JSON.stringify(chat.patchMessage.mock.calls[0][1])).toContain('depuis le web');
    // A forged id of another space is ignored.
    await h.provider.settleApproval('o1', 'cn_a', 'spaces/AAAAother/messages/x', { approvalId: 'x', status: 'approved', by: null, text: 'x' });
    expect(chat.patchMessage).toHaveBeenCalledTimes(1);
  });
});
