/**
 * Pool of Slack apps keyed by APP TOKEN: one Socket Mode connection per app
 * token, refcounted by the connections that use it (each connection is one
 * `SubRecord`, key `orchId:connectorId`). The socket stops when its last
 * connection leaves; the next subscribe opens a fresh one.
 */

import { SlackApp } from './app.js';

/** @typedef {import('./app.js').SlackDeps} SlackDeps @typedef {import('./app.js').SubRecord} SubRecord */

export class SlackAppPool {
  /** @param {SlackDeps} deps */
  constructor(deps) {
    this.deps = deps;
    /** @type {Map<string, SlackApp>} */
    this.apps = new Map();
  }

  /** Bind `rec` to the app of its token (created on first use). @param {SubRecord} rec */
  attach(rec) {
    let app = this.apps.get(rec.appToken);
    if (!app) {
      app = new SlackApp(rec.appToken, this.deps);
      this.apps.set(rec.appToken, app);
    }
    app.addSub(rec);
    return app;
  }

  /**
   * Release `rec`; stop its app when nobody uses it any more.
   * @param {SubRecord} rec @param {SlackApp | null | undefined} app the app `rec` was attached to
   */
  async detach(rec, app) {
    if (!app) return;
    app.removeSub(rec.key);
    if (app.subs.size > 0) return;
    if (this.apps.get(rec.appToken) === app) this.apps.delete(rec.appToken);
    this.deps.log.info({ event: 'slack.pool.app_stopping_last_unsubscribed' });
    await app.stop();
  }

  /** Connections holding `appToken` (tests / diagnostics). @param {string} appToken */
  refCount(appToken) {
    return this.apps.get(appToken)?.subs.size ?? 0;
  }

  /** Live apps (= Socket Mode connections). */
  size() {
    return this.apps.size;
  }

  async stopAll() {
    const apps = [...this.apps.values()];
    this.apps.clear();
    await Promise.allSettled(apps.map((a) => a.stop()));
  }
}
