/**
 * google-chat — official swarm-os connector plugin for Google Chat (Pub/Sub).
 *
 * Registers the `google_chat` connector type (contract v2, docs/plugins.md §6):
 * a role connection `{ serviceAccountJson, subscription, space }` binds a
 * Google Chat space (or a direct message with the app) to the team's lead.
 * The Chat app publishes its interaction events on a Pub/Sub topic; the
 * plugin PULLS them over an outbound gRPC stream: no public URL.
 *
 * The lead answers with the host's generic MCP tools (`connector.send`,
 * `connector.create_thread`); the host enforces the access list, the inbound
 * switch, notifications and approvals per connection.
 *
 * The Google SDKs are loaded at activation (dynamic import) so that the pure
 * logic in `lib/` is testable without them and a missing `node_modules` fails
 * the activation with a clear message instead of a module-resolution crash.
 *
 * @typedef {import('@swarm-os/plugin-sdk').SwarmPlugin} SwarmPlugin
 * @typedef {import('@swarm-os/plugin-sdk').SwarmPluginApi} SwarmPluginApi
 * @typedef {import('./lib/pull.js').Credentials} Credentials
 */

import { GoogleChatConnectorProvider } from './lib/provider.js';
import { ChatClient } from './lib/chat.js';
import { projectOf } from './lib/util.js';

const CHAT_SCOPE = 'https://www.googleapis.com/auth/chat.bot';
const PUBSUB_SCOPE = 'https://www.googleapis.com/auth/pubsub';
const HTTP_TIMEOUT_MS = 15_000;

/** Load the Google SDKs (CommonJS packages, named or default export). */
async function loadGoogle() {
  try {
    const ps = /** @type {any} */ (await import('@google-cloud/pubsub'));
    const ga = /** @type {any} */ (await import('google-auth-library'));
    const PubSub = ps.PubSub ?? ps.default?.PubSub;
    const JWT = ga.JWT ?? ga.default?.JWT;
    const GoogleAuth = ga.GoogleAuth ?? ga.default?.GoogleAuth;
    if (typeof PubSub !== 'function' || typeof JWT !== 'function' || typeof GoogleAuth !== 'function') {
      throw new Error('unexpected @google-cloud/pubsub or google-auth-library exports');
    }
    return { PubSub, JWT, GoogleAuth };
  } catch (err) {
    throw new Error(
      `google-chat: cannot load @google-cloud/pubsub / google-auth-library (${err instanceof Error ? err.message : String(err)}). ` +
        'Install the plugin dependencies (npm install --omit=dev in the plugin folder, or re-enable the plugin).',
    );
  }
}

/** @param {unknown} v @param {number} min @param {number} max @param {number} dflt */
function clampInt(v, min, max, dflt) {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : dflt;
}

/** @type {SwarmPlugin & { provider?: GoogleChatConnectorProvider | null }} */
const plugin = {
  provider: null,

  /** @param {SwarmPluginApi} api */
  async activate(api) {
    const { PubSub, JWT, GoogleAuth } = await loadGoogle();
    const cfg = () => /** @type {Record<string, unknown>} */ (api.config.get() ?? {});
    /** @param {Credentials} c @param {string} scope */
    const jwtFor = (c, scope) => new JWT({ email: c.client_email, key: c.private_key, scopes: [scope] });
    /** @param {string} subscription @param {Credentials} c */
    const pubsubFor = (subscription, c) =>
      new PubSub({
        projectId: projectOf(subscription) || c.project_id,
        // An auth CLIENT (not `credentials`, deprecated by the SDK).
        auth: new GoogleAuth({ authClient: jwtFor(c, PUBSUB_SCOPE) }),
      });

    const provider = new GoogleChatConnectorProvider({
      log: api.log,
      createChat: (c) => {
        const jwt = jwtFor(c, CHAT_SCOPE);
        return new ChatClient(
          (o) =>
            jwt.request({
              url: o.url,
              method: o.method,
              ...(o.params ? { params: o.params } : {}),
              ...(o.data !== undefined ? { data: o.data } : {}),
              timeout: HTTP_TIMEOUT_MS,
              // Retries are ChatClient's (idempotent requests only).
              retry: false,
            }),
          { token: () => jwt.getAccessToken(), attemptTimeoutMs: HTTP_TIMEOUT_MS, budgetMs: 25_000 },
        );
      },
      openSubscription: (name, c) => {
        const pubsub = pubsubFor(name, c);
        const sub = pubsub.subscription(name, { flowControl: { maxMessages: 10, allowExcessMessages: false } });
        return {
          on: (/** @type {string} */ ev, /** @type {(...a: any[]) => unknown} */ cb) => sub.on(ev, cb),
          close: async () => {
            // close() FIRST: it flushes the pending acks. Removing the last
            // `message` listener would close the subscriber in the
            // background and let pubsub.close() race that flush.
            try {
              await sub.close();
            } finally {
              sub.removeAllListeners('message');
              await pubsub.close();
            }
          },
        };
      },
      checkSubscription: async (name, c) => {
        const pubsub = pubsubFor(name, c);
        try {
          const [perms] = await pubsub.subscription(name).iam.testPermissions(['pubsub.subscriptions.consume']);
          return { canConsume: perms?.['pubsub.subscriptions.consume'] === true };
        } finally {
          await pubsub.close().catch(() => undefined);
        }
      },
      maxBacklogMinutes: () => clampInt(cfg().maxBacklogMinutes, 0, 10080, 60),
      unknownUserNotice: () => cfg().unknownUserNotice !== false,
    });
    plugin.provider = provider;
    api.connectors.register('google_chat', provider);
    api.log.info({ event: 'google_chat.activated' });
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
