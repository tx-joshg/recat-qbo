import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), toast: vi.fn() }));
vi.mock('../../lib/api', () => ({ digestPreference: { get: mocks.get, save: mocks.save } }));
vi.mock('../../state/AppContext', () => ({ useApp: () => ({ toast: mocks.toast }) }));
vi.mock('../../components/ui', () => ({
  ToggleSwitch: ({ on, onToggle }: { on: boolean; onToggle: () => void }) => (
    <button type="button" aria-pressed={on} onClick={onToggle}>digest</button>
  ),
}));
import DigestCard from './DigestCard';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('DigestCard', () => {
  it('shows the saved preference and turns the digest off', async () => {
    mocks.get.mockResolvedValue({ enabled: true });
    mocks.save.mockResolvedValue({ enabled: false });
    render(<DigestCard />);
    const toggle = await screen.findByRole('button', { name: 'digest' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(toggle);
    expect(mocks.save).toHaveBeenCalledWith(false);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-pressed', 'false'));
    expect(mocks.toast).toHaveBeenCalledWith('Daily digest off');
  });

  it('puts the switch back when saving fails', async () => {
    mocks.get.mockResolvedValue({ enabled: false });
    mocks.save.mockRejectedValue(new Error('nope'));
    render(<DigestCard />);
    const toggle = await screen.findByRole('button', { name: 'digest' });
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-pressed', 'false'));
    expect(mocks.toast).toHaveBeenCalledWith("Couldn't save your digest setting");
  });
});
