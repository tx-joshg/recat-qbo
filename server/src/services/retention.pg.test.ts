import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '../lib/prisma.js';
import { pruneOldRows, retentionCutoffs } from './retention.js';

const describePostgres = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;

describePostgres('pruneOldRows (PostgreSQL)', () => {
  const suffix = randomUUID();
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  let companyId = '';
  let userId = '';

  afterAll(async () => {
    if (companyId !== '') await prisma.company.delete({ where: { id: companyId } }).catch(() => {});
    if (userId !== '') await prisma.user.delete({ where: { id: userId } }).catch(() => {});
    await prisma.$disconnect();
  });

  it('uses the configured log retention for logs and fixed windows for the rest', () => {
    const cutoffs = retentionCutoffs(now, 30);
    expect(cutoffs.syncLog).toEqual(ago(30));
    expect(cutoffs.webhookEvent).toEqual(ago(30));
    expect(cutoffs.session).toEqual(ago(7));
    expect(cutoffs.agentRun).toEqual(ago(365));
  });

  it('deletes rows past retention and keeps recent or still-needed ones', async () => {
    const company = await prisma.company.create({
      data: { realmId: `prune-${suffix}`, legalName: 'Prune fixture', nickname: `prune-${suffix.slice(0, 8)}` },
    });
    companyId = company.id;
    const user = await prisma.user.create({ data: { email: `prune-${suffix}@example.com` } });
    userId = user.id;

    const oldLog = await prisma.syncLog.create({ data: { companyId, kind: 'poll', ok: true, message: 'old', at: ago(120) } });
    const newLog = await prisma.syncLog.create({ data: { companyId, kind: 'poll', ok: true, message: 'new', at: ago(10) } });

    const oldEvent = await prisma.webhookEvent.create({ data: { payload: { fixture: suffix }, processed: true, createdAt: ago(120) } });
    const newEvent = await prisma.webhookEvent.create({ data: { payload: { fixture: suffix }, createdAt: ago(1) } });

    const expired = await prisma.session.create({ data: { tokenHash: `old-${suffix}`, userId, expiresAt: ago(8) } });
    const justExpired = await prisma.session.create({ data: { tokenHash: `recent-${suffix}`, userId, expiresAt: ago(1) } });

    const job = await prisma.agentJob.create({
      data: { companyId, transactionId: `txn-${suffix}`, revision: 1, configVersion: 'v1', status: 'done', dueAt: ago(400) },
    });
    const run = (attemptCount: number, status: string, completedAt: Date | null) => prisma.agentRun.create({
      data: {
        jobId: job.id, companyId, transactionId: `txn-${suffix}`, revision: 1, configVersion: 'v1',
        attemptCount, status, snapshot: {}, decisionModel: 'm', verifierModel: 'm', verifierKind: 'none',
        promptVersion: 'p', schemaVersion: 's', completedAt,
      },
    });
    const oldRun = await run(1, 'verified', ago(400));
    const uncertainRun = await run(2, 'uncertain', ago(400));
    const runningRun = await run(3, 'running', null);
    const newRun = await run(4, 'verified', ago(30));

    await pruneOldRows(now);

    const exists = async (find: Promise<unknown>) => (await find) !== null;
    expect(await exists(prisma.syncLog.findUnique({ where: { id: oldLog.id } }))).toBe(false);
    expect(await exists(prisma.syncLog.findUnique({ where: { id: newLog.id } }))).toBe(true);
    expect(await exists(prisma.webhookEvent.findUnique({ where: { id: oldEvent.id } }))).toBe(false);
    expect(await exists(prisma.webhookEvent.findUnique({ where: { id: newEvent.id } }))).toBe(true);
    expect(await exists(prisma.session.findUnique({ where: { id: expired.id } }))).toBe(false);
    expect(await exists(prisma.session.findUnique({ where: { id: justExpired.id } }))).toBe(true);
    expect(await exists(prisma.agentRun.findUnique({ where: { id: oldRun.id } }))).toBe(false);
    expect(await exists(prisma.agentRun.findUnique({ where: { id: uncertainRun.id } }))).toBe(true);
    expect(await exists(prisma.agentRun.findUnique({ where: { id: runningRun.id } }))).toBe(true);
    expect(await exists(prisma.agentRun.findUnique({ where: { id: newRun.id } }))).toBe(true);

    await prisma.webhookEvent.deleteMany({ where: { id: newEvent.id } });
  });
});
