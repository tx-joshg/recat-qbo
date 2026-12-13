import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), toast: vi.fn() }));
vi.mock('../lib/api', () => ({ digestPreference: { get: mocks.get, save: mocks.save } }));
vi.mock('../state/AppContext', () => ({ useApp: () => ({ toast: mocks.toast }) }));
import DigestMenuToggle from './DigestMenuToggle';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('DigestMenuToggle', () => {
  it('shows the saved preference and turns the digest off', async () => {
    mocks.get.mockResolvedValue({ enabled: true });
    mocks.save.mockResolvedValue({ enabled: false });
    render(<DigestMenuToggle padding="0" />);
    const row = await screen.findByRole('menuitemcheckbox', { name: /daily digest email/i });
    expect(row).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(row);
    expect(mocks.save).toHaveBeenCalledWith(false);
    await waitFor(() => expect(row).toHaveAttribute('aria-checked', 'false'));
    expect(mocks.toast).toHaveBeenCalledWith('Daily digest off');
  });

  it('puts the switch back when saving fails', async () => {
    mocks.get.mockResolvedValue({ enabled: false });
    mocks.save.mockRejectedValue(new Error('nope'));
    render(<DigestMenuToggle padding="0" />);
    const row = await screen.findByRole('menuitemcheckbox', { name: /daily digest email/i });
    await userEvent.click(row);
    await waitFor(() => expect(row).toHaveAttribute('aria-checked', 'false'));
    expect(mocks.toast).toHaveBeenCalledWith("Couldn't save your digest setting");
  });

  it('renders nothing when the preference cannot be loaded', async () => {
    mocks.get.mockRejectedValue(new Error('offline'));
    const { container } = render(<DigestMenuToggle padding="0" />);
    await waitFor(() => expect(mocks.get).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
