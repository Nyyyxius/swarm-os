/**
 * Pool of Pub/Sub pulls keyed by SUBSCRIPTION: one streaming pull per
 * subscription, refcounted by the connections that use it (each connection is
 * one `SubRecord`, key `orchId:connectorId`). The pull stops when its last
 * connection leaves; the next subscribe opens a fresh one.
 *
 * Two connections of the same Chat app (same subscription) in two spaces
 * share ONE pull: two subscribers on one subscription would split its
 * messages between them.
 */

import { ChatPull } from './pull.js';

/** @typedef {import('./pull.js').GChatDeps} GChatDeps @typedef {import('./pull.js').SubRecord} SubRecord */

export class ChatPullPool {
  /** @param {GChatDeps} deps */
  constructor(deps) {
    this.deps = deps;
    /** @type {Map<string, ChatPull>} */
    this.pulls = new Map();
  }

  /** Bind `rec` to the pull of its subscription (created on first use). @param {SubRecord} rec */
  attach(rec) {
    let pull = this.pulls.get(rec.subscription);
    if (!pull) {
      pull = new ChatPull(rec.subscription, this.deps);
      this.pulls.set(rec.subscription, pull);
    }
    pull.addSub(rec);
    return pull;
  }

  /**
   * Release `rec`; stop its pull when nobody uses it any more.
   * @param {SubRecord} rec @param {ChatPull | null | undefined} pull the pull `rec` was attached to
   */
  async detach(rec, pull) {
    if (!pull) return;
    pull.removeSub(rec.key);
    if (pull.subs.size > 0) return;
    if (this.pulls.get(pull.subscription) === pull) this.pulls.delete(pull.subscription);
    this.deps.log.info({ event: 'google_chat.pool.pull_stopping_last_unsubscribed', subscription: pull.subscription });
    await pull.stop();
  }

  /** Connections held by the pull of `subscription` (tests / diagnostics). @param {string} subscription */
  refCount(subscription) {
    return this.pulls.get(subscription)?.subs.size ?? 0;
  }

  /** @param {string} subscription */
  pullFor(subscription) {
    return this.pulls.get(subscription) ?? null;
  }

  /** Live pulls. */
  size() {
    return this.pulls.size;
  }

  async stopAll() {
    const pulls = [...this.pulls.values()];
    this.pulls.clear();
    await Promise.allSettled(pulls.map((p) => p.stop()));
  }
}
