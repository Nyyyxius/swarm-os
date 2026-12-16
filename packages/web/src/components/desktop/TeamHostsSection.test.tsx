// CONFIG ▸ EXEC HOSTS — the team's spawn-host allow-list, PATCHed live.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { api, type ExecHostView, type OrchestratorView } from '../../api/client';
import TeamHostsSection from './TeamHostsSection';
import type { ConfigTabTeam } from './ConfigTab';

function h(id: string, builtin = false): ExecHostView {
  return {
    id,
    kind: builtin ? 'local' : 'ssh',
    builtin,
    enabled: true,
    target: null,
    maxAgents: null,
    liveAgents: 0,
    health: { state: 'ok', reason: null, at: 0, stale: false, details: null },
  };
}

const team: ConfigTabTeam = {
  id: 'o1',
  model: 'm',
  effort: 'high',
  permissionMode: 'default',
  cwd: '/',
  leadPrompt: null,
  leadPreamble: null,
  workerPreamble: null,
  execHost: 'remote1',
  execHostAllow: null,
  roleExecHost: null,
  live: true,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TeamHostsSection', () => {
  it('renders nothing without remote hosts', async () => {
    const spy = vi
      .spyOn(api, 'listExecHosts')
      .mockResolvedValue({ hosts: [h('builtin', true)], fileError: null });
    const { container } = render(<TeamHostsSection team={team} agentHost={undefined} />);
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  it('shows hosts and PATCHes the edited allow-list', async () => {
    vi.spyOn(api, 'listExecHosts').mockResolvedValue({
      hosts: [h('builtin', true), h('remote1')],
      fileError: null,
    });
    const patch = vi
      .spyOn(api, 'patchOrchestrator')
      .mockResolvedValue({ execHostAllow: ['builtin'] } as unknown as OrchestratorView);
    render(<TeamHostsSection team={team} agentHost="remote1" />);
    await screen.findByText('EXEC HOSTS');
    expect(screen.getByText("role's list")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'EDIT' }));
    fireEvent.click(screen.getByRole('button', { name: 'builtin' }));
    fireEvent.click(screen.getByRole('button', { name: 'SAVE' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('o1', { execHostAllow: ['builtin'] }));
    expect(await screen.findByText('builtin')).toBeInTheDocument();
  });

  it('offers no EDIT on a stopped team', async () => {
    vi.spyOn(api, 'listExecHosts').mockResolvedValue({
      hosts: [h('builtin', true), h('remote1')],
      fileError: null,
    });
    render(<TeamHostsSection team={{ ...team, live: false }} agentHost={undefined} />);
    await screen.findByText('EXEC HOSTS');
    expect(screen.queryByRole('button', { name: 'EDIT' })).toBeNull();
  });
});
