import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '../lib/prisma.js';
import { QboAuthError } from '../lib/qbo/types.js';
import { recordSyncAttempt, recordSyncFailure, recordSyncSuccess } from './connectionHealth.js';

const describePostgres = process.env.TEST_DATABASE_URL ? describe : describe.skip;

describePostgres('connection health bookkeeping (PostgreSQL)', () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function fixture(syncMode: 'polling' | 'webhook' = 'polling') {
    const suffix = randomUUID();
    return prisma.company.create({
      data: { realmId: `health-${suffix}`, legalName: 'Health fixture', nickname: `health-${suffix.slice(0, 8)}`, syncMode },
    });
  }

  it('counts concurrent failures without losing any and keeps the start of the streak', async () => {
    const company = await fixture();
    try {
      const first = new Date(Date.now() - 60_000);
      await recordSyncAttempt(company.id, first);
      await recordSyncFailure(company.id, first, new Error('boom'));
      await Promise.all([1, 2, 3, 4].map(() => recordSyncFailure(
        company.id, new Date(), new QboAuthError('refresh refused', 'AUTHORIZATION_EXPIRED'),
      )));

      const failing = await prisma.company.findUniqueOrThrow({ where: { id: company.id } });
      expect(failing).toMatchObject({
        syncFailureCount: 5,
        syncFailingSince: first,
        lastSyncErrorCode: 'AUTHORIZATION_EXPIRED',
        lastSyncAttemptAt: first,
        lastSyncedAt: null,
      });

      const ok = new Date();
      await recordSyncSuccess(company, ok);
      const healthy = await prisma.company.findUniqueOrThrow({ where: { id: company.id } });
      expect(healthy).toMatchObject({
        syncFailureCount: 0, syncFailingSince: null, lastSyncErrorCode: null, lastSyncedAt: ok,
      });
    } finally {
      await prisma.company.delete({ where: { id: company.id } });
    }
  });

  it('marks earlier webhook events for the realm processed after a successful sync', async () => {
    const company = await fixture('webhook');
    const otherRealm = `other-${randomUUID()}`;
    const event = (realmId: string, createdAt: Date) => prisma.webhookEvent.create({
      data: {
        payload: { eventNotifications: [{ realmId, dataChangeEvent: { entities: [] } }] },
        createdAt,
      },
    });
    const before = new Date(Date.now() - 60_000);
    const mine = await event(company.realmId, before);
    const other = await event(otherRealm, before);
    const later = await event(company.realmId, new Date(Date.now() + 60_000));
    try {
      await recordSyncSuccess(company, new Date());
      const rows = await prisma.webhookEvent.findMany({ where: { id: { in: [mine.id, other.id, later.id] } } });
      const processed = Object.fromEntries(rows.map((r) => [r.id, r.processed]));
      expect(processed).toEqual({ [mine.id]: true, [other.id]: false, [later.id]: false });
    } finally {
      await prisma.webhookEvent.deleteMany({ where: { id: { in: [mine.id, other.id, later.id] } } });
      await prisma.company.delete({ where: { id: company.id } });
    }
  });
});
