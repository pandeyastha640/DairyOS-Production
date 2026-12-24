import { randomUUID } from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { AuthenticatedRequest, authenticate } from '../middleware/auth';
import { getTenantDb, tenantDb, DEFAULT_TENANT_SLUG } from '../tenant';
import { normalizeRole, requirePermission } from '../permissions';
import { DEFAULT_PRICING_VERSION_ROW, DEFAULT_SYSTEM_SETTINGS } from '../pricing';
import { GSTIN_RE } from './settings';

export const tenantsRouter = Router();

/**
 * Tenant onboarding (Phase 2b, checklist §C step 3).
 *
 * PLATFORM-ADMIN RULE — who may create / list tenants:
 *   Only a user whose role is Admin AND who belongs to the DEFAULT
 *   tenant (slug 'default') may call POST / or GET /. A tenant's own
 *   Admin (or CEO/COO) can never create another tenant: the permission
 *   gate below admits only the Admin role, and `requirePlatformAdmin`
 *   additionally requires the request to have resolved to the default
 *   tenant. The platform admin calls this on the default-tenant URL
 *   (no /t/<slug>/ prefix, no tenant subdomain); their JWT already
 *   carries the default tenant, and the session check rejects it on any
 *   other tenant's URL.
 *
 * The FIRST tenant creation is NOT done here: there is no platform admin
 * until the default tenant has one, so the first admin is provisioned by
 * the `provision_first_admin` CLI (scripts/provision_first_admin.ts).
 * This endpoint is therefore never an open public signup — it always
 * requires an existing platform admin session.
 *
 * The new tenant's first admin sets their password through the EXISTING
 * password-reset flow (POST /api/v1/auth/request-password-reset with the
 * admin email, on the new tenant's URL, then the reset link). No new
 * password mechanism is built here, and no credential is ever created
 * or returned by this endpoint: the admin user is created with an empty
 * password hash and cannot log in until the reset flow sets one.
 *
 * MOUNTING — same constraint as the farmer routers: this router MUST be
 * mounted BEFORE the global /api/v1 auth gate in server/src/index.ts,
 * because GET /current is public (the login page reads it to show the
 * resolved tenant). The protected routes enforce `authenticate` +
 * `tenants:*` + the platform-admin check themselves, so mounting before
 * the gate does not open them.
 */

// Tenant slugs: lowercase letters, digits and hyphens, 2–63 chars,
// starting with a letter or digit. 'default' is reserved (it already
// exists — the migration inserts it).
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const MAX_LEGAL_NAME = 200;
const MAX_EMAIL = 254;
const MAX_NAME = 100;

function bad(res: Response, message: string, status = 400) {
  return res.status(status).json({ success: false, message });
}

function publicTenant(row: { id: string; slug: string; legalName: string; status: string }) {
  return { id: row.id, slug: row.slug, legalName: row.legalName, status: row.status };
}

/**
 * Platform-admin gate (see the rule above): Admin role AND the request
 * resolved to the default tenant. A 403 either way — the response never
 * says which half failed.
 */
function requirePlatformAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const user = req.user;
  if (!user || normalizeRole(user.role) !== 'Admin' || req.tenant?.slug !== DEFAULT_TENANT_SLUG) {
    return res.status(403).json({
      success: false,
      message: 'Only a platform administrator (an Admin of the default tenant) can manage tenants.',
    });
  }
  return next();
}

// ---------------------------------------------------------------------------
// Public route
// ---------------------------------------------------------------------------

// GET /api/v1/tenants/current — the tenant this request resolved to,
// for the login page (tenant name, no PII). Public within the resolved
// tenant: resolveTenant already ran, so req.tenant is always set here
// (unknown slugs 404'd there; a missing Tenant table 503'd there).
tenantsRouter.get('/current', (req: Request, res: Response) => {
  if (!req.tenant) {
    return res.status(503).json({ success: false, message: 'Tenant system is not initialised.' });
  }
  return res.json({ success: true, data: publicTenant(req.tenant) });
});

// ---------------------------------------------------------------------------
// Platform-admin routes
// ---------------------------------------------------------------------------

const requireLister = [authenticate, requirePermission('tenants:read'), requirePlatformAdmin];
const requireCreator = [authenticate, requirePermission('tenants:write'), requirePlatformAdmin];

// GET /api/v1/tenants — platform-admin list of all tenants (no PII).
tenantsRouter.get('/', ...requireLister, async (req: Request, res: Response) => {
  try {
    const db = getTenantDb(req);
    const rows = await db.tenant.findMany({
      select: { id: true, slug: true, legalName: true, status: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });
    return res.json({ success: true, count: rows.length, data: rows.map(publicTenant) });
  } catch (error: any) {
    console.error('tenants error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/tenants — create a tenant + its first Admin user + the
// default settings rows, transactionally (all of it, or nothing).
// Body: { slug, legalName, gstin?, adminEmail, adminName }.
// Returns 201 with the tenant slug + admin email; never any secret.
tenantsRouter.post('/', ...requireCreator, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const body = req.body || {};
    const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : '';
    const legalName = typeof body.legalName === 'string' ? body.legalName.trim() : '';
    const gstin = typeof body.gstin === 'string' && body.gstin.trim() ? body.gstin.trim().toUpperCase() : null;
    const adminEmail = typeof body.adminEmail === 'string' ? body.adminEmail.trim().toLowerCase() : '';
    const adminName = typeof body.adminName === 'string' ? body.adminName.trim() : '';

    if (!slug || !SLUG_RE.test(slug)) {
      return bad(res, 'slug is required: 2–63 lowercase letters, digits or hyphens, starting with a letter or digit.');
    }
    if (slug === DEFAULT_TENANT_SLUG) {
      return bad(res, `slug '${DEFAULT_TENANT_SLUG}' is reserved for the default tenant.`, 409);
    }
    if (!legalName || legalName.length > MAX_LEGAL_NAME) {
      return bad(res, `legalName is required (max ${MAX_LEGAL_NAME} characters).`);
    }
    if (gstin && !GSTIN_RE.test(gstin)) {
      return bad(res, 'gstin must be a 15-character GSTIN (e.g. 09AAAAA0000A1Z5).');
    }
    if (!adminEmail || adminEmail.length > MAX_EMAIL || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) {
      return bad(res, 'adminEmail is required and must be a valid email address.');
    }
    if (!adminName || adminName.length > MAX_NAME) {
      return bad(res, `adminName is required (max ${MAX_NAME} characters).`);
    }

    const db = getTenantDb(req);
    const slugTaken = await db.tenant.findUnique({ where: { slug }, select: { id: true } });
    if (slugTaken) {
      return bad(res, `A tenant with slug '${slug}' already exists.`, 409);
    }

    // The tenant id is generated here (not by the DB default) because the
    // scoped client for the NEW tenant needs it before the tenant exists.
    const tenantId = randomUUID();
    const actor = req.user?.name || req.user?.email || 'Platform Admin';
    const newDb = tenantDb(tenantId);
    const created = await newDb.$transaction(async (tx: any) => {
      const tenant = await tx.tenant.create({
        data: { id: tenantId, slug, legalName, gstin, status: 'Active' },
      });
      // Empty password hash: the account cannot log in until the admin
      // sets a password via the existing password-reset flow.
      const admin = await tx.user.create({
        data: {
          tenantId,
          email: adminEmail,
          name: adminName,
          role: 'Admin',
          passwordHash: '',
        },
      });
      await tx.pricingVersion.create({
        data: { ...DEFAULT_PRICING_VERSION_ROW, tenantId, createdBy: 'tenant-onboarding' },
      });
      await tx.systemSetting.createMany({
        data: DEFAULT_SYSTEM_SETTINGS.map(([key, value]) => ({ tenantId, key, value })),
      });
      await tx.auditLogEntry.create({
        data: {
          tenantId,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          userName: actor,
          userRole: 'Admin',
          module: 'Tenants',
          action: 'TENANT_CREATED',
          recordId: tenantId,
          description: `Tenant ${slug} (${legalName}) created with first admin ${adminEmail}. The admin sets their password via the password-reset flow.`,
          severity: 'info',
        },
      });
      return { tenant, admin };
    });

    return res.status(201).json({
      success: true,
      message:
        `Tenant '${slug}' created. Its admin (${adminEmail}) sets their password via the password-reset link ` +
        `on the new tenant's login page — no password was set here.`,
      data: {
        tenant: publicTenant(created.tenant),
        admin: { email: created.admin.email, name: created.admin.name, role: created.admin.role },
      },
    });
  } catch (error: any) {
    console.error('tenants error:', error);
    if (error?.code === 'P2002') {
      return bad(res, 'A tenant with this slug already exists.', 409);
    }
    return res.status(500).json({ success: false, message: 'Could not create the tenant. Please retry.' });
  }
});
