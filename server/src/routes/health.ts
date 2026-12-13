// GET /healthz: liveness and readiness for Docker, Umbrel and Railway health
// checks. 200 when the server can reach its database; 503 while shutting down
// or when the database does not answer within a few seconds. Unauthenticated
// and deliberately terse: it reveals nothing beyond up or down.

import { Router } from 'express';
import { prisma } from '../lib/prisma.js';
import { isShuttingDown } from '../lib/shutdown.js';

const DB_TIMEOUT_MS = 3_000;

export interface HealthDeps {
  ping: () => Promise<unknown>;
  shuttingDown: () => boolean;
  timeoutMs: number;
}

const defaultDeps: HealthDeps = {
  ping: () => prisma.$queryRaw`SELECT 1`,
  shuttingDown: isShuttingDown,
  timeoutMs: DB_TIMEOUT_MS,
};

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createHealthRouter(deps: HealthDeps = defaultDeps): Router {
  const router = Router();
  router.get('/healthz', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (deps.shuttingDown()) {
      res.status(503).json({ status: 'shutting_down' });
      return;
    }
    try {
      await withTimeout(deps.ping(), deps.timeoutMs);
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'database_unavailable' });
    }
  });
  return router;
}
