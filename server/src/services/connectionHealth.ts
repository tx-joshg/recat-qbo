// Connection health — how background syncs for a company are going, and when
// the scheduler should try again.
//
// lastSyncedAt only moves on success, so on its own it made a failing company
// due again on every 60-second tick. Attempts and consecutive failures are
// tracked separately: the poll interval doubles per failure up to a cap, the
// nav shows a banner once a connection needs attention, and the daily digest
// carries a line for it.

import type { Company } from '../lib/db.js';
import type { ConnectionHealthDto } from '@recat/shared';
import { prisma } from '../lib/prisma.js';
import { QboAuthError } from '../lib/qbo/types.js';

/** Consecutive failures before a retryable problem is shown as needing attention. */
export const ATTENTION_AFTER_FAILURES = 3;
/** Longest wait between retries of a failing company. */
export const MAX_SYNC_BACKOFF_MS = 6 * 60 * 60 * 1000;
/** Webhook-mode companies still get a slow poll in case events were dropped. */
export const WEBHOOK_FALLBACK_INTERVAL_MS = 60 * 60 * 1000;

/** Failures that retrying cannot fix: the saved credentials must be reconnected. */
const RECONNECT_CODES = new Set(['AUTHORIZATION_EXPIRED', 'INVALID_CLIENT_CREDENTIALS', 'ACCESS_DENIED']);

export type HealthFields = Pick<
  Company,
  | 'syncMode'
  | 'pollIntervalMin'
  | 'lastSyncedAt'
  | 'lastSyncAttemptAt'
  | 'syncFailureCount'
  | 'syncFailingSince'
  | 'lastSyncErrorCode'
  | 'disconnectedAt'
>;

export function syncErrorCode(error: unknown): string {
  return error instanceof QboAuthError ? error.reason : 'SYNC_FAILED';
}

export function isReconnectRequired(code: string | null): boolean {
  return code !== null && RECONNECT_CODES.has(code);
}

function baseIntervalMs(c: HealthFields): number {
  return c.syncMode === 'webhook'
    ? WEBHOOK_FALLBACK_INTERVAL_MS
    : Math.max(c.pollIntervalMin, 1) * 60_000;
}

/** Wait after `failures` consecutive failures: interval × 2^(failures−1), capped. */
export function syncBackoffMs(intervalMs: number, failures: number): number {
  if (failures <= 0) return intervalMs;
  const exponent = Math.min(failures - 1, 20);
  return Math.min(intervalMs * 2 ** exponent, Math.max(MAX_SYNC_BACKOFF_MS, intervalMs));
}

/** When the scheduler should next sync this company; null means now. */
export function nextScheduledSyncAt(c: HealthFields): Date | null {
  if (c.syncFailureCount > 0 && c.lastSyncAttemptAt) {
    return new Date(c.lastSyncAttemptAt.getTime() + syncBackoffMs(baseIntervalMs(c), c.syncFailureCount));
  }
  if (!c.lastSyncedAt) return null;
  return new Date(c.lastSyncedAt.getTime() + baseIntervalMs(c));
}

export function isScheduledSyncDue(c: HealthFields, now: Date): boolean {
  if (c.disconnectedAt !== null) return false;
  const next = nextScheduledSyncAt(c);
  return next === null || now.getTime() >= next.getTime();
}

export function connectionHealthOf(c: HealthFields): ConnectionHealthDto {
  const reconnectRequired = c.syncFailureCount > 0 && isReconnectRequired(c.lastSyncErrorCode);
  const status: ConnectionHealthDto['status'] =
    c.syncFailureCount === 0
      ? 'ok'
      : reconnectRequired || c.syncFailureCount >= ATTENTION_AFTER_FAILURES
        ? 'attention'
        : 'degraded';
  const next = c.disconnectedAt === null ? nextScheduledSyncAt(c) : null;
  return {
    status,
    failureCount: c.syncFailureCount,
    failingSince: c.syncFailingSince?.toISOString() ?? null,
    lastErrorCode: c.syncFailureCount > 0 ? c.lastSyncErrorCode : null,
    reconnectRequired,
    lastAttemptAt: c.lastSyncAttemptAt?.toISOString() ?? null,
    nextAttemptAt: c.disconnectedAt === null ? (next ?? new Date()).toISOString() : null,
  };
}

export async function recordSyncAttempt(companyId: string, at: Date): Promise<void> {
  await prisma.company.update({ where: { id: companyId }, data: { lastSyncAttemptAt: at } });
}

export async function recordSyncSuccess(
  company: Pick<Company, 'id' | 'realmId' | 'syncMode'>,
  startedAt: Date,
): Promise<void> {
  await prisma.company.update({
    where: { id: company.id },
    data: {
      lastSyncedAt: startedAt,
      syncFailureCount: 0,
      syncFailingSince: null,
      lastSyncErrorCode: null,
    },
  });
  // Any successful sync re-reads the company's changes, so webhook events
  // received before it started are covered, including ones whose own sync
  // failed or was lost to a restart.
  if (company.syncMode === 'webhook') {
    await prisma.$executeRaw`
      UPDATE "WebhookEvent"
         SET "processed" = true, "processedAt" = now()
       WHERE "processed" = false
         AND "createdAt" < ${startedAt}
         AND "payload" @> ${JSON.stringify({ eventNotifications: [{ realmId: company.realmId }] })}::jsonb`;
  }
}

export async function recordSyncFailure(companyId: string, startedAt: Date, error: unknown): Promise<void> {
  const code = syncErrorCode(error);
  // One statement so concurrent writers cannot lose an increment, and
  // syncFailingSince keeps the start of the streak.
  await prisma.$executeRaw`
    UPDATE "Company"
       SET "syncFailureCount" = "syncFailureCount" + 1,
           "syncFailingSince" = COALESCE("syncFailingSince", ${startedAt}),
           "lastSyncErrorCode" = ${code}
     WHERE "id" = ${companyId}`;
}

/** Clears the failure streak, e.g. after the user reconnects QuickBooks. */
export const clearedSyncHealth = {
  syncFailureCount: 0,
  syncFailingSince: null,
  lastSyncErrorCode: null,
} as const;

function describeFailure(c: HealthFields): string {
  if (isReconnectRequired(c.lastSyncErrorCode)) return 'needs to be reconnected';
  if (c.lastSyncErrorCode === 'INTUIT_UNAVAILABLE') return 'cannot reach Intuit';
  return 'is failing to sync';
}

/** One line per company whose connection needs attention, for the daily digest. */
export function connectionHealthDigestLines(
  companies: (HealthFields & { nickname: string })[],
): string[] {
  const lines: string[] = [];
  for (const c of companies) {
    if (connectionHealthOf(c).status !== 'attention') continue;
    const since = c.syncFailingSince
      ? `failing since ${c.syncFailingSince.toISOString().slice(0, 16).replace('T', ' ')} UTC, `
      : '';
    const streak = `${c.syncFailureCount} failed sync${c.syncFailureCount === 1 ? '' : 's'} in a row`;
    lines.push(`QuickBooks connection for ${c.nickname} ${describeFailure(c)} (${since}${streak}). Open Settings to check it.`);
  }
  return lines;
}
