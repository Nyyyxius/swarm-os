/**
 * Kilo CLI (`Kilo-Org/kilocode`, npm `@kilocode/cli`) adapter, models addressed
 * through the Kilo Gateway.
 *
 * Kilo CLI is a fork of opencode, and the spawn mechanics are the family's
 * (`opencode-family.ts`). What this file holds is the difference, PROVEN by
 * running the real binary in `scripts/verify-kilo.ts` — read
 * `scripts/verify-kilo.report.md` (kilo 7.9.0) before changing anything here.
 * The check ids in the comments (`K1`, `K5`, …) point at that report.
 *
 * Three things that are NOT obvious and will bite whoever edits this file:
 *
 *  1. **The CLI's own `kilo` provider is NOT usable here, and `KILO_API_KEY`
 *     alone does nothing** (K5). Since the 7.8.43–7.9.0 releases that provider
 *     only exists for a "managed account": a browser sign-in whose record lives
 *     in the OS keychain (Secret Service on Linux). A headless server has
 *     neither, and a per-session `XDG_*` root could not carry it anyway. Without
 *     the account, `kilo models kilo` answers `Provider not found: kilo`, key or
 *     no key. So this adapter declares its OWN provider, `kilo-gateway`, in the
 *     inline config, pointed at the gateway's documented API-key endpoint.
 *
 *  2. **A declared provider knows nothing about its models.** The context window
 *     and the prices that the CLI would read from its catalogue have to be in
 *     the config, or auto-compaction has no threshold and every turn is reported
 *     at $0. They come from our live catalogue — see `buildConfig`.
 *
 *  3. **Every `OPENCODE_*` variable is ignored without a word** (K1). The fork
 *     renamed them all to `KILO_*`.
 */

import type { EffortLevel, PermissionMode } from '../../config.js';
import { modelContextLimit, modelCostRates } from './catalogue.js';
import type { ModelCatalogue, TokenCostRates } from './catalogue.js';
import { BUILTIN_PROVIDER_DEFAULT_MODELS } from './ids.js';
import {
  buildFamilyConfig,
  OpencodeFamilyProvider,
  type OpencodeConfigInput,
  type OpencodeDialect,
} from './opencode-family.js';
import type { ProviderCapabilities, ProviderModel } from './types.js';

/** Published JSON-schema url kilo stamps on its own config files. */
export const KILO_CONFIG_SCHEMA = 'https://app.kilo.ai/config.json';

/**
 * Id of the provider this adapter declares. Deliberately NOT `kilo`: that id is
 * the CLI's managed-account provider (module header, point 1).
 */
export const KILO_PROVIDER_KEY = 'kilo-gateway';

/** Documented API-key endpoint of the gateway (OpenRouter-compatible). */
export const KILO_GATEWAY_BASE_URL = 'https://ai-gateway.kilo.ai/api/v1';

/**
 * SDK the CLI drives the gateway with; bundled in the binary, so nothing is
 * installed at run time. The OpenRouter one rather than the generic
 * OpenAI-compatible one: the gateway speaks OpenRouter's dialect, and it is the
 * SDK whose prompt-cache markers were seen on the wire (K5).
 */
export const KILO_GATEWAY_SDK = '@openrouter/ai-sdk-provider';

/** Env var the child reads the key from. */
export const KILO_API_KEY_ENV = 'KILO_API_KEY';

/**
 * FALLBACK source of the key, behind the `instance_settings` row. Not named
 * `KILO_API_KEY` for the same reason as opencode's: the server's own environment
 * must not reach an agent by accident.
 */
export const SWARM_KILO_KEY_ENV = 'SWARM_OS_KILO_API_KEY';

/** Sub-directory of `runtimeRoot` holding one directory per kilo session. */
export const KILO_SESSION_SUBDIR = 'kilo';

/** Control-plane port window. Must not overlap opencode's (47100–47999). */
export const KILO_CONTROL_PORT_BASE = 31_000;

/**
 * Ceiling of the output budget declared for a model. The gateway's own client
 * uses 20 % of the window when a model publishes no maximum; capped at the
 * 32 000 tokens the CLI family asks for by default.
 */
const KILO_MAX_OUTPUT_TOKENS = 32_000;

/**
 * Where the stored Kilo key comes from. Satisfied structurally by
 * `SettingsStore`, synchronous by contract — see `OpenRouterKeySource`.
 */
export interface KiloKeySource {
  /** Plaintext key, or `null` when none is configured. Must not throw. */
  getKiloApiKey(): string | null;
}

/** Re-measured rather than copied from opencode (K2–K8); one answer differs. */
const KILO_CAPABILITIES: ProviderCapabilities = {
  // `--variant` exists on `kilo run` only, not on the TUI.
  effort: false,
  // A permission matrix, run fully unattended (K4).
  permissionModes: ['bypassPermissions'],
  fallbackPermissionMode: 'bypassPermissions',
  // The control plane emits `permission.asked` / `session.idle` (K8), but nothing
  // consumes them yet — same gap, and same honest `false`, as opencode.
  notificationHook: false,
  // Not an Ink TUI, and one `write("text\r")` does submit a MESSAGE. It does not
  // run a slash command: the palette opens and the CR that came with the text is
  // lost, so a `/clear` typed in the web composer would sit there, half-sent,
  // and swallow the next message (K6). Text then CR works for both.
  inkSubmitDance: true,
  // `instructions[]` is in the system prompt after `/clear` (K3).
  durablePreamble: true,
  // Streamable HTTP, secret in the URL path (K2).
  httpMcp: true,
};

/**
 * Pinned floor, written by `pnpm models:sync`: the newest few ids per vendor the
 * gateway serves. The live catalogue replaces it as soon as it answers.
 */
const KILO_PINNED_MODELS: readonly ProviderModel[] = [
  { value: 'anthropic/claude-opus-5', label: 'Claude Opus 5 (anthropic/claude-opus-5)' },
  { value: 'deepseek/deepseek-v4.1-flash-1214', label: 'DeepSeek: DeepSeek V4.1 Flash 1214 (new) (deepseek/deepseek-v4.1-flash-1214)' },
  { value: 'openai/gpt-6.3-astra', label: 'OpenAI: GPT-6.3 Astra (new) (openai/gpt-6.3-astra)' },
  { value: 'openai/gpt-6.3-astra-fast', label: 'OpenAI: GPT-6.3 Astra (Fast) ($$$$) (openai/gpt-6.3-astra-fast)' },
  { value: 'qwen/qwen4-35b-a3b', label: 'Qwen: Qwen4 35B A3B (qwen/qwen4-35b-a3b)' },
  { value: 'qwen/qwen4-35b-a3b:tee', label: 'Qwen: Qwen4 35B A3B (TEE) (qwen/qwen4-35b-a3b:tee)' },
  { value: 'minimax/minimax-m4', label: 'MiniMax: MiniMax M4 (minimax/minimax-m4)' },
  { value: 'z-ai/glm-5.4', label: 'Z.ai: GLM 5.4 (z-ai/glm-5.4)' },
  { value: 'google/gemini-4-neon', label: 'Google: Gemini 4 Neon (google/gemini-4-neon)' },
  { value: 'google/gemini-4-neon-fast', label: 'Google: Gemini 4 Neon (Fast) (google/gemini-4-neon-fast)' },
  { value: 'openai/gpt-6.2-astra', label: 'OpenAI: GPT-6.2 Astra (openai/gpt-6.2-astra)' },
  { value: 'qwen/qwen4-max', label: 'Qwen: Qwen4 Max (qwen/qwen4-max)' },
  { value: 'google/gemini-4-hydrogen', label: 'Google: Gemini 4 Hydrogen (google/gemini-4-hydrogen)' },
  { value: 'anthropic/claude-fable-5.2', label: 'Anthropic: Claude Fable 5.2 ($$$$) (anthropic/claude-fable-5.2)' },
  { value: 'anthropic/claude-mythos-5.2', label: 'Anthropic: Claude Mythos 5.2 (anthropic/claude-mythos-5.2)' },
  { value: 'deepseek/deepseek-v4.1-flash-1017-ultrafast', label: 'DeepSeek: DeepSeek V4.1 Flash 1017 Ultrafast (deepseek/deepseek-v4.1-flash-1017-ultrafast)' },
  { value: 'z-ai/glm-5.3-flashx-legal', label: 'Z.ai: GLM 5.3 FlashX Legal (z-ai/glm-5.3-flashx-legal)' },
  { value: 'moonshotai/kimi-k3.1-pro', label: 'MoonshotAI: Kimi K3.1 Pro (moonshotai/kimi-k3.1-pro)' },
  { value: 'moonshotai/kimi-k3.1-pro-highspeed', label: 'MoonshotAI: Kimi K3.1 Pro Highspeed (moonshotai/kimi-k3.1-pro-highspeed)' },
  { value: 'minimax/minimax-m3.1-flash', label: 'MiniMax: MiniMax M3.1 Flash (minimax/minimax-m3.1-flash)' },
  { value: 'deepseek/deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash 1017 (deepseek/deepseek-v4.1-flash-1017)' },
  { value: 'anthropic/claude-haiku-5.5', label: 'Claude Haiku 5.5 (anthropic/claude-haiku-5.5)' },
  { value: 'mistralai/mistral-large-4-0', label: 'Mistral: Mistral Large 4 (mistralai/mistral-large-4-0)' },
  { value: 'z-ai/glm-5.3-prime', label: 'Z.ai: GLM 5.3 Prime (z-ai/glm-5.3-prime)' },
  { value: 'x-ai/grok-4.7', label: 'Grok 4.7 (x-ai/grok-4.7)' },
  { value: 'x-ai/grok-4.6', label: 'Grok 4.6 (x-ai/grok-4.6)' },
  { value: 'moonshotai/kimi-k3', label: 'Kimi K3 (moonshotai/kimi-k3)' },
  { value: 'x-ai/grok-4.5', label: 'Grok 4.5 (x-ai/grok-4.5)' },
  { value: 'minimax/minimax-m3', label: 'MiniMax-M3 (minimax/minimax-m3)' },
  { value: 'mistralai/mistral-medium-3-5', label: 'Mistral Medium 3.5 (mistralai/mistral-medium-3-5)' },
  { value: 'mistralai/mistral-small-2603', label: 'Mistral Small 4 (mistralai/mistral-small-2603)' },
  { value: 'meta-llama/llama-4-maverick', label: 'Meta: Llama 4 Maverick (meta-llama/llama-4-maverick)' },
  { value: 'meta-llama/llama-4-scout', label: 'Meta: Llama 4 Scout (meta-llama/llama-4-scout)' },
  { value: 'meta-llama/llama-3.3-70b-instruct', label: 'Llama-3.3-70B-Instruct (meta-llama/llama-3.3-70b-instruct)' },
];

const KILO_DEFAULT_MODEL = BUILTIN_PROVIDER_DEFAULT_MODELS.kilo;

/**
 * What an operator may type → the gateway's bare `<vendor>/<model>` id. Accepts
 * our own prefix and the CLI's `kilo/…` spelling, which is the one Kilo's docs
 * use. An empty string answers `fallback`.
 */
export function bareKiloModel(model: string, fallback: string = KILO_DEFAULT_MODEL): string {
  const bare = model.trim().replace(/^kilo(-gateway)?\//, '');
  return bare.length > 0 ? bare : fallback;
}

export interface KiloModelMetadata {
  contextLimit: number | null;
  costRates: TokenCostRates | null;
}

/**
 * The exact JSON handed to kilo through `KILO_CONFIG_CONTENT`. Pure.
 *
 * `enabled_providers` narrows the CLI to the gateway: an `ANTHROPIC_API_KEY`
 * exported by the host's login shell must not open a second, unbilled-here way
 * out. The key itself is NOT in this JSON — `env` names the variable it is read
 * from.
 */
export function buildKiloConfig(
  input: OpencodeConfigInput,
  meta: KiloModelMetadata = { contextLimit: null, costRates: null },
): Record<string, unknown> {
  const id = bareKiloModel(input.model);
  const model: Record<string, unknown> = { name: id };
  if (meta.contextLimit !== null) {
    model.limit = {
      context: meta.contextLimit,
      output: Math.min(KILO_MAX_OUTPUT_TOKENS, Math.ceil(meta.contextLimit * 0.2)),
    };
  }
  // `input` and `output` are both required by the CLI's schema. A card that
  // lacks one is left out: our own estimate takes over when the CLI reports $0.
  const rates = meta.costRates;
  if (rates && rates.input !== null && rates.output !== null) {
    model.cost = {
      input: rates.input,
      output: rates.output,
      ...(rates.cacheRead !== null ? { cache_read: rates.cacheRead } : {}),
      ...(rates.cacheWrite !== null ? { cache_write: rates.cacheWrite } : {}),
    };
  }
  return {
    ...buildFamilyConfig(KILO_CONFIG_SCHEMA, input),
    enabled_providers: [KILO_PROVIDER_KEY],
    provider: {
      [KILO_PROVIDER_KEY]: {
        name: 'Kilo Gateway',
        npm: KILO_GATEWAY_SDK,
        env: [KILO_API_KEY_ENV],
        options: { baseURL: KILO_GATEWAY_BASE_URL },
        models: { [id]: model },
      },
    },
  };
}

const KILO_DIALECT: OpencodeDialect = {
  envPrefix: 'KILO',
  sessionSubdir: KILO_SESSION_SUBDIR,
  controlPortBase: KILO_CONTROL_PORT_BASE,
  apiKeyEnv: KILO_API_KEY_ENV,
  serverKeyEnv: SWARM_KILO_KEY_ENV,
  npmPackage: '@kilocode/cli',
  extraEnv: {
    // A TUI attaches to a running `kilo daemon` by default: the agent would then
    // run in a process that has neither this session's config nor its key.
    KILO_NO_DAEMON: '1',
    // Product telemetry is ON by default.
    KILO_TELEMETRY_LEVEL: 'off',
    // Codebase indexing and a local-model bridge: background work nobody asked
    // an unattended agent to do.
    KILO_DISABLE_DEFAULT_PLUGINS: '1',
  },
  text: {
    noConfigDir:
      'kilo cannot be spawned without its per-session config dir: no runtime root was configured, ' +
      'so there would be no per-session XDG state, no team-comms MCP and no role preamble — an agent ' +
      'that boots looking healthy and is not a member of the swarm',
    noApiKey:
      'kilo cannot be spawned without a Kilo API key: the gateway refuses every paid model without ' +
      'one, so each turn would fail. Paste one in Settings → KILO (it applies to the next spawn, no ' +
      `restart) or set ${SWARM_KILO_KEY_ENV} on the server.`,
    keyUnreadable: 'kilo is installed but the Kilo API key could not be read',
    noKeyConfigured:
      'kilo is installed but no Kilo API key is configured — without it the gateway refuses every ' +
      'paid model. Signing in with `kilo` on the host is not enough: agents use an API key. Paste ' +
      'one in Settings → KILO: this verdict re-evaluates on the next availability poll (60 s), no ' +
      `restart needed. A server-side ${SWARM_KILO_KEY_ENV} also works.`,
  },
};

export class KiloProvider extends OpencodeFamilyProvider {
  readonly id = 'kilo';
  readonly label = 'Kilo CLI (Kilo Gateway)';
  readonly binary = 'kilo';
  readonly capabilities = KILO_CAPABILITIES;
  protected readonly dialect = KILO_DIALECT;

  /** Late-bound, like opencode's: the registry exists before the database. */
  private _keySource: KiloKeySource | null;

  constructor(keySource?: KiloKeySource) {
    super();
    this._keySource = keySource ?? null;
  }

  useKeySource(source: KiloKeySource | null): void {
    this._keySource = source;
  }

  models(): readonly ProviderModel[] {
    return this._catalogue?.models('kilo', KILO_PINNED_MODELS) ?? KILO_PINNED_MODELS;
  }

  defaults(): { model: string; effort: EffortLevel; permissionMode: PermissionMode } {
    return {
      model: this._catalogue?.defaultModel('kilo', KILO_DEFAULT_MODEL) ?? KILO_DEFAULT_MODEL,
      // Never read into a flag: `capabilities.effort` is false.
      effort: 'high',
      permissionMode: 'bypassPermissions',
    };
  }

  protected storedApiKey(): string | null {
    return this._keySource?.getKiloApiKey() ?? null;
  }

  protected cliModelId(model: string): string {
    return `${KILO_PROVIDER_KEY}/${bareKiloModel(model, this.defaults().model)}`;
  }

  protected buildConfig(input: OpencodeConfigInput): Record<string, unknown> {
    const id = bareKiloModel(input.model);
    const catalogue: ModelCatalogue | null = this._catalogue;
    return buildKiloConfig(input, {
      contextLimit: modelContextLimit(catalogue, 'kilo', id),
      costRates: modelCostRates(catalogue, 'kilo', id),
    });
  }
}
