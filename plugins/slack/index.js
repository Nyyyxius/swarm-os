/**
 * slack — official swarm-os connector plugin for Slack (Socket Mode).
 *
 * Registers the `slack` connector type (contract v2, docs/plugins.md §6): a
 * role connection `{ appToken, botToken, channelId }` binds a Slack channel to
 * the team's lead. Socket Mode opens an OUTBOUND WebSocket: no public URL.
 *
 * The lead answers with the host's generic MCP tools (`connector.send`,
 * `connector.react`, `connector.create_thread`); the host enforces the access
 * list, the inbound switch, notifications and approvals per connection.
 *
 * The Slack SDKs are loaded at activation (dynamic import) so that the pure
 * logic in `lib/` is testable without them and a missing `node_modules` fails
 * the activation with a clear message instead of a module-resolution crash.
 *
 * @typedef {import('@swarm-os/plugin-sdk').SwarmPlugin} SwarmPlugin
 * @typedef {import('@swarm-os/plugin-sdk').SwarmPluginApi} SwarmPluginApi
 * @typedef {import('@swarm-os/plugin-sdk').Logger} Logger
 */

import { SlackConnectorProvider } from './lib/provider.js';

/**
 * `@slack/logger`-compatible adapter over the host logger. The SDK's debug
 * lines (which may contain message payloads) are dropped; nothing the SDK
 * logs at info+ contains a token.
 * @param {Logger} log
 */
export function slackLogger(log) {
  /** @param {unknown[]} msg */
  const text = (msg) => msg.map((m) => (m instanceof Error ? m.message : String(m))).join(' ');
  return {
    debug() {},
    info: (/** @type {unknown[]} */ ...m) => log.debug({ event: 'slack.sdk', msg: text(m) }),
    warn: (/** @type {unknown[]} */ ...m) => log.warn({ event: 'slack.sdk', msg: text(m) }),
    error: (/** @type {unknown[]} */ ...m) => log.warn({ event: 'slack.sdk', sdkLevel: 'error', msg: text(m) }),
    setLevel() {},
    getLevel: () => /** @type {any} */ ('info'),
    setName() {},
  };
}

/** Load the Slack SDKs (CommonJS packages, named or default export). */
async function loadSlack() {
  try {
    const sm = /** @type {any} */ (await import('@slack/socket-mode'));
    const wa = /** @type {any} */ (await import('@slack/web-api'));
    const SocketModeClient = sm.SocketModeClient ?? sm.default?.SocketModeClient;
    const WebClient = wa.WebClient ?? wa.default?.WebClient;
    if (typeof SocketModeClient !== 'function' || typeof WebClient !== 'function') {
      throw new Error('unexpected @slack/socket-mode or @slack/web-api exports');
    }
    return { SocketModeClient, WebClient };
  } catch (err) {
    throw new Error(
      `slack: cannot load @slack/socket-mode / @slack/web-api (${err instanceof Error ? err.message : String(err)}). ` +
        'Install the plugin dependencies (npm install --omit=dev in the plugin folder, or re-enable the plugin).',
    );
  }
}

/** @param {unknown} v @param {number} min @param {number} max @param {number} dflt */
function clampInt(v, min, max, dflt) {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : dflt;
}

/** @type {SwarmPlugin & { provider?: SlackConnectorProvider | null }} */
const plugin = {
  provider: null,

  /** @param {SwarmPluginApi} api */
  async activate(api) {
    const { SocketModeClient, WebClient } = await loadSlack();
    const logger = slackLogger(api.log);
    const cfg = () => /** @type {Record<string, unknown>} */ (api.config.get() ?? {});
    const provider = new SlackConnectorProvider({
      log: api.log,
      createSocket: (appToken) =>
        new SocketModeClient({
          appToken,
          logger,
          autoReconnectEnabled: true,
          // apps.connections.open is Tier 1: few retries, the watchdog takes over.
          clientOptions: { retryConfig: { retries: 3, factor: 2 }, timeout: 15_000 },
        }),
      createWeb: (token, opts) =>
        opts?.posting
          ? // Posting (chat.postMessage): NEVER retried by the SDK — after a
            // local timeout, a late retry would post the message twice. A
            // 429 comes back at once as « rate limited, retry in N s ».
            new WebClient(token, { logger, rejectRateLimitedCalls: true, retryConfig: { retries: 0 }, timeout: 15_000 })
          : // Reads, updates, reactions: 429s wait for Retry-After, 2 retries.
            new WebClient(token, { logger, rejectRateLimitedCalls: false, retryConfig: { retries: 2, factor: 2 }, timeout: 15_000 }),
      ackReaction: () => cfg().ackReaction !== false,
      catchUpLimit: () => clampInt(cfg().catchUpLimit, 1, 200, 50),
    });
    plugin.provider = provider;
    api.connectors.register('slack', provider);
    api.log.info({ event: 'slack.activated' });
  },

  async deactivate() {
    // The host already calls stopAll() when the registration is disposed;
    // idempotent, so a second call is harmless.
    const p = plugin.provider;
    plugin.provider = null;
    await p?.stopAll();
  },
};

export default plugin;
