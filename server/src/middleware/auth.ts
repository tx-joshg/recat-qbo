// Session auth: random tokens in an httpOnly cookie, stored SHA-256-hashed in
// the Session table (a DB leak never exposes usable session tokens).

import type { CookieOptions, Request, RequestHandler } from 'express';
import type { Role } from '@recat/shared';
import type { User } from '../lib/db.js';
import { env } from '../env.js';
import { randomToken, sha256Hex } from '../lib/crypto.js';
import { asyncHandler, HttpError } from '../lib/http.js';
import { prisma } from '../lib/prisma.js';
import { devLoginAllowed } from '../services/devLogin.js';
import { allowedOrigins, resolvePublicUrl } from '../services/publicUrl.js';

export const SESSION_COOKIE = 'recat_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * Cookie attributes for the session cookie, without `secure`: that depends on
 * how the request reached us, so use sessionCookieOptionsFor(req).
 */
const baseSessionCookieOptions = {
  httpOnly: true,
  sameSite: 'lax',
  path: '/',
} as const;

/**
 * Whether the session cookie must be marked Secure for this request.
 *
 * Browsers silently drop a Secure cookie set over plain HTTP (localhost
 * excepted), so tying this to NODE_ENV broke sign-in on every HTTP-only
 * install: the Umbrel default http://umbrel.local:3019, or a LAN IP. Instead:
 *  - the request arrived over HTTPS (directly, or via X-Forwarded-Proto from a
 *    proxy listed in TRUSTED_PROXY_IPS, which `trust proxy` folds into
 *    req.secure), or
 *  - the configured public URL is https, so an HTTPS proxy we don't trust
 *    (no TRUSTED_PROXY_IPS) still gets a Secure cookie.
 * Either one is enough, so HTTPS deployments keep the Secure flag.
 */
export async function sessionCookieSecure(req: Pick<Request, 'secure'>): Promise<boolean> {
  if (req.secure) return true;
  try {
    return new URL(await resolvePublicUrl()).protocol === 'https:';
  } catch {
    return false;
  }
}

export async function sessionCookieOptionsFor(req: Pick<Request, 'secure'>): Promise<CookieOptions> {
  return {
    ...baseSessionCookieOptions,
    secure: await sessionCookieSecure(req),
    maxAge: SESSION_TTL_MS,
  };
}

/** Same attributes minus maxAge, for res.clearCookie (must match to clear). */
export async function clearCookieOptionsFor(req: Pick<Request, 'secure'>): Promise<CookieOptions> {
  return { ...baseSessionCookieOptions, secure: await sessionCookieSecure(req) };
}

/**
 * `viaExposedLink` marks a session signed in through a magic link that was
 * returned in a response body (the demo-mode devLink); requireUser revokes it
 * once a real company is connected.
 */
export async function createSession(
  userId: string,
  options: { viaExposedLink?: boolean } = {},
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await prisma.session.create({
    data: { tokenHash: sha256Hex(token), userId, expiresAt, viaExposedLink: options.viaExposedLink === true },
  });
  return { token, expiresAt };
}

export async function destroySession(token: string): Promise<void> {
  await prisma.session.deleteMany({ where: { tokenHash: sha256Hex(token) } });
}

export function sessionTokenFromRequest(cookies: unknown): string | null {
  if (typeof cookies !== 'object' || cookies === null) return null;
  const value = (cookies as Record<string, unknown>)[SESSION_COOKIE];
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * Loads the session's user (with memberships — the session DTO and role gates
 * both need them) onto req.user; 401 JSON when absent or expired. A session
 * minted from a demo-mode devLink is deleted on first use after a real company
 * connects: anyone who could reach the server during the demo window could
 * have asked for that link, so it must not carry over to real books.
 */
export const requireUser: RequestHandler = asyncHandler(async (req, _res, next) => {
  const token = sessionTokenFromRequest(req.cookies);
  if (!token) throw new HttpError(401, 'Not signed in', 'UNAUTHENTICATED');
  const session = await prisma.session.findUnique({
    where: { tokenHash: sha256Hex(token) },
    include: { user: { include: { memberships: true } } },
  });
  if (!session || session.expiresAt.getTime() <= Date.now()) {
    throw new HttpError(401, 'Session expired — sign in again', 'UNAUTHENTICATED');
  }
  if (session.viaExposedLink && !(await devLoginAllowed())) {
    await prisma.session.deleteMany({ where: { id: session.id } });
    throw new HttpError(401, 'Session expired — sign in again', 'UNAUTHENTICATED');
  }
  req.user = session.user;
  req.sessionViaExposedLink = session.viaExposedLink;
  next();
});

// ---------------------------------------------------------------------------
// Per-company roles (handoff §5 matrix, scoped per company; specs.md §2)
// ---------------------------------------------------------------------------

/** viewer < categorizer < admin. */
const ROLE_RANK: Record<Role, number> = { viewer: 0, categorizer: 1, admin: 2 };

export function roleRank(role: Role): number {
  return ROLE_RANK[role];
}

/** The slice of the Prisma client effectiveRole needs — injectable for tests. */
export interface MembershipReader {
  membership: {
    findUnique(args: {
      where: { userId_companyId: { userId: string; companyId: string } };
      select: { role: true };
    }): Promise<{ role: Role } | null>;
  };
}

/**
 * The user's effective role for a company: instance admins are 'admin'
 * everywhere; everyone else gets their Membership role, or null when they
 * have no membership in that company.
 */
export async function effectiveRole(
  user: Pick<User, 'id' | 'isInstanceAdmin'>,
  companyId: string,
  db: MembershipReader = prisma,
): Promise<Role | null> {
  if (user.isInstanceAdmin) return 'admin';
  const membership = await db.membership.findUnique({
    where: { userId_companyId: { userId: user.id, companyId } },
    select: { role: true },
  });
  return membership?.role ?? null;
}

/**
 * Per-company role gate (run after requireUser, and after withCompany on
 * company routers — the company the request targets is req.company, falling
 * back to req.params.companyId for routers that scope later). The minimum
 * required role is the lowest-ranked of `roles`; a higher role always passes,
 * and instance admins pass everything.
 */
export function requireRole(...roles: Role[]): RequestHandler {
  const minRank = Math.min(...roles.map(roleRank));
  return asyncHandler(async (req, _res, next) => {
    const user = req.user;
    if (!user) throw new HttpError(401, 'Not signed in', 'UNAUTHENTICATED');
    if (user.isInstanceAdmin) {
      next();
      return;
    }
    const companyId = req.company?.id ?? req.params.companyId;
    if (!companyId) {
      // A company-role gate on a route with no company in scope is a wiring
      // bug — fail closed rather than letting a non-admin through.
      throw new HttpError(403, 'You do not have permission to do that', 'FORBIDDEN');
    }
    const role = await effectiveRole(user, companyId);
    if (role === null || roleRank(role) < minRank) {
      throw new HttpError(403, 'You do not have permission to do that', 'FORBIDDEN');
    }
    next();
  });
}

/**
 * Instance-admin gate (run after requireUser): instance settings, user +
 * membership management, connecting/disconnecting companies.
 */
export const requireInstanceAdmin: RequestHandler = (req, _res, next) => {
  const user = req.user;
  if (!user) {
    next(new HttpError(401, 'Not signed in', 'UNAUTHENTICATED'));
    return;
  }
  if (!user.isInstanceAdmin) {
    next(new HttpError(403, 'You do not have permission to do that', 'FORBIDDEN'));
    return;
  }
  next();
};

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * CSRF hardening: on mutating requests, an Origin header (when present) must
 * match one of the deployment's accepted origins — the environment's APP_URL
 * and the configured public address. Requests without an Origin header (curl,
 * same-origin GET-initiated fetches in old browsers) pass through.
 */
export const originCheck: RequestHandler = (req, _res, next) => {
  if (!MUTATING_METHODS.has(req.method)) {
    next();
    return;
  }
  const origin = req.headers.origin;
  if (origin === undefined) {
    next();
    return;
  }
  let actual: string | null;
  try {
    actual = new URL(origin).origin;
  } catch {
    actual = null;
  }
  // The configured public address is one of several accepted origins, never the
  // only one — see allowedOrigins(). A wrong value must not be able to reject
  // the very request that would correct it.
  allowedOrigins()
    .then((allowed) => {
      if (actual === null || !allowed.has(actual)) {
        next(new HttpError(403, 'Cross-origin request rejected', 'BAD_ORIGIN'));
        return;
      }
      next();
    })
    .catch(() => {
      next(new HttpError(403, 'Cross-origin request rejected', 'BAD_ORIGIN'));
    });
};
