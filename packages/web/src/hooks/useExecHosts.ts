/**
 * Exec hosts (docs/internal/plans/plan_exec_hosts.md §6) — the host list for
 * the selectors and the SETTINGS ▸ HOSTS panel.
 *
 * Same `{ data, loading, error, refresh }` contract as `useProviders`, and the
 * same "no interval poll, `refresh()` on dialog open" stance: hosts are
 * declared in a file on the server and change rarely, while their health is a
 * cached verdict the panel can force with `check(id)`.
 *
 * A server that predates exec hosts has no `/exec-hosts` route: the fetch
 * fails, `hosts` stays `[]`, and every host control hides itself
 * (`hasRemoteHosts`) — the UI then looks exactly as it did before.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, apiErrorMessage, type ExecHostView } from '../api/client';

interface State {
  hosts: ExecHostView[];
  /** `exec-hosts.json` is invalid on the server (last good version kept). */
  fileError: string | null;
  loading: boolean;
  error: string | null;
}

const EMPTY: State = { hosts: [], fileError: null, loading: true, error: null };

export function useExecHosts(): State & {
  refresh: () => Promise<void>;
  /** `POST /exec-hosts/:id/check`, then splice the fresh view into `hosts`. */
  check: (id: string) => Promise<void>;
} {
  const [state, setState] = useState<State>(EMPTY);
  // Unmount guard: dialogs mount this hook and may close mid-request.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const r = await api.listExecHosts();
      if (!alive.current) return;
      setState({
        hosts: Array.isArray(r?.hosts) ? r.hosts : [],
        fileError: r?.fileError ?? null,
        loading: false,
        error: null,
      });
    } catch (err) {
      if (!alive.current) return;
      // Keep what we had: a transient failure must not make the host
      // selector vanish from a dialog the operator is filling in.
      setState((s) => ({ ...s, loading: false, error: apiErrorMessage(err) }));
    }
  }, []);

  const check = useCallback(async (id: string) => {
    const view = await api.checkExecHost(id);
    if (!alive.current) return;
    setState((s) => ({
      ...s,
      hosts: s.hosts.map((h) => (h.id === view.id ? view : h)),
    }));
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { ...state, refresh, check };
}
