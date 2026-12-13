// qboFactory — one factory that dispatches per company: MockQboClient when the
// company's realmId is one of the two built-in demo realms, RealQboClient
// otherwise. Demo vs real is a per-connection user choice (the connect flow's
// `mode`), never a boot-time env var. The factory also owns token persistence
// for connected companies.
//
// Cross-agent modules (lib/crypto, services/instanceSettings) are imported
// lazily so the demo seed can run before they exist.

import type { Company } from '../db.js';
import type { QboConnectionTestDto, QboPreflightDto } from '@recat/shared';
import type {
  QboClient,
  QboClientFactory,
  QboCompanyInfo,
  QboConnectMode,
  QboRevocationSource,
  QboTokenSet,
} from './types.js';
import { env } from '../../env.js';
import { prisma } from '../prisma.js';
import { QboAuthError } from './types.js';
import {
  RealQboClient,
  exchangeAuthCode,
  intuitAuthorizeUrl,
  refreshTokenGrant,
  revokeIntuitToken,
  type QboEnvironment,
} from './real.js';
import {
  MOCK_REALM_BLUEBIRD,
  MOCK_REALM_HARBOR,
  MockQboClient,
  mockAuthorizeUrl,
  mockTokenSet,
} from './mock.js';

/** Is this realm one of the built-in demo companies? */
export function isMockRealmId(realmId: string): boolean {
  return realmId === MOCK_REALM_HARBOR || realmId === MOCK_REALM_BLUEBIRD;
}

interface IntuitCreds {
  clientId: string;
  clientSecret: string;
}

// authorizeUrl() is synchronous (per QboClientFactory) but wizard-entered
// credentials live in the DB. We keep a cache seeded from env vars (which take
// precedence anyway) and refresh it in the background on module load and on
// every factory call that can await.
let cachedCreds: IntuitCreds = { clientId: env.QBO_CLIENT_ID, clientSecret: env.QBO_CLIENT_SECRET };
// The redirect URI comes from the same settings read rather than a second one:
// the preflight is the screen an operator copies it from, so it must be current,
// and the extra round trip would be pure waste.
let cachedRedirectUri = `${env.APP_URL}/auth/qbo/callback`;

async function refreshCreds(): Promise<IntuitCreds> {
  try {
    const { getInstanceSettings } = await import('../../services/instanceSettings.js');
    const s = await getInstanceSettings();
    cachedCreds = {
      clientId: env.QBO_CLIENT_ID || s.intuitClientId || '',
      clientSecret: env.QBO_CLIENT_SECRET || s.intuitClientSecret || '',
    };
    // Assigned after the credentials, and defensively: a malformed public URL
    // must not send this through the catch and discard a good credential read.
    if (typeof s.appUrl === 'string' && s.appUrl !== '') {
      cachedRedirectUri = `${s.appUrl.replace(/\/+$/, '')}/auth/qbo/callback`;
    }
  } catch {
    // instance settings unavailable (first boot, DB down) — keep env values
  }
  return cachedCreds;
}

void refreshCreds();

/** Are Intuit app credentials configured (env vars or wizard-entered)? The
 * real connect flow requires them; demo connections never do. */
export async function hasIntuitCredentials(): Promise<boolean> {
  const creds = await refreshCreds();
  return creds.clientId !== '' && creds.clientSecret !== '';
}

export async function getIntuitCredentialPreflight(): Promise<QboPreflightDto> {
  const creds = await refreshCreds();
  const clientIdConfigured = creds.clientId !== '';
  const clientSecretConfigured = creds.clientSecret !== '';
  const selectedEnvironment = await prisma.appConfig.findUnique({
    where: { key: 'qboEnvDefault' },
  });
  const environment =
    selectedEnvironment?.value === 'sandbox' ||
    selectedEnvironment?.value === 'production'
      ? selectedEnvironment.value
      : env.QBO_ENVIRONMENT;
  return {
    ok: clientIdConfigured && clientSecretConfigured,
    clientIdConfigured,
    clientSecretConfigured,
    environment,
    redirectUri: cachedRedirectUri,
    requiresOAuth: true,
  };
}

async function loadCompany(companyId: string): Promise<Company> {
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  if (!company) throw new Error(`Company ${companyId} not found`);
  if (company.disconnectedAt) {
    throw new QboAuthError(
      `Company "${company.nickname}" is disconnected from QuickBooks`,
      'COMPANY_DISCONNECTED',
    );
  }
  return company;
}

function holdingIdsOf(company: { holdingAccountIds: unknown }): string[] {
  const v = company.holdingAccountIds;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

// ---------------------------------------------------------------------------
// Per-company token rotation
//
// forCompany() builds a new client per call, so dashboard widgets, a sync and
// a post can each hold a client for the same company. Intuit rotates the
// refresh token on use and the stored row is updated with a compare-and-swap
// on the encrypted pair, so two clients refreshing on their own means the
// second loses the swap. Rotation is therefore shared per company here:
//   - callers holding the same stored generation share one in-flight rotation;
//   - a caller that arrives with a generation this process already rotated
//     (its client was built before the rotation finished) adopts the stored
//     tokens instead of refreshing again, but only when the stored row is the
//     direct descendant of its generation. A reconnect or disconnect writes
//     tokens outside that lineage, so a stale client still fails closed.
// ---------------------------------------------------------------------------

interface PersistedGeneration {
  accessToken: string; // encrypted, as stored
  refreshToken: string; // encrypted, as stored
}

interface Rotation {
  tokens: QboTokenSet;
  persisted: PersistedGeneration;
}

/** How long a finished rotation is remembered for clients built before it. */
const ROTATION_LINEAGE_TTL_MS = 2 * 60 * 60 * 1000;

const rotationsInFlight = new Map<string, Promise<Rotation>>();
/** generation key -> the generation it was rotated into, and when. */
const rotatedInto = new Map<string, { next: PersistedGeneration; at: number }>();

function generationKey(companyId: string, generation: PersistedGeneration): string {
  return `${companyId}\u0000${generation.refreshToken}`;
}

function rememberRotation(companyId: string, from: PersistedGeneration, next: PersistedGeneration): void {
  const now = Date.now();
  for (const [key, entry] of rotatedInto) {
    if (now - entry.at > ROTATION_LINEAGE_TTL_MS) rotatedInto.delete(key);
  }
  rotatedInto.set(generationKey(companyId, from), { next, at: now });
}

/** Follows this process's rotations from `from` to the newest descendant. */
function newestDescendant(companyId: string, from: PersistedGeneration): PersistedGeneration | null {
  let current: PersistedGeneration | null = null;
  let cursor = from;
  for (let hops = 0; hops < 64; hops += 1) {
    const entry = rotatedInto.get(generationKey(companyId, cursor));
    if (!entry || Date.now() - entry.at > ROTATION_LINEAGE_TTL_MS) break;
    current = entry.next;
    cursor = entry.next;
  }
  return current;
}

/** Test hook: forget shared rotation state between cases. */
export function resetTokenRotationStateForTests(): void {
  rotationsInFlight.clear();
  rotatedInto.clear();
}

async function adoptStoredDescendant(
  companyId: string,
  from: PersistedGeneration,
): Promise<Rotation | null> {
  const descendant = newestDescendant(companyId, from);
  if (descendant === null) return null;
  const row = await prisma.company.findUnique({ where: { id: companyId } });
  if (
    !row
    || row.disconnectedAt !== null
    || row.accessToken !== descendant.accessToken
    || row.refreshToken !== descendant.refreshToken
  ) {
    return null;
  }
  const { decrypt } = await import('../crypto.js');
  return {
    persisted: descendant,
    tokens: {
      accessToken: decrypt(descendant.accessToken),
      refreshToken: decrypt(descendant.refreshToken),
      expiresAt: row.tokenExpiresAt?.getTime() ?? 0,
    },
  };
}

async function rotateGeneration(
  companyId: string,
  from: PersistedGeneration,
  current: QboTokenSet,
): Promise<Rotation> {
  const creds = await refreshCreds();
  const { encrypt } = await import('../crypto.js');
  const rotated = await refreshTokenGrant({
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    refreshToken: current.refreshToken,
  });
  const next: PersistedGeneration = {
    accessToken: encrypt(rotated.accessToken),
    refreshToken: encrypt(rotated.refreshToken),
  };
  const stored = await prisma.company.updateMany({
    where: { id: companyId, disconnectedAt: null, ...from },
    data: { ...next, tokenExpiresAt: new Date(rotated.expiresAt) },
  });
  if (stored.count !== 1) {
    // Another rotation of this generation may have landed first (a client
    // built before it started). Continue with the stored descendant when it
    // is one; anything else means the connection was replaced.
    const adopted = await adoptStoredDescendant(companyId, from);
    if (adopted) return adopted;
    throw new QboAuthError('QuickBooks connection changed during token refresh.');
  }
  rememberRotation(companyId, from, next);
  return { tokens: rotated, persisted: next };
}

/** Rotates `from` once per process, however many clients ask at the same time. */
async function sharedRotation(
  companyId: string,
  from: PersistedGeneration,
  current: QboTokenSet,
): Promise<Rotation> {
  const adopted = await adoptStoredDescendant(companyId, from);
  if (adopted && adopted.tokens.expiresAt - Date.now() > TOKEN_ADOPT_MARGIN_MS) return adopted;
  if (adopted) return sharedRotation(companyId, adopted.persisted, adopted.tokens);

  return forcedRotation(companyId, from, current);
}

/** Always performs a grant (joining one already in flight for this generation). */
function forcedRotation(companyId: string, from: PersistedGeneration, current: QboTokenSet): Promise<Rotation> {
  const key = generationKey(companyId, from);
  let rotation = rotationsInFlight.get(key);
  if (!rotation) {
    rotation = rotateGeneration(companyId, from, current).finally(() => {
      if (rotationsInFlight.get(key) === rotation) rotationsInFlight.delete(key);
    });
    rotationsInFlight.set(key, rotation);
  }
  return rotation;
}

/**
 * An adopted token must outlive the client's own pre-expiry margin, or the
 * client would ask to refresh again straight away.
 */
const TOKEN_ADOPT_MARGIN_MS = 6 * 60 * 1000;

async function clientForCompany(company: Company): Promise<QboClient> {
  if (isMockRealmId(company.realmId)) {
    return new MockQboClient(company.realmId, holdingIdsOf(company));
  }

  if (!company.accessToken || !company.refreshToken) {
    throw new QboAuthError(`Company "${company.nickname}" has no QuickBooks tokens — reconnect required`);
  }
  const creds = await refreshCreds();
  const { decrypt } = await import('../crypto.js');
  const tokens: QboTokenSet = {
    accessToken: decrypt(company.accessToken),
    refreshToken: decrypt(company.refreshToken),
    expiresAt: company.tokenExpiresAt?.getTime() ?? 0,
  };
  let persisted: PersistedGeneration = { accessToken: company.accessToken, refreshToken: company.refreshToken };
  return new RealQboClient({
    realmId: company.realmId,
    environment: company.env as QboEnvironment,
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    holdingAccountQboIds: holdingIdsOf(company),
    tokens,
    onTokensRefreshed: async () => undefined, // rotateTokens owns persistence
    // Refresh tokens rotate on use: the shared rotation persists the new set
    // before any caller can use it.
    rotateTokens: async (current) => {
      const rotation = await sharedRotation(company.id, persisted, current);
      persisted = rotation.persisted;
      return rotation.tokens;
    },
  });
}

/**
 * Saved-credential diagnostic (issue #148). Reading CompanyInfo alone only
 * proves the current access token works; a broken refresh token or app
 * credential would surface an hour later. For a real company this first
 * refreshes with the saved credentials and stores the rotated set (shared with
 * any rotation already in flight), then reads CompanyInfo with the new token.
 */
export async function testCompanyConnection(companyId: string): Promise<QboConnectionTestDto> {
  let company = await loadCompany(companyId);
  const demo = isMockRealmId(company.realmId);
  if (!demo) {
    if (!company.accessToken || !company.refreshToken) {
      throw new QboAuthError(`Company "${company.nickname}" has no QuickBooks tokens — reconnect required`);
    }
    const { decrypt } = await import('../crypto.js');
    await forcedRotation(
      company.id,
      { accessToken: company.accessToken, refreshToken: company.refreshToken },
      {
        accessToken: decrypt(company.accessToken),
        refreshToken: decrypt(company.refreshToken),
        expiresAt: company.tokenExpiresAt?.getTime() ?? 0,
      },
    );
    company = await loadCompany(companyId);
  }
  const client = await clientForCompany(company);
  const info = await client.getCompanyInfo();
  return {
    ok: true,
    credentialsRefreshed: !demo,
    companyId: company.id,
    legalName: info.legalName,
    environment: company.env as QboConnectionTestDto['environment'],
    mode: isMockRealmId(company.realmId) ? 'demo' : 'quickbooks',
    checkedAt: new Date().toISOString(),
  };
}

export async function inspectAuthorizedConnection(args: {
  realmId: string;
  environment: QboEnvironment;
  mode: QboConnectMode;
  tokens: QboTokenSet;
}): Promise<{ info: QboCompanyInfo; tokens: QboTokenSet }> {
  if (args.mode === 'demo') {
    const client = new MockQboClient(args.realmId, []);
    return { info: await client.getCompanyInfo(), tokens: args.tokens };
  }

  const creds = await refreshCreds();
  let currentTokens = args.tokens;
  const client = new RealQboClient({
    realmId: args.realmId,
    environment: args.environment,
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    holdingAccountQboIds: [],
    tokens: currentTokens,
    onTokensRefreshed: async (tokens) => {
      currentTokens = tokens;
    },
  });
  const info = await client.getCompanyInfo();
  return { info, tokens: currentTokens };
}

// ---------------------------------------------------------------------------

export const qboFactory: QboClientFactory = {
  async authorizeUrl(state: string, mode: QboConnectMode): Promise<string> {
    if (mode === 'demo') return mockAuthorizeUrl(state);
    // Await rather than serving a cached value: the redirect_uri sent here must
    // match the one sent at exchange, and a stale read would send Intuit the
    // default URL on the first connect after a restart or a settings change.
    const creds = await refreshCreds();
    return intuitAuthorizeUrl({ clientId: creds.clientId, redirectUri: cachedRedirectUri, state });
  },

  async exchangeCode(code: string, _realmId: string, mode: QboConnectMode): Promise<QboTokenSet> {
    if (mode === 'demo') {
      // The mock ignores tokens entirely; the routes layer picks the realm via
      // resolveMockRealmId() from mock.ts.
      return mockTokenSet();
    }
    const creds = await refreshCreds();
    // Same source as authorizeUrl: OAuth requires both halves to send an
    // identical redirect_uri.
    return exchangeAuthCode({
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
      redirectUri: cachedRedirectUri,
      code,
    });
  },

  async forCompany(companyId: string): Promise<QboClient> {
    return clientForCompany(await loadCompany(companyId));
  },

};

/**
 * Uses a token snapshot captured by the local disconnect transaction. All
 * credential/provider preparation happens here, after local authority is gone.
 */
export async function revokeCapturedQboToken(source: QboRevocationSource): Promise<void> {
  const encryptedRefreshToken = source.refreshToken;
  if (encryptedRefreshToken === null || isMockRealmId(source.realmId)) return;
  try {
    const creds = await refreshCreds();
    const { decrypt } = await import('../crypto.js');
    await revokeIntuitToken({
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
      token: decrypt(encryptedRefreshToken),
    });
  } catch {
    // best effort; local disconnect authority has already been committed
  }
}
