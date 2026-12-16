import { describe, it, expect } from 'vitest';
import { evaluateHostCheck } from './health.js';
import type { HostCheckOutput } from './ssh.js';

function out(over: Partial<HostCheckOutput> = {}, facts: Record<string, string> = {}): HostCheckOutput {
  return {
    complete: true,
    facts: {
      hostWrite: 'ok',
      serverMarker: 'ok',
      'tunnel.mcp': '404',
      'tunnel.hook': '404',
      ...facts,
    },
    binaries: { claude: { path: '/h/.local/bin/claude', version: '2.1.0' }, codex: { path: null, version: null } },
    seed: { userID: 'u' },
    ...over,
  };
}

const base = { serverWriteError: null, hostMarker: true as const, latencyMs: 120, now: 1 };

describe('evaluateHostCheck (§4.6)', () => {
  it('ok when every fact holds; details carry binaries, mount and tunnel', () => {
    const v = evaluateHostCheck({ ...base, output: out() });
    expect(v.state).toBe('ok');
    expect(v.reason).toBeNull();
    expect(v.details).toMatchObject({
      mount: { hostWritable: true, serverToHost: true, hostToServer: true },
      tunnel: { mcp: '404', hook: '404' },
      seed: true,
      geminiOAuth: false,
      issues: [],
    });
    expect(v.details.binaries.codex).toEqual({ path: null, version: null });
  });

  it.each([
    ['incomplete output', { output: out({ complete: false }) }, /^unreachable/],
    ['runtime not writable', { output: out({}, { hostWrite: 'fail' }) }, /^runtime-unwritable/],
    ['server write failed', { serverWriteError: 'EIO' }, /^mount-unavailable: EIO/],
    ['host does not see the server', { output: out({}, { serverMarker: 'missing' }) }, /^mount-mismatch/],
    ['server does not see the host', { hostMarker: 'ENOENT' }, /^mount-mismatch.*ENOENT/],
    ['dead forward', { output: out({}, { 'tunnel.hook': '000' }) }, /^tunnel-down: no answer on the hook forward/],
  ])('down: %s', (_l, over, reason) => {
    const v = evaluateHostCheck({ ...base, output: out(), ...over });
    expect(v.state).toBe('down');
    expect(v.reason).toMatch(reason);
  });

  it('degraded (usable) when no CLI, no curl or no seed', () => {
    const none = evaluateHostCheck({
      ...base,
      output: out({ binaries: { claude: { path: null, version: null } } }),
    });
    expect(none).toMatchObject({ state: 'degraded', reason: 'no provider CLI found on the host (bash -lc)' });
    const noCurl = evaluateHostCheck({
      ...base,
      output: out({ facts: { hostWrite: 'ok', serverMarker: 'ok', curl: 'missing' } }),
    });
    expect(noCurl.state).toBe('degraded');
    expect(noCurl.details.tunnel).toEqual({ mcp: null, hook: null });
    expect(evaluateHostCheck({ ...base, output: out({ seed: null }) }).state).toBe('degraded');
  });

  it('a fatal issue outranks the minor ones', () => {
    const v = evaluateHostCheck({ ...base, hostMarker: 'x', output: out({ seed: null }) });
    expect(v.state).toBe('down');
    expect(v.details.issues).toHaveLength(2);
  });
});
