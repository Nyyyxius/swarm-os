// Pure rendering: Markdown → mrkdwn, Slack markup → text, emojis, Block Kit.

import { describe, it, expect } from 'vitest';
import {
  markdownToMrkdwn,
  renderInboundText,
  slackReactionName,
  decisionEmojiForReaction,
  decisionOutcomeLine,
  notificationMessage,
  approvalCard,
  describeFiles,
  plainToMrkdwn,
} from '../lib/format.js';
import { describeSlackError, isTs } from '../lib/util.js';
import { compareTs } from '../lib/app.js';
import { slackError } from './fakes.js';

describe('markdownToMrkdwn', () => {
  it('bold, italic, strike, headings, links, bullets', () => {
    expect(markdownToMrkdwn('**gras** *ital* ~~barré~~')).toBe('*gras* _ital_ ~barré~');
    expect(markdownToMrkdwn('## Titre **x**')).toBe('*Titre x*');
    expect(markdownToMrkdwn('[doc](https://a.example/?a=1&b=2)')).toBe('<https://a.example/?a=1&b=2|doc>');
    expect(markdownToMrkdwn('- un\n  * deux\n- [x] fait')).toBe('• un\n  • deux\n☑ fait');
    expect(markdownToMrkdwn('[x](javascript:alert(1))')).not.toContain('<javascript');
  });

  it('escapes & < > and defuses every broadcast', () => {
    const out = markdownToMrkdwn('a & b <!channel> <!here|here> <!everyone> <!subteam^S1> @channel @everyone');
    expect(out).toBe('a &amp; b &lt;!channel&gt; &lt;!here|here&gt; &lt;!everyone&gt; &lt;!subteam^S1&gt; @​channel @​everyone');
    expect(out).not.toMatch(/<!/);
  });

  it('keeps user mentions and channel links', () => {
    expect(markdownToMrkdwn('merci <@U0123ABCD> dans <#C0123ABCD|ops>')).toBe('merci <@U0123ABCD> dans <#C0123ABCD|ops>');
  });

  it('code: fences lose their language, content escaped not formatted; inline code kept', () => {
    expect(markdownToMrkdwn('```ts\nconst a = **b** < c;\n```')).toBe('```\nconst a = **b** &lt; c;\n```');
    expect(markdownToMrkdwn('run `a **b**` now')).toBe('run `a **b**` now');
    expect(markdownToMrkdwn('```\nunclosed')).toBe('```\nunclosed\n```');
  });

  it('tables become a code block', () => {
    expect(markdownToMrkdwn('| a | b |\n|---|---|\n| 1 | 2 |')).toBe('```\n| a | b |\n| 1 | 2 |\n```');
  });
});

describe('renderInboundText', () => {
  it('mentions, links, channels, entities, shortcodes', () => {
    const out = renderInboundText('<@U1ABCDEF> <@U2ABCDEF|bob> <#C1ABCDEF|ops> <https://x.example|site> <https://y.example> <mailto:a@b.c|a@b.c> &amp; :+1: :unknown:', (id) => (id === 'U1ABCDEF' ? 'alice' : undefined));
    expect(out).toBe('@alice @bob #ops site (https://x.example) https://y.example a@b.c & 👍 :unknown:');
  });
});

describe('emojis', () => {
  it('Unicode → Slack names (VS16 tolerated), names pass through', () => {
    expect(slackReactionName('⏳')).toBe('hourglass_flowing_sand');
    expect(slackReactionName('♾️')).toBe('infinity');
    expect(slackReactionName(':eyes:')).toBe('eyes');
    expect(slackReactionName('🦄')).toBeNull();
  });
  it('decision reactions', () => {
    expect(decisionEmojiForReaction('white_check_mark')).toBe('✅');
    expect(decisionEmojiForReaction('infinity')).toBe('♾️');
    expect(decisionEmojiForReaction('x')).toBe('❌');
    expect(decisionEmojiForReaction('+1::skin-tone-2')).toBeNull();
  });
  it('outcome line', () => {
    expect(decisionOutcomeLine('Approuvé ✅.', 'Alice')).toBe('✅ Approuvé par Alice');
    expect(decisionOutcomeLine('Refusé ❌.', 'Alice')).toBe('❌ Refusé par Alice');
    expect(decisionOutcomeLine('Approuvé ✅ (ne plus demander).', 'A')).toBe('♾️ Approuvé (ne plus demander) par A');
    expect(decisionOutcomeLine('⚠️ Approbation déjà traitée (approved).', 'A')).toBeNull();
  });
});

describe('Block Kit', () => {
  it('approval card section stays under 3000 chars', () => {
    const card = approvalCard({
      approvalId: 'a',
      orchestratorName: 'o',
      sessionName: 's',
      summary: 'x'.repeat(5000),
      text: 'y'.repeat(5000),
      render: 'buttons',
      actions: [{ id: 'approve', label: 'Approuver', emoji: '✅' }],
    });
    expect(card.blocks[0].text.text.length).toBeLessThanOrEqual(2900);
    expect(card.head.length).toBeLessThanOrEqual(2900);
  });

  it('notification colours and fields', () => {
    const m = notificationMessage({
      kind: 'orchestrator.ended',
      orchestrator: { id: 'o', name: 'team', role: 'dev', status: 'stopped' },
      message: 'bye',
    });
    expect(m.attachments[0].color).toBe('#10b981');
    expect(m.text).toBe('■ Équipe terminée — team\nbye');
    const b = notificationMessage({
      kind: 'session.budget_exceeded',
      orchestrator: { id: 'o', name: 'team', role: 'dev', status: 'running' },
      message: 'stop',
      extra: { costUsd: 12, budgetUsd: 10, action: 'pause' },
    });
    expect(JSON.stringify(b)).toContain('&gt;= $12');
    expect(JSON.stringify(b)).toContain('PAUSE');
  });
});

describe('helpers', () => {
  it('files are listed without any token', () => {
    const { lines } = describeFiles([{ id: 'F1', name: 'a.png', mimetype: 'image/png', size: 3 * 1024 * 1024, url_private: 'https://files.slack.com/a.png' }]);
    expect(lines[0]).toBe('- a.png (image/png, 3.0 MB) — https://files.slack.com/a.png (Slack private link: needs the bot token, id F1)');
  });
  it('plainToMrkdwn', () => {
    expect(plainToMrkdwn('<!here> & @everyone')).toBe('&lt;!here&gt; &amp; @​everyone');
  });
  it('ts compare without float rounding, ts shape', () => {
    expect(compareTs('1700000000.000010', '1700000000.000009')).toBe(1);
    expect(compareTs('999999999.9', '1000000000.1')).toBeLessThan(0);
    expect(isTs('1700000000.000001')).toBe(true);
    expect(isTs('C0123')).toBe(false);
  });
  it('Slack errors → clear reasons, never the token', () => {
    expect(describeSlackError(slackError('not_allowed_token_type'), { which: 'app token' })).toMatch(/xapp-/);
    expect(describeSlackError(slackError('account_inactive'), { which: 'bot token' })).toMatch(/revoked or the app was uninstalled/);
    expect(describeSlackError(new Error('boom'))).toBe('Slack: boom');
  });
});
