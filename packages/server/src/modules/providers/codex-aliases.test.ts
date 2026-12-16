import { describe, it, expect } from 'vitest';
import { codexFamilyOf, newestCodexMember, parseCodexModelAlias } from './ids.js';
import { CodexProvider } from './codex.js';
import type { ModelCatalogue } from './catalogue.js';
import type { ExecHost } from '../exec-hosts/index.js';

/**
 * codex family aliases (docs/model-aliases.md, "codex"): `astra` / `sol` /
 * `luna` / `terra` resolve, per spawn, to the newest member the account on
 * the agent's host lists.
 */

const BUILTIN_IDS = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.6-luna'];
const REMOTE_IDS = ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna'];
const remote = { id: 'remote-1' } as unknown as ExecHost;

function fakeCatalogue(): ModelCatalogue {
  const view = (ids: string[]) => ids.map((value) => ({ value, label: value }));
  return {
    models: (_p: string, pinned: readonly { value: string }[]) =>
      BUILTIN_IDS.length ? view(BUILTIN_IDS) : pinned,
    modelsOnHost: (_p: string, h: ExecHost, pinned: readonly { value: string }[]) =>
      h === remote ? view(REMOTE_IDS) : pinned,
    defaultModel: () => 'builtin-default',
    defaultModelOnHost: (_p: string, h: ExecHost) => (h === remote ? 'remote-default' : 'builtin-default'),
  } as unknown as ModelCatalogue;
}

describe('codex alias helpers', () => {
  it('parses the four families and nothing else', () => {
    expect(parseCodexModelAlias('astra')).toBe('astra');
    expect(parseCodexModelAlias('Sol')).toBe('sol');
    expect(parseCodexModelAlias('luna')).toBe('luna');
    expect(parseCodexModelAlias('terra')).toBe('terra');
    expect(parseCodexModelAlias('gpt-6-astra')).toBeNull();
    expect(parseCodexModelAlias('opus')).toBeNull();
  });

  it('maps plain members to their family, never variants or other lines', () => {
    expect(codexFamilyOf('gpt-6-astra')).toBe('astra');
    expect(codexFamilyOf('gpt-6.1-terra')).toBe('terra');
    expect(codexFamilyOf('gpt-5.6-luna')).toBe('luna');
    expect(codexFamilyOf('gpt-5.5')).toBeNull();
    expect(codexFamilyOf('gpt-6-astra-mini')).toBeNull();
    expect(codexFamilyOf('astra')).toBeNull();
  });

  it('elects the newest member by version, not by list order', () => {
    expect(newestCodexMember(['gpt-6-astra', 'gpt-6.3-astra', 'gpt-6.2-astra'], 'astra')).toBe('gpt-6.3-astra');
    expect(newestCodexMember(['gpt-5.6-luna', 'gpt-6-luna'], 'luna')).toBe('gpt-6-luna');
    expect(newestCodexMember(['gpt-6-sol'], 'astra')).toBeNull();
  });
});

describe('CodexProvider.resolveModel', () => {
  it('resolves against the agent host\'s list; concrete ids pass through', () => {
    const p = new CodexProvider();
    p.useCatalogue(fakeCatalogue());
    expect(p.resolveModel('astra')).toBe('gpt-6.3-astra');
    expect(p.resolveModel('astra', remote)).toBe('gpt-6-astra');
    expect(p.resolveModel('sol', remote)).toBe('gpt-6.1-sol');
    expect(p.resolveModel('gpt-6-luna', remote)).toBe('gpt-6-luna');
  });

  it('an alias with no listed member falls back to the host default, never exec\'d as-is', () => {
    // No catalogue (cold boot, unreadable cache): the codex CLI would reject
    // `astra`, so the provider default runs instead.
    const unbound = new CodexProvider();
    expect(unbound.resolveModel('astra')).toBe(unbound.defaults().model);
    expect(unbound.resolveModel('astra')).not.toBe('astra');
  });

  it('lists one alias per family the account offers, labelled with its target', () => {
    const p = new CodexProvider();
    p.useCatalogue(fakeCatalogue());
    const onRemote = p.modelsOn(remote).slice(0, 4);
    expect(onRemote.map((m) => m.value)).toEqual(['astra', 'sol', 'luna', 'terra']);
    expect(onRemote[0]?.label).toBe('Astra — latest (gpt-6-astra)');
    expect(new CodexProvider().models().some((m) => m.value === 'astra')).toBe(false);
  });
});
