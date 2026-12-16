/**
 * One API key an agent provider spawns with — the panel behind OPENROUTER
 * (`opencode`) and KILO (`kilo`) in the settings drawer.
 *
 * Mounted in `SettingsDrawer` right after AUTHENTICATION, which is the other
 * credential panel. They are NOT the same kind of secret and the help text says
 * so: X-AUTH-TOKEN is the operator's own token and never leaves this browser,
 * these are stored on the server (`instance_settings`) because the AGENTS need
 * them.
 *
 * Masking follows the plugin-password mechanic (`PluginConfigForm`):
 *  - the server sends the sentinel '•••' when a key is stored, never the key;
 *  - saving with the field still on the sentinel keeps the stored key, so an
 *    operator who opens the drawer to change the accent cannot wipe a
 *    credential by touching nothing;
 *  - REMOVE (or an emptied field) sends `null`, which is the only way to
 *    delete — the sentinel alone cannot express deletion.
 *
 * Why it lives in the settings row rather than an env var: this deployment runs
 * continuously and is never recreated for a config change. The key applies to
 * the NEXT spawn, and the provider's availability verdict re-evaluates on its
 * own 60 s poll — which is what the help text promises the operator.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useInstanceSettings } from '../../hooks/useInstanceSettings';

/** Same sentinel as the server (`plugins/config-schema.ts`) and PluginConfigForm. */
const PASSWORD_SENTINEL = '•••';

export interface ProviderKeySectionProps {
  /** Settings field, server name included in the PATCH. */
  field: 'openrouterApiKey' | 'kiloApiKey';
  /** Vendor as the operator knows it — used by the SHOW/HIDE labels. */
  vendor: string;
  heading: string;
  inputId: string;
  label: string;
  placeholder: string;
  /** Not plain "SAVE": several credential panels share the drawer, and identical
   * buttons are an operator picking the wrong secret. */
  saveLabel: string;
  /** Provider that reads as unavailable without the key. */
  provider: string;
  help: ReactNode;
}

export function ProviderKeySection({
  field,
  vendor,
  heading,
  inputId,
  label,
  placeholder,
  saveLabel,
  provider,
  help,
}: ProviderKeySectionProps) {
  const { settings, setSettings } = useInstanceSettings();
  const stored = settings[field] ?? null;
  const configured = stored !== null;
  const [value, setValue] = useState<string>(stored ?? '');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [show, setShow] = useState(false);

  // Re-sync when the server view changes (first reconcile, cross-tab storage
  // event, another panel's PATCH). Skipped while the operator is typing in it —
  // same guard as the instance-label input.
  useEffect(() => {
    if (document.activeElement?.id === inputId) return;
    setValue(stored ?? '');
  }, [stored, inputId]);

  const trimmed = value.trim();
  const untouched = trimmed === (stored ?? '');

  async function commit(next: string | null): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await setSettings({ [field]: next });
      setSaved(true);
      setTimeout(() => setSaved(false), 1_500);
    } catch (err) {
      // Local, not the shared hook error: a rejected key must not read as an
      // appearance failure in the panel below.
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function handleSave(): void {
    if (untouched) return;
    // An emptied field is a deletion, not "leave it alone" — the operator wiped
    // a value they could see was there.
    void commit(trimmed.length === 0 ? null : trimmed);
  }

  function handleRemove(): void {
    setValue('');
    void commit(null);
  }

  return (
    <div className="drawer-section">
      <div className="h">{heading}</div>
      <div className="field">
        <label htmlFor={inputId}>{label}</label>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8 }}>
          <input
            id={inputId}
            type={show ? 'text' : 'password'}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onFocus={() => {
              // Clear the sentinel on focus: leaving '•••' in the box invites
              // the operator to append their key to three dots.
              if (value === PASSWORD_SENTINEL) setValue('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleSave();
              }
            }}
            placeholder={configured ? 'stored · type to replace' : placeholder}
            autoComplete="off"
            spellCheck={false}
          />
          <button
            type="button"
            className="btn ghost"
            onClick={() => setShow((s) => !s)}
            style={{ padding: '6px 10px' }}
            aria-label={`${show ? 'Hide' : 'Show'} ${vendor} key`}
          >
            {show ? 'HIDE' : 'SHOW'}
          </button>
        </div>
        <div className="field-help">
          {help} · stored server-side, never sent back to this page · applies to
          the next agent spawn, no restart
        </div>
      </div>

      <div className="field-help" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span className={`dot ${configured ? 'ok' : 'warn'}`} />
        {configured ? 'key configured' : `no key · ${provider} reads as unavailable`}
      </div>

      {error && <div className="field-warn">⚠ {error}</div>}

      <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
        <button
          type="button"
          className="btn primary"
          onClick={handleSave}
          disabled={busy || untouched}
        >
          {saved ? '✓ SAVED' : saveLabel}
        </button>
        {configured && (
          <button
            type="button"
            className="btn ghost"
            onClick={handleRemove}
            disabled={busy}
          >
            REMOVE
          </button>
        )}
      </div>
    </div>
  );
}
