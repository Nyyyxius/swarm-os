// Approval cards on Slack.
//
//  - postApproval renders Block Kit: the host text as mrkdwn, three buttons
//    (approve primary, approve_always, deny danger) whose `value` is the
//    approval id, and the reaction / reply fallback in a context line;
//  - render `none` (connection with inbound:false) → informational card, no
//    button;
//  - a click arrives as an `interactive` envelope: acked FIRST, then the host
//    resolver decides (allow-list included); the card's buttons are replaced
//    by « Approuvé/Refusé par X » (chat.update);
//  - refused clicker → ephemeral message, card untouched;
//  - ✅ ♾️ ❌ reactions and a reply in the card's thread go through the same
//    resolver, and a consumed reply never reaches the lead;
//  - settleApproval (decided elsewhere) replaces the buttons by the outcome.

import { describe, it, expect, vi } from 'vitest';
import { harness, fakeSub, binding, CFG_A, BOT_USER, flush } from './fakes.js';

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
    text: '🔐 **Approbation requise** — team :: lead\nBash: `rm -rf build`\n\nDécide avec les boutons ci-dessous. Ou décide depuis le web.',
    render: 'buttons',
    actions: ACTIONS,
    ...extra,
  };
}

/** Host resolver stub: allow-list UALICE001, first decision wins. */
function hostResolver() {
  let decided = false;
  return vi.fn((input) => {
    const card = input.approvalId === 'ap_1' || input.messageId === CARD.ts;
    if (!card) return { consumed: false };
    if (input.authorId !== 'UALICE001') return { consumed: true, refused: true };
    if (decided) return { consumed: true, confirmation: '⚠️ Approbation déjà traitée (approved).' };
    decided = true;
    const deny = input.actionId === 'deny' || input.emoji === '❌' || /non/.test(input.text ?? '');
    const always = input.actionId === 'approve_always' || input.emoji === '♾️';
    return { consumed: true, confirmation: deny ? 'Refusé ❌.' : always ? 'Approuvé ✅ (ne plus demander).' : 'Approuvé ✅.' };
  });
}

const CARD = { ts: '' };

async function setup(subOpts = {}) {
  const h = harness();
  const s = fakeSub('o1', 'cn_a', { decide: hostResolver(), ...subOpts });
  await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), s.sub);
  const web = h.web('xoxb-bot-A');
  const posted = await h.provider.postApproval('o1', 'cn_a', prompt());
  CARD.ts = posted.messageId;
  return { h, s, web, socket: h.sockets[0], cardTs: posted.messageId };
}

function click(cardTs, actionId, user = 'UALICE001') {
  return {
    type: 'block_actions',
    user: { id: user, username: user.toLowerCase() },
    channel: { id: 'C0000AAAA' },
    container: { type: 'message', message_ts: cardTs, channel_id: 'C0000AAAA' },
    message: { ts: cardTs },
    actions: [{ action_id: `swarm_approval:${actionId}`, value: 'ap_1', action_ts: `${Date.now()}.${actionId}` }],
  };
}

describe('approval card rendering', () => {
  it('posts Block Kit with three buttons carrying the approval id', async () => {
    const { web, cardTs } = await setup();
    const call = web.chat.postMessage.mock.calls.at(-1)[0];
    expect(call.channel).toBe('C0000AAAA');
    expect(call.text).toMatch(/Approbation requise/);
    const [section, actions, context] = call.blocks;
    expect(section.text.text).toContain('*Approbation requise*');
    expect(section.text.text).not.toContain('**');
    expect(actions.type).toBe('actions');
    expect(actions.elements.map((e) => [e.action_id, e.value, e.style])).toEqual([
      ['swarm_approval:approve', 'ap_1', 'primary'],
      ['swarm_approval:approve_always', 'ap_1', undefined],
      ['swarm_approval:deny', 'ap_1', 'danger'],
    ]);
    expect(context.elements[0].text).toMatch(/réagis ✅ ♾️ ❌/);
    expect(cardTs).toMatch(/^\d+\.\d+$/);
  });

  it('render none (inbound:false) → informational card, no buttons', async () => {
    const h = harness();
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), fakeSub('o1', 'cn_a').sub);
    await h.provider.postApproval('o1', 'cn_a', prompt({ render: 'none', actions: [], text: '🔐 **Approbation requise**\nℹ️ décide depuis le web' }));
    const blocks = h.web('xoxb-bot-A').chat.postMessage.mock.calls.at(-1)[0].blocks;
    expect(blocks.some((b) => b.type === 'actions')).toBe(false);
    expect(blocks.at(-1).elements[0].text).toMatch(/Carte informative/);
  });

  it('no card when the connection is not usable', async () => {
    const h = harness();
    expect(await h.provider.postApproval('o1', 'cn_x', prompt())).toBeNull();
  });
});

describe('approval decisions', () => {
  it('a button click is acked, resolved by the host and the card shows « Approuvé par X » without buttons', async () => {
    const { s, web, socket, cardTs } = await setup();
    const ack = await socket.interact(click(cardTs, 'approve'));
    expect(ack).toHaveBeenCalledTimes(1);
    expect(s.sub.tryResolveApproval).toHaveBeenCalledWith({
      via: 'button',
      approvalId: 'ap_1',
      messageId: cardTs,
      actionId: 'approve',
      authorId: 'UALICE001',
      authorName: 'name-UALICE001',
    });
    const upd = web.chat.update.mock.calls.at(-1)[0];
    expect(upd).toMatchObject({ channel: 'C0000AAAA', ts: cardTs, text: '✅ Approuvé par name-UALICE001' });
    expect(upd.blocks.some((b) => b.type === 'actions')).toBe(false);
    expect(upd.blocks[0].text.text).toContain('rm -rf build');
  });

  it('deny and approve_always render their own outcome', async () => {
    const a = await setup();
    await a.socket.interact(click(a.cardTs, 'deny'));
    expect(a.web.chat.update.mock.calls.at(-1)[0].text).toBe('❌ Refusé par name-UALICE001');
    const b = await setup();
    await b.socket.interact(click(b.cardTs, 'approve_always'));
    expect(b.web.chat.update.mock.calls.at(-1)[0].text).toBe('♾️ Approuvé (ne plus demander) par name-UALICE001');
  });

  it('a clicker outside the allow-list is refused: ephemeral notice, card untouched', async () => {
    const { web, socket, cardTs } = await setup();
    await socket.interact(click(cardTs, 'approve', 'UMALLORY1'));
    expect(web.chat.update).not.toHaveBeenCalled();
    expect(web.chat.postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'C0000AAAA', user: 'UMALLORY1', text: expect.stringMatching(/refusée/) }),
    );
  });

  it('a second click after the decision → ephemeral « déjà traitée », card not rewritten', async () => {
    const { web, socket, cardTs } = await setup();
    await socket.interact(click(cardTs, 'approve'));
    web.chat.update.mockClear();
    await socket.interact(click(cardTs, 'deny'));
    expect(web.chat.update).not.toHaveBeenCalled();
    expect(web.chat.postEphemeral).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringMatching(/déjà traitée/) }));
  });

  it('a click on a card no connection recognises → ephemeral, nothing resolved', async () => {
    const h = harness();
    const s = fakeSub('o1', 'cn_a');
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), s.sub);
    await h.sockets[0].interact(click('1700000000.000001', 'approve'));
    expect(h.web('xoxb-bot-A').chat.postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringMatching(/plus en attente/) }),
    );
  });

  it('foreign interactive payloads (other action ids, view submissions) are ignored but acked', async () => {
    const { s, socket, cardTs } = await setup();
    const ack = await socket.interact({ ...click(cardTs, 'approve'), actions: [{ action_id: 'other', value: 'x' }] });
    await socket.interact({ type: 'view_submission' });
    expect(ack).toHaveBeenCalled();
    expect(s.sub.tryResolveApproval).not.toHaveBeenCalled();
  });

  it('reaction fallback: ✅ on the card decides; our own reaction and other emojis are ignored', async () => {
    const { s, web, socket, cardTs } = await setup();
    const reaction = (user, name) => ({ type: 'reaction_added', user, reaction: name, item: { type: 'message', channel: 'C0000AAAA', ts: cardTs } });
    await socket.deliver('reaction_added', reaction(BOT_USER, 'white_check_mark'));
    await socket.deliver('reaction_added', reaction('UALICE001', 'tada'));
    expect(s.sub.tryResolveApproval).not.toHaveBeenCalled();
    await socket.deliver('reaction_added', reaction('UALICE001', 'x'));
    expect(s.sub.tryResolveApproval).toHaveBeenCalledWith(
      expect.objectContaining({ via: 'reaction', messageId: cardTs, emoji: '❌', authorId: 'UALICE001' }),
    );
    expect(web.chat.update.mock.calls.at(-1)[0].text).toBe('❌ Refusé par name-UALICE001');
  });

  it('reply fallback: « oui » in the card thread decides, is confirmed in the thread and never reaches the lead', async () => {
    const { s, web, socket, cardTs } = await setup();
    await socket.deliver('message', {
      type: 'message',
      channel: 'C0000AAAA',
      user: 'UALICE001',
      text: 'oui :white_check_mark:',
      ts: '1800000999.000001',
      thread_ts: cardTs,
    });
    await flush();
    expect(s.sub.tryResolveApproval).toHaveBeenCalledWith(expect.objectContaining({ via: 'reply', messageId: cardTs, text: 'oui ✅' }));
    expect(s.pushes).toHaveLength(0);
    expect(web.chat.update.mock.calls.at(-1)[0].text).toBe('✅ Approuvé par name-UALICE001');
    expect(web.chat.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ thread_ts: cardTs, text: 'Approuvé ✅.' }));
  });

  it('a thread reply that is not a decision flows to the lead', async () => {
    const h = harness();
    const s = fakeSub('o1', 'cn_a');
    await h.provider.subscribe(binding('o1', 'cn_a', CFG_A), s.sub);
    await h.sockets[0].deliver('message', {
      type: 'message',
      channel: 'C0000AAAA',
      user: 'UALICE001',
      text: 'une question',
      ts: '1800000998.000001',
      thread_ts: '1800000000.000001',
    });
    expect(s.pushes).toHaveLength(1);
  });

  it('settleApproval (decided elsewhere) replaces the buttons by the host outcome', async () => {
    const { h, web, cardTs } = await setup();
    await h.provider.settleApproval('o1', 'cn_a', cardTs, {
      approvalId: 'ap_1',
      status: 'approved',
      by: 'web:admin',
      text: '✔️ Approbation approuvée ✅ (web · admin) — cette carte est réglée. <!channel>',
    });
    const upd = web.chat.update.mock.calls.at(-1)[0];
    expect(upd.ts).toBe(cardTs);
    expect(upd.blocks.some((b) => b.type === 'actions')).toBe(false);
    expect(upd.blocks.at(-1).elements[0].text).toContain('approuvée');
    expect(JSON.stringify(upd)).not.toContain('<!channel>');
  });
});
