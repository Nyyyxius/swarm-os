// packages/web/src/components/desktop/ExecHostsSection.tsx
//
// SETTINGS ▸ HOSTS — exec hosts (docs/internal/plans/plan_exec_hosts.md §6).
//
// Read-only on purpose (§4.1): hosts are declared in `<dataDir>/exec-hosts.json`
// on the server, next to the key and the mount they need — an operator action,
// not a UI one. What this panel offers is the verdict and what it is based on:
// health + reason, live agents against the cap, the pinned host-key
// fingerprint, the last check, binaries and versions, the issues list, and a
// CHECK NOW that forces the full check (`POST /exec-hosts/:id/check`).
//
// Hidden on an instance with only the built-in host and a valid file, so a
// local-only deployment's SETTINGS drawer is unchanged.

import { useState } from 'react';
import { apiErrorMessage, type ExecHostView } from '../../api/client';
import { useExecHosts } from '../../hooks/useExecHosts';
import { formatRelative } from '../../lib/format';
import {
  binariesSummary,
  capacityLabel,
  hasRemoteHosts,
  healthTone,
  isAtCapacity,
} from '../../lib/execHosts';

export function ExecHostsSection() {
  const { hosts, fileError, check } = useExecHosts();
  if (!hasRemoteHosts(hosts) && !fileError) return null;

  return (
    <div className="drawer-section">
      <div className="h">HOSTS</div>
      {fileError && (
        <div className="field-warn" role="alert">
          ⚠ exec-hosts.json is invalid — the last valid version is in use: {fileError}
        </div>
      )}
      {hosts.map((h) => (
        <HostCard key={h.id} host={h} onCheck={() => check(h.id)} />
      ))}
      <div className="field-help">
        declared in <code>exec-hosts.json</code> in the server&apos;s data directory · read-only
        here
      </div>
    </div>
  );
}

function HostCard({ host: h, onCheck }: { host: ExecHostView; onCheck: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tone = healthTone(h.health.state, h.enabled);
  const d = h.health.details;
  const label = !h.enabled
    ? 'DISABLED'
    : h.health.state === 'unknown'
      ? 'NOT CHECKED'
      : h.health.state.toUpperCase();

  async function runCheck() {
    setBusy(true);
    setError(null);
    try {
      await onCheck();
    } catch (err) {
      setError(apiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-testid={`exec-host-${h.id}`}
      style={{ border: '1px solid var(--border)', padding: 10, display: 'grid', gap: 8 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span className={`dot ${tone}`} />
        <span style={{ color: 'var(--text)', fontWeight: 600 }}>{h.id}</span>
        <span className={`chip ${tone}`}>{label}</span>
        {h.health.stale && h.kind !== 'local' && (
          <span className="chip stopped" title="last full check older than its 60 s TTL">
            STALE
          </span>
        )}
        <span style={{ flex: 1 }} />
        {/* A local host has no link to check: nothing to force. */}
        {h.kind !== 'local' && (
          <button
            type="button"
            className="btn ghost"
            style={{ padding: '4px 10px' }}
            disabled={busy}
            onClick={() => void runCheck()}
          >
            {busy ? 'CHECKING…' : 'CHECK NOW'}
          </button>
        )}
      </div>

      {h.health.reason && (
        <div
          className="field-help"
          style={{ color: tone === 'bad' ? 'var(--bad)' : 'var(--warn)' }}
        >
          {h.health.reason}
        </div>
      )}

      <div className="cfg-kv" style={{ gridTemplateColumns: '92px 1fr' }}>
        <span className="k">TARGET</span>
        <span className="v">{h.target ?? (h.builtin ? 'this server' : '—')}</span>
        <span className="k">AGENTS</span>
        <span className="v" style={isAtCapacity(h) ? { color: 'var(--warn)' } : undefined}>
          {capacityLabel(h)}
          {h.maxAgents == null ? ' · no cap' : isAtCapacity(h) ? ' · full' : ''}
        </span>
        {h.kind !== 'local' && (
          <>
            <span className="k">LAST CHECK</span>
            <span className="v" title={d ? new Date(d.checkedAt).toLocaleString() : undefined}>
              {d ? `${formatRelative(d.checkedAt)} · ${d.latencyMs} ms` : 'never'}
            </span>
          </>
        )}
        {h.mount && (
          <>
            <span className="k">MOUNT</span>
            <span className="v">
              {h.mount}
              {h.hostRoot ? ` → ${h.hostRoot}` : ''}
            </span>
          </>
        )}
        {h.hostKeyFingerprints && (
          <>
            <span className="k">HOST KEY</span>
            <span className="v">
              {h.hostKeyFingerprints.length > 0
                ? h.hostKeyFingerprints.map((f) => <div key={f}>{f}</div>)
                : 'not pinned yet (first connection)'}
            </span>
          </>
        )}
        {d && binariesSummary(d.binaries).length > 0 && (
          <>
            <span className="k">BINARIES</span>
            <span className="v">
              {binariesSummary(d.binaries).map((b) => (
                <div key={b.name} style={b.found ? undefined : { color: 'var(--text-mute)' }}>
                  {b.name} {b.found ? (b.version ?? '?') : '— not on PATH'}
                </div>
              ))}
            </span>
          </>
        )}
        {d && h.mount && (
          <>
            <span className="k">LINKS</span>
            <span className="v">
              mount{' '}
              {d.mount.serverToHost && d.mount.hostToServer && d.mount.hostWritable
                ? 'ok'
                : 'broken'}
              {' · '}mcp {d.tunnel.mcp ?? '?'} · hook {d.tunnel.hook ?? '?'}
              {' · '}seed {d.seed ? 'yes' : 'no'}
            </span>
          </>
        )}
      </div>

      {d && d.issues.length > 0 && (
        <ul style={{ margin: 0, paddingLeft: 16, display: 'grid', gap: 2 }}>
          {d.issues.map((i) => (
            <li key={i} className="field-help" style={{ color: 'var(--warn)' }}>
              {i}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <div className="field-warn" role="alert">
          ⚠ {error}
        </div>
      )}
    </div>
  );
}
