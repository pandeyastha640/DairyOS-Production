import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import { healthRouter } from './routes/health';
import { authRouter } from './routes/auth';
import { farmersRouter } from './routes/farmers';
import { cattleRouter } from './routes/cattle';
import { collectionsRouter } from './routes/collections';
import { chillingRouter } from './routes/chilling';
import { processingRouter } from './routes/processing';
import { salesRouter } from './routes/sales';
import { paymentsRouter } from './routes/payments';
import { metricsRouter } from './routes/metrics';
import { iotRouter } from './routes/iot';
import { aiRouter } from './routes/ai';
import { qualityRouter } from './routes/quality';
import { notificationsRouter } from './routes/notifications';
import { federationRouter } from './routes/federation';
import { soilRouter } from './routes/soil';
import { shgRouter } from './routes/shg';
import { bilonaRouter } from './routes/bilona';
import { whatsappRouter } from './routes/whatsapp';
import { gausevaRouter } from './routes/gauseva';
import { syncRouter } from './routes/sync';
import { farmerPortalRouter } from './routes/farmerPortal';
import { farmerRegistrationRouter } from './routes/farmerRegistration';
import { farmerPortalAccessRouter } from './routes/farmerPortalAccess';
import { tenantsRouter } from './routes/tenants';
import { bankAccountsRouter } from './routes/bankAccounts';
import { inventoryRouter } from './routes/inventory';
import { feedRouter } from './routes/feed';
import { productsRouter } from './routes/products';
import { distributionRouter } from './routes/distribution';
import { packagingRouter } from './routes/packaging';
import { settingsRouter } from './routes/settings';
import { prisma } from './prisma';
import { connectMongo, disconnectMongo, isMongoConnected } from './mongodb';
import { authenticate, authorizeApiRequest, AuthenticatedRequest, validateAuthConfiguration } from './middleware/auth';
import { resolveTenant } from './middleware/tenant';
import { authRateLimiter, webhookRateLimiter } from './middleware/rateLimit';

dotenv.config();
validateAuthConfiguration();

const app = express();

// Trust the nginx reverse proxy (one hop) so req.ip / X-Forwarded-For
// reflect the real client. Required for the per-IP rate limiters and for
// correct client IPs in logs. Only the first proxy hop is trusted; do not
// raise this if more proxies are added in front without review.
app.set('trust proxy', 1);
const PORT = process.env.PORT || 5000;
const configuredCorsOrigins = new Set(
  (process.env.CORS_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean)
);

// Security & Utility Middleware
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      formAction: ["'self'"],
      frameSrc: ["'none'"],
      manifestSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use(cors({
  credentials: true,
  origin: (origin, callback) => {
    const localDevelopmentOrigin = process.env.NODE_ENV !== 'production' &&
      Boolean(origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
    callback(null, !origin || configuredCorsOrigins.has(origin) || localDevelopmentOrigin);
  },
}));
app.use(express.json({
  limit: '10mb',
  verify: (req, _res, buffer) => {
    (req as AuthenticatedRequest).rawBody = Buffer.from(buffer);
  },
}));

// Lightweight production request performance logger.
// Logs method + path + status + duration ONLY — never headers, bodies,
// cookies, tokens or query strings, so no credential can leak into logs.
app.use((req: Request, res: Response, next: NextFunction) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    if (req.path !== '/healthz' && req.path !== '/ready') {
      console.log(`[HTTP] ${req.method} ${req.originalUrl || req.path} -> ${res.statusCode} (${duration}ms)`);
    }
  });
  next();
});

// Tenant resolution (Phase 1) runs before every route, including the
// public ones: subdomain `<slug>.erp.example.com`, then the `/t/<slug>/`
// path prefix (stripped so existing routes keep working), then the
// default tenant. It sets req.tenant / req.tenantSpecified; unknown
// slugs 404 here and never silently fall back to the default tenant.
// It must stay BEFORE the /api/v1 auth gate below — the gate's JWT
// tenant checks read the tenant this middleware resolved.
app.use(resolveTenant);

// Liveness & Readiness Probes for Kubernetes / Docker / Cloud Run
app.get('/healthz', (_req: Request, res: Response) => {
  res.status(200).json({ status: 'UP', timestamp: new Date().toISOString() });
});

app.get('/ready', async (_req: Request, res: Response) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({
      status: 'READY',
      database: 'CONNECTED',
      mongodb: isMongoConnected() ? 'CONNECTED' : (process.env.MONGODB_URI ? 'CONNECTING_OR_FAILED' : 'STANDBY (Local SQLite Mode)'),
      uptimeSeconds: Math.floor(process.uptime()),
      memoryUsageMB: +(process.memoryUsage().rss / 1024 / 1024).toFixed(1),
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    // Log the real error server-side; do not return it — DB error text
    // can contain hostnames/connection details.
    console.error('[ready] database probe failed:', err?.message || err);
    res.status(503).json({
      status: 'DEGRADED',
      database: 'DISCONNECTED',
      error: 'Database is unreachable',
      timestamp: new Date().toISOString(),
    });
  }
});


// API Routes
// Rate limits (server/src/middleware/rateLimit.ts, in-memory per client
// IP by default; RATE_LIMIT_BACKEND=redis + REDIS_URL switches the same
// limiters to a shared Redis-backed store). The auth limiter is a coarse flood control in front of the
// per-account login lockout in routes/auth.ts; the webhook limiter guards
// the unauthenticated HMAC-verified payment callback.
app.use('/api/v1/auth', authRateLimiter);
app.use('/api/v1/payments/webhook', webhookRateLimiter);
app.use('/api/v1/health', healthRouter);
app.use('/api/v1/auth', authRouter);

// Farmer self-registration (public /register + /register/consent, admin
// /registrations) MUST mount before the global /api/v1 auth gate below:
// the gate would 401 the public routes and the /farmer API_ACCESS policy
// would 403 admin reviewers. The router enforces authenticate +
// farmers:write on its admin routes itself, so mounting before the gate
// does not open them. Non-matching requests fall through to the portal.
app.use('/api/v1/farmer', farmerRegistrationRouter);

// Farmer portal-access requests (D6: public /portal-access/request +
// /portal-access/consent, admin /portal-access-requests) mount under the
// same /api/v1/farmer prefix, before the global auth gate, for the same
// reason as the registration router above. Non-matching requests fall
// through to the portal router.
app.use('/api/v1/farmer', farmerPortalAccessRouter);

// Tenant onboarding (Phase 2b: public GET /tenants/current + platform-admin
// POST / and GET /) mounts under /api/v1/tenants, before the global auth
// gate, for the same reason as the farmer routers above: /current must be
// reachable without a session (the login page reads it). The router
// enforces authenticate + tenants:* + the platform-admin rule on its
// protected routes itself, so mounting before the gate does not open them.
app.use('/api/v1/tenants', tenantsRouter);

// Every business API requires a valid server-issued session and a server-side role policy.
// The payment callback is exempt from browser sessions and verifies its provider HMAC itself.
app.use('/api/v1', (req, res, next) => {
  if (req.method === 'POST' && req.path === '/payments/webhook') return next();
  return authenticate(req as AuthenticatedRequest, res, () =>
    authorizeApiRequest(req as AuthenticatedRequest, res, next)
  );
});

app.use('/api/v1/farmers', farmersRouter);
// Bank-account (beneficiary) registry, nested under the farmer. The
// global /api/v1 gate maps this path to the /farmers policy
// (GET -> farmers:read, POST -> farmers:write); the router enforces
// farmers:write on its write routes itself.
app.use('/api/v1/farmers/:farmerCode/bank-accounts', bankAccountsRouter);
app.use('/api/v1/cattle', cattleRouter);
app.use('/api/v1/collections', collectionsRouter);
app.use('/api/v1/chilling', chillingRouter);
app.use('/api/v1/processing', processingRouter);
app.use('/api/v1/sales', salesRouter);
app.use('/api/v1/payments', paymentsRouter);
app.use('/api/v1/quality', qualityRouter);
app.use('/api/v1/metrics', metricsRouter);
app.use('/api/v1/iot', iotRouter);
app.use('/api/v1/ai', aiRouter);
app.use('/api/v1/notifications', notificationsRouter);
app.use('/api/v1/federation', federationRouter);
// R1 routers. API_ACCESS entries for all of these live in the canonical
// catalogue server/src/permissions.ts (imported by middleware/auth.ts).
app.use('/api/v1/inventory', inventoryRouter);
app.use('/api/v1/feed', feedRouter);
app.use('/api/v1/products', productsRouter);
app.use('/api/v1/distribution', distributionRouter);
app.use('/api/v1/packaging', packagingRouter);
app.use('/api/v1/settings', settingsRouter);
app.use('/api/v1/soil', soilRouter);
app.use('/api/v1/shg', shgRouter);
app.use('/api/v1/bilona', bilonaRouter);
app.use('/api/v1/whatsapp', whatsappRouter);
app.use('/api/v1/gauseva', gausevaRouter);
app.use('/api/v1/sync', syncRouter);
app.use('/api/v1/farmer', farmerPortalRouter);

// Root route
app.get('/', (req: Request, res: Response) => {
  res.json({
    name: 'DairyOS Enterprise ERP API Server',
    status: 'ACTIVE',
    version: '1.0.0',
    endpoints: [
      '/api/v1/health',
      '/api/v1/auth/login',
      '/api/v1/farmers',
      '/api/v1/cattle',
      '/api/v1/collections',
      '/api/v1/chilling/tanks',
      '/api/v1/chilling/reconciliation',
      '/api/v1/processing/batches',
      '/api/v1/sales/orders',
      '/api/v1/payments',
      '/api/v1/payments/pending-summary',
      '/api/v1/inventory',
      '/api/v1/feed',
      '/api/v1/products',
      '/api/v1/distribution',
      '/api/v1/packaging',
      '/api/v1/settings',
      '/api/v1/settings/pricing',
      '/api/v1/tenants',
      '/api/v1/tenants/current',
      '/api/v1/metrics/summary',
      '/api/v1/iot/devices',
      '/api/v1/iot/lactoscan',
      '/api/v1/ai/forecast-procurement',
      '/api/v1/ai/optimize-feed',
      '/api/v1/ai/analyze-anomalies',
    ],
  });
});

// Error handling middleware
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  console.error('Unhandled Server Error:', err);
  res.status(500).json({
    success: false,
    message: 'Internal Server Error',
  });
});

const server = app.listen(PORT, async () => {
  console.log(`🚀 DairyOS Backend API running on http://localhost:${PORT}`);
  try {
    await connectMongo();
  } catch (err: any) {
    console.warn(`[MongoDB Startup Notice]: ${err.message}`);
  }
});

const gracefulShutdown = async (signal: string) => {
  console.log(`\n🛑 Received ${signal}. Initiating graceful shutdown...`);
  server.close(async () => {
    try {
      await disconnectMongo();
      await prisma.$disconnect();
      console.log('✅ Prisma & MongoDB clients disconnected. Server closed cleanly.');
      process.exit(0);
    } catch (e: any) {
      console.error('Error disconnecting database clients:', e.message);
      process.exit(1);
    }
  });
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));


export default app;
