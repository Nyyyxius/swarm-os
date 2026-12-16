/**
 * OpenCode (`sst/opencode`) adapter, models addressed through OpenRouter
 * (multi-provider plan, Lot 6a).
 *
 * Every claim below was PROVEN by executing the real binary in
 * `scripts/verify-opencode.ts` — read `scripts/verify-opencode.report.md`
 * (opencode 1.18.5, 11 CONFIRMED / 0 REFUTED, verdict "viable") before changing
 * anything here. The check ids in the comments (`C1`, `C4`, …) point at the
 * section of that report which paid for the line.
 *
 * The shape in one paragraph: per-session isolation comes from an INLINE config
 * (`OPENCODE_CONFIG_CONTENT`) plus a private set of `XDG_*` roots; the role
 * preamble is a file referenced from `instructions[]`, which opencode re-resolves
 * on every request and therefore survives `/clear`; team-comms is an
 * `mcp.<key> = { type: "remote", url }` block with the session secret in the URL
 * path; unattended operation needs BOTH `--auto` and `"permission": "allow"`;
 * the initial turn is seeded with `--prompt` and the TUI stays alive afterwards.
 *
 * Four things that are NOT obvious and will bite whoever edits this file:
 *
 *  1. **The positional of `opencode [project]` is the PROJECT PATH, not the
 *     message** (C0). Passing the prompt positionally would silently start the
 *     TUI in a directory named after the task text. The prompt goes through
 *     `--prompt` and nowhere else.
 *
 *  2. **A missing `OPENCODE_CONFIG` file is ignored, not fatal** (C1). That is
 *     why this adapter uses `OPENCODE_CONFIG_CONTENT` (inline JSON): there is no
 *     path to typo, and the per-session MCP secret never touches the disk. The
 *     failure mode we are avoiding is a session that boots looking perfectly
 *     healthy with no MCP and no role.
 *
 *  3. **PTY silence is AMBIGUOUS on opencode** (C4 + C7). A TUI frozen on an
 *     `Allow once / Reject` dialog emits 0 B/s — byte for byte identical to an
 *     idle one. `Session._idleSince` therefore cannot distinguish "finished"
 *     from "blocked waiting for a human". Two mitigations, both implemented
 *     here: the permission dialog is made unreachable (`--auto` +
 *     `permission:"allow"`), and the TUI is started with `--port` so it serves
 *     its HTTP control plane — whose `GET /event` SSE stream emits
 *     `permission.asked` and `session.idle` — while remaining an ordinary PTY.
 *     ⚠️ The SSE CONSUMER DOES NOT EXIST YET (Lot 6c, see `controlPlane()`).
 *
 *  4. **opencode rewrites MCP tool names** to `<mcpConfigKey>_<tool>` with dots
 *     replaced by underscores (C2b): under the `team` key used here,
 *     `team.whoami` reaches the model as `team_team_whoami`. A preamble that
 *     names the raw dotted tools instructs the agent to call tools that do not
 *     exist. `opencodeMcpToolName()` below is the single source of truth for
 *     that mangling; `modules/preambles/` must go through it (Lot 6d).
 */

import type { Config, EffortLevel, PermissionMode } from '../../config.js';
import { BUILTIN_PROVIDER_DEFAULT_MODELS } from './ids.js';
import {
  buildFamilyConfig,
  OpencodeFamilyProvider,
  type OpencodeConfigInput,
  type OpencodeDialect,
} from './opencode-family.js';
import type { ProviderCapabilities, ProviderModel } from './types.js';

export {
  OPENCODE_MCP_SERVER_KEY,
  OPENCODE_MCP_TIMEOUT_MS,
  OPENCODE_ROLE_FILE,
  opencodeMcpToolName,
} from './opencode-family.js';

/**
 * Nothing is shared from the host's `~/.opencode` — and that is a RESULT, not an
 * omission (C1 + C5). opencode keeps no state there: config lives under
 * `$XDG_CONFIG_HOME/opencode`, runtime state (the `opencode.db` SQLite file with
 * its WAL sidecars, `auth.json`, `log/`, `repos/`) under `$XDG_DATA_HOME`, the
 * model catalogue under `$XDG_CACHE_HOME`, advisory locks under
 * `$XDG_STATE_HOME`. And there is no credential to share: the OpenRouter key is
 * env-only (no `opencode auth login`, no file — C5), so a session needs no
 * host-side authentication state at all.
 *
 * Deliberately empty rather than "populated later": symlinking a WAL-mode SQLite
 * database into N concurrent sessions is the corruption recipe we already
 * documented for codex. Each session gets its own `XDG_DATA_HOME` instead
 * (C1b: concurrent sessions over ONE db also worked, but per-session roots keep
 * the blast radius and the cleanup to a single directory).
 */
export const OPENCODE_SHARED_ENTRIES: readonly string[] = [];

/** Published JSON-schema url opencode stamps on its own config files. */
export const OPENCODE_CONFIG_SCHEMA = 'https://opencode.ai/config.json';

/**
 * Prefix that selects opencode's `openrouter` provider. Model ids are
 * `openrouter/<vendor>/<model>` — the first segment is opencode's provider id,
 * the rest is OpenRouter's own slug verbatim (C5, 342 ids listed).
 */
export const OPENCODE_MODEL_PREFIX = 'openrouter/';

/** Env var name of the sole OpenRouter credential mechanism (C5). */
export const OPENCODE_API_KEY_ENV = 'OPENROUTER_API_KEY';

/**
 * FALLBACK source of the OpenRouter key, behind the `instance_settings` row —
 * see `OpencodeProvider.resolveApiKey`. Kept after Lot 6b because dev boxes and
 * CI have no UI to type into and no reason to seed a database.
 *
 * Deliberately NOT named `OPENROUTER_API_KEY`: the server's own environment
 * must not be able to leak into an agent by accident. The agent receives the
 * key only through `secretEnv`, explicitly.
 */
export const SWARM_OPENROUTER_KEY_ENV = 'SWARM_OS_OPENROUTER_API_KEY';

/**
 * Where the stored OpenRouter key comes from. `SettingsStore` satisfies this
 * structurally (`modules/settings/index.ts`), which is what keeps this file
 * free of any import from the DB or settings layer — the adapter stays a pure
 * consumer and its unit tests need no SQLite.
 *
 * Synchronous by contract: `buildSpawn` is pure and synchronous, so an async
 * source could not be honoured without changing the provider interface.
 */
export interface OpenRouterKeySource {
  /** Plaintext key, or `null` when none is configured. Must not throw. */
  getOpenRouterApiKey(): string | null;
}

/** Sub-directory of `runtimeRoot` holding one directory per opencode session. */
export const OPENCODE_SESSION_SUBDIR = 'opencode';

/**
 * Control-plane port window. Deliberately outside the ephemeral range the kernel
 * hands out for outbound sockets (`net.ipv4.ip_local_port_range`, 32768–60999 on
 * Linux) so an agent's own outbound connections cannot squat the port we are
 * about to ask opencode to bind.
 */
export const OPENCODE_CONTROL_PORT_BASE = 47_100;

const OPENCODE_CAPABILITIES: ProviderCapabilities = {
  // No reasoning-effort knob on the interactive TUI: `--variant` exists on
  // `opencode run` only (C0 flag inventory), and OpenRouter models express
  // effort per-vendor anyway. Declared false so the UI greys the control out
  // instead of sending a flag that silently does nothing.
  effort: false,
  // opencode has no permission-mode vocabulary — it has a permission MATRIX
  // (`bash`/`edit`/`external_directory`/… each `ask|allow|deny`). We run it
  // fully unattended, which is the closest thing to claude's
  // `bypassPermissions`; every other mode is coerced onto it.
  permissionModes: ['bypassPermissions'],
  fallbackPermissionMode: 'bypassPermissions',
  // `false` — and it is a statement about THE SERVER, not about the CLI.
  //
  // C8 proved a notification channel EXISTS: the `--port` control plane's
  // `GET /event` SSE stream emits `permission.asked` (blocked on a human) and
  // `session.idle` (turn finished), both captured live. It is not a shell hook
  // like claude's, it is better — it also disambiguates the 0 B/s silence C4
  // proved is otherwise unreadable.
  //
  // But NOTHING CONSUMES IT YET (Lot 6c, see `controlPlane()`), so no opencode
  // session ever reaches `waiting`, and "agent is waiting" notifications plus
  // `compactOnWaiting` are mute for this provider. `false` is what makes the UI
  // say that out loud instead of an operator discovering it while wondering why
  // a team looks silent (plan Risk 8).
  //
  // WHEN LOT 6c SHIPS: `permission.asked` is `'needs-human'` and `session.idle`
  // is `'turn-complete'` — two different edges from one stream. Whichever the
  // consumer forwards to `/hooks/notification` is what this value must become;
  // forwarding both means forwarding `session.idle` as a distinct `kind` the
  // route maps to the turn-complete branch, never as `session.waiting`.
  notificationHook: false,
  // C6 — both cadences submit: the two-step dance (text, then a solo CR at
  // +150 ms) AND a single `write("text\r")`. Unlike claude's Ink TUI, opencode
  // does not treat a chunk with a trailing CR as a paste. `false` lets
  // `Session.submitInput` / `notifySignal` do one write instead of two.
  inkSubmitDance: false,
  // C3 — the strongest result of the spike: `instructions: ["<abs path>"]` is
  // injected into the SYSTEM message and re-resolved on EVERY request, so the
  // role is not conversation state a `/clear` could drop. Verified in a live
  // PTY: after `/clear` the marker was still in the system prompt, the previous
  // turn was gone, and the MCP tools were still offered.
  durablePreamble: true,
  // C2 — proven from both ends: `opencode mcp list` reported `✓ connected` and
  // the fake swarm-os MCP server logged `initialize` → `tools/list`, over the
  // streamable-HTTP transport, with the per-session secret in the URL PATH and
  // no custom headers.
  httpMcp: true,
};

/**
 * Pinned floor. Values are OpenRouter slugs (`<vendor>/<model>`); the
 * `openrouter/` provider prefix is added by `normalizeOpencodeModel`, so the
 * value is what an operator would type on openrouter.ai.
 *
 * The anthropic entries are the ids the spike actually drove opencode with
 * (C1b captured `anthropic/claude-opus-5` on the outbound request; C5b used
 * `anthropic/claude-sonnet-4.5`). The others are plausible but unattested — and
 * that is fine: the server deliberately never validates a model string, the UI
 * keeps a free-text escape hatch, and `opencode models openrouter` lists 342
 * ids (or `https://openrouter.ai/api/v1/models`, which answers HTTP 200 with no
 * credentials, so the UI can populate itself without any installed CLI).
 */
const OPENCODE_PINNED_MODELS: readonly ProviderModel[] = [
  { value: 'qwen/qwen3.7-flash', label: 'Qwen3.7 Flash (qwen/qwen3.7-flash)' },
  { value: 'anthropic/claude-opus-5', label: 'Claude Opus 5 (anthropic/claude-opus-5)' },
  { value: 'anthropic/claude-opus-5-fast', label: 'Claude Opus 5 (Fast) (anthropic/claude-opus-5-fast)' },
  { value: 'google/gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite (google/gemini-3.5-flash-lite)' },
  { value: 'google/gemini-3.6-flash', label: 'Gemini 3.6 Flash (google/gemini-3.6-flash)' },
  { value: 'moonshotai/kimi-k3', label: 'Kimi K3 (moonshotai/kimi-k3)' },
  { value: 'openai/gpt-5.6-luna', label: 'GPT-5.6 Luna (openai/gpt-5.6-luna)' },
  { value: 'openai/gpt-5.6-luna-pro', label: 'GPT-5.6 Luna Pro (openai/gpt-5.6-luna-pro)' },
  { value: 'openai/gpt-5.6-sol', label: 'GPT-5.6 Sol (openai/gpt-5.6-sol)' },
  { value: 'x-ai/grok-4.5', label: 'Grok 4.5 (x-ai/grok-4.5)' },
  { value: 'anthropic/claude-sonnet-5', label: 'Claude Sonnet 5 (anthropic/claude-sonnet-5)' },
  { value: 'z-ai/glm-5.2', label: 'GLM-5.2 (z-ai/glm-5.2)' },
  { value: 'moonshotai/kimi-k2.7-code', label: 'Kimi K2.7 Code (moonshotai/kimi-k2.7-code)' },
  { value: 'qwen/qwen3.7-plus', label: 'Qwen3.7 Plus (qwen/qwen3.7-plus)' },
  { value: 'minimax/minimax-m3', label: 'MiniMax-M3 (minimax/minimax-m3)' },
  { value: 'google/gemini-3-pro-image', label: 'Nano Banana Pro (google/gemini-3-pro-image)' },
  { value: 'qwen/qwen3.7-max', label: 'Qwen3.7 Max (qwen/qwen3.7-max)' },
  { value: 'mistralai/mistral-medium-3-5', label: 'Mistral Medium 3.5 (mistralai/mistral-medium-3-5)' },
  { value: 'deepseek/deepseek-v4-flash', label: 'DeepSeek V4 Flash (deepseek/deepseek-v4-flash)' },
  { value: 'deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro (deepseek/deepseek-v4-pro)' },
  { value: 'moonshotai/kimi-k2.6', label: 'Kimi K2.6 (moonshotai/kimi-k2.6)' },
  { value: 'x-ai/grok-4.3', label: 'Grok 4.3 (x-ai/grok-4.3)' },
  { value: 'x-ai/grok-build-0.1', label: 'Grok Build 0.1 (x-ai/grok-build-0.1)' },
  { value: 'z-ai/glm-5.1', label: 'GLM-5.1 (z-ai/glm-5.1)' },
  { value: 'z-ai/glm-5v-turbo', label: 'GLM-5V-Turbo (z-ai/glm-5v-turbo)' },
  { value: 'minimax/minimax-m2.7', label: 'MiniMax-M2.7 (minimax/minimax-m2.7)' },
  { value: 'mistralai/mistral-small-2603', label: 'Mistral Small 4 (mistralai/mistral-small-2603)' },
  { value: 'minimax/minimax-m2.5', label: 'MiniMax-M2.5 (minimax/minimax-m2.5)' },
  { value: 'mistralai/devstral-2512', label: 'Devstral 2 (mistralai/devstral-2512)' },
  { value: 'deepseek/deepseek-chat', label: 'DeepSeek Chat (deepseek/deepseek-chat)' },
  { value: 'meta-llama/llama-4-maverick', label: 'Llama 4 Maverick (meta-llama/llama-4-maverick)' },
  { value: 'meta-llama/llama-4-scout', label: 'Llama 4 Scout (meta-llama/llama-4-scout)' },
  { value: 'meta-llama/llama-3.3-70b-instruct', label: 'Llama-3.3-70B-Instruct (meta-llama/llama-3.3-70b-instruct)' },
];

const OPENCODE_DEFAULT_MODEL = BUILTIN_PROVIDER_DEFAULT_MODELS.opencode;

/**
 * `<vendor>/<model>` → `openrouter/<vendor>/<model>`, idempotently: an operator
 * who free-texts the fully-qualified id in the UI must not end up with
 * `openrouter/openrouter/…`. An empty string falls back to `fallback` rather
 * than producing the bare prefix `openrouter/`, which opencode would reject as
 * a malformed id.
 *
 * `fallback` is a PARAMETER and not the module constant it used to be, because
 * the empty-string path is really borrowed (`buildSpawn`, below) and the module
 * constant is captured at import time. Left as-is, an emptied model field would
 * resolve to a different id than the one `defaults()` had just advertised the
 * moment a live catalogue moved the default — the adapter disagreeing with
 * itself, one call apart. Callers outside the class have no catalogue to consult
 * and keep the pinned default, which is also what the unit tests want.
 */
export function normalizeOpencodeModel(
  model: string,
  fallback: string = OPENCODE_DEFAULT_MODEL,
): string {
  const trimmed = model.trim();
  if (trimmed.length === 0) return `${OPENCODE_MODEL_PREFIX}${fallback}`;
  return trimmed.startsWith(OPENCODE_MODEL_PREFIX)
    ? trimmed
    : `${OPENCODE_MODEL_PREFIX}${trimmed}`;
}

/** `buildFamilyConfig` under opencode's own schema url. Pure — unit-tested on its own. */
export function buildOpencodeConfig(input: OpencodeConfigInput): Record<string, unknown> {
  return buildFamilyConfig(OPENCODE_CONFIG_SCHEMA, input);
}

const NO_CONFIG_DIR =
  'opencode cannot be spawned without its per-session config dir: no runtime root was configured, ' +
  'so there would be no per-session XDG state, no team-comms MCP and no role preamble — an agent ' +
  'that boots looking healthy and is not a member of the swarm';

const NO_API_KEY =
  'opencode cannot be spawned without an OpenRouter API key: without OPENROUTER_API_KEY the ' +
  '`openrouter` provider does not exist at all in opencode, so every model id fails to resolve. ' +
  'Paste one in Settings → OPENROUTER (it applies to the next spawn, no restart) ' +
  `or set ${SWARM_OPENROUTER_KEY_ENV} on the server.`;

const OPENCODE_DIALECT: OpencodeDialect = {
  envPrefix: 'OPENCODE',
  sessionSubdir: OPENCODE_SESSION_SUBDIR,
  controlPortBase: OPENCODE_CONTROL_PORT_BASE,
  apiKeyEnv: OPENCODE_API_KEY_ENV,
  serverKeyEnv: SWARM_OPENROUTER_KEY_ENV,
  npmPackage: 'opencode-ai',
  extraEnv: {},
  text: {
    noConfigDir: NO_CONFIG_DIR,
    noApiKey: NO_API_KEY,
    keyUnreadable: 'opencode is installed but the OpenRouter API key could not be read',
    noKeyConfigured:
      'opencode is installed but no OpenRouter API key is configured — without it opencode has ' +
      'no `openrouter` provider at all and every model fails to resolve. Paste a key in ' +
      'Settings → OPENROUTER: this verdict re-evaluates on the next availability poll (60 s), ' +
      `no restart needed. A server-side ${SWARM_OPENROUTER_KEY_ENV} also works.`,
  },
};

export class OpencodeProvider extends OpencodeFamilyProvider {
  readonly id = 'opencode';
  readonly label = 'OpenCode (OpenRouter)';
  readonly binary = 'opencode';
  readonly capabilities = OPENCODE_CAPABILITIES;
  protected readonly dialect = OPENCODE_DIALECT;

  /**
   * Host-side `~/.opencode` (`config.hostOpencodeDir`). Captured for symmetry
   * with the other adapters and currently UNUSED on purpose: opencode keeps no
   * state there and needs no shared host credential (see
   * `OPENCODE_SHARED_ENTRIES`). Kept so a future finding has somewhere to land
   * without touching `index.ts` again. Such a finding must read the session
   * host's value (`SessionConfigRequest.hostStateDirs.opencode`) first, like
   * codex and gemini do — this field is only the hostless fallback.
   */
  protected readonly hostDir: string | null;

  /**
   * Stored-key source, or `null` for the env-var fallback alone. See
   * `useKeySource` for why this is late-bound rather than a constructor arg.
   */
  private _keySource: OpenRouterKeySource | null = null;

  constructor(config?: Config, keySource?: OpenRouterKeySource) {
    super();
    this.hostDir = config?.hostOpencodeDir ?? null;
    this._keySource = keySource ?? null;
  }

  /**
   * Bind the `instance_settings`-backed key source AFTER construction.
   *
   * Necessary because the provider registry is built during the runtime
   * materialisation phase of boot (`src/index.ts`), which runs BEFORE the SQLite
   * file is opened — there is no store to pass at construction time. The
   * alternative was to reorder the documented boot phases so the DB opens
   * earlier, which buys nothing and moves a lot of load-bearing ordering.
   *
   * Binding late is safe because nothing reads the key until a spawn or a probe,
   * both of which happen after boot: an unbound source simply behaves like the
   * env-only fallback, which is also exactly what unit tests want.
   */
  useKeySource(source: OpenRouterKeySource | null): void {
    this._keySource = source;
  }

  models(): readonly ProviderModel[] {
    return this._catalogue?.models('opencode', OPENCODE_PINNED_MODELS) ?? OPENCODE_PINNED_MODELS;
  }

  defaults(): { model: string; effort: EffortLevel; permissionMode: PermissionMode } {
    return {
      model:
        this._catalogue?.defaultModel('opencode', OPENCODE_DEFAULT_MODEL) ??
        OPENCODE_DEFAULT_MODEL,
      // Carried for interface completeness only — `capabilities.effort` is
      // false, so nothing ever reads this value into a flag.
      effort: 'high',
      permissionMode: 'bypassPermissions',
    };
  }

  protected storedApiKey(): string | null {
    return this._keySource?.getOpenRouterApiKey() ?? null;
  }

  protected cliModelId(model: string): string {
    // The fallback is this adapter's CURRENT default, not the module constant:
    // an empty model must land on the same id `defaults()` advertises, including
    // when a live catalogue has moved it forward.
    return normalizeOpencodeModel(model, this.defaults().model);
  }

  protected buildConfig(input: OpencodeConfigInput): Record<string, unknown> {
    return buildOpencodeConfig(input);
  }
}
