import { Router, Request, Response } from 'express';
import { prisma } from '../prisma';
import { isMongoConnected } from '../mongodb';

export const healthRouter = Router();

// GET /api/v1/health — detailed health/readiness for operators and for
// the Docker healthcheck path. The database probe is a real query
// (SELECT 1), so this endpoint reports DOWN when the database is
// unreachable — it is not a "process is alive" stub. The plain liveness
// probe GET /healthz (in server/src/index.ts) intentionally does NOT
// touch the database, so a DB outage does not make the orchestrator
// restart a healthy process; /ready and this endpoint are the ones that
// gate traffic.
healthRouter.get('/', async (req: Request, res: Response) => {
  const startedAt = Date.now();
  try {
    // Database connectivity probe — real query, not a cached flag.
    await prisma.$queryRaw`SELECT 1`;
    const dbLatencyMs = Date.now() - startedAt;
    res.json({
      status: 'UP',
      ready: true,
      timestamp: new Date().toISOString(),
      service: 'DairyOS Enterprise Backend',
      version: '1.0.0',
      uptimeSeconds: Math.floor(process.uptime()),
      checks: {
        database: { status: 'ok', latencyMs: dbLatencyMs },
        mongodb: isMongoConnected()
          ? { status: 'ok' }
          : process.env.MONGODB_URI
            ? { status: 'unavailable', detail: 'MONGODB_URI is set but the client is not connected' }
            : { status: 'standby', detail: 'Local SQLite mode — MongoDB not configured' },
      },
    });
  } catch (error: any) {
    // Do not leak the raw DB error text: it can contain connection
    // strings/hostnames. Log it server-side, return a generic status.
    console.error('[health] database probe failed:', error?.message || error);
    res.status(503).json({
      status: 'DOWN',
      ready: false,
      timestamp: new Date().toISOString(),
      service: 'DairyOS Enterprise Backend',
      version: '1.0.0',
      checks: {
        database: { status: 'error', detail: 'Database is unreachable' },
      },
    });
  }
});
