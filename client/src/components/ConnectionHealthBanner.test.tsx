import { describe, expect, it } from 'vitest';
import type { CompanyDto, ConnectionHealthDto } from '@recat/shared';
import { connectionProblem } from './ConnectionHealthBanner';

function company(health: Partial<ConnectionHealthDto>, disconnectedAt: string | null = null): CompanyDto {
  return {
    id: 'c1',
    realmId: '123',
    legalName: 'Harbor Books LLC',
    nickname: 'Harbor',
    env: 'production',
    syncMode: 'polling',
    pollIntervalMin: 10,
    holdingAccountIds: ['4'],
    dryRun: false,
    tagsRequired: false,
    retainAttachmentFiles: true,
    connectedAt: '2026-01-01T00:00:00Z',
    disconnectedAt,
    lastSyncedAt: null,
    connectionHealth: {
      status: 'ok',
      failureCount: 0,
      failingSince: null,
      lastErrorCode: null,
      reconnectRequired: false,
      lastAttemptAt: null,
      nextAttemptAt: null,
      ...health,
    },
  };
}

describe('connectionProblem', () => {
  it('says nothing for healthy, degraded or disconnected companies', () => {
    expect(connectionProblem(company({}))).toBeNull();
    expect(connectionProblem(company({ status: 'degraded', failureCount: 1 }))).toBeNull();
    expect(connectionProblem(company({ status: 'attention', failureCount: 4 }, '2026-12-01T00:00:00Z'))).toBeNull();
  });

  it('asks for a reconnect when retrying cannot help', () => {
    expect(connectionProblem(company({ status: 'attention', failureCount: 1, reconnectRequired: true })))
      .toBe('QuickBooks has refused the saved connection for Harbor. Reconnect it to resume syncing.');
  });

  it('reports repeated failures that are still being retried', () => {
    expect(connectionProblem(company({ status: 'attention', failureCount: 4, lastErrorCode: 'SYNC_FAILED' })))
      .toBe('Syncing Harbor with QuickBooks has failed 4 times in a row. It will keep retrying.');
    expect(connectionProblem(company({ status: 'attention', failureCount: 3, lastErrorCode: 'INTUIT_UNAVAILABLE' })))
      .toBe('Recat has not been able to reach QuickBooks for Harbor. It will keep retrying.');
  });
});
