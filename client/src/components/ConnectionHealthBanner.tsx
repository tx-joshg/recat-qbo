// App-wide banner for QuickBooks connections that need attention: repeated
// sync failures, or credentials that only a reconnect can fix. Background
// syncs back off quietly, so without this the only sign was the sync history
// at the bottom of Settings.

import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import type { CompanyDto } from '@recat/shared';
import { useApp } from '../state/AppContext';
import { fmtWhen } from '../pages/settings/format';

const REFRESH_MS = 5 * 60 * 1000;

export function connectionProblem(company: CompanyDto): string | null {
  const health = company.connectionHealth;
  if (!health || health.status !== 'attention' || company.disconnectedAt !== null) return null;
  const since = health.failingSince ? ` since ${fmtWhen(health.failingSince)}` : '';
  if (health.reconnectRequired) {
    return `QuickBooks has refused the saved connection for ${company.nickname}${since}. Reconnect it to resume syncing.`;
  }
  if (health.lastErrorCode === 'INTUIT_UNAVAILABLE') {
    return `Recat has not been able to reach QuickBooks for ${company.nickname}${since}. It will keep retrying.`;
  }
  return `Syncing ${company.nickname} with QuickBooks has failed ${health.failureCount} times in a row${since}. It will keep retrying.`;
}

export default function ConnectionHealthBanner() {
  const { companies, role, refreshCompanies } = useApp();

  // Health changes in the background; refresh the list now and then so the
  // banner appears (and clears) without a reload.
  useEffect(() => {
    const id = setInterval(() => {
      refreshCompanies().catch(() => undefined);
    }, REFRESH_MS);
    return () => clearInterval(id);
  }, [refreshCompanies]);

  const problems = companies
    .map((c) => connectionProblem(c))
    .filter((p): p is string => p !== null);
  if (problems.length === 0) return null;

  return (
    <div
      role="alert"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '6px 14px',
        padding: '9px clamp(14px,3vw,32px)',
        background: 'var(--erB)',
        borderBottom: '1px solid var(--erD)',
        color: 'var(--erT)',
        fontSize: 13.5,
        lineHeight: 1.5,
      }}
    >
      <div style={{ flex: '1 1 320px' }}>
        {problems.map((p) => (
          <div key={p}>{p}</div>
        ))}
      </div>
      {role === 'admin' ? (
        <Link to="/settings" style={{ color: 'var(--erT)', fontWeight: 600 }}>
          Open Settings
        </Link>
      ) : (
        <span>Ask an admin to check the connection in Settings.</span>
      )}
    </div>
  );
}
