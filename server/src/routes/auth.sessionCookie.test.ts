// The session cookie's Secure flag follows how the request reached the server,
// not NODE_ENV. Browsers drop a Secure cookie set over plain HTTP (localhost
// excepted), so a NODE_ENV-driven flag broke sign-in on HTTP-only installs such
// as the Umbrel default http://umbrel.local:3019 or a LAN IP.

import express, { type Express } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { errorMiddleware } from '../lib/http.js';
import { compileTrustedProxy } from '../services/trustedProxy.js';
import { LocalLoginLimiter } from '../services/localLoginLimiter.js';

const mocks = vi.hoisted(() => ({
  consumeMagicLink: vi.fn(),
  createSession: vi.fn(),
  publicUrl: 'http://umbrel.local:3019',
}));

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));

vi.mock('../services/magicLink.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/magicLink.js')>();
  return { ...actual, consumeMagicLink: mocks.consumeMagicLink };
});

vi.mock('../middleware/auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware/auth.js')>();
  return { ...actual, createSession: mocks.createSession };
});

vi.mock('../services/publicUrl.js', () => ({
  resolvePublicUrl: async () => mocks.publicUrl,
  allowedOrigins: async () => new Set([new URL(mocks.publicUrl).origin]),
}));

const { authRouter } = await import('./auth.js');
const { createLocalAuthRouter } = await import('./localAuth.js');
const { sessionCookieOptionsFor, sessionCookieSecure } = await import('../middleware/auth.js');

const ADMIN = {
  id: 'admin-1',
  email: 'owner@example.com',
  name: 'Owner',
  dashboardLayout: null,
  createdAt: new Date(),
  memberships: [],
};

function testApp(trustedProxyIps = ''): Express {
  const app = express();
  app.set('trust proxy', compileTrustedProxy(trustedProxyIps));
  app.use(express.json());
  app.use(authRouter);
  app.use(
    createLocalAuthRouter({
      config: { enabled: true, email: ADMIN.email, password: 'pw' },
      authenticate: vi.fn(async () => ADMIN),
      createSession: async () => ({ token: 'local-token', expiresAt: new Date(Date.now() + 60_000) }),
      limiter: new LocalLoginLimiter(),
      cookieOptions: sessionCookieOptionsFor,
    }),
  );
  app.use(errorMiddleware);
  return app;
}

function setCookie(res: request.Response): string {
  const header = res.headers['set-cookie'] as unknown;
  return Array.isArray(header) ? header.join('\n') : String(header ?? '');
}

async function signInViaMagicLink(app: Express, headers: Record<string, string> = {}) {
  return request(app).post('/auth/callback').set(headers).type('form').send({ token: 'abc' }).expect(302);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.publicUrl = 'http://umbrel.local:3019';
  mocks.consumeMagicLink.mockResolvedValue({ user: { id: 'u1' }, exposed: false });
  mocks.createSession.mockResolvedValue({ token: 'session-token', expiresAt: new Date() });
});

describe('session cookie Secure flag', () => {
  it('omits Secure on a plain-HTTP install so the browser keeps the cookie', async () => {
    const res = await signInViaMagicLink(testApp());

    const cookie = setCookie(res);
    expect(cookie).toContain('recat_session=session-token');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).not.toMatch(/;\s*Secure/i);
  });

  it('sets Secure when the public URL is https, even behind an untrusted proxy', async () => {
    mocks.publicUrl = 'https://recat.example.com';

    const res = await signInViaMagicLink(testApp());

    expect(setCookie(res)).toMatch(/recat_session=session-token;.*Secure/);
  });

  it('sets Secure when a trusted proxy reports HTTPS', async () => {
    const res = await signInViaMagicLink(testApp('127.0.0.1,::1'), { 'X-Forwarded-Proto': 'https' });

    expect(setCookie(res)).toMatch(/recat_session=session-token;.*Secure/);
  });

  it('ignores X-Forwarded-Proto from an untrusted client', async () => {
    const res = await signInViaMagicLink(testApp(), { 'X-Forwarded-Proto': 'https' });

    expect(setCookie(res)).not.toMatch(/;\s*Secure/i);
  });

  it('applies the same rule to local admin sign-in', async () => {
    const plain = await request(testApp())
      .post('/auth/local')
      .send({ email: ADMIN.email, password: 'pw' })
      .expect(200);
    expect(setCookie(plain)).toContain('recat_session=local-token');
    expect(setCookie(plain)).not.toMatch(/;\s*Secure/i);

    mocks.publicUrl = 'https://recat.example.com';
    const https = await request(testApp())
      .post('/auth/local')
      .send({ email: ADMIN.email, password: 'pw' })
      .expect(200);
    expect(setCookie(https)).toMatch(/recat_session=local-token;.*Secure/);
  });

  it('clears the cookie on logout with matching attributes', async () => {
    const plain = await request(testApp()).post('/auth/logout').expect(200);
    expect(setCookie(plain)).toMatch(/recat_session=;/);
    expect(setCookie(plain)).not.toMatch(/;\s*Secure/i);

    mocks.publicUrl = 'https://recat.example.com';
    const https = await request(testApp()).post('/auth/logout').expect(200);
    expect(setCookie(https)).toMatch(/recat_session=;.*Secure/);
  });

  it('treats an unparseable public URL as not HTTPS', async () => {
    mocks.publicUrl = 'not a url';
    await expect(sessionCookieSecure({ secure: false })).resolves.toBe(false);
    await expect(sessionCookieSecure({ secure: true })).resolves.toBe(true);
  });
});
