import { Router, Request, Response } from 'express';
import { AuthenticatedRequest, authenticate, getClientIp } from '../middleware/auth';
import { getTenantDb, requireTenant } from '../tenant';
import { requirePermission } from '../permissions';
import { isMailConfigured, sendPortalAccessApprovalEmail } from '../email/mailer';
import { getSmsProvider, buildPortalAccessApprovalSms } from '../sms/sms';
import { normalizeIndianPhone } from './farmerRegistration';
import { resolveContactNumber } from '../utils/contactNumber';

export const farmerPortalAccessRouter = Router();

/**
 * Farmer portal self-registration / consent — D6 (see docs/PORTAL_ACCESS.md).
 *
 * This is portal access for an EXISTING farmer, not a second farmer
 * registry: no Farmer row is created here (farmer enrolment is the R2
 * self-registration flow in farmerRegistration.ts). The farmer proves
 * identity with farmerCode + the phone number on their farmer record,
 * gives explicit consent, and supplies the email the portal login will
 * use. An admin reviews the request; approval creates (or links) a
 * Farmer-role User with the farmerCode. NO password is created at
 * approval — the farmer sets their own password through the existing
 * password-reset flow (POST /api/v1/auth/request-password-reset with
 * the portal email, then the reset link). No auto-credentials, ever.
 *
 * TENANCY (Phase 2b): every query runs on the tenant-scoped client for
 * the tenant resolved from the request. A portal-access request is
 * stamped with that tenant, the farmerCode + phone identity check only
 * ever matches a farmer in that tenant, and admin review can only see
 * and approve requests from the reviewer's own tenant. The same email
 * may hold a portal login in two different tenants — the per-tenant
 * user lookup below finds only this tenant's row.
 *
 * MOUNTING — same constraint as farmerRegistration.ts: the global
 * `/api/v1` middleware authenticates EVERYTHING under /api/v1 (and the
 * /farmer API_ACCESS policy allows only the Farmer role), so this router
 * MUST be mounted BEFORE that gate, e.g.:
 *
 *   app.use('/api/v1/farmer', farmerPortalAccessRouter);
 *
 * placed above `app.use('/api/v1', authenticate...)`, after the
 * farmerRegistration router. The public routes below
 * (/portal-access/request, /portal-access/consent) intentionally skip
 * authentication; the admin routes enforce `authenticate` +
 * `farmers:write` themselves, so mounting before the gate does not open
 * them. Requests that do not match any route here fall through to the
 * farmer portal router.
 */

// ---------------------------------------------------------------------------
// Consent — single source of truth, same pattern as R2 registration.
// The public page fetches this text from GET /portal-access/consent and
// submits it back verbatim; the server rejects any submission whose
// consentVersion/consentText differs, so the exact wording a farmer
// agreed to is always the wording stored on the record. Bump
// PORTAL_CONSENT_VERSION whenever the text changes; old versions are
// refused.
// ---------------------------------------------------------------------------
export const PORTAL_CONSENT_VERSION = 'v1';
export const PORTAL_CONSENT_TEXT =
  'I consent to the dairy cooperative creating a farmer portal login for me using the email address I provide, ' +
  'so I can view my own milk collections and payments. ' +
  'I understand an administrator will review my request before any login is created, that no password is set for me — ' +
  'I will set my own password through the password-reset link sent to that email address — and that my portal account ' +
  'will show only my own records. ' +
  'I can ask for my portal access to be removed by contacting the cooperative.';

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const MAX_EMAIL = 254;
const MAX_REASON = 500;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function bad(res: Response, message: string, status = 400) {
  return res.status(status).json({ success: false, message });
}

/** Map a scoped-client P2025 (row not in this tenant) to a 404 — never a 403, so no existence leaks. */
function isNotFound(error: any): boolean {
  return error?.code === 'P2025';
}

/** Admin review gate: any role with farmers:write (CEO, COO, Admin, Operations Manager, Procurement Manager). */
const requireReviewer = [authenticate, requirePermission('farmers:write')];

// Public request rate limit: 10 submissions / hour per IP, to keep the
// open endpoint from being used to spam the review queue (same as R2).
const REQUEST_WINDOW_MS = 60 * 60 * 1000;
const REQUEST_MAX = 10;
const requestAttempts = new Map<string, { count: number; firstAt: number }>();

function publicPortalAccessRequest(row: any) {
  return {
    id: row.id,
    farmerCode: row.farmerCode,
    farmerName: row.farmerName,
    phone: row.phone,
    email: row.email,
    consentVersion: row.consentVersion,
    consentedAt: row.consentedAt,
    status: row.status,
    createdAt: row.createdAt,
  };
}

// ---------------------------------------------------------------------------
// Public routes
// ---------------------------------------------------------------------------

// GET /api/v1/farmer/portal-access/consent — the exact consent text +
// version the request form must display. Public; no account enumeration risk.
farmerPortalAccessRouter.get('/portal-access/consent', (_req: Request, res: Response) => {
  res.json({ success: true, data: { version: PORTAL_CONSENT_VERSION, text: PORTAL_CONSENT_TEXT } });
});

// POST /api/v1/farmer/portal-access/request — public portal-access request.
// Returns 201 with the stored request (no User, no credentials).
// Identity is farmerCode + the phone on the farmer record; a wrong code
// and a wrong phone return the SAME generic 404, so the response never
// says which half failed. The request is stamped with the tenant
// resolved from this request.
farmerPortalAccessRouter.post('/portal-access/request', async (req: Request, res: Response) => {
  try {
    const ip = getClientIp(req);
    const now = Date.now();
    const existing = requestAttempts.get(ip);
    const attempt =
      existing && now - existing.firstAt < REQUEST_WINDOW_MS
        ? { count: existing.count + 1, firstAt: existing.firstAt }
        : { count: 1, firstAt: now };
    requestAttempts.set(ip, attempt);
    if (attempt.count > REQUEST_MAX) {
      return bad(res, 'Too many portal-access requests. Please try again later.', 429);
    }

    const body = req.body || {};
    const { farmerCode, email, consent, consentVersion, consentText } = body;

    if (typeof farmerCode !== 'string' || !farmerCode.trim()) {
      return bad(res, 'Farmer code is required.');
    }
    // D3 aliasing: accept both `phone` and `contactNumber`; a non-text
    // value is a 400, exactly as POST /farmers treats it.
    if (
      (body.phone !== undefined && typeof body.phone !== 'string') ||
      (body.contactNumber !== undefined && typeof body.contactNumber !== 'string')
    ) {
      return bad(res, 'Phone number must be text.');
    }
    const resolvedPhone = resolveContactNumber(body);
    const normalizedPhone = normalizeIndianPhone(resolvedPhone);
    if (!normalizedPhone) {
      return bad(res, 'Enter a valid 10-digit Indian mobile number (starting with 6–9).');
    }
    if (
      typeof email !== 'string' ||
      !email.trim() ||
      email.trim().length > MAX_EMAIL ||
      !EMAIL_RE.test(email.trim())
    ) {
      return bad(res, 'Enter a valid email address for the portal login.');
    }
    // Consent must be an explicit true AND match the current version and
    // exact text. A missing checkbox, an old version, or edited wording is
    // refused — the stored record is proof of what was agreed to.
    if (consent !== true) {
      return bad(res, 'You must accept the consent statement to request portal access.');
    }
    if (consentVersion !== PORTAL_CONSENT_VERSION || consentText !== PORTAL_CONSENT_TEXT) {
      return bad(res, 'The consent statement has changed. Please reload the form and accept the current version.');
    }

    const tenant = requireTenant(req);
    const db = getTenantDb(req);
    const code = farmerCode.trim().toUpperCase();
    const farmer = await db.farmer.findFirst({ where: { farmerCode: code } });
    // One generic message for "unknown code" and "phone does not match
    // the record" — the caller cannot tell which half failed.
    if (!farmer || farmer.contactNumber !== normalizedPhone) {
      return bad(res, 'No farmer matches the farmer code and phone number provided. Please check both and retry.', 404);
    }

    const alreadyLinked = await db.user.findFirst({ where: { farmerCode: code } });
    if (alreadyLinked) {
      return bad(res, `Portal access already exists for farmer ${code}. If you cannot sign in, use the password-reset link on the sign-in page.`, 409);
    }
    const pending = await db.portalAccessRequest.findFirst({
      where: { farmerCode: code, status: 'Pending' },
    });
    if (pending) {
      return bad(res, `A portal-access request for farmer ${code} is already pending review.`, 409);
    }

    const created = await db.portalAccessRequest.create({
      data: {
        tenantId: tenant.id,
        farmerCode: code,
        farmerName: farmer.name,
        phone: normalizedPhone,
        email: email.trim().toLowerCase(),
        consentText: PORTAL_CONSENT_TEXT,
        consentVersion: PORTAL_CONSENT_VERSION,
        consentedAt: new Date(),
        status: 'Pending',
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Portal-access request received. An administrator will review it and contact you.',
      data: publicPortalAccessRequest(created),
    });
  } catch (error: any) {
    console.error('farmerPortalAccess error:', error);
    if (error?.code === 'P2002') {
      // Partial unique index on (farmerCode, Pending): a duplicate
      // pending request raced past the check above.
      return bad(res, 'A portal-access request for this farmer is already pending review.', 409);
    }
    return res.status(500).json({ success: false, message: 'Could not submit the request. Please retry.' });
  }
});

// ---------------------------------------------------------------------------
// Admin routes (authenticate + farmers:write)
// ---------------------------------------------------------------------------

// GET /api/v1/farmer/portal-access-requests?status=Pending|Approved|Rejected|All
// Lists ONLY this tenant's requests.
farmerPortalAccessRouter.get('/portal-access-requests', ...requireReviewer, async (req: Request, res: Response) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : 'Pending';
    const where: any = {};
    if (status !== 'All') {
      if (!['Pending', 'Approved', 'Rejected'].includes(status)) {
        return bad(res, 'status must be Pending, Approved, Rejected or All.');
      }
      where.status = status;
    }
    const db = getTenantDb(req);
    const rows = await db.portalAccessRequest.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return res.json({ success: true, count: rows.length, data: rows });
  } catch (error: any) {
    console.error('farmerPortalAccess error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/farmer/portal-access-requests/:id — this tenant's row only.
farmerPortalAccessRouter.get('/portal-access-requests/:id', ...requireReviewer, async (req: Request, res: Response) => {
  try {
    const db = getTenantDb(req);
    const row = await db.portalAccessRequest.findUnique({ where: { id: req.params.id } });
    if (!row) return bad(res, 'Portal-access request not found.', 404);
    return res.json({ success: true, data: row });
  } catch (error: any) {
    console.error('farmerPortalAccess error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/farmer/portal-access-requests/:id/approve
// Creates the portal login for the farmer. If a User already exists with
// the requested email IN THIS TENANT and is not linked to any farmer,
// that user is linked (and given the Farmer role, so the /farmer portal
// policy admits them); otherwise a new Farmer-role User is created with
// the farmerCode. NO password is set in either case: the farmer sets
// their own password through the existing password-reset flow
// (request-password-reset with the portal email). A user already linked
// to a DIFFERENT farmer is a 409 — approval never re-links an account
// away from its farmer.
farmerPortalAccessRouter.post('/portal-access-requests/:id/approve', ...requireReviewer, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const tenant = requireTenant(req);
    const db = getTenantDb(req);
    const result = await db.$transaction(async (tx: any) => {
      const request = await tx.portalAccessRequest.findUnique({ where: { id: req.params.id } });
      if (!request) throw { status: 404, message: 'Portal-access request not found.' };
      if (request.status !== 'Pending') {
        throw { status: 409, message: `Portal-access request has already been ${request.status.toLowerCase()}.` };
      }
      const farmer = await tx.farmer.findUnique({ where: { farmerCode: request.farmerCode } });
      if (!farmer) {
        throw { status: 404, message: `Farmer record ${request.farmerCode} no longer exists.` };
      }
      const alreadyLinked = await tx.user.findFirst({ where: { farmerCode: request.farmerCode } });
      if (alreadyLinked) {
        throw { status: 409, message: `Portal access already exists for farmer ${request.farmerCode} (${alreadyLinked.email}).` };
      }

      let linkedUser: any = null;
      const existingUser = await tx.user.findUnique({ where: { email: request.email } });
      if (existingUser) {
        if (existingUser.farmerCode) {
          throw { status: 409, message: `User ${request.email} is already linked to farmer ${existingUser.farmerCode}.` };
        }
        // Link the pre-provisioned user and give it the Farmer role, so
        // the /farmer API_ACCESS policy (farmer:self) admits the login.
        linkedUser = await tx.user.update({
          where: { id: existingUser.id },
          data: { farmerCode: request.farmerCode, role: 'Farmer' },
        });
        // Role change: revoke every refresh token so sessions issued under
        // the old role cannot survive the change.
        await tx.refreshToken.updateMany({
          where: { userId: existingUser.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      } else {
        // No password hash is set (empty string): the account cannot log
        // in until the farmer sets a password via the reset flow.
        linkedUser = await tx.user.create({
          data: {
            tenantId: tenant.id,
            email: request.email,
            name: farmer.name,
            role: 'Farmer',
            passwordHash: '',
            farmerCode: request.farmerCode,
          },
        });
      }

      const updated = await tx.portalAccessRequest.update({
        where: { id: request.id },
        data: {
          status: 'Approved',
          reviewedBy: req.user?.name || req.user?.email || 'Admin',
          reviewedAt: new Date(),
          linkedUserId: linkedUser.id,
        },
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId: tenant.id,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          userName: req.user?.name || 'System',
          userRole: req.user?.role || '',
          module: 'Farmers',
          action: 'PORTAL_ACCESS_APPROVED',
          recordId: request.farmerCode,
          description: `Approved portal access for ${farmer.name} (${request.farmerCode}, ${request.phone}) as ${linkedUser.email}. No password was set — the farmer sets it via the password-reset link.`,
          severity: 'info',
        },
      });

      return { request: updated, farmer, linkedUser };
    });

    // --- Approval notifications (best-effort, AFTER the transaction) ---
    // Same pattern as R3 registration approvals: the approval has already
    // committed, so a notification failure must never roll it back. Each
    // channel is attempted in its own try/catch and only the outcome is
    // reported back. The portal email is always known here (it came with
    // the request), so the email channel is never 'skipped-no-email'.
    const notification: {
      email: 'sent' | 'skipped-smtp-not-configured' | 'failed';
      sms: 'sent' | 'skipped-not-configured' | 'failed';
    } = { email: 'skipped-smtp-not-configured', sms: 'skipped-not-configured' };

    if (!isMailConfigured()) {
      notification.email = 'skipped-smtp-not-configured';
    } else {
      try {
        const sent = await sendPortalAccessApprovalEmail(result.linkedUser.email, result.farmer.farmerCode, result.farmer.name);
        notification.email = sent ? 'sent' : 'skipped-smtp-not-configured';
      } catch (err: any) {
        notification.email = 'failed';
        console.error(`Portal-access approval email failed for ${result.farmer.farmerCode} (${result.linkedUser.email}): ${err?.message || err}`);
      }
    }

    let smsProvider: ReturnType<typeof getSmsProvider> = null;
    try {
      smsProvider = getSmsProvider();
    } catch (err: any) {
      notification.sms = 'failed';
      console.error(`Portal-access approval SMS failed for ${result.farmer.farmerCode}: ${err?.message || err}`);
    }
    if (smsProvider) {
      try {
        const smsResult = await smsProvider.sendSms(
          result.request.phone,
          buildPortalAccessApprovalSms(result.farmer.farmerCode),
        );
        notification.sms = 'sent';
        console.log(`Portal-access approval SMS accepted by ${smsProvider.name} for ${result.farmer.farmerCode} (ref: ${smsResult.providerRef}). Acceptance is not proof of delivery.`);
      } catch (err: any) {
        notification.sms = 'failed';
        console.error(`Portal-access approval SMS failed for ${result.farmer.farmerCode} (${result.request.phone}): ${err?.message || err}`);
      }
    } else if (notification.sms !== 'failed') {
      notification.sms = 'skipped-not-configured';
    }

    if (notification.email === 'skipped-smtp-not-configured' && notification.sms === 'skipped-not-configured') {
      console.log(
        `No notification sent for approved portal access ${result.farmer.farmerCode} (${result.farmer.name}, ${result.request.phone}): ` +
          `no email/SMS channel is available. The admin contacts the farmer by phone and tells them to use the password-reset link.`,
      );
    }

    return res.json({
      success: true,
      message: `Approved. Portal login created for ${result.linkedUser.email} (farmer ${result.farmer.farmerCode}). No password was set — the farmer sets it via the password-reset link.`,
      // The linked user is returned WITHOUT passwordHash: the approve
      // response must never carry a credential hash, even to an admin.
      data: {
        request: result.request,
        farmer: result.farmer,
        linkedUser: {
          id: result.linkedUser.id,
          email: result.linkedUser.email,
          name: result.linkedUser.name,
          role: result.linkedUser.role,
          farmerCode: result.linkedUser.farmerCode,
        },
      },
      notification,
    });
  } catch (error: any) {
    console.error('farmerPortalAccess error:', error);
    if (error?.status && error?.message) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    if (isNotFound(error)) {
      return bad(res, 'Portal-access request not found.', 404);
    }
    return res.status(500).json({ success: false, message: 'Could not approve the portal-access request. Please retry.' });
  }
});

// POST /api/v1/farmer/portal-access-requests/:id/reject — body { reason: string } (required).
farmerPortalAccessRouter.post('/portal-access-requests/:id/reject', ...requireReviewer, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { reason } = req.body || {};
    if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > MAX_REASON) {
      return bad(res, 'A rejection reason is required (max 500 characters).');
    }
    const tenant = requireTenant(req);
    const db = getTenantDb(req);
    const updated = await db.$transaction(async (tx: any) => {
      const request = await tx.portalAccessRequest.findUnique({ where: { id: req.params.id } });
      if (!request) throw { status: 404, message: 'Portal-access request not found.' };
      if (request.status !== 'Pending') {
        throw { status: 409, message: `Portal-access request has already been ${request.status.toLowerCase()}.` };
      }
      const row = await tx.portalAccessRequest.update({
        where: { id: request.id },
        data: {
          status: 'Rejected',
          reviewedBy: req.user?.name || req.user?.email || 'Admin',
          reviewedAt: new Date(),
          rejectionReason: reason.trim(),
        },
      });
      await tx.auditLogEntry.create({
        data: {
          tenantId: tenant.id,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          userName: req.user?.name || 'System',
          userRole: req.user?.role || '',
          module: 'Farmers',
          action: 'PORTAL_ACCESS_REJECTED',
          recordId: request.farmerCode,
          description: `Rejected portal-access request for ${request.farmerName} (${request.farmerCode}, ${request.phone}). Reason: ${reason.trim()}`,
          severity: 'info',
        },
      });
      return row;
    });
    return res.json({ success: true, message: 'Portal-access request rejected.', data: updated });
  } catch (error: any) {
    console.error('farmerPortalAccess error:', error);
    if (error?.status && error?.message) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    if (isNotFound(error)) {
      return bad(res, 'Portal-access request not found.', 404);
    }
    return res.status(500).json({ success: false, message: 'Could not reject the portal-access request. Please retry.' });
  }
});
