/**
 * Plain-text rendering of a system notification (connectors v2, §4.6).
 *
 * Used when a connection has no native notification renderer (`provider.notify`
 * absent, or a Discord connection without a webhook): the host posts this text
 * through the connection's ordinary `send`. Deliberately platform-neutral —
 * no Markdown beyond what every chat renders acceptably as plain text.
 */

import type { NotificationInput, NotificationKind } from './index.js';

const TITLES: Record<NotificationKind, string> = {
  'session.waiting': '⏸ Session en attente',
  'session.approval_requested': '🔐 Approbation requise',
  'orchestrator.ended': '■ Équipe terminée',
  'session.exit_anomaly': '⚠ Sortie anormale',
  'session.budget_exceeded': '💸 Budget dépassé',
};

/** Max length of the rendered text (callers chunk anyway; this bounds a runaway message). */
const MAX_LEN = 1800;

export function formatNotificationText(n: NotificationInput, opts: { publicUrl?: string | null } = {}): string {
  const head = `${TITLES[n.kind] ?? n.kind} — ${n.orchestrator.name}${
    n.session ? ` :: ${n.session.name}` : ''
  }`;
  const lines = [head];
  if (n.message) lines.push(n.message);
  if (opts.publicUrl) {
    lines.push(`${opts.publicUrl.replace(/\/+$/, '')}/#/orchestrators/${n.orchestrator.id}`);
  }
  const text = lines.join('\n');
  return text.length > MAX_LEN ? `${text.slice(0, MAX_LEN - 1)}…` : text;
}
