import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));

import { createHealthRouter, type HealthDeps } from './health.js';

function app(deps: Partial<HealthDeps>) {
  const a = express();
  a.use(createHealthRouter({
    ping: async () => 1,
    shuttingDown: () => false,
    timeoutMs: 50,
    ...deps,
  }));
  return a;
}

describe('GET /healthz', () => {
  it('is 200 when the database answers', async () => {
    const res = await request(app({})).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('is 503 when the database errors', async () => {
    const res = await request(app({ ping: async () => { throw new Error('down'); } })).get('/healthz');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'database_unavailable' });
  });

  it('is 503 when the database does not answer in time', async () => {
    const res = await request(app({ ping: () => new Promise(() => {}) })).get('/healthz');
    expect(res.status).toBe(503);
  });

  it('is 503 while shutting down, without touching the database', async () => {
    const ping = vi.fn(async () => 1);
    const res = await request(app({ ping, shuttingDown: () => true })).get('/healthz');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'shutting_down' });
    expect(ping).not.toHaveBeenCalled();
  });
});
