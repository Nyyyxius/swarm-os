// SETTINGS ▸ HOSTS — hidden on a builtin-only instance, lists health, cap,
// fingerprint, binaries and issues otherwise, and CHECK NOW posts the check.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { api, type ExecHostView } from '../../api/client';
import { ExecHostsSection } from './ExecHostsSection';

const builtin: ExecHostView = {
  id: 'builtin',
  kind: 'local',
  builtin: true,
  enabled: true,
  target: null,
  maxAgents: null,
  liveAgents: 2,
  health: { state: 'ok', reason: null, at: 0, stale: true, details: null },
};

function remote(over: Partial<ExecHostView> = {}): ExecHostView {
  return {
    id: 'remote1',
    kind: 'ssh',
    builtin: false,
    enabled: true,
    target: 'agent@203.0.113.7',
    maxAgents: 2,
    liveAgents: 2,
    mount: '/mnt/exec/remote1',
    hostRoot: '/srv/exec',
    remotePorts: { mcp: 18787, hook: 18788 },
    hostKeyFingerprints: ['ED25519 SHA256:abc'],
    health: {
      state: 'degraded',
      reason: 'no gemini credentials',
      at: Date.now(),
      stale: false,
      details: {
        checkedAt: Date.now() - 5_000,
        latencyMs: 950,
        binaries: {
          claude: { path: '/usr/bin/claude', version: '2.1.0' },
          codex: { path: null, version: null },
        },
        mount: { hostWritable: true, serverToHost: true, hostToServer: true },
        tunnel: { mcp: '200', hook: '401' },
        seed: true,
        geminiOAuth: false,
        issues: ['gemini: no OAuth credentials'],
      },
    },
    ...over,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ExecHostsSection', () => {
  it('renders nothing with only the builtin host and a valid file', async () => {
    const spy = vi
      .spyOn(api, 'listExecHosts')
      .mockResolvedValue({ hosts: [builtin], fileError: null });
    const { container } = render(<ExecHostsSection />);
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  it('shows a file error even without remote hosts', async () => {
    vi.spyOn(api, 'listExecHosts').mockResolvedValue({
      hosts: [builtin],
      fileError: 'hosts[0].ssh.target: required',
    });
    render(<ExecHostsSection />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /exec-hosts\.json is invalid.*target: required/,
    );
  });

  it('lists health, cap, fingerprint, binaries and issues', async () => {
    vi.spyOn(api, 'listExecHosts').mockResolvedValue({
      hosts: [builtin, remote()],
      fileError: null,
    });
    render(<ExecHostsSection />);
    const card = await screen.findByTestId('exec-host-remote1');
    expect(card).toHaveTextContent('DEGRADED');
    expect(card).toHaveTextContent('no gemini credentials');
    expect(card).toHaveTextContent('2 / 2 · full');
    expect(card).toHaveTextContent('ED25519 SHA256:abc');
    expect(card).toHaveTextContent('claude 2.1.0');
    expect(card).toHaveTextContent('codex — not on PATH');
    expect(card).toHaveTextContent('gemini: no OAuth credentials');
    expect(card).toHaveTextContent(/5s ago · 950 ms/);
  });

  it('CHECK NOW posts the check and shows the new verdict', async () => {
    vi.spyOn(api, 'listExecHosts').mockResolvedValue({
      hosts: [builtin, remote()],
      fileError: null,
    });
    const down = remote({
      health: { state: 'down', reason: 'unreachable: timeout', at: 1, stale: false, details: null },
    });
    const spy = vi.spyOn(api, 'checkExecHost').mockResolvedValue(down);
    render(<ExecHostsSection />);
    const card = await screen.findByTestId('exec-host-remote1');
    fireEvent.click(card.querySelector('button')!);
    await waitFor(() => expect(spy).toHaveBeenCalledWith('remote1'));
    await waitFor(() =>
      expect(screen.getByTestId('exec-host-remote1')).toHaveTextContent('unreachable: timeout'),
    );
    expect(screen.getByTestId('exec-host-remote1')).toHaveTextContent('DOWN');
  });
});
