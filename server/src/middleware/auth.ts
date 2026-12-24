import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { prisma } from '../prisma';
import { API_ACCESS, normalizeRole } from '../permissions';
import { getDefaultTenantId, getTenantById, isTenantActive } from '../tenant/context';

export const SESSION_COOKIE_NAME = 'dairyos_session';
export const REFRESH_COOKIE_NAME = 'dairyos_refresh';
const SESSION_MAX_AGE_MS = 8 * 60 * 60 * 1000;
const REFRESH_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  role: string;
  farmerCode?: string;
  /**
   * Tenant the session belongs to. Always present for sessions issued
   * after Phase 1 (setSessionCookie signs it into the JWT and
   * resolveSession refreshes it from the DB row). Absent only for
   * pre-Phase-1 tokens, which the transition rule in resolveSession
   * accepts until expiry and only on the default tenant.
   */
  tenantId?: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
  sessionJti?: string;
  rawBody?: Buffer;
}

type AuthEnvironment = {
  JWT_SECRET?: string;
  NODE_ENV?: string;
  DEMO_AUTH_ENABLED?: string;
};

export function validateAuthConfiguration(env: AuthEnvironment = process.env) {
  const secret = env.JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('JWT_SECRET must be configured with at least 32 characters before the API starts.');
  }

  if (env.NODE_ENV === 'production' && /replace|change.?me|example|dairyos|password|secret/i.test(secret)) {
    throw new Error('JWT_SECRET must be a unique production secret, not a sample or placeholder value.');
  }
}

export function isDemoAuthEnabled(env: AuthEnvironment = process.env) {
  return env.NODE_ENV !== 'production' && env.DEMO_AUTH_ENABLED === 'true';
}

function getJwtSecret() {
  validateAuthConfiguration();
  return process.env.JWT_SECRET!;
}

function cookieOptions(maxAge: number, pathPrefix = '') {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict' as const,
    maxAge,
    // Phase 1: the cookie path follows the tenant path prefix the
    // request arrived with (`/t/<slug>/api/v1`), so a browser that logs
    // in on one tenant's prefix actually sends the cookie on that
    // tenant's later requests — a Path=/api/v1 cookie is NOT sent on
    // /t/<slug>/api/v1/... requests. Default-tenant requests (no prefix)
    // keep the historical /api/v1 path, so existing sessions are
    // unaffected. Subdomain tenants need no prefix: their cookie is
    // already host-scoped. The tenant in the JWT is still the authority
    // server-side; the path only controls which requests carry it.
    path: `${pathPrefix}/api/v1`,
  };
}

/** The `/t/<slug>` prefix of the request, for cookie paths ('' if none). */
function requestPathPrefix(req?: Request): string {
  return req?.tenantPathPrefix ?? '';
}

/**
 * Issues the session JWT. Every token carries a `jti` (crypto.randomUUID)
 * so logout can revoke it via the RevokedToken table, and (since Phase 1)
 * the `tenantId` of the session — spread from `user.tenantId`, so any
 * caller that builds an AuthenticatedUser must set it (see
 * sessionUserFor() in routes/auth.ts).
 */
export function setSessionCookie(res: Response, user: AuthenticatedUser, req?: Request) {
  const token = jwt.sign({ ...user, jti: crypto.randomUUID() }, getJwtSecret(), { expiresIn: '8h' });
  res.cookie(SESSION_COOKIE_NAME, token, cookieOptions(SESSION_MAX_AGE_MS, requestPathPrefix(req)));
}

export function clearSessionCookie(res: Response, req?: Request) {
  // NOTE: do NOT pass maxAge here — Express 4.22 clearCookie with maxAge
  // keeps the future expiry (deprecated behaviour) and the cookie survives
  // logout. Omitting maxAge makes clearCookie expire it immediately.
  const { maxAge: _maxAge, ...opts } = cookieOptions(SESSION_MAX_AGE_MS, requestPathPrefix(req));
  res.clearCookie(SESSION_COOKIE_NAME, opts);
}

export function setRefreshCookie(res: Response, refreshToken: string, req?: Request) {
  res.cookie(REFRESH_COOKIE_NAME, refreshToken, {
    ...cookieOptions(REFRESH_MAX_AGE_MS, requestPathPrefix(req)),
    path: `${requestPathPrefix(req)}/api/v1/auth`,
  });
}

export function clearRefreshCookie(res: Response, req?: Request) {
  const { maxAge: _maxAge, ...opts } = cookieOptions(REFRESH_MAX_AGE_MS, requestPathPrefix(req));
  res.clearCookie(REFRESH_COOKIE_NAME, { ...opts, path: `${requestPathPrefix(req)}/api/v1/auth` });
}

function readCookie(req: Request, name: string): string | null {
  const prefix = `${name}=`;
  const value = req.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length);

  if (!value) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function readSessionCookie(req: Request): string | null {
  return readCookie(req, SESSION_COOKIE_NAME);
}

export function readRefreshCookie(req: Request): string | null {
  return readCookie(req, REFRESH_COOKIE_NAME);
}

/** SHA-256 hash used for refresh tokens and password-reset tokens (raw values are never stored). */
export function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

// ---------------------------------------------------------------------------
// MFA first-enrollment tokens (Phase 3).
//
// The deadlock: MFA is mandatory for non-demo Admin / Finance Manager
// accounts, but POST /auth/mfa/setup requires an authenticated session
// while login returns 403 before issuing one — so a freshly onboarded
// real Admin could never log in at all. The fix is a short-lived,
// setup-scoped token issued by login (only after the password checks
// out) that authorises ONLY POST /auth/mfa/setup and /auth/mfa/verify,
// and nothing else.
//
// The token is a JWT with NO session claims: it carries `sub` (not
// `id`), no `name`, no `role` — so resolveSession rejects it as an
// invalid session token on every other route. It lives at most 10
// minutes, is bound to one user in one tenant, and dies the moment MFA
// is enabled (resolveMfaSetupUser refuses already-enrolled accounts).
// It is never a session: no refresh token is issued for it, and a full
// login (password + TOTP) is still required afterwards.
// ---------------------------------------------------------------------------
const MFA_SETUP_TOKEN_TTL = '10m';
const MFA_SETUP_PURPOSE = 'mfa-setup';

/** Issue a setup-scoped token for a user who passed password login but has no MFA enrolled yet. */
export function signMfaSetupToken(user: { id: string; email: string; tenantId: string }): string {
  return jwt.sign(
    { sub: user.id, email: user.email, tenantId: user.tenantId, purpose: MFA_SETUP_PURPOSE, jti: crypto.randomUUID() },
    getJwtSecret(),
    { expiresIn: MFA_SETUP_TOKEN_TTL },
  );
}

/**
 * Verify a setup-scoped token from the Authorization Bearer header.
 * Returns the enrolled-to-be user (id/email/name/role/tenantId) or null.
 * Null on every failure — wrong purpose, expired, wrong tenant, unknown
 * or suspended tenant, already-enrolled account, demo account, or a role
 * that does not require MFA. Callers fall through to `authenticate` on
 * null, so a session JWT simply takes the normal path.
 */
export async function resolveMfaSetupUser(req: AuthenticatedRequest): Promise<AuthenticatedUser | null> {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length) : null;
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, getJwtSecret());
    if (typeof decoded === 'string' || decoded.purpose !== MFA_SETUP_PURPOSE) return null;
    if (
      typeof decoded.sub !== 'string' ||
      typeof decoded.email !== 'string' ||
      typeof decoded.tenantId !== 'string'
    ) {
      return null;
    }
    // The request's resolved tenant (when resolution ran) must be the
    // token's tenant — the token can never enrol MFA on another tenant.
    if (req.tenant && req.tenant.id !== decoded.tenantId) return null;
    const user = await prisma.user.findUnique({ where: { id: decoded.sub } });
    if (!user || user.tenantId !== decoded.tenantId || user.email !== decoded.email) return null;
    if (!isTenantActive(await getTenantById(decoded.tenantId))) return null;
    // First enrollment only: an already-enrolled account, a demo account,
    // or a role that does not require MFA gets nothing from this token.
    if (user.mfaEnabled) return null;
    if (user.email.endsWith('@dairyos.enterprise')) return null;
    if (!['Admin', 'Finance Manager'].includes(normalizeRole(user.role))) return null;
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: normalizeRole(user.role),
      tenantId: user.tenantId,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Failed-login rate limiting + lockout (R1 Auth).
// Per email+IP, in memory only: 5 failed logins within 15 minutes locks
// THAT email+IP pair for 15 minutes. The lock is deliberately NOT stored
// on User.lockedUntil: a global per-account lock lets anyone lock out an
// account (e.g. ceo@dairyos.enterprise) with 5 bad logins from anywhere.
// User.failedLoginCount is still incremented in the DB for audit; it never
// locks anything on its own. (A lockedUntil left by an older build is
// cleared on the next successful login.)
// ---------------------------------------------------------------------------
const LOGIN_LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;

interface LoginAttempt {
  count: number;
  firstAt: number;
}

const loginAttempts = new Map<string, LoginAttempt>();

function loginAttemptKey(email: string, ip: string): string {
  return `${email.trim().toLowerCase()}|${ip || 'unknown'}`;
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : typeof forwarded === 'string' ? forwarded.split(',')[0] : '';
  return (first || req.ip || req.socket?.remoteAddress || 'unknown').trim();
}

/**
 * Record a failed password attempt. Increments User.failedLoginCount for
 * audit; the lock itself lives only in the in-memory per-email+IP counter
 * (see isLoginLocked) so a stranger cannot lock the account globally.
 * Returns whether this email+IP pair is now locked.
 */
export async function registerFailedLogin(email: string, ip: string, tenantId?: string): Promise<{ locked: boolean }> {
  const key = loginAttemptKey(email, ip);
  const now = Date.now();
  const existing = loginAttempts.get(key);
  const attempt: LoginAttempt =
    existing && now - existing.firstAt < LOGIN_LOCKOUT_WINDOW_MS
      ? { count: existing.count + 1, firstAt: existing.firstAt }
      : { count: 1, firstAt: now };
  loginAttempts.set(key, attempt);

  // Tenant-scoped lookup: the same email can exist in several tenants,
  // and a failed login must only ever touch the row in THIS tenant.
  const normalized = email.trim().toLowerCase();
  const user = tenantId
    ? await prisma.user.findUnique({ where: { tenantId_email: { tenantId, email: normalized } } })
    : await prisma.user.findFirst({ where: { email: normalized } });
  if (!user) return { locked: attempt.count >= LOGIN_MAX_FAILURES };

  await prisma.user.update({
    where: { id: user.id },
    data: {
      failedLoginCount: (user.failedLoginCount || 0) + 1,
    },
  });
  return { locked: attempt.count >= LOGIN_MAX_FAILURES };
}

/**
 * Per email+IP lockout check: true when this pair has failed
 * LOGIN_MAX_FAILURES logins inside the window. The lock lifts when the
 * 15-minute window expires (the window is not extended by further
 * failures, so the lock always lifts).
 */
export function isLoginLocked(email: string, ip: string): boolean {
  const key = loginAttemptKey(email, ip);
  const attempt = loginAttempts.get(key);
  if (!attempt) return false;
  const now = Date.now();
  if (now - attempt.firstAt >= LOGIN_LOCKOUT_WINDOW_MS) {
    loginAttempts.delete(key);
    return false;
  }
  return attempt.count >= LOGIN_MAX_FAILURES;
}

export function clearLoginAttempts(email: string, ip: string): void {
  loginAttempts.delete(loginAttemptKey(email, ip));
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// resolveSession(): verifies the session cookie / bearer token and returns
// either the user (role/farmerCode refreshed from the DB) or the exact
// rejection `authenticate` would send. It never writes a response itself,
// so both middlewares below share one verification path.
// ---------------------------------------------------------------------------
type SessionResolution =
  | { ok: true; user: AuthenticatedUser; sessionJti?: string }
  | { ok: false; status: 401 | 403; message: string };

async function resolveSession(req: AuthenticatedRequest): Promise<SessionResolution> {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length) : null;
  const token = bearerToken || readSessionCookie(req);

  if (!token) {
    return { ok: false, status: 401, message: 'Authentication required.' };
  }

  try {
    const decoded = jwt.verify(token, getJwtSecret());
    if (
      typeof decoded === 'string' ||
      typeof decoded.id !== 'string' ||
      typeof decoded.email !== 'string' ||
      typeof decoded.name !== 'string' ||
      typeof decoded.role !== 'string'
    ) {
      return { ok: false, status: 401, message: 'Invalid session token.' };
    }

    // Revoked JTIs: logout (and password reset) record the jti here.
    // Tokens issued before R1 carry no jti; they are accepted until expiry
    // (max 8h) but cannot be individually revoked — see report note.
    const jti = typeof decoded.jti === 'string' ? decoded.jti : null;
    if (jti) {
      const revoked = await prisma.revokedToken.findUnique({ where: { jti } });
      if (revoked) {
        return { ok: false, status: 401, message: 'Session has been revoked.' };
      }
    }

    // ---- Phase 1 tenant checks -------------------------------------------
    // The token's tenant (absent on pre-Phase-1 tokens) and the tenant
    // the request resolved to (resolveTenant middleware). The rule is
    // strict and simple: the resolved tenant MUST equal the token's
    // tenant — even when the request named no tenant at all (it then
    // resolved to the default tenant, which only matches a default-tenant
    // token). A token can therefore never be used on another tenant's
    // URL, and a request can never silently run as a different tenant
    // than its URL names. Every rejection below is a generic 401: it
    // must never confirm whether the other tenant exists.
    const tokenTenantId = typeof decoded.tenantId === 'string' ? decoded.tenantId : null;
    const reqTenant = req.tenant;
    const genericTenantRejection: SessionResolution = {
      ok: false,
      status: 401,
      message: 'Invalid session token.',
    };

    const user = await prisma.user.findUnique({ where: { id: decoded.id } });
    if (!user) {
      // No DB row (e.g. a server-signed service/test token): fall back to the
      // verified JWT claims. The token is still server-signed and expiry is
      // enforced by jwt.verify above; lockout/role-change enforcement only
      // applies to DB-backed users. This preserves the R0 contract that a
      // valid server-issued token authorises by its claims.
      if (tokenTenantId) {
        // The token names a tenant: the request must have resolved to
        // that same tenant, and it must still be Active.
        if (!reqTenant || reqTenant.id !== tokenTenantId) {
          return genericTenantRejection;
        }
        if (!isTenantActive(await getTenantById(tokenTenantId))) {
          return genericTenantRejection;
        }
        return {
          ok: true,
          user: {
            id: decoded.id,
            email: decoded.email,
            name: decoded.name,
            role: normalizeRole(decoded.role),
            tenantId: tokenTenantId,
          },
          ...(jti ? { sessionJti: jti } : {}),
        };
      }
      // TRANSITION RULE (pre-Phase-1 token, no tenantId): accepted only
      // until expiry (max 8h) and only when the request resolves to the
      // default tenant. A token from before tenants existed cannot
      // authorise any named tenant.
      const defaultTenantId = await getDefaultTenantId();
      if (!reqTenant || reqTenant.id !== defaultTenantId) {
        return genericTenantRejection;
      }
      return {
        ok: true,
        user: {
          id: decoded.id,
          email: decoded.email,
          name: decoded.name,
          role: normalizeRole(decoded.role),
          tenantId: defaultTenantId,
        },
        ...(jti ? { sessionJti: jti } : {}),
      };
    }
    if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
      return { ok: false, status: 403, message: 'Account locked. Try again later.' };
    }

    if (tokenTenantId) {
      // The token names a tenant: the DB row must belong to it, the
      // request must have resolved to it, and it must be Active.
      if (user.tenantId !== tokenTenantId) return genericTenantRejection;
      if (!reqTenant || reqTenant.id !== tokenTenantId) {
        return genericTenantRejection;
      }
      if (!isTenantActive(await getTenantById(tokenTenantId))) {
        return genericTenantRejection;
      }
    } else {
      // TRANSITION RULE (see above): a pre-Phase-1 token is only valid
      // for a default-tenant user on a default-tenant request.
      const defaultTenantId = await getDefaultTenantId();
      if (user.tenantId !== defaultTenantId) return genericTenantRejection;
      if (!reqTenant || reqTenant.id !== defaultTenantId) {
        return genericTenantRejection;
      }
    }

    return {
      ok: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        // Role is read from the DB so a role change takes effect immediately.
        role: normalizeRole(user.role),
        ...(user.farmerCode ? { farmerCode: user.farmerCode } : {}),
        tenantId: user.tenantId,
      },
      ...(jti ? { sessionJti: jti } : {}),
    };
  } catch {
    return { ok: false, status: 401, message: 'Invalid or expired session.' };
  }
}

// authenticate(): rejects missing/invalid tokens, revoked JTIs, locked
// accounts, and tokens for users that no longer exist. Also refreshes the
// role/farmerCode from the DB on every request so role changes apply
// without waiting for a new token.
// ---------------------------------------------------------------------------
export const authenticate = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const resolution = await resolveSession(req);
  if (!resolution.ok) {
    return res.status(resolution.status).json({ success: false, message: resolution.message });
  }
  req.user = resolution.user;
  if (resolution.sessionJti) req.sessionJti = resolution.sessionJti;
  return next();
};

/**
 * optionalAuthenticate(): same verification as `authenticate`, but a
 * missing/invalid/revoked session is NOT a rejection — the request
 * continues with `req.user` unset. For session-status endpoints only
 * (`GET /auth/me`, `POST /auth/logout`): the app's boot-time session
 * check and an idempotent logout must not 401 when signed out, or every
 * signed-out page load logs console 401s. It must never be used on a
 * business route — those stay behind `authenticate`.
 */
export const optionalAuthenticate = async (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
  const resolution = await resolveSession(req);
  if (resolution.ok) {
    req.user = resolution.user;
    if (resolution.sessionJti) req.sessionJti = resolution.sessionJti;
  }
  return next();
};

export const authorizeApiRequest = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Authentication required.' });
  }

  const pathname = req.originalUrl.split('?')[0].replace(/^\/api\/v1/, '') || '/';
  const policy = API_ACCESS.find(({ path }) => pathname === path || pathname.startsWith(`${path}/`));
  if (!policy) {
    return res.status(403).json({ success: false, message: 'No access policy is configured for this API route.' });
  }

  const isReadOnlyAiRequest = pathname.startsWith('/ai/');
  const isFieldIntake = ['/iot/lactoscan', '/iot/scale-reading'].some((path) => pathname === path || pathname.startsWith(`${path}/`));
  const isRead = ['GET', 'HEAD'].includes(req.method) || isReadOnlyAiRequest;
  // Field intake POSTs are writes, but the legacy COLLECTION role set governs
  // them; derive it from the collections policy instead of a second list.
  const collectionPolicy = API_ACCESS.find(({ path }) => path === '/collections');
  const allowedRoles = isFieldIntake
    ? collectionPolicy
      ? collectionPolicy.write
      : []
    : isRead
      ? policy.read
      : policy.write;
  if (!allowedRoles.includes(req.user.role)) {
    return res.status(403).json({ success: false, message: 'Your role is not authorized for this API operation.' });
  }

  return next();
};
