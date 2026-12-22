import { Request, Response, NextFunction } from 'express';
import { getClientIp } from './auth';
import { RespRedisClient } from './redisStore';

// ---------------------------------------------------------------------------
// Rate limiter (R1 hardening, worker C), with an optional Redis backend
// (D5). Dependency-free: the in-memory store is a plain Map and the Redis
// store speaks RESP over node:net via server/src/middleware/redisStore.ts
// — no `express-rate-limit` / `redis` / `ioredis` dependency is installed.
//
// BACKEND SELECTION (resolved lazily on the FIRST request, not at import
// time — server/src/index.ts imports this module before dotenv.config()
// runs, so env read at import time would miss .env):
//   RATE_LIMIT_BACKEND=redis   → shared Redis-backed fixed windows
//   anything else / unset     → the original in-memory store, byte-
//                               identical behaviour to before D5
//   REDIS_URL                 → Redis URL, default redis://127.0.0.1:6379
//                               (REDIS_URL is already in .env.production.example)
// When the Redis backend is on but Redis is unreachable, slow, or returns
// an error, the limiter falls back to the in-memory store FOR THAT REQUEST
// and logs ONE loud warning (throttled to once per minute while Redis
// stays down, plus one line when it recovers). It never crashes the
// request and never fails open silently: the fallback is visible in logs.
// Responses stay identical in shape either way (same headers, same 429).
//
// LIMITS OF THIS DESIGN (read before scaling):
// - The in-memory store is per-process. The Docker Compose deployment
//   runs ONE api replica, so one in-memory store is correct there. With
//   RATE_LIMIT_BACKEND=redis the counters live in Redis and are shared
//   across replicas; that is the backend to use when scaling out.
// - This is a coarse flood-control layer. Fine-grained abuse controls
//   already exist where they matter: login has a 5-failed-attempts /
//   15-minute per-email+IP lockout and password-reset requests are
//   per-email+IP limited in server/src/routes/auth.ts. This limiter sits
//   in front of those routes in server/src/index.ts and does not replace
//   them.
// ---------------------------------------------------------------------------

export interface RateLimitOptions {
  /** Length of one counting window, in milliseconds. */
  windowMs: number;
  /** Maximum requests allowed per key inside one window. */
  max: number;
  /** Message returned in the 429 JSON body. */
  message?: string;
  /**
   * Namespace for the Redis key (ratelimit:<keyPrefix>:<ip>), so the auth
   * and webhook limiters do not share one counter. Defaults to 'default'.
   * Ignored by the in-memory store, which is already per-limiter.
   */
  keyPrefix?: string;
}

/** Result of counting one request against a store. */
export interface RateLimitHit {
  /** Requests counted for this key inside the current window, incl. this one. */
  count: number;
  /** Milliseconds until the current window ends (0 when already ended). */
  ttlMs: number;
}

/** A counting backend. `hit` must reject (never hang) when it cannot count. */
export interface RateLimitStore {
  hit(key: string, windowMs: number): Promise<RateLimitHit>;
}

interface WindowEntry {
  count: number;
  windowStart: number;
}

/** The original in-memory fixed-window store, unchanged in behaviour. */
class MemoryRateLimitStore implements RateLimitStore {
  private readonly hits = new Map<string, WindowEntry>();

  constructor(windowMs: number) {
    // Sweep stale windows so the map cannot grow without bound. Runs once
    // per window; unref'd so it never keeps the process alive on its own.
    const sweep = setInterval(() => {
      const cutoff = Date.now() - windowMs;
      for (const [key, entry] of this.hits) {
        if (entry.windowStart < cutoff) this.hits.delete(key);
      }
    }, windowMs);
    if (typeof sweep.unref === 'function') sweep.unref();
  }

  async hit(key: string, windowMs: number): Promise<RateLimitHit> {
    const now = Date.now();
    const existing = this.hits.get(key);
    const entry: WindowEntry =
      existing && now - existing.windowStart < windowMs
        ? existing
        : { count: 0, windowStart: now };
    entry.count += 1;
    this.hits.set(key, entry);
    return { count: entry.count, ttlMs: entry.windowStart + windowMs - now };
  }
}

/**
 * Redis-backed fixed-window store: INCR the per-key counter, then make
 * sure the key expires at the end of the window. The EXPIRE is (re)applied
 * when the key is fresh (count === 1) or when it somehow has no expiry
 * (TTL === -1, e.g. a crash between INCR and EXPIRE on an earlier
 * request), so a counter can never live forever.
 */
class RedisRateLimitStore implements RateLimitStore {
  constructor(
    private readonly client: RespRedisClient,
    private readonly keyPrefix: string,
  ) {}

  async hit(key: string, windowMs: number): Promise<RateLimitHit> {
    const redisKey = `ratelimit:${this.keyPrefix}:${key}`;
    const count = await this.client.incr(redisKey);
    const windowSeconds = Math.max(1, Math.ceil(windowMs / 1000));
    let ttl = await this.client.ttl(redisKey);
    if (count === 1 || ttl === -1) {
      await this.client.expire(redisKey, windowSeconds);
      ttl = windowSeconds;
    } else if (ttl === -2) {
      // Key vanished between INCR and TTL (eviction / flush). Treat the
      // window as fresh rather than reporting a 0-second window.
      ttl = windowSeconds;
    }
    return { count, ttlMs: Math.max(0, ttl * 1000) };
  }
}

/** Test / wiring override. `backend` + `redisUrl` mirror the env gate. */
export interface RateLimiterDeps {
  backend?: 'memory' | 'redis';
  redisUrl?: string;
}

const DEFAULT_REDIS_URL = 'redis://127.0.0.1:6379';
/** Minimum gap between repeated Redis-fallback warnings, in milliseconds. */
const FALLBACK_WARN_THROTTLE_MS = 60 * 1000;

export function createRateLimiter(options: RateLimitOptions, deps: RateLimiterDeps = {}) {
  const { windowMs, max } = options;
  const message =
    options.message || 'Too many requests. Please wait and try again.';
  const keyPrefix = options.keyPrefix || 'default';

  const memoryStore = new MemoryRateLimitStore(windowMs);

  // Resolved lazily on first request (see the header comment on why).
  let primary: RateLimitStore | null = null;
  let primaryIsRedis = false;
  let redisClient: RespRedisClient | null = null;
  let redisFailed = false;
  let lastFallbackWarnAt = 0;

  function logFallback(reason: string): void {
    const now = Date.now();
    if (now - lastFallbackWarnAt < FALLBACK_WARN_THROTTLE_MS) return;
    lastFallbackWarnAt = now;
    console.warn(
      `[rate-limit][redis-fallback] Redis unavailable (${reason}) — ` +
        `falling back to IN-MEMORY rate limiting for prefix "${keyPrefix}". ` +
        `Limits are per-process until Redis recovers. ` +
        `This warning repeats at most once per minute while Redis is down.`,
    );
  }

  function resolvePrimary(): RateLimitStore {
    if (primary) return primary;
    const backend =
      deps.backend ??
      (process.env.RATE_LIMIT_BACKEND === 'redis' ? 'redis' : 'memory');
    if (backend !== 'redis') {
      primary = memoryStore;
      primaryIsRedis = false;
      return primary;
    }
    const redisUrl = deps.redisUrl ?? process.env.REDIS_URL ?? DEFAULT_REDIS_URL;
    try {
      redisClient = new RespRedisClient(redisUrl);
    } catch (err) {
      // Bad URL (e.g. rediss:// — TLS is not implemented): fall back
      // permanently for this limiter and say so loudly, once.
      logFallback(err instanceof Error ? err.message : String(err));
      primary = memoryStore;
      primaryIsRedis = false;
      return primary;
    }
    console.info(
      `[rate-limit] Redis-backed rate limiting enabled for prefix "${keyPrefix}" ` +
        `(${redisClient.host}:${redisClient.port}). ` +
        `Falls back to in-memory limiting with a warning if Redis is unreachable.`,
    );
    primary = new RedisRateLimitStore(redisClient, keyPrefix);
    primaryIsRedis = true;
    return primary;
  }

  return async function rateLimiter(req: Request, res: Response, next: NextFunction) {
    try {
      const key = getClientIp(req);
      const store = resolvePrimary();
      let hit: RateLimitHit;
      try {
        hit = await store.hit(key, windowMs);
        if (redisFailed) {
          redisFailed = false;
          console.info(
            `[rate-limit] Redis recovered for prefix "${keyPrefix}" — shared rate limiting resumed.`,
          );
        }
      } catch (err) {
        // Redis (or the primary store) could not count this request.
        // Fall back to the in-memory store for this request: never crash,
        // never fail open silently — the fallback is logged (throttled).
        if (primaryIsRedis) {
          redisFailed = true;
          logFallback(err instanceof Error ? err.message : String(err));
        }
        hit = await memoryStore.hit(key, windowMs);
      }

      const now = Date.now();
      const remaining = Math.max(0, max - hit.count);
      res.setHeader('RateLimit-Limit', String(max));
      res.setHeader('RateLimit-Remaining', String(remaining));
      res.setHeader(
        'RateLimit-Reset',
        String(Math.ceil((now + hit.ttlMs) / 1000)),
      );

      if (hit.count > max) {
        const retryAfterSeconds = Math.max(1, Math.ceil(hit.ttlMs / 1000));
        res.setHeader('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          success: false,
          message,
          retryAfterSeconds,
        });
      }
      return next();
    } catch (err) {
      // Defensive: the fallback store itself failed. Hand the error to
      // Express rather than hanging the request or sending a half reply.
      return next(err);
    }
  };
}

/**
 * Coarse flood control for every /api/v1/auth route (login, refresh,
 * password reset, MFA). 100 requests / 15 min per client IP. Legitimate
 * use is far below this; the per-account lockout in routes/auth.ts is
 * what actually stops credential stuffing against a single account.
 */
export const authRateLimiter = createRateLimiter(
  {
    windowMs: 15 * 60 * 1000,
    max: 100,
    message: 'Too many authentication requests from this address. Try again in a few minutes.',
    keyPrefix: 'auth',
  },
);

/**
 * Flood control for the payment-provider webhook (POST /api/v1/payments/webhook).
 * The endpoint is unauthenticated by design (it verifies the provider HMAC
 * itself), so a per-IP cap is the only cheap abuse control available here.
 * 60 deliveries / minute per IP is far above any real provider's retry
 * cadence; replays are also deduped by eventId in the webhook handler.
 */
export const webhookRateLimiter = createRateLimiter(
  {
    windowMs: 60 * 1000,
    max: 60,
    message: 'Too many webhook deliveries from this address. Try again shortly.',
    keyPrefix: 'webhook',
  },
);
