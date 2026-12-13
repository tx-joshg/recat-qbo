// Daily pruning of tables that otherwise grow without bound. Runs from the
// nightly job (jobs/scheduler.ts), once per day across all instances.
//
//   SyncLog, WebhookEvent     LOG_RETENTION_DAYS (default 90). Operational
//                             logs: one row per poll, or a full webhook
//                             payload. The nightly reconcile has long since
//                             covered anything a dropped event missed.
//   Session                   7 days after it expired. Expired sessions are
//                             already refused; this only clears the rows.
//   AgentRun                  HISTORY_RETENTION_DAYS (365) after completion.
//                             Runs still in progress or left 'uncertain' are
//                             kept: live reconciliation reads them.
//
// Not pruned, on purpose: the business audit log (AuditEntry), and
// SecurityAuditEvent and McpOperation, whose triggers refuse DELETE because
// they are the audit trail for MCP tokens and MCP-driven writes. Both grow
// only with token changes and agent writes, not with time.
// Deletes run in batches so no single statement holds locks for long.

import { env } from '../env.js';
import { prisma } from '../lib/prisma.js';

export const HISTORY_RETENTION_DAYS = 365;
export const EXPIRED_SESSION_GRACE_DAYS = 7;
const BATCH_SIZE = 5_000;
/** Ceiling per table per run, so a first prune of a huge table is spread out. */
const MAX_BATCHES = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface PruneResult {
  syncLog: number;
  webhookEvent: number;
  session: number;
  agentRun: number;
}

type BatchDelete = (cutoff: Date, limit: number) => Promise<number>;

const deletes: Record<keyof PruneResult, BatchDelete> = {
  syncLog: (cutoff, limit) => prisma.$executeRaw`
    DELETE FROM "SyncLog" WHERE "id" IN (
      SELECT "id" FROM "SyncLog" WHERE "at" < ${cutoff} LIMIT ${limit})`,
  webhookEvent: (cutoff, limit) => prisma.$executeRaw`
    DELETE FROM "WebhookEvent" WHERE "id" IN (
      SELECT "id" FROM "WebhookEvent" WHERE "createdAt" < ${cutoff} LIMIT ${limit})`,
  session: (cutoff, limit) => prisma.$executeRaw`
    DELETE FROM "Session" WHERE "id" IN (
      SELECT "id" FROM "Session" WHERE "expiresAt" < ${cutoff} LIMIT ${limit})`,
  agentRun: (cutoff, limit) => prisma.$executeRaw`
    DELETE FROM "AgentRun" WHERE "id" IN (
      SELECT "id" FROM "AgentRun"
       WHERE "completedAt" IS NOT NULL
         AND "completedAt" < ${cutoff}
         AND "status" <> 'uncertain'
       LIMIT ${limit})`,
};

async function deleteInBatches(run: BatchDelete, cutoff: Date): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i += 1) {
    const deleted = await run(cutoff, BATCH_SIZE);
    total += deleted;
    if (deleted < BATCH_SIZE) break;
  }
  return total;
}

export function retentionCutoffs(now: Date, logRetentionDays = env.LOG_RETENTION_DAYS): Record<keyof PruneResult, Date> {
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);
  return {
    syncLog: daysAgo(logRetentionDays),
    webhookEvent: daysAgo(logRetentionDays),
    session: daysAgo(EXPIRED_SESSION_GRACE_DAYS),
    agentRun: daysAgo(HISTORY_RETENTION_DAYS),
  };
}

export async function pruneOldRows(now: Date = new Date()): Promise<PruneResult> {
  const cutoffs = retentionCutoffs(now);
  const result = {} as PruneResult;
  for (const table of Object.keys(deletes) as (keyof PruneResult)[]) {
    try {
      result[table] = await deleteInBatches(deletes[table], cutoffs[table]);
    } catch (err) {
      // One table failing must not stop the others.
      console.error(`[jobs] pruning ${table} failed:`, err);
      result[table] = 0;
    }
  }
  const pruned = Object.entries(result).filter(([, n]) => n > 0);
  if (pruned.length > 0) {
    console.log(`[jobs] pruned old rows: ${pruned.map(([t, n]) => `${t} ${n}`).join(', ')}`);
  }
  return result;
}
