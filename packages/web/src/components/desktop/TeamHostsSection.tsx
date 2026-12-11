// packages/web/src/components/desktop/TeamHostsSection.tsx
//
// Exec hosts (docs/internal/plans/plan_exec_hosts.md §4.5, §6) — the EXEC
// HOSTS block of the CONFIG tab (desktop right panel and mobile agent sheet).
//
// Read side: the agent's host, the team's default host and its spawn-host
// allow-list. Write side: the allow-list only — the one team setting the
// server lets you change after creation (`PATCH /orchestrators/:id`), and only
// on a live team. Kept compact on purpose: one row of toggle pills.
//
// Renders NOTHING on an instance that declares no remote host, so the CONFIG
// tab of a local-only deployment is unchanged.

import { useEffect, useState } from 'react';
import { api, apiErrorMessage } from '../../api/client';
import { useExecHosts } from '../../hooks/useExecHosts';
import { hasRemoteHosts, resolveHostId, sameAllow } from '../../lib/execHosts';
import { ExecHostAllowPicker, allowListText } from '../ExecHostFields';
import type { ConfigTabTeam } from './ConfigTab';

interface Props {
  team: ConfigTabTeam;
  agentHost: string | undefined;
}

export default function TeamHostsSection({ team, agentHost }: Props) {
  const { hosts } = useExecHosts();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string[] | null>(team.execHostAllow ?? null);
  // What the server answered last — shown until the 3 s poll catches up.
  const [saved, setSaved] = useState<string[] | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const current = saved !== undefined ? saved : (team.execHostAllow ?? null);

  // A new team, or the poll bringing the server's value: drop the local echo.
  useEffect(() => {
    setSaved(undefined);
    setEditing(false);
    setError(null);
  }, [team.id]);
  useEffect(() => {
    if (saved !== undefined && sameAllow(saved, team.execHostAllow ?? null)) setSaved(undefined);
  }, [saved, team.execHostAllow]);

  if (!hasRemoteHosts(hosts)) return null;

  const canEdit = !!team.id && team.live !== false;

  async function save() {
    if (!team.id) return;
    setBusy(true);
    setError(null);
    try {
      const view = await api.patchOrchestrator(team.id, { execHostAllow: draft });
      setSaved(view.execHostAllow ?? null);
      setEditing(false);
    } catch (err) {
      // 400 UNKNOWN_EXEC_HOST, 404 (team no longer live) — readable as sent.
      setError(apiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="cfg-section">
      <div className="cfg-h">
        <span>EXEC HOSTS</span>
        {canEdit &&
          (editing ? (
            <span style={{ display: 'flex', gap: 6 }}>
              <button className="h-edit" onClick={() => setEditing(false)} disabled={busy}>
                CANCEL
              </button>
              <button
                className="h-edit"
                style={{ color: 'var(--amber)' }}
                disabled={busy || sameAllow(draft, current)}
                onClick={() => void save()}
              >
                {busy ? 'SAVING…' : 'SAVE'}
              </button>
            </span>
          ) : (
            <button
              className="h-edit"
              onClick={() => {
                setDraft(current);
                setError(null);
                setEditing(true);
              }}
            >
              EDIT
            </button>
          ))}
      </div>
      <div className="cfg-kv">
        <span className="k">AGENT HOST</span>
        <span className="v">{agentHost ?? 'builtin'}</span>
        <span className="k">TEAM HOST</span>
        <span className="v">
          {resolveHostId(team.execHost, team.roleExecHost)}
          {!team.execHost && (
            <span style={{ marginLeft: 8, color: 'var(--text-mute)' }}>
              {team.roleExecHost ? '// from role' : '// default'}
            </span>
          )}
        </span>
        <span className="k">SPAWN HOSTS</span>
        <span className="v">
          {editing ? (
            <ExecHostAllowPicker
              value={draft}
              hosts={hosts}
              onChange={setDraft}
              inheritLabel="role's"
            />
          ) : (
            allowListText(current, "role's list")
          )}
        </span>
      </div>
      {editing && (
        <div className="field-help" style={{ marginTop: 6 }}>
          hosts the lead may spawn workers on besides its own (team.spawn_worker)
        </div>
      )}
      {error && (
        <div className="field-warn" role="alert">
          ⚠ {error}
        </div>
      )}
    </div>
  );
}
