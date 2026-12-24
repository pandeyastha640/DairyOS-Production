import { Router, Request, Response } from 'express';
import { AuthenticatedRequest, authenticate, getClientIp } from '../middleware/auth';
import { getTenantDb, requireTenant } from '../tenant';
import { requirePermission } from '../permissions';
import { isMailConfigured, sendFarmerApprovalEmail } from '../email/mailer';
import { getSmsProvider, buildFarmerApprovalSms } from '../sms/sms';

export const farmerRegistrationRouter = Router();

/**
 * Farmer self-registration + consent (see docs/FARMER_REGISTRATION.md).
 *
 * TENANCY (Phase 2b): every query runs on the tenant-scoped client for
 * the tenant resolved from the request (subdomain / /t/<slug>/ prefix /
 * default). A public registration is stamped with that tenant; admin
 * review can only ever see and approve requests from the reviewer's own
 * tenant. Farmer codes restart per tenant: the next code is the count of
 * farmers IN THIS TENANT + 1, so FARM-001 exists once per tenant.
 *
 * MOUNTING — read before wiring this router in server/src/index.ts:
 * the global `/api/v1` middleware authenticates EVERYTHING under /api/v1
 * (and the /farmer API_ACCESS policy allows only the Farmer role), so this
 * router MUST be mounted BEFORE that gate, e.g.:
 *
 *   app.use('/api/v1/farmer', farmerRegistrationRouter);
 *
 * placed above `app.use('/api/v1', authenticate...)`. The public routes
 * below (/register, /register/consent) intentionally skip authentication;
 * the admin routes enforce `authenticate` + `farmers:write` themselves,
 * so mounting before the gate does not open them. Requests that do not
 * match any route here fall through to the farmer portal router.
 */

// ---------------------------------------------------------------------------
// Consent — single source of truth. The public page fetches this text from
// GET /register/consent and submits it back verbatim; the server rejects
// any submission whose consentVersion/consentText differs, so the exact
// wording a farmer agreed to is always the wording stored on the record.
// Bump CONSENT_VERSION whenever the text changes; old versions are refused.
// ---------------------------------------------------------------------------
export const CONSENT_VERSION = 'v1';
export const CONSENT_TEXT =
  'I consent to the dairy cooperative collecting and storing my name, phone number, village and cattle count ' +
  'to process my farmer registration, verify my details, and contact me about milk collection and payments. ' +
  'I understand an administrator will review my registration before I am enrolled, and that no login account ' +
  'is created automatically — an administrator will set up my portal access after approval. ' +
  'I can ask for my registration details to be corrected or deleted by contacting the cooperative.';

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Normalise an Indian mobile number to its 10 digits, or null if invalid. */
export function normalizeIndianPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/[\s\-()]/g, '');
  const stripped = digits.startsWith('+91')
    ? digits.slice(3)
    : digits.startsWith('91') && digits.length === 12
      ? digits.slice(2)
      : digits.startsWith('0')
        ? digits.slice(1)
        : digits;
  return /^[6-9]\d{9}$/.test(stripped) ? stripped : null;
}

const MAX_NAME = 100;
const MAX_VILLAGE = 100;
const MAX_CATTLE = 500;
const MAX_REASON = 500;

function bad(res: Response, message: string, status = 400) {
  return res.status(status).json({ success: false, message });
}

/** Map a scoped-client P2025 (row not in this tenant) to a 404 — never a 403, so no existence leaks. */
function isNotFound(error: any): boolean {
  return error?.code === 'P2025';
}

/** Admin review gate: any role with farmers:write (CEO, COO, Admin, Operations Manager, Procurement Manager). */
const requireReviewer = [authenticate, requirePermission('farmers:write')];

// Public registration rate limit: 10 submissions / hour per IP, to keep
// the open endpoint from being used to spam the review queue.
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_MAX = 10;
const registerAttempts = new Map<string, { count: number; firstAt: number }>();

/**
 * Next farmer code IN THIS TENANT: the tenant-scoped count + 1, skipping
 * any code already taken in this tenant. `tx` is the scoped transaction
 * client, so the count and the lookup never see another tenant's farmers.
 */
async function nextFarmerCode(tx: any): Promise<string> {
  let nextCode = (await tx.farmer.count()) + 1;
  let farmerCode = `FARM-${String(nextCode).padStart(3, '0')}`;
  while (await tx.farmer.findUnique({ where: { farmerCode } })) {
    nextCode += 1;
    farmerCode = `FARM-${String(nextCode).padStart(3, '0')}`;
  }
  return farmerCode;
}

function publicRegistration(row: any) {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    village: row.village,
    cattleCount: row.cattleCount,
    consentVersion: row.consentVersion,
    consentedAt: row.consentedAt,
    status: row.status,
    createdAt: row.createdAt,
  };
}

// ---------------------------------------------------------------------------
// Public routes
// ---------------------------------------------------------------------------

// GET /api/v1/farmer/register/consent — the exact consent text + version
// the registration form must display. Public; no account enumeration risk.
farmerRegistrationRouter.get('/register/consent', (_req: Request, res: Response) => {
  res.json({ success: true, data: { version: CONSENT_VERSION, text: CONSENT_TEXT } });
});

// POST /api/v1/farmer/register — public self-registration.
// Returns 201 with the stored request (no Farmer, no User, no credentials).
// The request is stamped with the tenant resolved from this request.
farmerRegistrationRouter.post('/register', async (req: Request, res: Response) => {
  try {
    const ip = getClientIp(req);
    const now = Date.now();
    const existing = registerAttempts.get(ip);
    const attempt =
      existing && now - existing.firstAt < REGISTER_WINDOW_MS
        ? { count: existing.count + 1, firstAt: existing.firstAt }
        : { count: 1, firstAt: now };
    registerAttempts.set(ip, attempt);
    if (attempt.count > REGISTER_MAX) {
      return bad(res, 'Too many registration attempts. Please try again later.', 429);
    }

    const { name, phone, village, cattleCount, consent, consentVersion, consentText } = req.body || {};

    if (typeof name !== 'string' || !name.trim() || name.trim().length > MAX_NAME) {
      return bad(res, 'Farmer name is required (max 100 characters).');
    }
    if (typeof village !== 'string' || !village.trim() || village.trim().length > MAX_VILLAGE) {
      return bad(res, 'Village is required (max 100 characters).');
    }
    const normalizedPhone = normalizeIndianPhone(phone);
    if (!normalizedPhone) {
      return bad(res, 'Enter a valid 10-digit Indian mobile number (starting with 6–9).');
    }
    const parsedCattle = cattleCount === undefined || cattleCount === '' ? 0 : Number(cattleCount);
    if (!Number.isInteger(parsedCattle) || parsedCattle < 0 || parsedCattle > MAX_CATTLE) {
      return bad(res, `Cattle count must be a whole number from 0 to ${MAX_CATTLE}.`);
    }
    // Consent must be an explicit true AND match the current version and
    // exact text. A missing checkbox, an old version, or edited wording is
    // refused — the stored record is proof of what was agreed to.
    if (consent !== true) {
      return bad(res, 'You must accept the consent statement to register.');
    }
    if (consentVersion !== CONSENT_VERSION || consentText !== CONSENT_TEXT) {
      return bad(res, 'The consent statement has changed. Please reload the form and accept the current version.');
    }

    const tenant = requireTenant(req);
    const db = getTenantDb(req);
    const created = await db.farmerRegistration.create({
      data: {
        tenantId: tenant.id,
        name: name.trim(),
        phone: normalizedPhone,
        village: village.trim(),
        cattleCount: parsedCattle,
        consentText: CONSENT_TEXT,
        consentVersion: CONSENT_VERSION,
        consentedAt: new Date(),
        status: 'Pending',
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Registration received. An administrator will review it and contact you.',
      data: publicRegistration(created),
    });
  } catch (error: any) {
    console.error('farmerRegistration error:', error);
    if (error?.code === 'P2002') {
      return bad(res, 'A registration with this phone number already exists. If yours was rejected, please contact the cooperative to re-open it.', 409);
    }
    return res.status(500).json({ success: false, message: 'Could not submit the registration. Please retry.' });
  }
});

// ---------------------------------------------------------------------------
// Admin routes (authenticate + farmers:write)
// ---------------------------------------------------------------------------

// GET /api/v1/farmer/registrations?status=Pending|Approved|Rejected|All
// Lists ONLY this tenant's registrations.
farmerRegistrationRouter.get('/registrations', ...requireReviewer, async (req: Request, res: Response) => {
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
    const rows = await db.farmerRegistration.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return res.json({ success: true, count: rows.length, data: rows });
  } catch (error: any) {
    console.error('farmerRegistration error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/farmer/registrations/:id — this tenant's row only; another
// tenant's id is a 404 here, never a 403.
farmerRegistrationRouter.get('/registrations/:id', ...requireReviewer, async (req: Request, res: Response) => {
  try {
    const db = getTenantDb(req);
    const row = await db.farmerRegistration.findUnique({ where: { id: req.params.id } });
    if (!row) return bad(res, 'Registration not found.', 404);
    return res.json({ success: true, data: row });
  } catch (error: any) {
    console.error('farmerRegistration error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/farmer/registrations/:id/approve
// Creates the Farmer (next FARM-NNN code IN THIS TENANT) and marks the
// request Approved. Body { userEmail?: string } — when given, links that
// EXISTING user (in this tenant) to the new farmerCode so the farmer
// portal works for them. No login credentials are created here: the admin
// provisions the user's initial password through the existing
// user-provisioning flow.
farmerRegistrationRouter.post('/registrations/:id/approve', ...requireReviewer, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { userEmail } = req.body || {};
    const email = typeof userEmail === 'string' && userEmail.trim() ? userEmail.trim().toLowerCase() : null;
    const tenant = requireTenant(req);
    const db = getTenantDb(req);

    const result = await db.$transaction(async (tx: any) => {
      const registration = await tx.farmerRegistration.findUnique({ where: { id: req.params.id } });
      if (!registration) throw { status: 404, message: 'Registration not found.' };
      if (registration.status !== 'Pending') {
        throw { status: 409, message: `Registration has already been ${registration.status.toLowerCase()}.` };
      }
      const existingFarmer = await tx.farmer.findUnique({ where: { contactNumber: registration.phone } });
      if (existingFarmer) {
        throw { status: 409, message: `A farmer with phone ${registration.phone} already exists (${existingFarmer.farmerCode}).` };
      }

      let linkedUser: any = null;
      if (email) {
        linkedUser = await tx.user.findUnique({ where: { email } });
        if (!linkedUser) throw { status: 404, message: `No user exists with email ${email}. Provision the user first, then approve.` };
        if (linkedUser.farmerCode) {
          throw { status: 409, message: `User ${email} is already linked to farmer ${linkedUser.farmerCode}.` };
        }
      }

      const farmerCode = await nextFarmerCode(tx);
      const farmer = await tx.farmer.create({
        data: {
          tenantId: tenant.id,
          farmerCode,
          name: registration.name,
          village: registration.village,
          contactNumber: registration.phone,
          cattleCount: registration.cattleCount,
          status: 'Active',
        },
      });

      if (linkedUser) {
        linkedUser = await tx.user.update({
          where: { id: linkedUser.id },
          data: { farmerCode },
        });
      }

      const updated = await tx.farmerRegistration.update({
        where: { id: registration.id },
        data: {
          status: 'Approved',
          reviewedBy: req.user?.name || req.user?.email || 'Admin',
          reviewedAt: new Date(),
          farmerCode,
          linkedUserId: linkedUser ? linkedUser.id : null,
        },
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId: tenant.id,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          userName: req.user?.name || 'System',
          userRole: req.user?.role || '',
          module: 'Farmers',
          action: 'REGISTRATION_APPROVED',
          recordId: farmerCode,
          description: `Approved farmer self-registration for ${registration.name} (${registration.village}, ${registration.phone}) as ${farmerCode}${linkedUser ? `; linked user ${linkedUser.email}` : '; no user linked yet'}.`,
          severity: 'info',
        },
      });

      return { registration: updated, farmer, linkedUser };
    });

    // --- Approval notifications (best-effort, AFTER the transaction) ---
    // The approval above has already committed. A notification failure
    // must never roll it back, so each channel is attempted here, in its
    // own try/catch, and only the outcome is reported back.
    //
    // Email: registrations carry no email address — the ONLY email
    // available is the linked user's, and only when a user was linked.
    // SMS: to the registration phone, when an SMS provider is configured.
    // When neither channel is available the approval still succeeds and
    // the log states plainly that the admin contacts the farmer by phone.
    const notification: {
      email: 'sent' | 'skipped-no-email' | 'skipped-smtp-not-configured' | 'failed';
      sms: 'sent' | 'skipped-not-configured' | 'failed';
    } = { email: 'skipped-no-email', sms: 'skipped-not-configured' };

    const linkedEmail = result.linkedUser?.email as string | undefined;
    if (!linkedEmail) {
      notification.email = 'skipped-no-email';
    } else if (!isMailConfigured()) {
      notification.email = 'skipped-smtp-not-configured';
    } else {
      try {
        const sent = await sendFarmerApprovalEmail(linkedEmail, result.farmer.farmerCode, result.registration.name);
        notification.email = sent ? 'sent' : 'skipped-smtp-not-configured';
      } catch (err: any) {
        notification.email = 'failed';
        console.error(`Approval email failed for ${result.farmer.farmerCode} (${linkedEmail}): ${err?.message || err}`);
      }
    }

    let smsProvider: ReturnType<typeof getSmsProvider> = null;
    try {
      smsProvider = getSmsProvider();
    } catch (err: any) {
      // Unknown SMS_PROVIDER is a configuration error: report it, do not
      // silently pretend SMS is simply unconfigured.
      notification.sms = 'failed';
      console.error(`Approval SMS failed for ${result.farmer.farmerCode}: ${err?.message || err}`);
    }
    if (smsProvider) {
      try {
        const smsResult = await smsProvider.sendSms(
          result.registration.phone,
          buildFarmerApprovalSms(result.farmer.farmerCode),
        );
        notification.sms = 'sent';
        console.log(`Approval SMS accepted by ${smsProvider.name} for ${result.farmer.farmerCode} (ref: ${smsResult.providerRef}). Acceptance is not proof of delivery.`);
      } catch (err: any) {
        notification.sms = 'failed';
        console.error(`Approval SMS failed for ${result.farmer.farmerCode} (${result.registration.phone}): ${err?.message || err}`);
      }
    } else if (notification.sms !== 'failed') {
      notification.sms = 'skipped-not-configured';
    }

    if (notification.email.startsWith('skipped') && notification.sms === 'skipped-not-configured') {
      console.log(
        `No notification sent for approved farmer ${result.farmer.farmerCode} (${result.registration.name}, ${result.registration.phone}): ` +
          `no email/SMS channel is available. The admin contacts the farmer by phone.`,
      );
    }

    return res.json({
      success: true,
      message: `Approved. Farmer ${result.farmer.farmerCode} created${result.linkedUser ? ` and linked to ${result.linkedUser.email}` : '. No login was created — provision the portal user separately'}.`,
      data: result,
      notification,
    });
  } catch (error: any) {
    console.error('farmerRegistration error:', error);
    if (error?.status && error?.message) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    if (isNotFound(error)) {
      return bad(res, 'Registration not found.', 404);
    }
    return res.status(500).json({ success: false, message: 'Could not approve the registration. Please retry.' });
  }
});

// POST /api/v1/farmer/registrations/:id/reject — body { reason: string } (required).
farmerRegistrationRouter.post('/registrations/:id/reject', ...requireReviewer, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { reason } = req.body || {};
    if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > MAX_REASON) {
      return bad(res, 'A rejection reason is required (max 500 characters).');
    }
    const tenant = requireTenant(req);
    const db = getTenantDb(req);
    const updated = await db.$transaction(async (tx: any) => {
      const registration = await tx.farmerRegistration.findUnique({ where: { id: req.params.id } });
      if (!registration) throw { status: 404, message: 'Registration not found.' };
      if (registration.status !== 'Pending') {
        throw { status: 409, message: `Registration has already been ${registration.status.toLowerCase()}.` };
      }
      const row = await tx.farmerRegistration.update({
        where: { id: registration.id },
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
          action: 'REGISTRATION_REJECTED',
          recordId: registration.id,
          description: `Rejected farmer self-registration for ${registration.name} (${registration.phone}). Reason: ${reason.trim()}`,
          severity: 'info',
        },
      });
      return row;
    });
    return res.json({ success: true, message: 'Registration rejected.', data: updated });
  } catch (error: any) {
    console.error('farmerRegistration error:', error);
    if (error?.status && error?.message) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    if (isNotFound(error)) {
      return bad(res, 'Registration not found.', 404);
    }
    return res.status(500).json({ success: false, message: 'Could not reject the registration. Please retry.' });
  }
});
