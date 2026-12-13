-- Connection health: track attempts and consecutive failures separately from
-- lastSyncedAt (which only moves on success) so the scheduler can back off and
-- the app can say when a QuickBooks connection needs attention.
ALTER TABLE "Company" ADD COLUMN "lastSyncAttemptAt" TIMESTAMP(3);
ALTER TABLE "Company" ADD COLUMN "syncFailureCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Company" ADD COLUMN "syncFailingSince" TIMESTAMP(3);
ALTER TABLE "Company" ADD COLUMN "lastSyncErrorCode" TEXT;
