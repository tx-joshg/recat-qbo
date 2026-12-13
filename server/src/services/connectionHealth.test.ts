import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));

import { QboAuthError } from '../lib/qbo/types.js';
import {
  MAX_SYNC_BACKOFF_MS,
  WEBHOOK_FALLBACK_INTERVAL_MS,
  connectionHealthDigestLines,
  connectionHealthOf,
  isScheduledSyncDue,
  nextScheduledSyncAt,
  syncBackoffMs,
  syncErrorCode,
  type HealthFields,
} from './connectionHealth.js';

const MIN = 60_000;
const t0 = new Date('2026-12-13T12:00:00Z');

function company(overrides: Partial<HealthFields> = {}): HealthFields & { nickname: string } {
  return {
    nickname: 'Harbor',
    syncMode: 'polling',
    pollIntervalMin: 10,
    lastSyncedAt: t0,
    lastSyncAttemptAt: t0,
    syncFailureCount: 0,
    syncFailingSince: null,
    lastSyncErrorCode: null,
    disconnectedAt: null,
    ...overrides,
  };
}

const at = (ms: number) => new Date(t0.getTime() + ms);

describe('syncBackoffMs', () => {
  it('doubles the interval per consecutive failure up to the cap', () => {
    expect(syncBackoffMs(10 * MIN, 0)).toBe(10 * MIN);
    expect(syncBackoffMs(10 * MIN, 1)).toBe(10 * MIN);
    expect(syncBackoffMs(10 * MIN, 2)).toBe(20 * MIN);
    expect(syncBackoffMs(10 * MIN, 4)).toBe(80 * MIN);
    expect(syncBackoffMs(10 * MIN, 30)).toBe(MAX_SYNC_BACKOFF_MS);
    expect(syncBackoffMs(10 * MIN, 1_000_000)).toBe(MAX_SYNC_BACKOFF_MS);
  });
});

describe('isScheduledSyncDue', () => {
  it('polls a healthy company on its interval from the last success', () => {
    const c = company();
    expect(isScheduledSyncDue(c, at(9 * MIN))).toBe(false);
    expect(isScheduledSyncDue(c, at(10 * MIN))).toBe(true);
  });

  it('polls a never-synced company straight away', () => {
    expect(isScheduledSyncDue(company({ lastSyncedAt: null, lastSyncAttemptAt: null }), t0)).toBe(true);
  });

  it('backs off from the last attempt, not the last success, while failing', () => {
    // Last success a day ago: the old rule made this due on every tick.
    const c = company({
      lastSyncedAt: new Date(t0.getTime() - 24 * 60 * MIN),
      lastSyncAttemptAt: t0,
      syncFailureCount: 3,
      syncFailingSince: new Date(t0.getTime() - 30 * MIN),
      lastSyncErrorCode: 'INTUIT_UNAVAILABLE',
    });
    expect(isScheduledSyncDue(c, at(1 * MIN))).toBe(false);
    expect(isScheduledSyncDue(c, at(39 * MIN))).toBe(false);
    expect(isScheduledSyncDue(c, at(40 * MIN))).toBe(true);
  });

  it('gives webhook-mode companies an hourly fallback poll', () => {
    const c = company({ syncMode: 'webhook' });
    expect(nextScheduledSyncAt(c)).toEqual(at(WEBHOOK_FALLBACK_INTERVAL_MS));
    expect(isScheduledSyncDue(c, at(59 * MIN))).toBe(false);
    expect(isScheduledSyncDue(c, at(60 * MIN))).toBe(true);
  });

  it('never schedules a disconnected company', () => {
    expect(isScheduledSyncDue(company({ disconnectedAt: t0, lastSyncedAt: null }), at(MIN))).toBe(false);
  });
});

describe('connectionHealthOf', () => {
  it('is ok with no failures', () => {
    expect(connectionHealthOf(company())).toMatchObject({
      status: 'ok', failureCount: 0, reconnectRequired: false, lastErrorCode: null,
      nextAttemptAt: at(10 * MIN).toISOString(),
    });
  });

  it('is degraded on a retryable failure and needs attention after three in a row', () => {
    const failing = (n: number) => company({ syncFailureCount: n, syncFailingSince: t0, lastSyncErrorCode: 'SYNC_FAILED' });
    expect(connectionHealthOf(failing(1)).status).toBe('degraded');
    expect(connectionHealthOf(failing(2)).status).toBe('degraded');
    expect(connectionHealthOf(failing(3)).status).toBe('attention');
  });

  it('needs attention on the first failure that only a reconnect fixes', () => {
    expect(connectionHealthOf(company({
      syncFailureCount: 1, syncFailingSince: t0, lastSyncErrorCode: 'AUTHORIZATION_EXPIRED',
    }))).toMatchObject({ status: 'attention', reconnectRequired: true });
  });
});

describe('syncErrorCode', () => {
  it('keeps the diagnostic reason of auth failures and nothing of other messages', () => {
    expect(syncErrorCode(new QboAuthError('Intuit token request failed (400)', 'AUTHORIZATION_EXPIRED')))
      .toBe('AUTHORIZATION_EXPIRED');
    expect(syncErrorCode(new Error('secret-looking provider body'))).toBe('SYNC_FAILED');
  });
});

describe('connectionHealthDigestLines', () => {
  it('adds one line per company that needs attention', () => {
    const lines = connectionHealthDigestLines([
      company({ nickname: 'Healthy' }),
      company({ nickname: 'Blip', syncFailureCount: 1, syncFailingSince: t0, lastSyncErrorCode: 'SYNC_FAILED' }),
      company({ nickname: 'Expired', syncFailureCount: 1, syncFailingSince: t0, lastSyncErrorCode: 'AUTHORIZATION_EXPIRED' }),
      company({ nickname: 'Down', syncFailureCount: 5, syncFailingSince: t0, lastSyncErrorCode: 'INTUIT_UNAVAILABLE' }),
    ]);
    expect(lines).toEqual([
      'QuickBooks connection for Expired needs to be reconnected (failing since 2026-12-13 12:00 UTC, 1 failed sync in a row). Open Settings to check it.',
      'QuickBooks connection for Down cannot reach Intuit (failing since 2026-12-13 12:00 UTC, 5 failed syncs in a row). Open Settings to check it.',
    ]);
  });
});
