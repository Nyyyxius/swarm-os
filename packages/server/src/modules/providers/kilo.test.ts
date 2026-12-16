import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Contract test for the kilo adapter.
 *
 * The shared mechanics (phases, cleanup, sweep, SSH env file, `Session` wiring)
 * are covered by `opencode.test.ts`, which runs the same base class. What is
 * frozen here is what makes kilo KILO — each of these, wrong, gives an agent
 * that boots and looks healthy:
 *   1. the `KILO_*` env names (the CLI ignores `OPENCODE_*` silently, K1);
 *   2. the declared `kilo-gateway` provider (the built-in one needs a browser
 *      sign-in, K5), with the window and prices of the model in it (K8);
 *   3. the switches: no daemon, no telemetry, no default plugins (K10);
 *   4. a control-plane port window that does not overlap opencode's.
 *
 * THE BINARY IS NEVER LAUNCHED: `scripts/verify-kilo.ts` does that.
 */

const probeState = vi.hoisted(() => ({
  value: { available: true, version: '7.9.0' } as {
    available: boolean;
    reason?: string;
    version?: string;
  },
}));

vi.mock('./probe.js', () => ({
  PROBE_DEFAULT_TIMEOUT_MS: 5_000,
  probeCliBinary: () => Promise.resolve(probeState.value),
}));

import { ModelCatalogue } from './catalogue.js';
import { BUILTIN_PROVIDER_DEFAULT_MODELS } from './ids.js';
import {
  bareKiloModel,
  buildKiloConfig,
  KILO_CONTROL_PORT_BASE,
  KILO_GATEWAY_BASE_URL,
  KiloProvider,
  SWARM_KILO_KEY_ENV,
} from './kilo.js';
import { OPENCODE_CONTROL_PORT_COUNT } from './opencode-family.js';
import { OPENCODE_CONTROL_PORT_BASE } from './opencode.js';
import { IDENTITY_PATH_MAPPER, type PreparedSpawn, type ProviderProbeContext } from './types.js';

const KEY = 'kilo-jwt-test';

let tmp: string;
let savedEnv: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-kilo-'));
  savedEnv = process.env[SWARM_KILO_KEY_ENV];
  delete process.env[SWARM_KILO_KEY_ENV];
  probeState.value = { available: true, version: '7.9.0' };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  if (savedEnv === undefined) delete process.env[SWARM_KILO_KEY_ENV];
  else process.env[SWARM_KILO_KEY_ENV] = savedEnv;
});

const withKey = (key: string | null = KEY): KiloProvider =>
  new KiloProvider({ getKiloApiKey: () => key });

function spawn(provider: KiloProvider, model = 'anthropic/claude-opus-5'): PreparedSpawn {
  const { configDir } = provider.prepareSessionConfig({
    sessionId: 'sess-1',
    orchestratorId: 'orch-1',
    cwd: tmp,
    transport: 'local',
    paths: IDENTITY_PATH_MAPPER,
    preamble: 'ROLE',
    runtimeRoot: tmp,
  });
  provider.writeMcpConfig({
    runtimeDir: tmp,
    orchestratorId: 'orch-1',
    sessionId: 'sess-1',
    sessionSecret: 'secret-abc',
    mcpHost: '127.0.0.1',
    mcpPort: 8788,
    configDir,
    paths: IDENTITY_PATH_MAPPER,
  });
  return provider.buildSpawn({
    model,
    effort: 'high',
    permissionMode: 'bypassPermissions',
    initialPrompt: 'TASK',
    preamble: 'ROLE',
    resumeNotice: null,
    cwd: tmp,
    configDir,
    mcpConfigPath: null,
    paths: IDENTITY_PATH_MAPPER,
  });
}

const inlineConfig = (s: PreparedSpawn): Record<string, unknown> =>
  JSON.parse(s.secretEnv!.KILO_CONFIG_CONTENT!) as Record<string, unknown>;

describe('kilo adapter — buildSpawn', () => {
  it('drives the TUI of the family, under the declared gateway provider', () => {
    const s = spawn(withKey());
    expect(s.command).toBe('kilo');
    expect(s.args).toEqual([
      '--auto',
      '--port',
      String(KILO_CONTROL_PORT_BASE),
      '--hostname',
      '127.0.0.1',
      '--model',
      'kilo-gateway/anthropic/claude-opus-5',
      '--prompt',
      'TASK',
    ]);
  });

  it('names every variable KILO_*, turns the unwanted features off, and exposes nothing', () => {
    const s = spawn(withKey());
    expect(s.env).toEqual({});
    expect(Object.keys(s.secretEnv!).sort()).toEqual([
      'KILO_API_KEY',
      'KILO_CONFIG_CONTENT',
      'KILO_DISABLE_AUTOUPDATE',
      'KILO_DISABLE_DEFAULT_PLUGINS',
      'KILO_NO_DAEMON',
      'KILO_SERVER_PASSWORD',
      'KILO_SERVER_USERNAME',
      'KILO_TELEMETRY_LEVEL',
      'TERM',
      'XDG_CACHE_HOME',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_STATE_HOME',
    ]);
    expect(s.secretEnv).toMatchObject({
      KILO_API_KEY: KEY,
      KILO_NO_DAEMON: '1',
      KILO_TELEMETRY_LEVEL: 'off',
      KILO_DISABLE_DEFAULT_PLUGINS: '1',
      XDG_DATA_HOME: path.join(tmp, 'kilo', 'sess-1', 'data'),
    });
    // The key has its own variable; the config only names it.
    expect(s.secretEnv!.KILO_CONFIG_CONTENT).not.toContain(KEY);
    expect(s.args.join(' ')).not.toContain(KEY);
  });

  it('writes the role, the permission, team-comms and the gateway into the config', () => {
    expect(inlineConfig(spawn(withKey()))).toMatchObject({
      $schema: 'https://app.kilo.ai/config.json',
      model: 'kilo-gateway/anthropic/claude-opus-5',
      instructions: [path.join(tmp, 'kilo', 'sess-1', 'SWARM_ROLE.md')],
      permission: 'allow',
      mcp: { team: { type: 'remote', url: 'http://127.0.0.1:8788/mcp/orch-1/secret-abc' } },
      enabled_providers: ['kilo-gateway'],
      provider: {
        'kilo-gateway': {
          env: ['KILO_API_KEY'],
          options: { baseURL: KILO_GATEWAY_BASE_URL },
        },
      },
    });
  });

  it('refuses to spawn without a key: the CLI would fall back to anonymous calls', () => {
    expect(() => spawn(withKey(null))).toThrow(/Settings → KILO/);
  });

  it('prefers the stored key to the server env var, which is only a fallback', () => {
    process.env[SWARM_KILO_KEY_ENV] = 'from-env';
    expect(spawn(withKey()).secretEnv!.KILO_API_KEY).toBe(KEY);
    expect(spawn(withKey(null)).secretEnv!.KILO_API_KEY).toBe('from-env');
  });
});

describe('kilo adapter — model ids and metadata', () => {
  it('accepts the bare id, our prefix and the spelling of the Kilo docs', () => {
    for (const typed of ['x-ai/grok-4.5', 'kilo/x-ai/grok-4.5', ' kilo-gateway/x-ai/grok-4.5 ']) {
      expect(bareKiloModel(typed)).toBe('x-ai/grok-4.5');
    }
    // Only a whole first segment is a prefix.
    expect(bareKiloModel('kilo-auto/frontier')).toBe('kilo-auto/frontier');
    expect(bareKiloModel('  ')).toBe(BUILTIN_PROVIDER_DEFAULT_MODELS.kilo);
  });

  it('declares the window and prices of the model from the live catalogue', async () => {
    const payload = {
      kilo: {
        models: {
          'z-ai/glm-5.4': {
            id: 'z-ai/glm-5.4',
            name: 'GLM 5.4',
            release_date: '2026-11-01',
            tool_call: true,
            modalities: { input: ['text'], output: ['text'] },
            limit: { context: 100_000, output: 64_000 },
            cost: { input: 1, output: 3, cache_read: 0.2 },
          },
        },
      },
    };
    const catalogue = new ModelCatalogue({
      fetchImpl: (async () => new Response(JSON.stringify(payload))) as unknown as typeof fetch,
      env: {},
    });
    await catalogue.resolve(1_000);
    const provider = withKey();
    provider.useCatalogue(catalogue);
    const declared = inlineConfig(spawn(provider, 'z-ai/glm-5.4')).provider as Record<
      string,
      { models: unknown }
    >;
    expect(declared['kilo-gateway']!.models).toEqual({
      'z-ai/glm-5.4': {
        name: 'z-ai/glm-5.4',
        limit: { context: 100_000, output: 20_000 },
        cost: { input: 1, output: 3, cache_read: 0.2 },
      },
    });
  });

  it('declares neither when they are unknown, rather than a made-up number', () => {
    const config = buildKiloConfig({
      model: 'kilo-gateway/some/unknown',
      instructionsPath: null,
      mcpUrl: null,
    });
    expect(config.provider).toMatchObject({
      'kilo-gateway': { models: { 'some/unknown': { name: 'some/unknown' } } },
    });
    expect(JSON.stringify(config)).not.toMatch(/"limit"|"cost"/);
  });
});

describe('kilo adapter — control plane', () => {
  it('has a port window that cannot meet the one of opencode', () => {
    const kiloEnd = KILO_CONTROL_PORT_BASE + OPENCODE_CONTROL_PORT_COUNT;
    const opencodeEnd = OPENCODE_CONTROL_PORT_BASE + OPENCODE_CONTROL_PORT_COUNT;
    expect(kiloEnd <= OPENCODE_CONTROL_PORT_BASE || opencodeEnd <= KILO_CONTROL_PORT_BASE).toBe(true);
  });
});

describe('kilo adapter — probe', () => {
  const ctx = { transport: 'local', config: {} } as unknown as ProviderProbeContext;

  it('tells a missing binary, a missing key and an unreadable key apart', async () => {
    expect(await withKey().probe(ctx)).toEqual({ available: true, version: '7.9.0' });

    const noKey = await withKey(null).probe(ctx);
    expect(noKey).toMatchObject({ available: false, version: '7.9.0' });
    expect(noKey.reason).toMatch(/no Kilo API key/);

    const broken = new KiloProvider({
      getKiloApiKey: () => {
        throw new Error('db is locked');
      },
    });
    expect((await broken.probe(ctx)).reason).toMatch(/could not be read: db is locked/);

    probeState.value = { available: false };
    expect((await withKey().probe(ctx)).reason).toMatch(/npm i -g @kilocode\/cli/);
  });
});
