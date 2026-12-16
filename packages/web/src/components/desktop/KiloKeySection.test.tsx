// packages/web/src/components/desktop/KiloKeySection.test.tsx
//
// The panel itself (masking, save, remove, errors) is covered through
// OpenRouterKeySection.test.tsx. What matters here is the WIRING: with both
// panels in one drawer, each must read and write its own key only.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { INSTANCE_SETTINGS_DEFAULTS, type InstanceSettingsPatch } from '../../api/client';

const setSettings = vi.fn<(p: InstanceSettingsPatch) => Promise<void>>(async () => undefined);

vi.mock('../../hooks/useInstanceSettings', () => ({
  useInstanceSettings: () => ({
    settings: { ...INSTANCE_SETTINGS_DEFAULTS, openrouterApiKey: '•••', kiloApiKey: null },
    loading: false,
    error: null,
    setSettings,
    resetSettings: async () => undefined,
    refresh: async () => undefined,
  }),
}));

const { KiloKeySection } = await import('./KiloKeySection');
const { OpenRouterKeySection } = await import('./OpenRouterKeySection');

beforeEach(() => {
  setSettings.mockClear();
  render(
    <>
      <OpenRouterKeySection />
      <KiloKeySection />
    </>,
  );
});

describe('KiloKeySection — beside the OpenRouter panel', () => {
  it('shows the state of its own key', () => {
    expect((screen.getByLabelText('KILO API KEY') as HTMLInputElement).value).toBe('');
    expect(screen.getByText(/no key · kilo reads as unavailable/)).toBeInTheDocument();
    expect(screen.getByText('key configured')).toBeInTheDocument();
  });

  it('saves its own key and nothing else', async () => {
    fireEvent.change(screen.getByLabelText('KILO API KEY'), { target: { value: ' jwt ' } });
    fireEvent.click(screen.getByRole('button', { name: 'SAVE KILO KEY' }));
    await waitFor(() => expect(setSettings).toHaveBeenCalledTimes(1));
    expect(setSettings).toHaveBeenCalledWith({ kiloApiKey: 'jwt' });
  });
});
