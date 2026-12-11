/**
 * Exec hosts — `useExecHosts`. The two properties the surfaces rely on: an
 * older server (no route) yields an EMPTY list, which hides every host
 * control; and `check(id)` splices the refreshed view into the list.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useExecHosts } from './useExecHosts';
import { api, type ExecHostView } from '../api/client';

function host(over: Partial<ExecHostView> = {}): ExecHostView {
  return {
    id: 'remote1',
    kind: 'ssh',
    builtin: false,
    enabled: true,
    target: 'agent@203.0.113.7',
    maxAgents: null,
    liveAgents: 0,
    health: { state: 'down', reason: 'unreachable', at: 0, stale: true, details: null },
    ...over,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useExecHosts', () => {
  it('loads hosts and the file error', async () => {
    vi.spyOn(api, 'listExecHosts').mockResolvedValue({ hosts: [host()], fileError: 'bad json' });
    const { result } = renderHook(() => useExecHosts());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.hosts.map((h) => h.id)).toEqual(['remote1']);
    expect(result.current.fileError).toBe('bad json');
  });

  it('an older server without the route leaves the list empty', async () => {
    vi.spyOn(api, 'listExecHosts').mockRejectedValue(new Error('HTTP 404 GET /exec-hosts'));
    const { result } = renderHook(() => useExecHosts());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.hosts).toEqual([]);
    expect(result.current.error).toMatch(/404/);
  });

  it('check(id) posts the check and replaces that host only', async () => {
    const other = host({ id: 'remote2' });
    vi.spyOn(api, 'listExecHosts').mockResolvedValue({ hosts: [host(), other], fileError: null });
    const ok = host({ health: { state: 'ok', reason: null, at: 1, stale: false, details: null } });
    const spy = vi.spyOn(api, 'checkExecHost').mockResolvedValue(ok);
    const { result } = renderHook(() => useExecHosts());
    await waitFor(() => expect(result.current.hosts).toHaveLength(2));
    await act(async () => {
      await result.current.check('remote1');
    });
    expect(spy).toHaveBeenCalledWith('remote1');
    expect(result.current.hosts[0]!.health.state).toBe('ok');
    expect(result.current.hosts[1]).toBe(other);
  });
});
