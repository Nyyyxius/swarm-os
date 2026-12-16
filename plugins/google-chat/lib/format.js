/**
 * Text rendering, both directions, plus the Cards v2 payloads.
 *
 *  - OUTBOUND text (agent → Chat): Markdown → Google Chat's text syntax
 *    (`*bold*`, `_italic_`, `~strike~`, `` `code` ``, fences, `<url|label>`).
 *    Chat does not decode HTML entities in a text message, so markup is
 *    defused with a zero-width space instead: `<users/all>` (the « @all »
 *    mention) and every other `<…>` an agent (or a message relayed from
 *    another platform) writes can never ping anyone. Only a mention of ONE
 *    user `<users/123…>` and links the converter builds itself survive.
 *  - Cards v2 (approval cards, settled cards, notifications): their text
 *    widgets take a small HTML subset (`<b> <i> <s> <a href> <br> <font>`),
 *    so everything coming from outside is HTML-escaped there.
 *  - INBOUND (Chat → lead inbox): the event already carries plain text
 *    (`argumentText` = the text without the app's own @mention); attachments
 *    are described, never downloaded.
 */

/** Chat caps a text message at 4096 characters. */
export const CHAT_TEXT_MAX = 4000;
/** A card paragraph (kept well under the 32 KB message cap). */
export const PARAGRAPH_MAX = 3000;
/** `function` of the approval buttons (a Chat app's action method name). */
export const APPROVAL_FUNCTION = 'swarm_approval';

const ZWSP = '\u200b';

/** Plain text only. @param {string} s @param {number} max */
export function truncate(s, max) {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Escape for a card text widget (HTML subset). @param {unknown} s */
export function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Defuse Chat markup in plain text: `<users/all>`, `<users/…>`, `<url|x>`…
 * get a zero-width space after `<` (Chat parses the exact form only).
 * Ordinary `<` (`a < b`, `List<String>`) are left alone.
 * @param {string} s
 */
function defuse(s) {
  // `chat-` covers the Markdown-syntax tags (`<chat-user data-user="users/all">`):
  // messages are sent with the Chat syntax, where they are plain text, but an
  // agent's text must not depend on that.
  return s.replace(/<(?=(?:users\/|chat-[a-z]|[a-z][a-z0-9+.-]{0,30}:)[^<>\n]{0,500}>)/gi, `<${ZWSP}`);
}

/** A mention of ONE user (never `users/all`). */
const USER_MENTION_RE = /<users\/[0-9]{5,40}>/g;
/** `[label](url)` and `![alt](url)`, optional title. */
const MD_LINK_RE = /!?\[([^\]\n]{1,300})\]\((\S+?)(?:\s+"[^"\n]*")?\)/g;

/** @param {string} url */
function safeUrl(url) {
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return null;
  return url.replace(/[<>|\s]/g, (c) => encodeURIComponent(c));
}

/** Private-use code points (never in real text): bold marker, kept-slot marker. */
const BOLD = String.fromCharCode(0xe000);
const SLOT = String.fromCharCode(0xe001);
const SLOT_RE = new RegExp(`${SLOT}(\\d+)${SLOT}`, 'g');
/** Markers in the INPUT would let a text forge a slot (and smuggle `<users/all>` past defuse). */
const MARKERS_RE = new RegExp(`[${BOLD}${SLOT}]`, 'g');

/** Input text, with the private-use markers removed. @param {unknown} s */
function clean(s) {
  return String(s ?? '').replace(MARKERS_RE, '').replace(/\r\n?/g, '\n');
}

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
    const l = defuse(String(label).replace(/\*\*|__|`/g, '').replace(/[|>]/g, ' '));
    return slot(u ? `<${u}|${l}>` : `${l} (${defuse(url)})`);
  });
  s = s.replace(USER_MENTION_RE, (m) => slot(m));
  s = defuse(s);
  // **bold** / __bold__ → placeholder, then *italic* → _italic_, then bold back.
  s = s.replace(/\*\*(?=\S)([^\n]+?)(?<=\S)\*\*/g, `${BOLD}$1${BOLD}`);
  s = s.replace(/__(?=\S)([^\n]+?)(?<=\S)__/g, `${BOLD}$1${BOLD}`);
  s = s.replace(/(^|[^\w*\\])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g, '$1_$2_');
  s = s.replace(/~~(?=\S)([^\n]+?)(?<=\S)~~/g, '~$1~');
  s = s.split(BOLD).join('*');
  return s.replace(SLOT_RE, (_m, i) => slots[Number(i)] ?? '');
}

/** A line outside code fences: inline code spans kept (defused), the rest converted. @param {string} line */
function inline(line) {
  return line
    .split(/(`[^`\n]+`)/)
    .map((part) => (/^`[^`\n]+`$/.test(part) ? defuse(part) : convertInline(part)))
    .join('');
}

/** @param {string} line */
function convertLine(line) {
  const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
  if (heading) return `*${inline((heading[1] ?? '').replace(/\*\*|__/g, ''))}*`;
  if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return '──────────';
  const quote = /^\s*>\s?(.*)$/.exec(line);
  if (quote) return `▎ ${inline(quote[1] ?? '')}`;
  const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
  if (task) return `${task[1]}${task[2] === ' ' ? '☐' : '☑'} ${inline(task[3] ?? '')}`;
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (bullet) return `${bullet[1]}• ${inline(bullet[2] ?? '')}`;
  return inline(line);
}

/**
 * Markdown (what agents write) → Google Chat text. Code fences lose their
 * language tag, tables become a code block, an unclosed fence is closed.
 * @param {unknown} md
 */
export function markdownToChat(md) {
  const lines = clean(md).split('\n');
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
        out.push(defuse(row.trim()));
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
      out.push(defuse(line));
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

/** Plain text (names, host strings) → safe Chat text. @param {unknown} s */
export function plainToChat(s) {
  return defuse(String(s ?? ''));
}

/**
 * Where to cut at most `n` chars in: on a space when one is near, never
 * inside a `<…>` link or mention.
 * @param {string} s @param {number} n
 */
function safeCut(s, n) {
  if (s.length <= n) return s.length;
  let cut = n;
  const space = s.lastIndexOf(' ', n);
  if (space >= n * 0.6) cut = space;
  const head = s.slice(0, cut);
  const lt = head.lastIndexOf('<');
  if (lt > 0 && lt > head.lastIndexOf('>')) cut = lt;
  return Math.max(1, cut);
}

/**
 * Split Chat text into messages of at most `max` characters, on line
 * boundaries first; a code block cut in two is closed and reopened; a
 * `<…>` token is never split.
 * @param {string} text @param {number} [max]
 * @returns {string[]}
 */
export function chunkChatText(text, max = CHAT_TEXT_MAX) {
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
// Card text (HTML subset)
// ---------------------------------------------------------------------------

/**
 * Markdown → card HTML: escaped, `**bold**` → `<b>`, `*it*` → `<i>`,
 * `~~s~~` → `<s>`, safe links → `<a href>`, newlines → `<br>`.
 * The source is truncated BEFORE conversion so no tag is ever cut.
 * @param {unknown} md @param {number} [max]
 */
export function markdownToCardHtml(md, max = PARAGRAPH_MAX) {
  const src = truncate(clean(md), max);
  /** @type {string[]} */
  const links = [];
  let s = src.replace(MD_LINK_RE, (_m, label, url) => {
    const u = safeUrl(url);
    const l = escapeHtml(String(label).replace(/\*\*|__|`/g, ''));
    links.push(u ? `<a href="${escapeHtml(u)}">${l}</a>` : `${l} (${escapeHtml(url)})`);
    return `${SLOT}${links.length - 1}${SLOT}`;
  });
  s = escapeHtml(s);
  s = s.replace(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/gm, '<b>$1</b>');
  s = s.replace(/^(\s*)[-*+]\s+/gm, '$1• ');
  s = s.replace(/\*\*(?=\S)([^\n]+?)(?<=\S)\*\*/g, '<b>$1</b>');
  s = s.replace(/(^|[^\w*\\])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g, '$1<i>$2</i>');
  s = s.replace(/~~(?=\S)([^\n]+?)(?<=\S)~~/g, '<s>$1</s>');
  s = s.replace(SLOT_RE, (_m, i) => links[Number(i)] ?? '');
  return s.replace(/\n/g, '<br>');
}

// ---------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------

/** @param {number} n */
function humanSize(n) {
  if (!Number.isFinite(n) || n < 0) return null;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The attachments of a Chat message (`message.attachment[]`), as
 * `ConnectorAttachment`s and as text lines for the inbox. Nothing is
 * downloaded: a Drive file gets its Drive link, an uploaded file its Chat
 * link (both need a Google session with access to the file).
 * @param {unknown} list
 */
export function describeAttachments(list) {
  /** @type {Array<{ name?: string; url?: string; contentType?: string; size?: number }>} */
  const attachments = [];
  /** @type {string[]} */
  const lines = [];
  if (!Array.isArray(list)) return { attachments, lines };
  for (const a of list.slice(0, 20)) {
    if (!a || typeof a !== 'object') continue;
    const name = typeof a.contentName === 'string' && a.contentName ? a.contentName : 'file';
    const type = typeof a.contentType === 'string' ? a.contentType : '';
    const driveId = typeof a.driveDataRef?.driveFileId === 'string' ? a.driveDataRef.driveFileId : '';
    const url = /^[A-Za-z0-9_-]{10,200}$/.test(driveId)
      ? `https://drive.google.com/file/d/${driveId}/view`
      : typeof a.downloadUri === 'string' && /^https:\/\//.test(a.downloadUri)
        ? a.downloadUri
        : '';
    const size = typeof a.sizeBytes === 'number' ? a.sizeBytes : undefined;
    attachments.push({
      name,
      ...(url ? { url } : {}),
      ...(type ? { contentType: type } : {}),
      ...(size !== undefined ? { size } : {}),
    });
    const meta = [type, size !== undefined ? humanSize(size) : null].filter(Boolean).join(', ');
    const where = driveId ? 'Google Drive file' : 'Google Chat attachment';
    lines.push(`- ${name}${meta ? ` (${meta})` : ''}${url ? ` — ${url}` : ''} (${where}: needs a Google session with access)`);
  }
  return { attachments, lines };
}

// ---------------------------------------------------------------------------
// Approval cards
// ---------------------------------------------------------------------------

/** Button colours (Material green / red). */
const GREEN = { red: 0.11, green: 0.56, blue: 0.24, alpha: 1 };
const RED = { red: 0.77, green: 0.16, blue: 0.16, alpha: 1 };

/**
 * @param {import('@swarm-os/plugin-sdk').ApprovalPrompt} p
 * @param {{ connectorId: string }} ctx
 * @returns {{ message: Record<string, unknown>, head: string }}
 */
export function approvalCard(p, ctx) {
  const subtitle = truncate(`${p.orchestratorName} :: ${p.sessionName}`, 120);
  const head = markdownToCardHtml(p.summary, 1500);
  const decides = p.render !== 'none' && Array.isArray(p.actions) && p.actions.length > 0;
  /** @type {object[]} */
  const widgets = [{ textParagraph: { text: markdownToCardHtml(p.text) } }];
  if (decides) {
    widgets.push({
      buttonList: {
        buttons: p.actions.map((a) => ({
          text: truncate(`${a.emoji} ${a.label}`, 40),
          ...(a.id === 'approve' ? { color: GREEN } : a.id === 'deny' ? { color: RED } : {}),
          onClick: {
            action: {
              function: APPROVAL_FUNCTION,
              parameters: [
                { key: 'approvalId', value: p.approvalId },
                { key: 'decision', value: a.id },
              ],
            },
          },
        })),
      },
    });
  }
  widgets.push({
    textParagraph: {
      text: decides
        ? '<font color="#5f6368">Aussi possible : réponds dans le fil de cette carte (oui / non / ne plus demander) — dans un espace, mentionne l\'app.</font>'
        : '<font color="#5f6368">ℹ️ Carte informative : cet espace ne décide pas, décide depuis le web.</font>',
    },
  });
  return {
    head,
    message: {
      fallbackText: plainToChat(truncate(`🔐 Approbation requise — ${subtitle}: ${p.summary}`, 300)),
      cardsV2: [
        {
          cardId: `approval-${ctx.connectorId}`.slice(0, 60),
          card: {
            header: { title: '🔐 Approbation requise', subtitle },
            sections: [{ widgets }],
          },
        },
      ],
    },
  };
}

/**
 * A card once decided: the request, then the outcome — no more buttons.
 * @param {string | undefined} head card HTML saved when the card was posted
 * @param {string} outcome plain text
 */
export function settledCard(head, outcome) {
  return {
    cardsV2: [
      {
        cardId: 'approval-settled',
        card: {
          header: { title: '🔐 Approbation' },
          sections: [
            {
              widgets: [
                ...(head ? [{ textParagraph: { text: head } }] : []),
                { textParagraph: { text: `<b>${escapeHtml(truncate(outcome, PARAGRAPH_MAX))}</b>` } },
              ],
            },
          ],
        },
      },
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
  'session.waiting': '#b45309',
  'session.approval_requested': '#b45309',
  'orchestrator.ended': '#dc2626',
  'session.exit_anomaly': '#dc2626',
  'session.budget_exceeded': '#dc2626',
});

/**
 * A system notification as a card: header (kind, where), the message, then
 * one labelled line per field.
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
  let color = COLORS[kind] ?? '#5f6368';
  if (kind === 'orchestrator.ended' && orch.status === 'stopped') color = '#15803d';
  /** @type {object[]} */
  const widgets = [{ textParagraph: { text: `<font color="${color}"><b>${escapeHtml(title)}</b></font>` } }];
  if (n.message) widgets.push({ textParagraph: { text: escapeHtml(truncate(String(n.message), PARAGRAPH_MAX)).replace(/\n/g, '<br>') } });
  for (const [k, v] of rows) {
    if (v === null || v === undefined || v === '') continue;
    widgets.push({ decoratedText: { topLabel: k, text: escapeHtml(truncate(String(v), 500)), wrapText: true } });
  }
  if (kind === 'session.approval_requested') {
    widgets.push({
      textParagraph: { text: '<font color="#5f6368">Approuve ou refuse depuis le web (page ou toast), ou ouvre la console.</font>' },
    });
  }
  return {
    fallbackText: plainToChat(truncate(`${title} — ${where}${n.message ? `: ${n.message}` : ''}`, 300)),
    cardsV2: [
      {
        cardId: 'notification',
        card: { header: { title, subtitle: truncate(where, 120) }, sections: [{ widgets: widgets.slice(0, 14) }] },
      },
    ],
  };
}
