/**
 * Pool of Slack apps keyed by APP ID: one Socket Mode connection per Slack
 * app, refcounted by the connections that use it (each connection is one
 * `SubRecord`, key `orchId:connectorId`). The socket stops when its last
 * connection leaves; the next subscribe opens a fresh one.
 *
 * The app id is read from the `xapp-<n>-<APP_ID>-…` token, so two app-level
 * tokens of the SAME app share one socket (two sockets of one app would split
 * its events between them). A token of another shape falls back to a key by
 * token.
 */

import { SlackApp } from './app.js';
import { appIdFromToken } from './util.js';

/** @typedef {import('./app.js').SlackDeps} SlackDeps @typedef {import('./app.js').SubRecord} SubRecord */

/** Pool key of an app token. @param {string} appToken */
export function poolKey(appToken) {
  const appId = appIdFromToken(appToken);
  return appId ? `app:${appId}` : `token:${appToken}`;
}

export class SlackAppPool {
  /** @param {SlackDeps} deps */
  constructor(deps) {
    this.deps = deps;
    /** @type {Map<string, SlackApp>} */
    this.apps = new Map();
  }

  /** Bind `rec` to the app of its token (created on first use). @param {SubRecord} rec */
  attach(rec) {
    const key = poolKey(rec.appToken);
    let app = this.apps.get(key);
    if (!app) {
      app = new SlackApp(rec.appToken, this.deps, appIdFromToken(rec.appToken));
      this.apps.set(key, app);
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
    for (const [k, a] of this.apps) if (a === app) this.apps.delete(k);
    this.deps.log.info({ event: 'slack.pool.app_stopping_last_unsubscribed' });
    await app.stop();
  }

  /** Connections held by the app of `appToken` (tests / diagnostics). @param {string} appToken */
  refCount(appToken) {
    return this.apps.get(poolKey(appToken))?.subs.size ?? 0;
  }

  /** The app serving `appToken`, if any. @param {string} appToken */
  appFor(appToken) {
    return this.apps.get(poolKey(appToken)) ?? null;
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
