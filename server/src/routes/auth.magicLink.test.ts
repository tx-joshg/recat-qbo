import express, { type Express } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { errorMiddleware } from '../lib/http.js';

const mocks = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  userCount: vi.fn(),
  userCreate: vi.fn(),
  companyCount: vi.fn(),
  issueMagicLink: vi.fn(),
  isSmtpConfigured: vi.fn(),
  localAdminConfig: { enabled: false, email: '', password: '' },
  allowDevLogin: false,
}));

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    user: { findUnique: mocks.userFindUnique, count: mocks.userCount, create: mocks.userCreate },
    company: { count: mocks.companyCount },
  },
}));

vi.mock('../lib/mailer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/mailer.js')>();
  return { ...actual, isSmtpConfigured: mocks.isSmtpConfigured };
});

vi.mock('../services/magicLink.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/magicLink.js')>();
  return { ...actual, issueMagicLink: mocks.issueMagicLink };
});

// devLogin.js stays REAL so localAdminLockdown's actual logic is under test;
// only its inputs (env, company count) are swapped.
vi.mock('../env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../env.js')>();
  return {
    ...actual,
    get localAdminConfig() {
      return mocks.localAdminConfig;
    },
    env: {
      ...actual.env,
      get ALLOW_DEV_LOGIN() {
        return mocks.allowDevLogin;
      },
    },
  };
});

const { authRouter } = await import('./auth.js');

function testApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(authRouter);
  app.use(errorMiddleware);
  return app;
}

const ADMIN = { id: 'u1', email: 'admin@recat.local', isInstanceAdmin: true };

beforeEach(() => {
  vi.clearAllMocks();
  // The limiter is module state shared across the file. It keys on the email,
  // so each test uses a distinct address rather than reaching into it.
  mocks.localAdminConfig = { enabled: false, email: '', password: '' };
  mocks.allowDevLogin = false;
  mocks.userFindUnique.mockResolvedValue(null);
  mocks.userCount.mockResolvedValue(0);
  mocks.userCreate.mockResolvedValue({ id: 'u9', email: 'x@example.com' });
  mocks.companyCount.mockResolvedValue(0); // no real companies → devLoginAllowed
  mocks.issueMagicLink.mockResolvedValue({ link: 'http://localhost/auth/callback?token=t' });
  mocks.isSmtpConfigured.mockResolvedValue(false);
});

const post = (app: Express, email: string) =>
  request(app).post('/auth/magic-link').send({ email });

// This route is unauthenticated and the local-admin address is published in
// the Umbrel manifest, so on a local-admin deployment it must never create
// accounts nor put a sign-in link in the response body — either one hands the
// instance to whoever asks. (#53)
describe('POST /auth/magic-link — local-admin lockdown', () => {
  describe('when a local admin password is configured', () => {
    beforeEach(() => {
      mocks.localAdminConfig = { enabled: true, email: 'admin@recat.local', password: 'x'.repeat(12) };
    });

    it('does not bootstrap the first admin on a fresh instance', async () => {
      const res = await post(testApp(), 'attacker-a@evil.com').expect(200);

      expect(mocks.userCreate).not.toHaveBeenCalled();
      expect(res.body).toEqual({ ok: true, delivered: false }); // no devLink, no enumeration change
    });

    it('never returns devLink, even for the published admin address', async () => {
      mocks.userFindUnique.mockResolvedValue(ADMIN);

      const res = await post(testApp(), 'admin@recat.local').expect(200);

      // The link is still issued — it reaches the server log for the owner —
      // but the response body must not carry it.
      expect(mocks.issueMagicLink).toHaveBeenCalledWith(ADMIN, { exposed: false });
      expect(res.body).not.toHaveProperty('devLink');
    });

    it('ALLOW_DEV_LOGIN=true restores dev behavior explicitly', async () => {
      mocks.allowDevLogin = true;

      const res = await post(testApp(), 'dev-c@example.com').expect(200);

      expect(mocks.userCreate).toHaveBeenCalled(); // bootstrap allowed again
      expect(res.body.devLink).toBeDefined();
    });
  });

  describe('without a local admin (dev / quick-start)', () => {
    it('still bootstraps the first admin and returns the link', async () => {
      const res = await post(testApp(), 'me-d@example.com').expect(200);

      expect(mocks.userCreate).toHaveBeenCalledWith({
        data: { email: 'me-d@example.com', isInstanceAdmin: true, invitePending: false },
      });
      expect(res.body.devLink).toBeDefined();
    });

    // The returned link is marked exposed so it, and the session it mints,
    // stop working once real books connect.
    it('marks a returned link as exposed', async () => {
      mocks.userFindUnique.mockResolvedValue(ADMIN);
      const res = await post(testApp(), 'exposed-e@example.com').expect(200);
      expect(res.body.devLink).toBeDefined();
      expect(mocks.issueMagicLink).toHaveBeenCalledWith(ADMIN, { exposed: true });
    });

    it('neither returns nor marks the link once a real company is connected', async () => {
      mocks.userFindUnique.mockResolvedValue(ADMIN);
      mocks.companyCount.mockResolvedValue(1);
      const res = await post(testApp(), 'locked-f@example.com').expect(200);
      expect(res.body).not.toHaveProperty('devLink');
      expect(mocks.issueMagicLink).toHaveBeenCalledWith(ADMIN, { exposed: false });
    });
  });

  // Keyed by address, never by req.ip: behind a proxy with TRUSTED_PROXY_IPS
  // unset every caller shares one address, so an IP key would let any anonymous
  // client hold a deployment-wide bucket empty and block sign-in for everyone.
  it('throttles one address without touching any other', async () => {
    const app = testApp();
    mocks.userFindUnique.mockResolvedValue(ADMIN);

    for (let i = 0; i < 5; i += 1) await post(app, 'target@example.com').expect(200);
    const res = await post(app, 'target@example.com').expect(429);

    expect(res.headers['retry-after']).toBeDefined();
    expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(60);

    // Same client, same connection — a different address must still work.
    await post(app, 'bystander@example.com').expect(200);
  });

  it('caps one inbox at ten links an hour even when spaced past the minute limit', async () => {
    const app = testApp();
    mocks.userFindUnique.mockResolvedValue(ADMIN);
    const start = Date.now();
    try {
      for (let i = 0; i < 10; i += 1) {
        vi.spyOn(Date, 'now').mockReturnValue(start + i * 61_000);
        await post(app, 'hourly@example.com').expect(200);
      }
      vi.spyOn(Date, 'now').mockReturnValue(start + 10 * 61_000);
      const res = await post(app, 'hourly@example.com').expect(429);
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(60);
    } finally {
      vi.restoreAllMocks();
    }
  });

  function proxiedApp(): Express {
    const app = express();
    app.set('trust proxy', true);
    app.use(express.json());
    app.use(authRouter);
    app.use(errorMiddleware);
    return app;
  }

  const postFrom = (app: Express, ip: string, email: string) =>
    request(app).post('/auth/magic-link').set('X-Forwarded-For', ip).send({ email });

  it('limits one public address spraying many inboxes', async () => {
    const app = proxiedApp();
    for (let i = 0; i < 20; i += 1) await postFrom(app, '203.0.113.7', `spray-${i}@example.com`).expect(200);
    await postFrom(app, '203.0.113.7', 'spray-20@example.com').expect(429);
    // Another public client is unaffected.
    await postFrom(app, '203.0.113.8', 'spray-21@example.com').expect(200);
  });

  it('never buckets private addresses, which may be a shared proxy', async () => {
    const app = proxiedApp();
    for (let i = 0; i < 25; i += 1) await postFrom(app, '10.0.0.5', `lan-${i}@example.com`).expect(200);
  });
});
