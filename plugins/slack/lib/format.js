/**
 * Text rendering, both directions, plus the Block Kit payloads.
 *
 *  - OUTBOUND (agent → Slack): Markdown → Slack mrkdwn. `&`, `<`, `>` are
 *    escaped everywhere (Slack's control characters), which also defuses any
 *    `<!channel>`, `<!here>`, `<!everyone>` or `<!subteam^…>` an agent (or a
 *    message relayed from another platform) writes. Plain `@here`-style words
 *    get a zero-width space. Only user mentions `<@U…>` and channel links
 *    `<#C…>` survive verbatim.
 *  - INBOUND (Slack → lead inbox): Slack's `<@U…>` / `<#C…|name>` / `<url|label>`
 *    markup → readable text, entities unescaped, common `:shortcodes:` →
 *    Unicode (so « :white_check_mark: » in a thread reply decides an approval).
 *  - Block Kit: approval cards (buttons), settled cards, system notifications.
 */

/** Slack caps a `section` text at 3000 chars (beyond → `invalid_blocks`). */
export const SECTION_MAX = 2900;
/** `action_id` prefix of the approval buttons. */
export const ACTION_PREFIX = 'swarm_approval:';

const ZWSP = '​';

/** Escape Slack's three control characters. @param {string} s */
export function escapeText(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Break `@here` / `@channel` / `@everyone` written as plain words. @param {string} s */
function defuseWords(s) {
  return s.replace(/@(here|channel|everyone)\b/gi, `@${ZWSP}$1`);
}

/**
 * Plain text (names, host-built strings) → safe mrkdwn: escaped, no broadcast.
 * @param {unknown} s
 */
export function plainToMrkdwn(s) {
  return defuseWords(escapeText(String(s ?? '')));
}

/** Plain text only (before escaping). @param {string} s @param {number} max */
export function truncate(s, max) {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Where to cut mrkdwn at most `n` chars in: on a space when one is near, and
 * never inside an entity (`&amp;`) nor a `<…>` link / mention.
 * @param {string} s @param {number} n
 */
function safeCut(s, n) {
  if (s.length <= n) return s.length;
  let cut = n;
  const space = s.lastIndexOf(' ', n);
  if (space >= n * 0.6) cut = space;
  const head = s.slice(0, cut);
  const amp = head.lastIndexOf('&');
  if (amp >= 0 && amp > head.length - 6 && !head.slice(amp).includes(';')) cut = amp;
  const lt = s.slice(0, cut).lastIndexOf('<');
  if (lt >= 0 && lt > s.slice(0, cut).lastIndexOf('>') && lt > 0) cut = lt;
  return Math.max(1, cut);
}

/** Number of code-fence lines in mrkdwn. @param {string} s */
function fenceCount(s) {
  return (s.match(/^\s*```/gm) ?? []).length;
}

/**
 * Truncate mrkdwn to `max` chars without breaking an entity, a link, or a
 * code block (an open fence is closed).
 * @param {string} s @param {number} max
 */
export function truncateMrkdwn(s, max) {
  if (s.length <= max) return s;
  let t = s.slice(0, safeCut(s, max - 5)) + '…';
  if (fenceCount(t) % 2 === 1) t += '\n```';
  return t;
}

/**
 * Split mrkdwn into messages of at most `max` REAL characters (after
 * escaping), on line boundaries first; a code block cut in two is closed and
 * reopened; entities and `<…>` tokens are never split.
 * @param {string} text @param {number} [max]
 * @returns {string[]}
 */
export function chunkMrkdwn(text, max = 4000) {
  if (text.length <= max) return [text];
  const FENCE = '```';
  /** @type {string[]} */
  const out = [];
  let cur = '';
  let inFence = false;
  const flush = () => {
    if (cur && cur !== FENCE) out.push(inFence ? `${cur}\n${FENCE}` : cur);
    cur = inFence ? FENCE : '';
  };
  for (const original of text.split('\n')) {
    let line = original;
    const isFence = /^\s*```/.test(original);
    for (;;) {
      // Keep room for the closing fence a cut inside a code block needs.
      const reserve = inFence ? FENCE.length + 1 : 0;
      const room = max - reserve - (cur ? cur.length + 1 : 0);
      if (line.length <= room) {
        cur = cur ? `${cur}\n${line}` : line;
        break;
      }
      if (cur && cur !== FENCE && room < max / 4) {
        flush();
        continue;
      }
      const cut = safeCut(line, Math.max(1, room));
      cur = cur ? `${cur}\n${line.slice(0, cut)}` : line.slice(0, cut);
      line = line.slice(cut).replace(/^ /, '');
      flush();
      if (!line) break;
    }
    if (isFence) inFence = !inFence;
  }
  if (cur && cur !== FENCE) out.push(cur);
  return out.filter((c) => c.trim().length > 0);
}

// ---------------------------------------------------------------------------
// Outbound: Markdown → mrkdwn
// ---------------------------------------------------------------------------

/** User mentions and channel links an agent may legitimately write. */
const KEEP_TOKEN_RE = /<@[UW][A-Z0-9]+>|<#[CG][A-Z0-9]+(?:\|[^<>|]{0,80})?>/g;
/** `[label](url)` and `![alt](url)`, optional title. */
const MD_LINK_RE = /!?\[([^\]\n]{1,300})\]\((\S+?)(?:\s+"[^"\n]*")?\)/g;

/** @param {string} url */
function safeUrl(url) {
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return null;
  return url.replace(/[<>|]/g, (c) => encodeURIComponent(c));
}

/** Private-use code points (never in real text): bold marker, kept-slot marker. */
const BOLD = String.fromCharCode(0xe000);
const SLOT = String.fromCharCode(0xe001);
const SLOT_RE = new RegExp(`${SLOT}(\\d+)${SLOT}`, 'g');

/** Inline conversion of a fragment that contains no code span. @param {string} t */
function convertInline(t) {
  /** @type {string[]} */
  const slots = [];
  const slot = (/** @type {string} */ v) => {
    slots.push(v);
    return `${SLOT}${slots.length - 1}${SLOT}`;
  };
  let s = t.replace(MD_LINK_RE, (_m, label, url) => {
    const u = safeUrl(url);
    const l = escapeText(String(label).replace(/\*\*|__|`/g, ''));
    return slot(u ? `<${u}|${defuseWords(l)}>` : `${defuseWords(l)} (${escapeText(url)})`);
  });
  s = s.replace(KEEP_TOKEN_RE, (m) => slot(m));
  s = defuseWords(escapeText(s));
  // Private-use code points mark bold and the kept slots (never in real text).
  // **bold** / __bold__ → placeholder, then *italic* → _italic_, then bold back.
  s = s.replace(/\*\*(?=\S)([^\n]+?)(?<=\S)\*\*/g, `${BOLD}$1${BOLD}`);
  s = s.replace(/__(?=\S)([^\n]+?)(?<=\S)__/g, `${BOLD}$1${BOLD}`);
  s = s.replace(/(^|[^\w*\\])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g, '$1_$2_');
  s = s.replace(/~~(?=\S)([^\n]+?)(?<=\S)~~/g, '~$1~');
  s = s.split(BOLD).join('*');
  return s.replace(SLOT_RE, (_m, i) => slots[Number(i)] ?? '');
}

/** A line outside code fences: inline code spans are kept, the rest converted. @param {string} line */
function inline(line) {
  return line
    .split(/(`[^`\n]+`)/)
    .map((part) => (/^`[^`\n]+`$/.test(part) ? escapeText(part) : convertInline(part)))
    .join('');
}

/** @param {string} line */
function convertLine(line) {
  const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
  if (heading) return `*${inline((heading[1] ?? '').replace(/\*\*|__/g, ''))}*`;
  if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return '──────────';
  const quote = /^\s*>\s?(.*)$/.exec(line);
  if (quote) return `> ${inline(quote[1] ?? '')}`;
  const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
  if (task) return `${task[1]}${task[2] === ' ' ? '☐' : '☑'} ${inline(task[3] ?? '')}`;
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (bullet) return `${bullet[1]}• ${inline(bullet[2] ?? '')}`;
  return inline(line);
}

/**
 * Markdown (what agents write) → Slack mrkdwn. Code fences lose their
 * language tag (Slack would print it), tables become a code block, an
 * unclosed fence is closed.
 * @param {unknown} md
 */
export function markdownToMrkdwn(md) {
  const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n');
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  let table = [];
  let inFence = false;
  const flushTable = () => {
    if (table.length >= 2) {
      out.push('```');
      for (const row of table) {
        if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(row)) continue;
        out.push(escapeText(row.trim()));
      }
      out.push('```');
    } else {
      for (const row of table) out.push(convertLine(row));
    }
    table = [];
  };
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      flushTable();
      inFence = !inFence;
      out.push('```');
      continue;
    }
    if (inFence) {
      out.push(escapeText(line));
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      table.push(line);
      continue;
    }
    flushTable();
    out.push(convertLine(line));
  }
  flushTable();
  if (inFence) out.push('```');
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Inbound: Slack markup → readable text
// ---------------------------------------------------------------------------

/** A few common shortcodes → Unicode (decision words included). */
const SHORTCODES = /** @type {Record<string, string>} */ ({
  white_check_mark: '✅',
  heavy_check_mark: '✔️',
  ballot_box_with_check: '☑️',
  x: '❌',
  infinity: '♾️',
  '+1': '👍',
  thumbsup: '👍',
  '-1': '👎',
  thumbsdown: '👎',
  no_entry: '⛔',
  no_entry_sign: '🚫',
  ok: '🆗',
  eyes: '👀',
  tada: '🎉',
  pray: '🙏',
  hourglass_flowing_sand: '⏳',
  warning: '⚠️',
  rocket: '🚀',
  fire: '🔥',
});

/** User ids mentioned as `<@U…>` (to resolve their names first). @param {string} text */
export function mentionedUserIds(text) {
  const ids = new Set();
  for (const m of String(text ?? '').matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)) ids.add(m[1]);
  return [...ids];
}

/**
 * Slack message text → plain readable text.
 * @param {unknown} text
 * @param {(userId: string) => string | undefined} [nameOf]
 */
export function renderInboundText(text, nameOf = () => undefined) {
  let s = String(text ?? '');
  s = s.replace(/<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id, label) => `@${label || nameOf(id) || id}`);
  s = s.replace(/<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id, label) => `#${label || id}`);
  s = s.replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1');
  s = s.replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_m, label) => label || '@group');
  s = s.replace(/<!date\^[^|>]*\|([^>]*)>/g, '$1');
  s = s.replace(/<((?:https?:\/\/|mailto:)[^|>]+)(?:\|([^>]*))?>/g, (_m, url, label) => {
    const u = String(url).replace(/^mailto:/, '');
    return label && label !== url && label !== u ? `${label} (${u})` : u;
  });
  s = s.replace(/:([a-z0-9_+-]+):/g, (m, name) => SHORTCODES[name] ?? m);
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** @param {number} n */
function humanSize(n) {
  if (!Number.isFinite(n) || n < 0) return null;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The files of a message, as `ConnectorAttachment`s and as text lines for the
 * inbox. `url_private` needs the bot token to download: the link is given,
 * never the token.
 * @param {unknown} files
 */
export function describeFiles(files) {
  /** @type {Array<{ name?: string; url?: string; contentType?: string; size?: number }>} */
  const attachments = [];
  /** @type {string[]} */
  const lines = [];
  if (!Array.isArray(files)) return { attachments, lines };
  for (const f of files.slice(0, 20)) {
    if (!f || typeof f !== 'object') continue;
    const name = typeof f.name === 'string' && f.name ? f.name : typeof f.title === 'string' ? f.title : 'file';
    const type = typeof f.mimetype === 'string' ? f.mimetype : typeof f.filetype === 'string' ? f.filetype : '';
    const size = typeof f.size === 'number' ? f.size : undefined;
    const url = typeof f.url_private === 'string' ? f.url_private : typeof f.permalink === 'string' ? f.permalink : '';
    attachments.push({
      name,
      ...(url ? { url } : {}),
      ...(type ? { contentType: type } : {}),
      ...(size !== undefined ? { size } : {}),
    });
    const meta = [type, size !== undefined ? humanSize(size) : null].filter(Boolean).join(', ');
    const id = typeof f.id === 'string' ? `, id ${f.id}` : '';
    lines.push(
      `- ${name}${meta ? ` (${meta})` : ''}${url ? ` — ${url}` : ''} (Slack private link: needs the bot token${id})`,
    );
  }
  return { attachments, lines };
}

// ---------------------------------------------------------------------------
// Emojis
// ---------------------------------------------------------------------------

const UNICODE_TO_NAME = /** @type {Record<string, string>} */ ({
  '⏳': 'hourglass_flowing_sand',
  '⌛': 'hourglass',
  '👀': 'eyes',
  '🔄': 'arrows_counterclockwise',
  '🙏': 'pray',
  '🎉': 'tada',
  '✅': 'white_check_mark',
  '♾': 'infinity',
  '❌': 'x',
  '👍': '+1',
  '👎': '-1',
  '🚀': 'rocket',
});

/**
 * Unicode emoji (or an already-named `:name:`) → Slack reaction name, or null.
 * @param {unknown} emoji
 */
export function slackReactionName(emoji) {
  const e = String(emoji ?? '').replace(/️/g, '').trim();
  if (!e) return null;
  if (UNICODE_TO_NAME[e]) return UNICODE_TO_NAME[e];
  const named = /^:?([a-z0-9_+'-]{1,80}):?$/.exec(e);
  return named ? (named[1] ?? null) : null;
}

/** Reaction names that decide an approval card → the emoji the host expects. */
const DECISION_REACTIONS = /** @type {Record<string, string>} */ ({
  white_check_mark: '✅',
  infinity: '♾️',
  x: '❌',
});

/** @param {unknown} name e.g. `white_check_mark` or `+1::skin-tone-2` */
export function decisionEmojiForReaction(name) {
  const base = String(name ?? '').split('::')[0] ?? '';
  return DECISION_REACTIONS[base] ?? null;
}

// ---------------------------------------------------------------------------
// Approval cards
// ---------------------------------------------------------------------------

/**
 * @param {import('@swarm-os/plugin-sdk').ApprovalPrompt} p
 * @returns {{ text: string; blocks: object[]; head: string }}
 */
export function approvalCard(p) {
  const head = truncateMrkdwn(
    `🔐 *Approbation requise* — ${plainToMrkdwn(p.orchestratorName)} :: ${plainToMrkdwn(p.sessionName)}\n` +
      markdownToMrkdwn(p.summary),
    SECTION_MAX,
  );
  const body = truncateMrkdwn(markdownToMrkdwn(p.text), SECTION_MAX);
  /** @type {object[]} */
  const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: body } }];
  const decides = p.render !== 'none' && Array.isArray(p.actions) && p.actions.length > 0;
  if (decides && p.render === 'buttons') {
    blocks.push({
      type: 'actions',
      block_id: 'swarm_approval',
      elements: p.actions.map((a) => ({
        type: 'button',
        action_id: `${ACTION_PREFIX}${a.id}`,
        value: p.approvalId,
        text: { type: 'plain_text', text: truncate(`${a.emoji} ${a.label}`, 75), emoji: true },
        ...(a.id === 'approve' ? { style: 'primary' } : a.id === 'deny' ? { style: 'danger' } : {}),
      })),
    });
  }
  blocks.push({
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: decides
          ? 'Aussi possible : réagis ✅ ♾️ ❌ sur cette carte, ou réponds dans son fil (oui / non / ne plus demander).'
          : 'ℹ️ Carte informative : ce canal ne décide pas, décide depuis le web.',
      },
    ],
  });
  const text = truncate(
    `🔐 Approbation requise — ${p.orchestratorName} :: ${p.sessionName}: ${p.summary}`,
    300,
  );
  return { text: plainToMrkdwn(text), blocks, head };
}

/**
 * A card once decided: the request, then the outcome — no more controls.
 * @param {string | undefined} head mrkdwn head saved when the card was posted
 * @param {string} outcome plain text
 */
export function settledCard(head, outcome) {
  const o = plainToMrkdwn(outcome);
  return {
    text: o,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: head || '🔐 *Approbation*' } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: truncateMrkdwn(o, SECTION_MAX) }] },
    ],
  };
}

/**
 * « Approuvé/Refusé par X » from the host resolver's confirmation, or null
 * when the decision did not change anything (« ⚠️ déjà traitée »).
 * @param {string | undefined} confirmation
 * @param {string | undefined} by
 */
export function decisionOutcomeLine(confirmation, by) {
  const c = String(confirmation ?? '').trim();
  if (!c || c.startsWith('⚠')) return null;
  const who = by ? ` par ${by}` : '';
  if (/^Refus/.test(c)) return `❌ Refusé${who}`;
  if (/^Approuv/.test(c)) return /ne plus demander/.test(c) ? `♾️ Approuvé (ne plus demander)${who}` : `✅ Approuvé${who}`;
  return `${c.replace(/\.$/, '')}${by ? ` (${by})` : ''}`;
}

// ---------------------------------------------------------------------------
// System notifications
// ---------------------------------------------------------------------------

const TITLES = /** @type {Record<string, string>} */ ({
  'session.waiting': '⏸ Session en attente',
  'session.approval_requested': '🔐 Approbation requise',
  'orchestrator.ended': '■ Équipe terminée',
  'session.exit_anomaly': '⚠️ Sortie anormale',
  'session.budget_exceeded': '💸 Budget dépassé',
});

const COLORS = /** @type {Record<string, string>} */ ({
  'session.waiting': '#eab308',
  'session.approval_requested': '#f59e0b',
  'orchestrator.ended': '#f87171',
  'session.exit_anomaly': '#dc2626',
  'session.budget_exceeded': '#dc2626',
});

/**
 * A system notification as a coloured attachment (the only way to get the
 * side bar of a Discord embed) holding Block Kit sections.
 * @param {import('@swarm-os/plugin-sdk').NotificationInput} n
 */
export function notificationMessage(n) {
  const kind = String(n.kind);
  const title = TITLES[kind] ?? kind;
  const orch = n.orchestrator ?? { name: '?', role: '', status: '' };
  const s = n.session;
  const where = `${orch.name}${s ? ` :: ${s.name}` : ''}`;
  /** @type {Array<[string, unknown]>} */
  const rows = [
    ['Équipe', orch.role ? `${orch.name} (${orch.role})` : orch.name],
    ['Session', s ? `${s.name} (${s.role}, ${s.type})` : null],
    ['Statut', s?.status ?? orch.status],
    ['Code de sortie', n.extra?.exitCode ?? s?.exitCode],
    ["Raison d'arrêt", n.extra?.stopReason ?? s?.stopReason],
    ['Catégorie', kind === 'session.approval_requested' ? n.extra?.category : null],
    ['Dépensé', kind === 'session.budget_exceeded' && n.extra?.costUsd != null ? `>= $${n.extra.costUsd}` : null],
    ['Budget', kind === 'session.budget_exceeded' && n.extra?.budgetUsd != null ? `$${n.extra.budgetUsd}` : null],
    [
      'Issue',
      kind === 'session.budget_exceeded' && n.extra?.action != null
        ? n.extra.action === 'pause'
          ? "PAUSE — toutes les sessions de l'équipe sont suspendues ; reprise manuelle."
          : "NOTIFY — l'équipe continue."
        : null,
    ],
  ];
  const fields = rows
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .slice(0, 10)
    .map(([k, v]) => ({ type: 'mrkdwn', text: truncate(`*${k}*\n${plainToMrkdwn(String(v))}`, 1900) }));
  /** @type {object[]} */
  const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: `*${title}* — ${plainToMrkdwn(where)}` } }];
  if (n.message) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: truncateMrkdwn(plainToMrkdwn(n.message), SECTION_MAX) } });
  }
  if (fields.length > 0) blocks.push({ type: 'section', fields });
  if (kind === 'session.approval_requested') {
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: 'Approuve ou refuse depuis le web (page ou toast), ou ouvre la console.' }],
    });
  }
  let color = COLORS[kind] ?? '#64748b';
  if (kind === 'orchestrator.ended' && orch.status === 'stopped') color = '#10b981';
  const text = truncate(`${title} — ${where}${n.message ? `\n${n.message}` : ''}`, 3000);
  return { text: plainToMrkdwn(text), attachments: [{ color, blocks }] };
}
