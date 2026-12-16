// Rendering: Markdown → Chat text (mass mentions defused), chunking, card
// HTML (escaped), approval / settled / notification cards, attachments.

import { describe, it, expect } from 'vitest';
import {
  approvalCard,
  chunkChatText,
  decisionOutcomeLine,
  describeAttachments,
  markdownToCardHtml,
  markdownToChat,
  notificationMessage,
  plainToChat,
  settledCard,
} from '../lib/format.js';

const ZWSP = '\u200b';

describe('markdownToChat', () => {
  it('converts bold, italic, strike, headings, bullets and links', () => {
    expect(markdownToChat('**gras** et *ital* et ~~barré~~')).toBe('*gras* et _ital_ et ~barré~');
    expect(markdownToChat('# Titre')).toBe('*Titre*');
    expect(markdownToChat('- un\n- deux')).toBe('• un\n• deux');
    expect(markdownToChat('[doc](https://example.com/a?b=1)')).toBe('<https://example.com/a?b=1|doc>');
  });

  it('never lets <users/all> (or any Chat markup the agent writes) through', () => {
    const out = markdownToChat('salut <users/all> et <https://evil.test|clic> et <users/123456789>');
    expect(out).not.toContain('<users/all>');
    expect(out).toContain(`<${ZWSP}users/all>`);
    expect(markdownToChat('x <chat-user data-user="users/all"> y')).toBe(`x <${ZWSP}chat-user data-user="users/all"> y`);
    expect(out).toContain(`<${ZWSP}https://evil.test|clic>`);
    // A mention of ONE user is kept.
    expect(out).toContain('<users/123456789>');
  });

  it('a forged private-use slot marker cannot smuggle <users/all> or a raw link', () => {
    const forged = `hi <${String.fromCharCode(0xe001)}9${String.fromCharCode(0xe001)}users/all> and <${String.fromCharCode(0xe001)}0${String.fromCharCode(0xe001)}https://x.test|y>`;
    const out = markdownToChat(forged);
    expect(out).not.toContain('<users/all>');
    expect(out).not.toContain('<https://x.test|y>');
    expect(markdownToCardHtml(forged)).not.toContain('<a href');
  });

  it('fallback texts (notifications on phones) are defused too', () => {
    const card = approvalCard({ approvalId: 'a', orchestratorName: 't', sessionName: 's', summary: '<users/all>', text: 'x', render: 'none', actions: [] }, { connectorId: 'c' });
    expect(card.message.fallbackText).not.toContain('<users/all>');
  });

  it('defuses markup inside code too, but leaves ordinary < alone', () => {
    expect(markdownToChat('```js\nconst a = b < c; // <users/all>\n```')).toBe(`\`\`\`\nconst a = b < c; // <${ZWSP}users/all>\n\`\`\``);
    expect(markdownToChat('`List<String>`')).toBe('`List<String>`');
  });

  it('turns a table into a code block and closes an open fence', () => {
    expect(markdownToChat('| a | b |\n|---|---|\n| 1 | 2 |')).toBe('```\n| a | b |\n| 1 | 2 |\n```');
    expect(markdownToChat('```\ncode')).toBe('```\ncode\n```');
  });

  it('an unsafe link scheme becomes plain text', () => {
    expect(markdownToChat('[x](javascript:alert(1))')).not.toContain('<javascript');
  });

  it('plainToChat defuses markup in names', () => {
    expect(plainToChat('<users/all>')).toBe(`<${ZWSP}users/all>`);
  });
});

describe('chunkChatText', () => {
  it('keeps short texts whole', () => {
    expect(chunkChatText('abc', 10)).toEqual(['abc']);
  });

  it('splits on lines, under the limit, code fences closed and reopened', () => {
    const text = ['```', ...Array.from({ length: 40 }, (_, i) => `line ${i} ${'x'.repeat(20)}`), '```'].join('\n');
    const parts = chunkChatText(text, 200);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(200);
      expect((p.match(/```/g) ?? []).length % 2).toBe(0);
    }
  });

  it('never cuts a <…> link', () => {
    const link = '<https://example.com/very/long/path|label>';
    const parts = chunkChatText(`${'a '.repeat(40)}${link}`, 90);
    expect(parts.some((p) => p.includes(link))).toBe(true);
  });
});

describe('card html', () => {
  it('escapes everything and converts a small Markdown subset', () => {
    const html = markdownToCardHtml('**Bash** : `rm -rf <dir>` & [doc](https://x.test)\nligne 2');
    expect(html).toContain('<b>Bash</b>');
    expect(html).toContain('&lt;dir&gt;');
    expect(html).toContain('&amp;');
    expect(html).toContain('<a href="https://x.test">doc</a>');
    expect(html).toContain('<br>');
    expect(markdownToCardHtml('<users/all>')).toBe('&lt;users/all&gt;');
  });

  it('truncates the source, never a tag', () => {
    const html = markdownToCardHtml(`**${'x'.repeat(50)}**`, 20);
    expect(html).not.toMatch(/<b>[^<]*$/);
  });
});

const ACTIONS = [
  { id: 'approve', label: 'Approuver', emoji: '✅' },
  { id: 'approve_always', label: 'Approuver (ne plus demander)', emoji: '♾️' },
  { id: 'deny', label: 'Refuser', emoji: '❌' },
];

describe('approval cards', () => {
  const prompt = {
    approvalId: 'ap_1',
    orchestratorName: 'team',
    sessionName: 'lead',
    summary: 'Bash: `rm -rf build`',
    text: '🔐 **Approbation requise**\nBash',
    render: 'buttons',
    actions: ACTIONS,
  };

  it('three buttons carrying the approval id and the decision', () => {
    const { message } = approvalCard(prompt, { connectorId: 'cn_a' });
    const widgets = message.cardsV2[0].card.sections[0].widgets;
    const buttons = widgets.find((w) => w.buttonList).buttonList.buttons;
    expect(buttons).toHaveLength(3);
    expect(buttons.map((b) => b.onClick.action.parameters)).toEqual(
      ACTIONS.map((a) => [
        { key: 'approvalId', value: 'ap_1' },
        { key: 'decision', value: a.id },
      ]),
    );
    expect(buttons.every((b) => b.onClick.action.function === 'swarm_approval')).toBe(true);
    expect(message.cardsV2[0].card.header.subtitle).toBe('team :: lead');
    expect(message.fallbackText).toContain('Approbation requise');
  });

  it('render none: informational, no button', () => {
    const { message } = approvalCard({ ...prompt, render: 'none' }, { connectorId: 'cn_a' });
    const widgets = message.cardsV2[0].card.sections[0].widgets;
    expect(widgets.some((w) => w.buttonList)).toBe(false);
    expect(JSON.stringify(widgets)).toContain('Carte informative');
  });

  it('settled card: no button, outcome escaped', () => {
    const s = settledCard('<b>head</b>', '✅ Approuvé par <Alice>');
    const json = JSON.stringify(s);
    expect(json).not.toContain('buttonList');
    expect(json).toContain('&lt;Alice&gt;');
  });

  it('decision lines', () => {
    expect(decisionOutcomeLine('Approuvé ✅.', 'Alice')).toBe('✅ Approuvé par Alice');
    expect(decisionOutcomeLine('Approuvé ✅ (ne plus demander).', 'Alice')).toBe('♾️ Approuvé (ne plus demander) par Alice');
    expect(decisionOutcomeLine('Refusé ❌.', 'Bob')).toBe('❌ Refusé par Bob');
    expect(decisionOutcomeLine('⚠️ Approbation déjà traitée (approved).', 'Bob')).toBeNull();
  });
});

describe('notifications', () => {
  it('a card with the title, the message and the fields', () => {
    const m = notificationMessage({
      kind: 'orchestrator.ended',
      orchestrator: { id: 'o1', name: 'team <x>', role: 'dev', status: 'stopped' },
      message: 'fini',
      extra: { exitCode: 0 },
    });
    const card = m.cardsV2[0].card;
    expect(card.header.title).toBe('■ Équipe terminée');
    const json = JSON.stringify(card);
    expect(json).toContain('team &lt;x&gt; (dev)');
    expect(json).toContain('#15803d');
    expect(json).toContain('Code de sortie');
    expect(m.fallbackText).toContain('fini');
  });
});

describe('attachments', () => {
  it('Drive files get their Drive link, uploads their Chat link; nothing is downloaded', () => {
    const { attachments, lines } = describeAttachments([
      { contentName: 'plan.pdf', contentType: 'application/pdf', driveDataRef: { driveFileId: '1AbCdEfGhIjKlMnOp' } },
      { contentName: 'shot.png', contentType: 'image/png', downloadUri: 'https://chat.google.com/api/get_attachment_url?x=1' },
      { contentName: 'weird', downloadUri: 'javascript:alert(1)' },
    ]);
    expect(attachments[0]).toEqual({ name: 'plan.pdf', url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view', contentType: 'application/pdf' });
    expect(attachments[1].url).toMatch(/^https:\/\/chat\.google\.com/);
    expect(attachments[2].url).toBeUndefined();
    expect(lines[0]).toContain('Google Drive file');
  });
});
