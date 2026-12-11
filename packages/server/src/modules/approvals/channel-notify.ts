/**
 * Approval cards on channel connections (connectors v2 §4.7, decision 3) —
 * successor of `discord-notify.ts`.
 *
 * When an approval is requested, the card is posted on EVERY connection of the
 * team's role whose `approvals` switch is on (default on) and which is live:
 *
 *  - the text is built ONCE here (`buildApprovalText`) and adapted to how the
 *    connection's type lets a human decide, chosen from its capabilities:
 *    native BUTTONS (`buttons`) > REACTIONS (`reactionDecisions`) > a native
 *    REPLY (always available — the P4 protocol);
 *  - `provider.postApproval` renders it (Discord: a bot message; Slack: Block
 *    Kit…) — absent, the text is posted with `provider.send`;
 *  - every posted message id is recorded in `approval_messages`, so a reply,
 *    reaction or click on ANY of the cards resolves the approval
 *    (`channel-resolver.ts`); the first decision wins and the other cards are
 *    settled (`settle.ts`).
 *
 * A connection that cannot post a card (Discord webhook-only, bot down) still
 * gets the informational `session.approval_requested` notification through its
 * `provider.notify` (the pre-v2 webhook embed). A role WITHOUT connections — or
 * no team role at all — keeps the pre-v2 path: the team notifier. When the role
 * HAS connections but every one has `approvals: false`, nothing is posted
 * (the pre-v2 `discordNotify: false`).
 *
 * Runs on the `/hooks/notification` path: never throws, every call bounded.
 */

import { withModule } from '../../logger.js';
import type { Spawner } from '../spawner/index.js';
import type { Orchestrator } from '../orchestrator/index.js';
import type { Session } from '../orchestrator/session.js';
import type { ApprovalRequest, ApprovalStore } from './store.js';
import type { NotificationInput } from '../notify/index.js';
import {
  isConnectorEnabled,
  isConnectorInbound,
  connectorWantsApprovals,
  type Connector,
} from '../roles/index.js';
import { settleApprovalCards } from './settle.js';
import type {
  ApprovalPrompt,
  ChannelConnectorProviderV2,
  ConnectorCapabilities,
} from '../plugins/api-types.js';

const log = withModule('approvals.channel');

const POST_TIMEOUT_MS = 8000;
/** Discord hard-caps a message at 2000 chars; the card stays under every platform's cap. */
const MAX_CARD_LEN = 1900;

export const APPROVAL_ACTIONS: ApprovalPrompt['actions'] = [
  { id: 'approve', label: 'Approuver', emoji: '✅' },
  { id: 'approve_always', label: 'Approuver (ne plus demander)', emoji: '♾️' },
  { id: 'deny', label: 'Refuser', emoji: '❌' },
];

/** How a human decides on this connection, from its type's capabilities. */
export function approvalRenderFor(caps: ConnectorCapabilities | null | undefined): ApprovalPrompt['render'] {
  if (caps?.buttons) return 'buttons';
  if (caps?.reactionDecisions) return 'reactions';
  return 'reply';
}

/**
 * The card text. Names WHAT is requested and spells out how to answer on this
 * render. FR to match the operator-facing channel copy (unchanged wording for
 * the reply render, which is the pre-v2 Discord text).
 */
export function buildApprovalText(
  orchName: string,
  sessionName: string,
  summary: string,
  render: ApprovalPrompt['render'],
): string {
  if (render === 'none') {
    return [
      `🔐 **Approbation requise** — ${orchName} :: ${sessionName}`,
      summary,
      '',
      'ℹ️ Ce canal ne prend pas de décision : décide depuis le web (toast/page) ou ouvre la console.',
    ]
      .join('\n')
      .slice(0, MAX_CARD_LEN);
  }
  const how =
    render === 'buttons'
      ? 'Décide avec les boutons ci-dessous'
      : render === 'reactions'
        ? 'Réagis à ce message : ✅ approuver, ♾️ approuver et ne plus demander, ❌ refuser'
        : 'Réponds **à ce message** : ✅ `oui`/`approve` ou ❌ `non`/`deny` ' +
          '(ajoute « ne plus demander » pour ne plus être sollicité pour cette session)';
  const lines = [
    `🔐 **Approbation requise** — ${orchName} :: ${sessionName}`,
    summary,
    '',
    `${how}. Ou décide depuis le web (toast/page) ou ouvre la console.`,
  ];
  const text = lines.join('\n');
  return text.length > MAX_CARD_LEN ? text.slice(0, MAX_CARD_LEN - 1) + '…' : text;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, t]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function approvalNotification(orch: Orchestrator, session: Session, approval: ApprovalRequest): NotificationInput {
  return {
    kind: 'session.approval_requested',
    orchestrator: { id: orch.id, name: orch.name, role: orch.role, status: orch.status },
    session: {
      id: session.id,
      name: session.name,
      role: session.role,
      type: session.type,
      status: session.status,
      exitCode: session.exitCode,
      stopReason: session.stopReason,
    },
    message: approval.requestedSummary,
    extra: { approvalId: approval.id, category: approval.category },
  };
}

/** Outcome of one connection, for logs and tests. */
export interface CardPostResult {
  connectorId: string;
  outcome: 'card' | 'notified' | 'skipped' | 'failed';
  messageId?: string;
}

/**
 * Post the approval card on every eligible connection of the team's role.
 * Never throws. Returns what happened per connection.
 */
export async function notifyApprovalRequested(args: {
  spawner: Spawner;
  orch: Orchestrator;
  session: Session;
  approval: ApprovalRequest;
  store: ApprovalStore;
}): Promise<CardPostResult[]> {
  const { spawner, orch, session, approval, store } = args;
  const results: CardPostResult[] = [];
  try {
    const role = orch.roleId && spawner.roleStore ? spawner.roleStore.get(orch.roleId) : null;
    const registry = spawner.connectorRegistry;
    const connections = (role?.connectors ?? []).filter(isConnectorEnabled);

    // Pre-v2 path: no role connection at all → the team notifier (instance
    // webhook for a role-less team), informational only.
    if (connections.length === 0 || !registry) {
      await orch.notifier.notify(approvalNotification(orch, session, approval));
      return results;
    }

    const eligible = connections.filter(connectorWantsApprovals);
    const summary = approval.requestedSummary || `${session.name} needs approval`;
    const posts = eligible.map(async (c): Promise<CardPostResult> => {
      const provider = registry.get(c.type);
      if (!provider) return { connectorId: c.id, outcome: 'skipped' };
      const caps = registry.info(c.type)?.capabilities ?? null;
      const posted = registry.isBound(orch.id, c.id)
        ? await postCard(provider, orch, c, caps, session, summary, approval).catch((err: unknown) => {
            log.warn({
              event: 'approvals.card_post_failed',
              orchId: orch.id,
              connectorId: c.id,
              approvalId: approval.id,
              error: err instanceof Error ? err.message : String(err),
            });
            return null;
          })
        : null;
      if (posted) {
        store.addApprovalMessage({
          approvalId: approval.id,
          orchestratorId: orch.id,
          connectorId: c.id,
          messageId: posted,
        });
        // Review M5: decided (web, console, another card) while this card was
        // being posted → settle it right away, the settlement pass already ran.
        if (store.getRequest(approval.id)?.status !== 'pending') {
          void settleApprovalCards(spawner, store, approval.id).catch(() => undefined);
        }
        return { connectorId: c.id, outcome: 'card', messageId: posted };
      }
      // No card possible here: the informational embed (pre-v2 webhook path).
      if (typeof provider.notify === 'function') {
        const ok = await withTimeout(
          Promise.resolve(
            provider.notify(orch.id, c.id, approvalNotification(orch, session, approval), {
              orchId: orch.id,
              connectorId: c.id,
              type: c.type,
              config: c.config ?? {},
            }),
          ),
          POST_TIMEOUT_MS,
        ).catch(() => false);
        if (ok !== false) return { connectorId: c.id, outcome: 'notified' };
      }
      return { connectorId: c.id, outcome: 'failed' };
    });
    const settled = await Promise.allSettled(posts);
    for (const r of settled) {
      if (r.status === 'fulfilled') results.push(r.value);
    }
    log.info({
      event: 'approvals.cards_posted',
      orchId: orch.id,
      sessionId: session.id,
      approvalId: approval.id,
      cards: results.filter((r) => r.outcome === 'card').map((r) => r.connectorId),
      notified: results.filter((r) => r.outcome === 'notified').map((r) => r.connectorId),
    });
    // Eligible connections exist but NONE could carry the request: the
    // instance notifier, so the operator still learns about it.
    if (eligible.length > 0 && !results.some((r) => r.outcome === 'card' || r.outcome === 'notified')) {
      await spawner.notifier.notify(approvalNotification(orch, session, approval));
    }
  } catch (err) {
    log.warn({
      event: 'approvals.cards_failed',
      orchId: orch.id,
      approvalId: approval.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return results;
}

/** Post one card; resolves the posted message id, or null. */
async function postCard(
  provider: ChannelConnectorProviderV2,
  orch: Orchestrator,
  c: Connector,
  caps: ConnectorCapabilities | null,
  session: Session,
  summary: string,
  approval: ApprovalRequest,
): Promise<string | null> {
  // Security M1: a connection that takes NO inbound message takes no decision
  // either — its card is informational (no controls, « décide depuis l'UI »),
  // and the resolver refuses any decision coming from it.
  const render = isConnectorInbound(c) ? approvalRenderFor(caps) : 'none';
  const prompt: ApprovalPrompt = {
    approvalId: approval.id,
    orchestratorName: orch.name,
    sessionName: session.name,
    summary,
    text: buildApprovalText(orch.name, session.name, summary, render),
    render,
    actions: render === 'none' ? [] : APPROVAL_ACTIONS,
  };
  const res =
    typeof provider.postApproval === 'function'
      ? await withTimeout(Promise.resolve(provider.postApproval(orch.id, c.id, prompt)), POST_TIMEOUT_MS)
      : await withTimeout(Promise.resolve(provider.send(orch.id, c.id, { text: prompt.text })), POST_TIMEOUT_MS);
  return res && typeof res.messageId === 'string' && res.messageId ? res.messageId : null;
}
