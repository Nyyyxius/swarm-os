import { describe, it, expect } from 'vitest';
import type { ExecHostView } from '../api/client';
import {
  binariesSummary,
  capacityLabel,
  hasRemoteHosts,
  healthTone,
  hostBadgeLabel,
  hostOptionLabel,
  isAtCapacity,
  resolveHostId,
  sameAllow,
  toggleAllow,
} from './execHosts';

function host(over: Partial<ExecHostView> = {}): ExecHostView {
  return {
    id: 'remote1',
    kind: 'ssh',
    builtin: false,
    enabled: true,
    target: 'agent@203.0.113.7',
    maxAgents: 4,
    liveAgents: 1,
    health: { state: 'ok', reason: null, at: 0, stale: false, details: null },
    ...over,
  };
}

const builtin = host({
  id: 'builtin',
  kind: 'local',
  builtin: true,
  target: null,
  maxAgents: null,
});

describe('exec host helpers', () => {
  it('hasRemoteHosts is false for a builtin-only (or empty) list', () => {
    expect(hasRemoteHosts([])).toBe(false);
    expect(hasRemoteHosts([builtin])).toBe(false);
    expect(hasRemoteHosts([builtin, host()])).toBe(true);
  });

  it('resolveHostId follows session > team > role > builtin', () => {
    expect(resolveHostId('a', 'b', 'c')).toBe('a');
    expect(resolveHostId('', null, 'c')).toBe('c');
    expect(resolveHostId(undefined, '', null)).toBe('builtin');
    expect(resolveHostId()).toBe('builtin');
  });

  it('hostBadgeLabel hides builtin and absent hosts', () => {
    expect(hostBadgeLabel(undefined)).toBeNull();
    expect(hostBadgeLabel('builtin')).toBeNull();
    expect(hostBadgeLabel('remote1')).toBe('REMOTE1');
  });

  it('capacity: full at the cap, no cap means never full', () => {
    expect(isAtCapacity(host({ liveAgents: 4 }))).toBe(true);
    expect(isAtCapacity(host({ liveAgents: 3 }))).toBe(false);
    expect(isAtCapacity(builtin)).toBe(false);
    expect(capacityLabel(host({ liveAgents: 2 }))).toBe('2 / 4');
    expect(capacityLabel(builtin)).toBe('1');
  });

  it('option labels name the target and mark what blocks a spawn', () => {
    expect(hostOptionLabel(host())).toBe('remote1 · agent@203.0.113.7');
    expect(hostOptionLabel(builtin)).toBe('builtin (this server)');
    expect(
      hostOptionLabel(
        host({
          health: { state: 'down', reason: 'x', at: 0, stale: false, details: null },
          liveAgents: 4,
        }),
      ),
    ).toBe('remote1 · agent@203.0.113.7 · down, full');
    expect(hostOptionLabel(host({ enabled: false }))).toMatch(/· disabled$/);
  });

  it('healthTone maps onto the ok/warn/bad scale', () => {
    expect(healthTone('ok')).toBe('ok');
    expect(healthTone('degraded')).toBe('warn');
    expect(healthTone('down')).toBe('bad');
    expect(healthTone('ok', false)).toBe('stopped');
    expect(healthTone('unknown')).toBe('stopped');
  });

  it('toggleAllow starts from [] on inherit and may end empty (own host only)', () => {
    expect(toggleAllow(null, 'a')).toEqual(['a']);
    expect(toggleAllow(['a'], 'b')).toEqual(['a', 'b']);
    expect(toggleAllow(['a'], 'a')).toEqual([]);
  });

  it('sameAllow ignores order but tells inherit from an empty list', () => {
    expect(sameAllow(['a', 'b'], ['b', 'a'])).toBe(true);
    expect(sameAllow(null, undefined)).toBe(true);
    expect(sameAllow(null, [])).toBe(false);
    expect(sameAllow(['a'], ['a', 'b'])).toBe(false);
  });

  it('binariesSummary sorts and marks missing binaries', () => {
    expect(
      binariesSummary({
        codex: { path: null, version: null },
        claude: { path: '/usr/bin/claude', version: '2.1.0' },
      }),
    ).toEqual([
      { name: 'claude', found: true, version: '2.1.0' },
      { name: 'codex', found: false, version: null },
    ]);
    expect(binariesSummary(undefined)).toEqual([]);
  });
});
