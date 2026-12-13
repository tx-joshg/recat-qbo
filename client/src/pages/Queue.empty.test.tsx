import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock('../state/AppContext', () => ({ useApp: () => ctx.value }));
vi.mock('./settings/AutopilotCard', () => ({ AutopilotQueueStatus: () => null }));

import Queue from './Queue';

const base = {
  session: { isInstanceAdmin: true },
  companiesLoaded: true,
  role: 'admin',
  accounts: [],
  tags: [],
  dryRun: false,
  tagsRequired: false,
  taxReadiness: null,
  toast: vi.fn(),
  refreshCompanies: vi.fn(),
  setPendingCount: vi.fn(),
};

function renderQueue() {
  return render(<MemoryRouter><Queue /></MemoryRouter>);
}

describe('Queue empty states', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => new Response(
      JSON.stringify(String(input).endsWith('/bank-accounts')
        ? []
        : { transactions: [], total: 0, nextCursor: null }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )));
  });

  it('prompts to connect a company when there is none, without the tax notice', () => {
    ctx.value = { ...base, activeCompany: null, activeCompanyId: null };
    renderQueue();
    expect(screen.getByText('No QuickBooks company connected')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect QuickBooks' })).toHaveAttribute('href', '/setup');
    expect(screen.queryByText(/tax availability/i)).toBeNull();
    expect(screen.queryByText('All caught up')).toBeNull();
  });

  it('says no holding accounts are selected instead of "All caught up"', async () => {
    ctx.value = {
      ...base,
      activeCompany: { id: 'c1', nickname: 'Co', holdingAccountIds: [], lastSyncedAt: null },
      activeCompanyId: 'c1',
    };
    renderQueue();
    expect(await screen.findByText('No holding accounts selected')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Choose holding accounts' })).toHaveAttribute('href', '/settings');
    expect(screen.queryByText('All caught up')).toBeNull();
  });
});
