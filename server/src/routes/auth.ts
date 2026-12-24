import { Router, Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { prisma } from '../prisma';
import { getTenantById, getTenantDb, requireTenant, tenantDb } from '../tenant';
import {
  authenticate,
  AuthenticatedRequest,
  clearLoginAttempts,
  clearRefreshCookie,
  clearSessionCookie,
  getClientIp,
  hashToken,
  isDemoAuthEnabled,
  isLoginLocked,
  readRefreshCookie,
  registerFailedLogin,
  setRefreshCookie,
  setSessionCookie,
  optionalAuthenticate,
  resolveMfaSetupUser,
  signMfaSetupToken,
} from '../middleware/auth';
import { buildOtpAuthUrl, decryptTotpSecret, encryptTotpSecret, generateTotpSecret, verifyTotpCode } from '../totp';
import { normalizeRole } from '../permissions';
import { buildPasswordResetUrl, isMailConfigured, sendPasswordResetEmail } from '../email/mailer';

export const authRouter = Router();

const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;

// Password-reset request rate limit: 5 requests / hour per email+IP.
// The endpoint always returns 200 either way (no account enumeration).
const RESET_REQUEST_WINDOW_MS = 60 * 60 * 1000;
const RESET_REQUEST_MAX = 5;
const resetRequestAttempts = new Map<string, { count: number; firstAt: number }>();

function sessionUserFor(user: {
  id: string;
  email: string;
  name: string;
  role: string;
  farmerCode?: string | null;
  tenantId: string;
}) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    ...(user.farmerCode ? { farmerCode: user.farmerCode } : {}),
    // Phase 1: the session's tenant travels in the JWT (see setSessionCookie).
    tenantId: user.tenantId,
  };
}

/** Public tenant shape returned alongside the user by login/refresh/me. */
function tenantForResponse(tenant: { id: string; slug: string; legalName: string }) {
  return { id: tenant.id, slug: tenant.slug, legalName: tenant.legalName };
}

async function issueRefreshToken(userId: string, tenantId: string): Promise<string> {
  const raw = crypto.randomBytes(32).toString('hex');
  // Scoped client: the token row is stamped with the user's tenant.
  // tenantId is passed explicitly so this compiles against the raw
  // PrismaClient type (see server/src/tenant/README.md §2, "TypeScript
  // note"); the wrapper strips it and re-fills it from context, so a
  // wrong value could never leak.
  await tenantDb(tenantId).refreshToken.create({
    data: {
      tenantId,
      tokenHash: hashToken(raw),
      userId,
      expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    },
  });
  return raw;
}

async function revokeAllRefreshTokens(userId: string, tenantId?: string): Promise<void> {
  // Scoped when the tenant is known (it always is at the call sites in
  // this file); the unscoped fallback exists only for the exported helper.
  const db = tenantId ? tenantDb(tenantId) : prisma;
  await db.refreshToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

async function revokeAccessJti(req: AuthenticatedRequest, tenantId?: string): Promise<void> {
  if (!req.sessionJti || !req.user) return;
  // The revocation row belongs to the session's tenant (the token owner's
  // tenant when the caller passes it, e.g. password reset).
  const tenant = tenantId ?? req.user.tenantId;
  if (!tenant) return;
  // RevokedToken.jti is the PK; upsert so a double logout is harmless.
  // expiresAt mirrors the 8h session lifetime so stale rows can be pruned.
  await tenantDb(tenant).revokedToken.upsert({
    where: { jti: req.sessionJti },
    update: {},
    create: {
      tenantId: tenant,
      jti: req.sessionJti,
      userId: req.user.id,
      expiresAt: new Date(Date.now() + 8 * 60 * 60 * 1000),
    },
  });
}

// POST /api/v1/auth/login
authRouter.post('/login', async (req: Request, res: Response) => {
  try {
    const { email, password, totpCode } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: 'Email and password are required',
      });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const ip = getClientIp(req);
    // Phase 1: login is scoped to the resolved tenant (subdomain or
    // /t/<slug>/ prefix, else the default tenant). The lookup is the
    // composite @@unique([tenantId, email]) — the same email can be a
    // different user in another tenant, and a wrong-tenant email gets the
    // same generic message as a wrong password (no existence leak).
    const tenant = requireTenant(req);
    const db = getTenantDb(req);
    // findFirst, not findUnique: email alone is no longer a unique key
    // (the unique is @@unique([tenantId, email])); the wrapper scopes
    // this to the tenant, so it is the same single row.
    const user = await db.user.findFirst({ where: { email: normalizedEmail } });

    if (!user) {
      // Same generic message as a wrong password: no account enumeration.
      // No lockout row exists for an unknown email; the in-memory counter
      // is still tracked via registerFailedLogin only for known users.
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password.',
      });
    }

    // Per email+IP lockout (in-memory only): a lock from one IP must never
    // lock the account out for everybody else.
    if (isLoginLocked(normalizedEmail, ip)) {
      return res.status(403).json({
        success: false,
        message: 'Account locked. Try again later.',
      });
    }

    const isMatch = user.passwordHash ? await bcrypt.compare(String(password), user.passwordHash) : false;
    if (!isMatch) {
      const { locked } = await registerFailedLogin(normalizedEmail, ip, tenant.id);
      if (locked) {
        return res.status(403).json({
          success: false,
          message: 'Account locked. Too many failed login attempts. Try again in 15 minutes.',
        });
      }
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password.',
      });
    }

    // Password verified first (a wrong password is always 401, even for a
    // sample account). Only then does the sample-account gate apply.
    if (user.email.endsWith('@dairyos.enterprise') && !isDemoAuthEnabled()) {
      return res.status(403).json({ success: false, message: 'Sample accounts are disabled. Use an organization-provisioned account.' });
    }

    // Successful password: reset the failure counter and any lock.
    await db.user.update({
      where: { id: user.id },
      data: { failedLoginCount: 0, lockedUntil: null },
    });
    clearLoginAttempts(normalizedEmail, ip);

    // MFA gate: no session is issued until a valid TOTP code is presented.
    // The stored secret may be AES-256-GCM encrypted (see totp.ts);
    // decryptTotpSecret() also passes legacy plaintext secrets through.
    if (user.mfaEnabled) {
      if (typeof totpCode !== 'string' || !verifyTotpCode(decryptTotpSecret(user.mfaSecret || ''), totpCode)) {
        return res.status(401).json({
          success: false,
          message: 'A valid MFA code is required to sign in.',
        });
      }
    }

    // MFA is mandatory for Admin / Finance Manager accounts. Demo
    // (@dairyos.enterprise) sample accounts are exempt: they exist only
    // for local evaluation and have no MFA enrolled.
    //
    // FIRST-ENROLLMENT (Phase 3): a real Admin / Finance Manager with no
    // MFA enrolled cannot get a session yet (there is no session to call
    // /mfa/setup with), so login issues a short-lived (10 min),
    // setup-scoped token instead of a bare 403. That token authorises
    // ONLY POST /auth/mfa/setup and /auth/mfa/verify — it carries no
    // session claims, issues no refresh token, and cannot call any other
    // route. After setup + verify, the user signs in again with password
    // + TOTP and gets a normal session. MFA is NOT weakened: existing
    // enrolled users are unaffected, and no full session is issued here.
    if (
      ['Admin', 'Finance Manager'].includes(normalizeRole(user.role)) &&
      !user.email.endsWith('@dairyos.enterprise') &&
      !user.mfaEnabled
    ) {
      return res.status(403).json({
        success: false,
        message: 'MFA setup is required for this role. Enrol MFA with the setup token, then sign in again.',
        mfaSetupRequired: true,
        mfaSetupToken: signMfaSetupToken(user),
        tenant: tenantForResponse(tenant),
      });
    }

    const sessionUser = sessionUserFor(user);
    setSessionCookie(res, sessionUser, req);
    const refreshToken = await issueRefreshToken(user.id, user.tenantId);
    setRefreshCookie(res, refreshToken, req);

    return res.json({
      success: true,
      message: 'Login successful',
      user: sessionUser,
      tenant: tenantForResponse(tenant),
    });
  } catch (error: any) {
    console.error('Login error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error during authentication',
    });
  }
});

// POST /api/v1/auth/request-password-reset — always 200, rate-limited.
// Stores only the SHA-256 hash; 1h expiry. In non-production the raw token
// is logged with a DEV ONLY marker; it is NEVER returned in the response.
authRouter.post('/request-password-reset', async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const ip = getClientIp(req);

    if (normalizedEmail) {
      const key = `${normalizedEmail}|${ip}`;
      const now = Date.now();
      const existing = resetRequestAttempts.get(key);
      const attempt =
        existing && now - existing.firstAt < RESET_REQUEST_WINDOW_MS
          ? { count: existing.count + 1, firstAt: existing.firstAt }
          : { count: 1, firstAt: now };
      resetRequestAttempts.set(key, attempt);

      if (attempt.count <= RESET_REQUEST_MAX) {
        // Tenant-scoped: only a user in the resolved tenant gets a token.
        // Another tenant's user with the same email is invisible here.
        // findFirst: email alone is no longer a unique key.
        const user = await getTenantDb(req).user.findFirst({ where: { email: normalizedEmail } });
        if (user) {
          const rawToken = crypto.randomBytes(32).toString('hex');
          await getTenantDb(req).passwordResetToken.create({
            data: {
              // Passed explicitly for the raw PrismaClient type; the
              // wrapper strips and re-fills it from context (see
              // issueRefreshToken above).
              tenantId: user.tenantId,
              tokenHash: hashToken(rawToken),
              userId: user.id,
              expiresAt: new Date(now + PASSWORD_RESET_TTL_MS),
            },
          });
          // Email delivery (server/src/email/*): when SMTP_* is configured
          // the reset link goes out by email. When it is not configured,
          // the token is console-logged in non-production only — exactly as
          // before. The token is NEVER in the API response either way.
          let emailed = false;
          if (isMailConfigured()) {
            try {
              emailed = await sendPasswordResetEmail(
                normalizedEmail,
                buildPasswordResetUrl(rawToken),
              );
            } catch (mailError: any) {
              // Still 200 (no account enumeration); the failure is visible
              // server-side only. The token stays usable for 1h and can be
              // re-requested once mail is fixed.
              console.error('Password-reset email failed:', mailError?.message || mailError);
            }
          }
          if (!emailed && process.env.NODE_ENV !== 'production') {
            // DEV ONLY: password-reset token for ${normalizedEmail} — do not
            // log or share this in production. Deliver via email in prod.
            console.log(`[DEV ONLY] Password-reset token for ${normalizedEmail}: ${rawToken} (expires in 1h)`);
          }
        }
      }
    }

    return res.json({
      success: true,
      message: 'If an account exists for that email, a password-reset link has been sent.',
    });
  } catch (error: any) {
    console.error('Password-reset request error:', error);
    return res.json({
      success: true,
      message: 'If an account exists for that email, a password-reset link has been sent.',
    });
  }
});

// POST /api/v1/auth/reset-password
// Optional auth: if the caller is signed in (e.g. resetting their own
// password from a settings page), the current session's jti is revoked
// below so the old session cannot survive the password change.
authRouter.post('/reset-password', optionalAuthenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { token, newPassword } = req.body;
    if (typeof token !== 'string' || !token || typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'A valid reset token and a new password of at least 8 characters are required.',
      });
    }

    // Cross-tenant lookup by the unguessable token hash: the reset link
    // carries no tenant (see buildPasswordResetUrl), so the token's own
    // tenant is the authority. If the request explicitly named a tenant
    // and it is not the token's tenant, the token is invalid here — the
    // caller learns nothing about the other tenant. (This is one of the
    // two documented raw-prisma uses in this file; see the CI gate
    // allowlist in scripts/check_tenant_scoping.sh.)
    const record = await prisma.passwordResetToken.findFirst({ where: { tokenHash: hashToken(token) } });
    if (!record || record.usedAt || record.expiresAt.getTime() <= Date.now()) {
      return res.status(400).json({ success: false, message: 'Reset token is invalid or expired.' });
    }
    if (req.tenantSpecified && req.tenant && req.tenant.id !== record.tenantId) {
      return res.status(400).json({ success: false, message: 'Reset token is invalid or expired.' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await tenantDb(record.tenantId).$transaction(async (tx: any) => {
      await tx.user.update({
        where: { id: record.userId },
        data: { passwordHash, failedLoginCount: 0, lockedUntil: null },
      });
      await tx.passwordResetToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      });
      // A password reset revokes every refresh token for the user.
      await tx.refreshToken.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });

    // Also revoke the caller's current access JWT (if any): a password
    // change must end every existing session, not just refresh tokens.
    try {
      await revokeAccessJti(req, record.tenantId);
    } catch (revokeError: any) {
      console.error('Password-reset session revocation error:', revokeError);
    }

    return res.json({ success: true, message: 'Password has been reset. Sign in with your new password.' });
  } catch (error: any) {
    console.error('Password-reset error:', error);
    return res.status(500).json({ success: false, message: 'Could not reset password.' });
  }
});

// POST /api/v1/auth/mfa/setup — logged-in user; generates a TOTP secret and
// stores it ENCRYPTED (AES-256-GCM, see totp.ts), but does NOT enable MFA
// until /mfa/verify succeeds. The plaintext secret is returned once, for
// the QR code / manual entry — it is never stored or logged in plaintext.
//
// AUTH (Phase 3): accepts EITHER a full session OR a setup-scoped token
// (see authenticateOrMfaSetup below). A setup token authorises ONLY this
// route and /mfa/verify; it is not a session and cannot reach any other
// route, because the session verifier rejects its claims.
const authenticateOrMfaSetup = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const setupUser = await resolveMfaSetupUser(req);
  if (setupUser) {
    req.user = setupUser;
    return next();
  }
  return authenticate(req, res, next);
};

authRouter.post('/mfa/setup', authenticateOrMfaSetup, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const secret = generateTotpSecret();
    // The session's tenant is authoritative here (resolveSession already
    // rejected a token used on another tenant).
    await tenantDb(req.user!.tenantId!).user.update({
      where: { id: req.user!.id },
      data: { mfaSecret: encryptTotpSecret(secret) },
    });
    return res.json({
      success: true,
      message: 'Scan the QR code (or enter the secret) in your authenticator app, then verify a code to enable MFA.',
      secret,
      otpauthUrl: buildOtpAuthUrl(secret, req.user!.email),
    });
  } catch (error: any) {
    console.error('auth error:', error);
    return res.status(500).json({ success: false, message: 'Could not set up MFA.' });
  }
});

// POST /api/v1/auth/mfa/verify — verifies a 6-digit TOTP code and enables MFA.
// Same dual auth as /mfa/setup: full session, or the setup-scoped token.
authRouter.post('/mfa/verify', authenticateOrMfaSetup, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { code } = req.body;
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ success: false, message: 'A 6-digit MFA code is required.' });
    }
    const user = await tenantDb(req.user!.tenantId!).user.findUnique({ where: { id: req.user!.id } });
    if (!user || !user.mfaSecret) {
      return res.status(400).json({ success: false, message: 'MFA setup has not been started. Call /auth/mfa/setup first.' });
    }
    if (!verifyTotpCode(decryptTotpSecret(user.mfaSecret), code)) {
      return res.status(401).json({ success: false, message: 'Invalid MFA code.' });
    }
    await tenantDb(req.user!.tenantId!).user.update({
      where: { id: req.user!.id },
      data: { mfaEnabled: true },
    });
    return res.json({ success: true, message: 'MFA enabled.', mfaEnabled: true });
  } catch (error: any) {
    console.error('auth error:', error);
    return res.status(500).json({ success: false, message: 'Could not verify MFA code.' });
  }
});

// POST /api/v1/auth/refresh — ROTATES the refresh token: the presented
// token is revoked and a new refresh token + new access JWT are issued.
authRouter.post('/refresh', async (req: Request, res: Response) => {
  try {
    const presented = typeof req.body?.refreshToken === 'string'
      ? req.body.refreshToken
      : readRefreshCookie(req);
    if (!presented) {
      return res.status(401).json({ success: false, message: 'A refresh token is required.' });
    }

    // Cross-tenant lookup by the unguessable token hash (the tenant is
    // unknown until the token is loaded — see reset-password above).
    const record = await prisma.refreshToken.findFirst({ where: { tokenHash: hashToken(presented) } });
    if (!record || record.expiresAt.getTime() <= Date.now()) {
      return res.status(401).json({ success: false, message: 'Refresh token is invalid or expired.' });
    }
    // The refresh token's tenant is authoritative: a request that
    // explicitly named another tenant, or a suspended tenant, is refused.
    if (req.tenantSpecified && req.tenant && req.tenant.id !== record.tenantId) {
      return res.status(401).json({ success: false, message: 'Refresh token is invalid or expired.' });
    }
    const tokenTenant = await getTenantById(record.tenantId);
    if (!tokenTenant || tokenTenant.status !== 'Active') {
      return res.status(401).json({ success: false, message: 'Refresh token is invalid or expired.' });
    }
    // Reuse detection: a refresh token is revoked the moment it is used to
    // rotate. Presenting an already-revoked token means it was stolen (or
    // replayed), so revoke ALL of the user's refresh tokens and 401.
    if (record.revokedAt) {
      await revokeAllRefreshTokens(record.userId, record.tenantId);
      return res.status(401).json({ success: false, message: 'Refresh token is invalid or expired.' });
    }

    // The refresh token's user must belong to the token's tenant.
    const user = await tenantDb(record.tenantId).user.findUnique({ where: { id: record.userId } });
    if (!user) {
      return res.status(401).json({ success: false, message: 'Refresh token is invalid or expired.' });
    }
    if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
      return res.status(403).json({ success: false, message: 'Account locked. Try again later.' });
    }

    const newRaw = await tenantDb(record.tenantId).$transaction(async (tx: any) => {
      await tx.refreshToken.update({
        where: { id: record.id },
        data: { revokedAt: new Date() },
      });
      const raw = crypto.randomBytes(32).toString('hex');
      await tx.refreshToken.create({
        data: {
          // Passed explicitly for the raw PrismaClient type; the wrapper
          // strips and re-fills it from context (see issueRefreshToken).
          tenantId: record.tenantId,
          tokenHash: hashToken(raw),
          userId: user.id,
          expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
        },
      });
      return raw;
    });

    const sessionUser = sessionUserFor(user);
    setSessionCookie(res, sessionUser, req);
    setRefreshCookie(res, newRaw, req);
    return res.json({
      success: true,
      message: 'Session refreshed.',
      user: sessionUser,
      tenant: tenantForResponse(tokenTenant),
    });
  } catch (error: any) {
    console.error('Refresh error:', error);
    return res.status(500).json({ success: false, message: 'Could not refresh session.' });
  }
});

// POST /api/v1/auth/logout — revokes the access JWT's jti into RevokedToken
// and revokes the presented refresh token, then clears both cookies.
// Optional auth: logout is idempotent — with no session there is nothing
// to revoke, but the cookies are still cleared and the call still returns
// 200, so the app's boot-time "clear any stale session" call never 401s.
authRouter.post('/logout', optionalAuthenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    await revokeAccessJti(req);
    const presented = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : readRefreshCookie(req);
    if (presented) {
      // Scoped when a session exists (its tenant is authoritative); the
      // raw fallback only runs for a signed-out logout, where the
      // unguessable token hash is the only credential available.
      if (req.user?.tenantId) {
        await tenantDb(req.user.tenantId).refreshToken.updateMany({
          where: { tokenHash: hashToken(presented), revokedAt: null },
          data: { revokedAt: new Date() },
        });
      } else {
        await prisma.refreshToken.updateMany({
          where: { tokenHash: hashToken(presented), revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
    }
  } catch (error: any) {
    console.error('Logout revocation error:', error);
  }
  clearSessionCookie(res, req);
  clearRefreshCookie(res, req);
  return res.json({ success: true, message: 'Session cleared.' });
});

// GET /api/v1/auth/me — session status. Optional auth: with no session
// this returns 200 { success: false, user: null } instead of 401, so the
// app's boot-time session check never logs a console 401 on a signed-out
// load. A signed-out caller learns nothing it did not already know.
authRouter.get('/me', optionalAuthenticate, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) {
    return res.json({ success: false, user: null, message: 'No active session.' });
  }
  try {
    const user = await tenantDb(req.user.tenantId!).user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        mfaEnabled: true,
        farmerCode: true,
        tenantId: true,
        createdAt: true,
      },
    });

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    // The resolved tenant (resolveSession already proved it matches the
    // token's tenant); fall back to a lookup by the token's tenant id.
    const tenant =
      req.tenant ?? (await getTenantById(user.tenantId));

    return res.json({
      success: true,
      user,
      ...(tenant ? { tenant: tenantForResponse(tenant) } : {}),
    });
  } catch (error: any) {
    console.error('Profile fetch error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve profile',
    });
  }
});

// Kept for internal use by other auth flows (e.g. password reset audit).
export { revokeAllRefreshTokens };
