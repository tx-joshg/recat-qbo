// Recat server entrypoint — wires middleware, routers, static client serving
// (production), the error middleware, and the background job scheduler.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
import { env, isProd } from './env.js';
import { errorMiddleware } from './lib/http.js';
import { originCheck } from './middleware/auth.js';
import { drainJobs, startJobs, stopJobs } from './jobs/scheduler.js';
import { prisma } from './lib/prisma.js';
import { installCrashLogging, installShutdownHandlers } from './lib/shutdown.js';
import { securityHeaders } from './middleware/securityHeaders.js';
import { createHealthRouter } from './routes/health.js';
import { compileTrustedProxy } from './services/trustedProxy.js';
import { authRouter } from './routes/auth.js';
import { localAuthRouter } from './routes/localAuth.js';
import { legalRouter } from './routes/legal.js';
import { auditRouter } from './routes/audit.js';
import { autopilotRouter } from './routes/autopilot.js';
import {
  attachmentDownloadsRouter,
  attachmentUploadsRouter,
  companyAttachmentGrantsRouter,
  transactionAttachmentsRouter,
} from './routes/attachments.js';
import { companiesRouter } from './routes/companies.js';
import { dashboardRouter, meRouter } from './routes/dashboard.js';
import { instanceRouter, setupRouter } from './routes/instance.js';
import { qboOauthRouter } from './routes/qboOauth.js';
import { reportsRouter } from './routes/reports.js';
import { ruleCandidatesRouter } from './routes/ruleCandidates.js';
import { rulesRouter } from './routes/rules.js';
import { tagsRouter } from './routes/tags.js';
import { taxRouter } from './routes/tax.js';
import {
  companyTransactionsRouter,
  transactionActionsRouter,
  transferCandidatesRouter,
} from './routes/transactions.js';
import { usersRouter } from './routes/users.js';
import { webhooksRouter } from './routes/webhooks.js';
import { mcpTokensRouter } from './routes/mcpTokens.js';
import { receiptsRouter } from './routes/receipts.js';
import { receiptSettingsRouter } from './routes/receiptSettings.js';
import { createRecatBearerAuth, createRecatTokenVerifier } from './mcp/auth.js';
import { createMcpHttpGuards } from './mcp/httpGuards.js';
import {
  BoundedRateLimiter,
  createRateLimitMiddleware,
  mcpIpRateLimitKey,
  mcpTokenRateLimitKey,
} from './mcp/rateLimit.js';
import { createRecatMcpRequestHandler } from './mcp/server.js';
import { MCP_SCHEMA_BOUNDS } from './mcp/schemaBounds.js';
import { allowedOrigins } from './services/publicUrl.js';

installCrashLogging();

const app = express();
app.set('trust proxy', compileTrustedProxy(env.TRUSTED_PROXY_IPS, env.TRUSTED_PROXY_HOP));
app.disable('x-powered-by');

app.use(securityHeaders);
// Health checks first: no cookies, origin checks or rate limits in the way.
app.use(createHealthRouter());

app.use(cookieParser());

const mcpIpLimiter = new BoundedRateLimiter({
  limit: 120,
  windowMs: 60_000,
  maxKeys: 10_000,
});
const mcpTokenLimiter = new BoundedRateLimiter({
  limit: 600,
  windowMs: 60_000,
  maxKeys: 10_000,
});
app.use(
  '/mcp',
  ...createMcpHttpGuards({
    appUrl: env.APP_URL,
    // The configured public URL, added to the boot-time one rather than
    // replacing it, so /mcp follows the address the rest of the app serves.
    resolveExtraOrigins: async () => [...(await allowedOrigins())],
    additionalHosts: isProd
      ? []
      : [`${new URL(env.APP_URL).hostname}:${env.PORT}`],
    maxBodyBytes: MCP_SCHEMA_BOUNDS.maxInputBytes,
  }),
  createRateLimitMiddleware({
    limiter: mcpIpLimiter,
    key: mcpIpRateLimitKey,
  }),
  createRecatBearerAuth(createRecatTokenVerifier()),
  createRateLimitMiddleware({
    limiter: mcpTokenLimiter,
    key: mcpTokenRateLimitKey,
  }),
  createRecatMcpRequestHandler(),
);

// Webhooks need the raw body for HMAC verification — mounted before
// express.json (the router applies express.raw itself).
app.use('/webhooks/qbo', webhooksRouter);

app.use(express.json({ limit: '1mb' }));
app.use(originCheck);

// Root-mounted routers (absolute paths inside).
app.use(legalRouter); // /eula, /privacy — public pages for Intuit's app requirements
app.use(localAuthRouter); // /auth/methods, /auth/local
app.use(authRouter); // /auth/magic-link, /auth/callback, /auth/logout, /api/session
app.use(qboOauthRouter); // /auth/qbo/callback, /auth/qbo/mock-consent

// /api — company-scoped data routers first (specific paths), then the
// company resource router.
app.use('/api/users', usersRouter);
app.use(
  '/api/companies/:companyId/transactions/:transactionId/attachments',
  transactionAttachmentsRouter,
);
app.use(
  '/api/companies/:companyId/attachment-upload-grants',
  companyAttachmentGrantsRouter,
);
app.use('/api/attachment-uploads', attachmentUploadsRouter);
app.use('/api/attachment-downloads', attachmentDownloadsRouter);
app.use(
  '/api/companies/:companyId/receipt-settings',
  receiptSettingsRouter,
);
app.use('/api/companies/:companyId/receipts', receiptsRouter);
app.use('/api/companies/:companyId/transactions', companyTransactionsRouter);
app.use('/api/companies/:companyId/transfer-candidates', transferCandidatesRouter);
app.use('/api/companies/:companyId/tags', tagsRouter);
app.use('/api/companies/:companyId/tax', taxRouter);
app.use('/api/companies/:companyId/rule-candidates', ruleCandidatesRouter);
app.use('/api/companies/:companyId/rules', rulesRouter);
app.use('/api/companies/:companyId/reports', reportsRouter);
app.use('/api/companies/:companyId/dashboard', dashboardRouter);
app.use('/api/companies/:companyId/audit', auditRouter);
app.use('/api/companies/:companyId/autopilot', autopilotRouter);
app.use('/api/companies', companiesRouter);
app.use('/api/transactions', transactionActionsRouter);
app.use('/api/instance', instanceRouter);
app.use('/api/setup', setupRouter);
app.use('/api/me/mcp-tokens', mcpTokensRouter);
app.use('/api/me', meRouter);

// Unknown API/auth routes get a JSON 404 rather than the SPA fallback.
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// Production: serve the built client and fall back to index.html for SPA
// routes (never for /api, /auth, or /webhooks paths).
if (isProd) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const clientDist = path.resolve(here, '../../client/dist');
  app.use(express.static(clientDist));
  app.get('*', (req, res, next) => {
    if (
      req.path.startsWith('/api') ||
      req.path.startsWith('/auth') ||
      req.path.startsWith('/webhooks')
    ) {
      next();
      return;
    }
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

app.use(errorMiddleware);

// Demo and real companies coexist: demo vs real is a per-connection choice
// made in the UI, dispatched per company by realmId (lib/qbo/factory.ts).
// Users disconnect demo companies from Settings when they're done with them.

const server = app.listen(env.PORT, () => {
  const dryRun = env.DRY_RUN ? ' · DRY RUN (no QBO writes)' : '';
  console.log(`[recat] listening on http://localhost:${env.PORT}${dryRun}`);
  console.log(`[recat] app URL: ${env.APP_URL}`);
  startJobs();
});

installShutdownHandlers({
  server,
  stopJobs,
  drainJobs,
  close: () => prisma.$disconnect(),
  timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  exit: (code) => process.exit(code),
});
