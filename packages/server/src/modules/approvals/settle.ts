/**
 * Settle the OTHER approval cards once a decision lands (connectors v2 §4.7).
 *
 * An approval may be posted on several connections; the first decision wins
 * (shared core, idempotent). On `approval.resolved` — whatever decided it: a
 * channel reply/reaction/button, the web, the REST API, the console, or the TTL
 * janitor — every card still open gets `provider.settleApproval` (Discord: a
 * reply under the card; Slack: replace the buttons…), so nobody keeps clicking
 * a card that no longer means anything.
 *
 * The card the decision came from was already marked settled by the channel
 * resolver; `markApprovalMessagesSettled` is the race-free claim (only the
 * caller that flips `settled_at` calls the provider). Never throws.
 */

import { withModule } from '../../logger.js';
import type { Spawner } from '../spawner/index.js';
import type { ApprovalStore } from './store.js';
import type { SwarmEvent } from '../../events.js';

const log = withModule('approvals.settle');

const SETTLE_TIMEOUT_MS = 8000;

/**
 * Defuse mass/role mentions in text relayed across platforms (review F5): an
 * author named `@everyone` on Telegram must not ping a Discord channel, nor
 * `<!channel>` a Slack one. A zero-width space breaks every syntax.
 */
export function neutralizeMentions(text: string): string {
  return text.replace(/@/g, '@\u200b').replace(/<([!@#])/g, '<\u200b$1');
}

/** Human text posted on a settled card. */
export function settlementText(status: string, by: string | null): string {
  const what =
    status === 'approved'
      ? 'approuvée ✅'
      : status === 'denied'
        ? 'refusée ❌'
        : status === 'answered_in_console'
          ? 'traitée dans la console'
          : status === 'expired'
            ? 'expirée'
            : status;
  const who = by ? ` (${neutralizeMentions(by).replace(/^(\w[\w-]*):/, '$1 · ')})` : '';
  return `✔️ Approbation ${what}${who} — cette carte est réglée.`;
}

/** Settle every still-open card of `approvalId`. Exported for tests. */
export async function settleApprovalCards(
  spawner: Spawner,
  store: ApprovalStore,
  approvalId: string,
): Promise<number> {
  const req = store.getRequest(approvalId);
  if (!req || req.status === 'pending') return 0;
  const registry = spawner.connectorRegistry;
  if (!registry) return 0;
  const cards = store.listApprovalMessages(approvalId).filter((c) => c.settledAt == null);
  let done = 0;
  await Promise.allSettled(
    cards.map(async (card) => {
      // Claim it first: only one path ever settles a given card.
      if (store.markApprovalMessagesSettled(approvalId, card.connectorId) === 0) return;
      const live = spawner.wiredConnection(card.orchestratorId, card.connectorId);
      const provider = live ? registry.get(live.type) : null;
      if (!provider || typeof provider.settleApproval !== 'function') return;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.resolve(
            provider.settleApproval(card.orchestratorId, card.connectorId, card.messageId, {
              approvalId,
              status: req.status,
              by: req.resolvedBy,
              text: settlementText(req.status, req.resolvedBy),
            }),
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('settle timed out')), SETTLE_TIMEOUT_MS);
          }),
        ]);
        done++;
      } catch (err) {
        log.warn({
          event: 'approvals.settle_failed',
          approvalId,
          connectorId: card.connectorId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (timer) clearTimeout(timer);
      }
    }),
  );
  return done;
}

/**
 * Subscribe the settlement pass to the event bus. Returns the unsubscribe
 * function. The handler is fire-and-forget (the bus dispatch is sync).
 */
export function startApprovalSettlement(deps: {
  spawner: Spawner;
  store: ApprovalStore;
  onEvent: (cb: (ev: SwarmEvent) => void) => () => void;
}): () => void {
  return deps.onEvent((ev) => {
    if (ev.kind !== 'approval.resolved') return;
    const approvalId = (ev.payload as { approvalId?: unknown } | undefined)?.approvalId;
    if (typeof approvalId !== 'string') return;
    void settleApprovalCards(deps.spawner, deps.store, approvalId).catch((err: unknown) => {
      log.warn({
        event: 'approvals.settle_pass_failed',
        approvalId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });
}
