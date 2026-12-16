/**
 * `ConnectorFanoutNotifier` — system notifications broadcast to EVERY
 * connection of a team's role (connectors v2 §4.6, decision 6).
 *
 * Replaces the pre-v2 `notifierFor(role)`, which picked the first Discord
 * webhook and left every other connection (and every other type) silent.
 *
 * For one `notify(input)`:
 *  1. muted (own `muteUntil`, or the INSTANCE notifier's boot-quiet window) →
 *     nothing at all;
 *  2. targets = the role's ENABLED connections whose `notify` covers
 *     `input.kind` and whose type has a registered provider (v1 providers never
 *     had notifications and are skipped — unchanged behaviour);
 *  3. each target: `provider.notify` (native embeds/blocks) when implemented,
 *     else the host formats a text and posts it with `provider.send`;
 *     `Promise.allSettled`, each bounded by `timeoutMs` — one failing or slow
 *     connection never blocks the others;
 *  4. no target, or none delivered → the instance notifier (the
 *     `SWARM_OS_DISCORD_WEBHOOK_URL` channel) as the fallback, i.e. exactly
 *     what a role without connections always got — EXCEPT when an enabled
 *     connection left the kind out of an explicit `notify` LIST: that is the
 *     operator saying "not this one", and re-routing it to the instance channel
 *     would defeat the filter. `notify: 'none'` (a connection that does no
 *     notifications at all, e.g. a migrated Discord bot without webhook) keeps
 *     the fallback.
 *
 * Targets are read from the role at CALL time (not from the live wiring): an
 * `orchestrator.ended` fires after `destroy()` detached the team, and a webhook
 * connection must still get it. Never throws.
 */

import { withModule } from '../../logger.js';
import type { Notifier, NotificationInput, CustomNotificationInput } from './index.js';
import { formatNotificationText } from './text.js';
import type { Connector } from '../roles/index.js';
import {
  isConnectorEnabled,
  connectorWantsNotification,
} from '../roles/index.js';
import type { ChannelConnectorProviderV2 } from '../plugins/api-types.js';

const log = withModule('notify.fanout');

const DEFAULT_TIMEOUT_MS = 5000;

/** The narrow registry surface the fan-out needs. */
export interface FanoutRegistry {
  get(type: string): ChannelConnectorProviderV2 | null;
}

export interface ConnectorFanoutNotifierOptions {
  /** Role whose connections receive the notifications. */
  roleId: string;
  /** Live role lookup (connections are read at call time). */
  getRole: (roleId: string) => { connectors: Connector[] } | null;
  registry: FanoutRegistry;
  /** Instance notifier: fallback AND the boot-quiet `muteUntil` source. */
  fallback: Notifier;
  publicUrl?: string | null;
  timeoutMs?: number;
}

function isMuted(n: { muteUntil?: number }): boolean {
  return n.muteUntil !== undefined && Date.now() < n.muteUntil;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, t]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export class ConnectorFanoutNotifier implements Notifier {
  muteUntil: number | undefined = undefined;
  private readonly timeoutMs: number;

  constructor(private readonly opts: ConnectorFanoutNotifierOptions) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async notify(input: NotificationInput): Promise<void> {
    try {
      if (isMuted(this) || isMuted(this.opts.fallback)) return;
      const { delivered, targets, filteredOut } = await this.fanOut(input);
      // A target that failed still warrants the safety net; a deliberate
      // per-kind filter does not (see step 4 above).
      if (delivered === 0 && (targets > 0 || !filteredOut)) {
        await this.opts.fallback.notify(input);
      }
    } catch (err) {
      // Belt-and-braces: the fan-out swallows per-target errors already.
      log.warn({
        event: 'notify.fanout_failed',
        kind: input.kind,
        orchId: input.orchestrator.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Plugin custom notifications stay on the instance channel (unchanged). */
  async notifyCustom(input: CustomNotificationInput): Promise<void> {
    await this.opts.fallback.notifyCustom(input);
  }

  /**
   * Deliver to every eligible connection. `delivered`: how many succeeded;
   * `targets`: how many were tried; `filteredOut`: an enabled connection with a
   * registered v2 provider excluded `input.kind` through an explicit list.
   */
  private async fanOut(
    input: NotificationInput,
  ): Promise<{ delivered: number; targets: number; filteredOut: boolean }> {
    let role: { connectors: Connector[] } | null = null;
    try {
      role = this.opts.getRole(this.opts.roleId);
    } catch {
      role = null;
    }
    const orchId = input.orchestrator.id;
    const targets: Array<{ c: Connector; provider: ChannelConnectorProviderV2 }> = [];
    let filteredOut = false;
    for (const c of role?.connectors ?? []) {
      if (!isConnectorEnabled(c)) continue;
      const provider = this.opts.registry.get(c.type);
      if (!provider) continue;
      // v1 providers never received system notifications — keep it that way.
      if ((provider as { legacyV1?: boolean }).legacyV1 === true) continue;
      if (!connectorWantsNotification(c, input.kind)) {
        if (Array.isArray(c.notify)) filteredOut = true;
        continue;
      }
      targets.push({ c, provider });
    }
    if (targets.length === 0) return { delivered: 0, targets: 0, filteredOut };
    const results = await Promise.allSettled(
      targets.map(({ c, provider }) =>
        withTimeout(this.deliverOne(orchId, c, provider, input), this.timeoutMs, `notify ${c.id}`),
      ),
    );
    let delivered = 0;
    results.forEach((r, i) => {
      const c = targets[i]!.c;
      if (r.status === 'fulfilled' && r.value) {
        delivered++;
        return;
      }
      log.warn({
        event: 'notify.fanout_target_failed',
        kind: input.kind,
        orchId,
        connectorId: c.id,
        type: c.type,
        error:
          r.status === 'rejected'
            ? r.reason instanceof Error
              ? r.reason.message
              : String(r.reason)
            : 'not delivered',
      });
    });
    return { delivered, targets: targets.length, filteredOut };
  }

  private async deliverOne(
    orchId: string,
    c: Connector,
    provider: ChannelConnectorProviderV2,
    input: NotificationInput,
  ): Promise<boolean> {
    if (typeof provider.notify === 'function') {
      const r = await provider.notify(orchId, c.id, input, {
        orchId,
        connectorId: c.id,
        type: c.type,
        ...(c.label ? { label: c.label } : {}),
        config: c.config ?? {},
      });
      // `undefined` = a v2 provider that does not report → assume delivered;
      // a guarded plugin call that threw also resolves `undefined`, but its
      // crash is already charged to the quarantine counter.
      return r !== false;
    }
    const sent = await provider.send(orchId, c.id, {
      text: formatNotificationText(input, { publicUrl: this.opts.publicUrl ?? null }),
    });
    return sent != null && !!sent.messageId;
  }
}
