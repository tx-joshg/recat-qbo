import { createHmac } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  webhookEventCreate: vi.fn(),
  webhookEventUpdateMany: vi.fn(),
  companyFindUnique: vi.fn(),
  syncCompany: vi.fn(),
}));

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    webhookEvent: { create: mocks.webhookEventCreate, updateMany: mocks.webhookEventUpdateMany },
    company: { findUnique: mocks.companyFindUnique },
  },
}));
vi.mock('../env.js', () => ({ env: { QBO_MOCK: false } }));
vi.mock('../services/instanceSettings.js', () => ({
  getInstanceSettings: vi.fn(async () => ({ webhookVerifierToken: 'verifier' })),
}));
vi.mock('../services/sync.js', () => ({ syncCompany: mocks.syncCompany }));

import { webhooksRouter } from './webhooks.js';

const app = express().use('/webhooks/qbo', webhooksRouter);

async function deliver(realmId: string) {
  const body = JSON.stringify({ eventNotifications: [{ realmId, dataChangeEvent: { entities: [] } }] });
  const signature = createHmac('sha256', 'verifier').update(body).digest('base64');
  await request(app)
    .post('/webhooks/qbo')
    .set('Content-Type', 'application/json')
    .set('intuit-signature', signature)
    .send(body)
    .expect(200);
}

describe('webhook receiver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.webhookEventCreate.mockResolvedValue({ id: 'event-1' });
    mocks.companyFindUnique.mockResolvedValue({ id: 'company-1', disconnectedAt: null });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('marks events processed after a successful sync', async () => {
    mocks.syncCompany.mockResolvedValue({ ok: true, message: 'Synced' });
    await deliver('realm-ok');
    await vi.waitFor(() => expect(mocks.webhookEventCreate).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(10_000);

    await vi.waitFor(() => expect(mocks.webhookEventUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['event-1'] } } }),
    ));
    expect(mocks.syncCompany).toHaveBeenCalledWith('company-1', 'webhook');
  });

  it('leaves events unprocessed when the sync fails', async () => {
    mocks.syncCompany.mockResolvedValue({ ok: false, message: 'Intuit unavailable' });
    await deliver('realm-fail');
    await vi.waitFor(() => expect(mocks.webhookEventCreate).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(10_000);

    await vi.waitFor(() => expect(mocks.syncCompany).toHaveBeenCalledWith('company-1', 'webhook'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.webhookEventUpdateMany).not.toHaveBeenCalled();
  });
});
