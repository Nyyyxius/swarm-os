/**
 * Unified approval resolver for channel connections (connectors v2 §4.7).
 *
 * ONE entry point — `sub.tryResolveApproval({ via, messageId | approvalId, … })`
 * — for the three ways a human decides from a chat platform:
 *   - `reply`    : a native reply to the card, parsed by `parseApprovalDecision`
 *                  (« oui / non / ne plus demander »);
 *   - `reaction` : ✅ / ♾️ / ❌ added on the card;
 *   - `button`   : a native button (`approve` | `approve_always` | `deny`),
 *                  correlated by the card's message id OR the approval id the
 *                  provider carried in the button payload.
 *
 * Guarantees, in this order:
 *  1. correlation is scoped to THIS team and THIS connection (a card posted on
 *     Slack cannot be decided from a Discord message that happens to share its
 *     id) — via `approval_messages`, with the pre-v2 `discord_message_id`
 *     column as a read fallback for Discord cards posted before the upgrade;
 *  2. the AUTHOR must be on the connection's allow-list (decision 2,
 *     fail-closed). Pre-v2 any channel member could approve. A refused author
 *     is `consumed` (never forwarded to the lead) but resolves nothing;
 *  3. first decision wins (the shared core is idempotent): a late decision is
 *     acknowledged as `already_resolved` and changes nothing;
 *  4. the card the decision came from is marked settled BEFORE resolving, so
 *     the settlement pass (`settle.ts`) only updates the OTHER cards.
 *
 * Sync (store + resolve are synchronous) and never throws.
 */

import { withModule } from '../../logger.js';
import type { Spawner } from '../spawner/index.js';
import type { ApprovalRequest, ApprovalStore } from './store.js';
import { parseApprovalDecision } from './decision.js';
import { decisionForEmoji } from './reaction.js';
import { resolveApproval, type ResolveApprovalOutcome } from './resolve.js';
import { isAuthorAllowed, isConnectorInbound, type Connector } from '../roles/index.js';
import type { ApprovalDecisionInput, ApprovalDecisionResult } from '../plugins/api-types.js';

const log = withModule('approvals.channel');

interface Decision {
  decision: 'approve' | 'deny';
  dontAskAgain: boolean;
}

function decisionForAction(actionId: string | undefined): Decision | null {
  switch (actionId) {
    case 'approve':
      return { decision: 'approve', dontAskAgain: false };
    case 'approve_always':
      return { decision: 'approve', dontAskAgain: true };
    case 'deny':
      return { decision: 'deny', dontAskAgain: false };
    default:
      return null;
  }
}

function confirmationFor(res: ResolveApprovalOutcome, d: Decision): string {
  const verb = d.decision === 'approve' ? 'Approuvé ✅' : 'Refusé ❌';
  switch (res.outcome) {
    case 'resolved': {
      const extra = d.dontAskAgain ? ' (ne plus demander)' : '';
      const note = res.delivered ? '' : ' — décision enregistrée (rien tapé dans la console)';
      return `${verb}${extra}${note}.`;
    }
    case 'session_gone':
      return 'Décision enregistrée — la session est déjà fermée (répondu dans la console).';
    case 'already_resolved':
      return `⚠️ Approbation déjà traitée (${res.request.status}).`;
    default:
      return 'Approbation introuvable.';
  }
}

export interface ChannelResolverDeps {
  spawner: Spawner;
  store: ApprovalStore;
  orchestratorId: string;
  /** The LIVE connection record (allow-list read at call time). */
  getConnector: () => Connector;
  /** Feature toggle read at call time (docs/builtin-features.md D9). */
  isEnabled?: () => boolean;
}

export type ChannelApprovalResolver = (input: ApprovalDecisionInput) => ApprovalDecisionResult;

/**
 * Did this connection's type write the pre-v2 `discord_message_id` column?
 * The built-in Discord, and any v1 plugin (its `sendToOrchChannel` cards were
 * stored there — e.g. `discord-agent`).
 */
function usesLegacyColumn(deps: ChannelResolverDeps, connector: Connector): boolean {
  if (connector.type === 'discord') return true;
  return deps.spawner.connectorRegistry?.info(connector.type)?.apiVersion === 1;
}

export function buildChannelApprovalResolver(deps: ChannelResolverDeps): ChannelApprovalResolver {
  return (input) => {
    try {
      if (deps.isEnabled && !deps.isEnabled()) return { consumed: false };
      const connector = deps.getConnector();

      // ---- 1. correlate to a card of THIS team on THIS connection ----------
      let appr: ApprovalRequest | null = null;
      if (input.approvalId) {
        const candidate = deps.store.getRequest(input.approvalId);
        // A button / reaction that names its card must name a card of THIS
        // connection: two connections of one team may carry the same
        // approval on one channel (review I6), and the card clicked decides
        // which connection's rules (allow-list, inbound) apply.
        const mustMatchCard = input.via !== 'reply' && typeof input.messageId === 'string' && input.messageId.length > 0;
        const postedHere =
          candidate != null &&
          candidate.orchestratorId === deps.orchestratorId &&
          deps.store
            .listApprovalMessages(candidate.id)
            .some((c) => c.connectorId === connector.id && (!mustMatchCard || c.messageId === input.messageId));
        appr = postedHere ? candidate : null;
      }
      if (!appr && input.messageId) {
        appr = deps.store.findByConnectorMessage(deps.orchestratorId, connector.id, input.messageId);
        if (!appr && usesLegacyColumn(deps, connector)) {
          // Cards posted BEFORE the migration (the built-in bot, or a v1 plugin
          // such as `discord-agent`, wrote `discord_message_id`). Only an
          // approval with NO `approval_messages` row can match: a v2 card is
          // always correlated through its own connection (review F1, M3).
          const legacy = deps.store.findByDiscordMessageId(deps.orchestratorId, input.messageId);
          appr = legacy && deps.store.listApprovalMessages(legacy.id).length === 0 ? legacy : null;
        }
      }
      if (!appr) return { consumed: false }; // not a decision on one of our cards

      // Security M1: a connection that takes no inbound message takes no
      // decision either (its cards are informational).
      if (!isConnectorInbound(connector)) {
        log.info({
          event: 'approvals.channel_decision_refused',
          orchId: deps.orchestratorId,
          connectorId: connector.id,
          approvalId: appr.id,
          via: input.via,
          note: 'connection has inbound disabled — decide from the UI',
        });
        return { consumed: true, refused: true };
      }

      // ---- 2. what was decided? -------------------------------------------
      let d: Decision | null = null;
      if (input.via === 'reply') d = parseApprovalDecision(input.text ?? '');
      else if (input.via === 'reaction') d = decisionForEmoji(input.emoji);
      else if (input.via === 'button') d = decisionForAction(input.actionId);
      // An unrecognised reply is NOT swallowed (it flows to the lead inbox,
      // where the allow-list applies again); an unknown emoji is ignored.
      if (!d) return { consumed: false };

      // ---- 3. allow-list (fail-closed) ------------------------------------
      if (!isAuthorAllowed(connector, input.authorId)) {
        log.info({
          event: 'approvals.channel_decision_refused',
          orchId: deps.orchestratorId,
          connectorId: connector.id,
          approvalId: appr.id,
          via: input.via,
          authorId: input.authorId ?? null,
          note: 'author not on the connection allow-list',
        });
        return { consumed: true, refused: true };
      }

      // ---- 4. first decision wins -----------------------------------------
      if (appr.status !== 'pending') {
        return { consumed: true, confirmation: `⚠️ Approbation déjà traitée (${appr.status}).` };
      }
      // This card closes with the decision itself: keep the settlement pass
      // from also "settling" it.
      deps.store.markApprovalMessagesSettled(appr.id, connector.id);
      const author = input.authorName ?? input.authorId ?? 'unknown';
      const res = resolveApproval(deps.spawner, deps.store, appr.id, {
        decision: d.decision,
        dontAskAgain: d.dontAskAgain,
        by: `${connector.type}:${author}`,
      });
      log.info({
        event: 'approvals.channel_decision',
        orchId: deps.orchestratorId,
        connectorId: connector.id,
        approvalId: appr.id,
        via: input.via,
        outcome: res.outcome,
      });
      return { consumed: true, confirmation: confirmationFor(res, d) };
    } catch (err) {
      log.warn({
        event: 'approvals.channel_resolver_failed',
        orchId: deps.orchestratorId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { consumed: false };
    }
  };
}
