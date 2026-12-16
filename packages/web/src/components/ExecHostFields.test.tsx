import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ExecHostView } from '../api/client';
import { ExecHostAllowPicker, ExecHostSelect, HostBadge, allowListText } from './ExecHostFields';

function h(id: string, over: Partial<ExecHostView> = {}): ExecHostView {
  return {
    id,
    kind: 'ssh',
    builtin: false,
    enabled: true,
    target: null,
    maxAgents: null,
    liveAgents: 0,
    health: { state: 'ok', reason: null, at: 0, stale: false, details: null },
    ...over,
  };
}

describe('HostBadge', () => {
  it('renders nothing for builtin or absent hosts', () => {
    const { container, rerender } = render(<HostBadge execHost={undefined} />);
    expect(container.firstChild).toBeNull();
    rerender(<HostBadge execHost="builtin" />);
    expect(container.firstChild).toBeNull();
    rerender(<HostBadge execHost="remote1" />);
    expect(container).toHaveTextContent('REMOTE1');
  });
});

describe('ExecHostSelect', () => {
  it('keeps a stored host the server no longer declares, and disables a disabled host', () => {
    render(
      <ExecHostSelect
        id="x"
        value="gone"
        hosts={[h('remote1', { enabled: false })]}
        onChange={() => undefined}
        inheritLabel="(inherit)"
      />,
    );
    expect(
      screen.getByRole('option', { name: /gone · unknown to this server/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /remote1 · disabled/ })).toBeDisabled();
  });
});

describe('ExecHostAllowPicker', () => {
  it('toggles hosts and offers INHERIT only when asked', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ExecHostAllowPicker
        value={null}
        hosts={[h('a'), h('b')]}
        onChange={onChange}
        inheritLabel="role's"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'b' }));
    expect(onChange).toHaveBeenLastCalledWith(['b']);
    rerender(<ExecHostAllowPicker value={['b']} hosts={[h('a'), h('b')]} onChange={onChange} />);
    expect(screen.queryByRole('button', { name: /role's/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /b/ }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('allowListText tells inherit from own-host-only', () => {
    expect(allowListText(null, 'role')).toBe('role');
    expect(allowListText([], 'role')).toBe('own host only');
    expect(allowListText(['a', 'b'], 'role')).toBe('a, b');
  });
});
