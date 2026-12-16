// Connectors v2 — the shared connection list (RolesPage + RoleDialog).
//
// Pins what reaches the server:
//   1. adding a connection of a plugin type, filling its schema, serialises
//      it as a NEW connection (no id) with a fail-closed allow-list;
//   2. removing a connection drops it from the payload;
//   3. a connection whose provider is NOT registered is shown read-only and
//      sent back UNTOUCHED (pre-v2 RolesPage silently deleted it on save);
//   4. the allow-list warnings (open to everyone / nobody allowed).

import { describe, it, expect, vi, afterEach } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  ConnectorListEditor,
  draftsToConnectors,
  toDrafts,
  type ConnectorDraft,
} from './ConnectorListEditor';
import type { ConnectorTypeInfo, ConnectorView } from '../api/client';

const TYPES: ConnectorTypeInfo[] = [
  { type: 'discord', label: 'Discord', schema: null, builtin: true },
  {
    type: 'chat',
    label: 'Chat',
    builtin: false,
    apiVersion: 2,
    schema: {
      type: 'object',
      properties: {
        channel: { type: 'string', title: 'Channel' },
        token: { type: 'string', title: 'Token', format: 'password' },
      },
      required: ['channel'],
    },
  },
];

/** Controlled harness exposing the current drafts. */
function Harness({ initial, onState }: { initial: ConnectorView[]; onState: (d: ConnectorDraft[]) => void }) {
  const [drafts, setDrafts] = useState<ConnectorDraft[]>(() => toDrafts(initial));
  onState(drafts);
  return <ConnectorListEditor value={drafts} onChange={setDrafts} types={TYPES} />;
}

function mount(initial: ConnectorView[]) {
  let current: ConnectorDraft[] = [];
  render(<Harness initial={initial} onState={(d) => (current = d)} />);
  return () => current;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ConnectorListEditor', () => {
  it('adds a plugin connection, fills its schema, and serialises it fail-closed', () => {
    const state = mount([]);
    fireEvent.change(screen.getByLabelText('new connection type'), { target: { value: 'chat' } });
    fireEvent.click(screen.getByRole('button', { name: /ADD CONNECTION/ }));
    expect(screen.getAllByTestId('connector-card')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('connection label'), { target: { value: 'ops' } });
    fireEvent.change(screen.getByLabelText(/^Channel/), { target: { value: 'C-OPS' } });
    // Nobody allowed yet → visible warning.
    expect(screen.getByText(/Nobody is allowed yet/)).toBeTruthy();

    const r = draftsToConnectors(state(), TYPES);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual([
      expect.objectContaining({
        type: 'chat',
        label: 'ops',
        config: { channel: 'C-OPS' },
        access: {},
        enabled: true,
        approvals: true,
      }),
    ]);
    expect(r.value[0]!.id).toBeUndefined();
  });

  it('removes a connection', () => {
    const state = mount([
      { id: 'cn_a', type: 'chat', label: 'a', config: { channel: 'A' }, access: { allowedUserIds: 'U1' } },
      { id: 'cn_b', type: 'chat', label: 'b', config: { channel: 'B' }, access: { allowedUserIds: 'U1' } },
    ]);
    fireEvent.click(screen.getAllByRole('button', { name: 'remove connection' })[0]!);
    const r = draftsToConnectors(state(), TYPES);
    expect(r.ok && r.value.map((c) => c.id)).toEqual(['cn_b']);
  });

  it('keeps a connection whose provider is absent, read-only and untouched', () => {
    const orphan: ConnectorView = {
      id: 'cn_orphan',
      type: 'slack-bridge',
      label: 'old slack',
      config: { channel: '•••', botToken: '•••' },
      access: { allowAll: true },
    };
    const state = mount([orphan]);
    expect(screen.getByText(/is not registered/)).toBeTruthy();
    expect((screen.getByLabelText('connection label') as HTMLInputElement).disabled).toBe(true);
    const r = draftsToConnectors(state(), TYPES);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toHaveLength(1);
    expect(r.value[0]).toMatchObject({ id: 'cn_orphan', type: 'slack-bridge', config: orphan.config });
  });

  it('warns when a connection is open to everyone', () => {
    mount([{ id: 'cn_d', type: 'discord', config: { webhookUrl: 'https://x.test/h' }, access: { allowAll: true } }]);
    expect(screen.getByText(/ANY member of the channel/)).toBeTruthy();
  });

  it('the allow-list example matches the platform id format', () => {
    const types: ConnectorTypeInfo[] = [
      ...TYPES,
      { type: 'google_chat', label: 'Google Chat', builtin: false, apiVersion: 2, schema: { type: 'object', properties: {} } },
    ];
    render(
      <ConnectorListEditor
        value={toDrafts([
          { id: 'cn_d', type: 'discord', config: { webhookUrl: 'https://x.test/h' } },
          { id: 'cn_g', type: 'google_chat', config: {} },
          { id: 'cn_c', type: 'chat', config: { channel: 'C1' } },
        ])}
        onChange={() => {}}
        types={types}
      />,
    );
    const placeholders = screen.getAllByLabelText('allowed user ids').map((i) => (i as HTMLInputElement).placeholder);
    expect(placeholders).toEqual(['123456789012345678, …', '112233445566778899000, …', 'user id, …']);
  });

  it('shows why a connection is in error (provider failure reason)', () => {
    render(
      <ConnectorListEditor
        value={toDrafts([{ id: 'cn_s', type: 'chat', config: { channel: 'C1' }, access: { allowedUserIds: 'U1' } }])}
        onChange={() => {}}
        types={TYPES}
        status={{ cn_s: { teams: 1, statuses: { error: 1 }, errors: ['the bot token is invalid (invalid_auth)'] } }}
      />,
    );
    expect(screen.getByTestId('connector-error').textContent).toMatch(/bot token is invalid/);
  });

  it('refuses an incomplete connection with a message naming it', () => {
    const r = draftsToConnectors(
      toDrafts([{ type: 'chat', label: 'ops', config: {} }]),
      TYPES,
    );
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/^ops: required field/) });
    const d = draftsToConnectors(toDrafts([{ type: 'discord', config: { channelId: '1' } }]), TYPES);
    expect(d.ok).toBe(false);
  });
});
