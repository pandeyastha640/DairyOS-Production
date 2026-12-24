/**
 * Tenant resolution middleware (Phase 1).
 *
 * Resolution order (see server/src/tenant/README.md §1):
 *   1. Subdomain `<slug>.erp.example.com` (TENANT_BASE_DOMAIN env, default
 *      `erp.example.com`). `localhost`, IPs and hosts that do not end in
 *      the base domain resolve NO tenant here and fall through.
 *   2. Path prefix `/t/<slug>/…` — the prefix is stripped (req.url AND
 *      req.originalUrl are rewritten) so existing routes keep working.
 *   3. Fallback to the default tenant (slug `default`).
 *
 * The tenant is always looked up in the DB. An unknown slug is a 404 —
 * the request is NEVER silently defaulted when a tenant was specified.
 * The resolved tenant is attached as `req.tenant` (+ `req.tenantSpecified`
 * — true only when the tenant came from a subdomain or a path prefix).
 *
 * Mounted in server/src/index.ts BEFORE the /api/v1 auth gate, so public
 * routes (health, login, /auth/me) also run with the resolved tenant.
 */
import { NextFunction, Request, Response } from 'express';
import {
  getDefaultTenant,
  getTenantBySlug,
  type TenantContext,
} from '../tenant/context';

// Express Request carries the resolved tenant (augmented here so every
// file that imports Request sees it, including middleware/auth.ts).
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      tenant?: TenantContext;
      /** True when the tenant came from a subdomain or /t/<slug>/ prefix. */
      tenantSpecified?: boolean;
      /**
       * The `/t/<slug>` prefix the request arrived with ('' when it did
       * not use a path prefix). Session cookies are scoped to this
       * prefix (see cookieOptions in middleware/auth.ts) so a cookie set
       * on one tenant's prefix is never sent on another's.
       */
      tenantPathPrefix?: string;
    }
  }
}

function isLocalOrIpHost(hostname: string): boolean {
  if (!hostname || hostname === 'localhost') return true;
  // IPv4 (incl. 127.x) and bracketed/ bare IPv6.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
  if (hostname.includes(':')) return true;
  return false;
}

/**
 * Subdomain tenant: `<slug>.<baseDomain>` only. Anything else (localhost,
 * IPs, *.github.io, custom domains, the bare base domain, `www`, or a
 * multi-label prefix such as `a.b.<baseDomain>`) resolves to no tenant
 * here and falls through to the path prefix / default.
 */
export function subdomainTenantSlug(hostname: string, baseDomain: string): string | null {
  const host = hostname.toLowerCase();
  const base = baseDomain.toLowerCase().replace(/^\.+/, '');
  if (!host || isLocalOrIpHost(host)) return null;
  if (host === base) return null;
  if (!host.endsWith(`.${base}`)) return null;
  const prefix = host.slice(0, host.length - base.length - 1);
  if (!prefix || prefix === 'www' || prefix.includes('.')) return null;
  return prefix;
}

const PATH_PREFIX_RE = /^\/t\/([^/]+)(\/.*)?$/;

export function pathPrefixTenantSlug(path: string): string | null {
  const match = PATH_PREFIX_RE.exec(path);
  return match ? match[1] : null;
}

/** Strip a leading `/t/<slug>` from req.url (and req.originalUrl). */
function stripPathPrefix(req: Request): void {
  let stripped = req.url.replace(/^\/t\/[^/]+/, '');
  if (!stripped || stripped.startsWith('?')) stripped = `/${stripped}`;
  req.url = stripped;
  // The auth policy matcher reads req.originalUrl; keep it in sync so
  // /t/<slug>/api/v1/... is authorised exactly like /api/v1/....
  // (The request logger therefore logs the stripped path.)
  req.originalUrl = stripped;
}

function tenantNotFound(res: Response): void {
  // Generic: never confirm whether a slug exists or not beyond the 404.
  res.status(404).json({ success: false, message: 'Tenant not found.' });
}

export const resolveTenant = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const baseDomain = process.env.TENANT_BASE_DOMAIN || 'erp.example.com';
    const subSlug = subdomainTenantSlug(req.hostname || '', baseDomain);
    const pathSlug = pathPrefixTenantSlug(req.path || '');

    if (subSlug && pathSlug && subSlug !== pathSlug) {
      // Both named a tenant and they disagree: refuse, never pick one.
      return tenantNotFound(res);
    }

    const slug = subSlug ?? pathSlug;
    // The cookie path prefix: only a /t/<slug>/ request has one. A
    // subdomain tenant needs none — its cookie is already host-scoped to
    // <slug>.erp.example.com — and a default-tenant request keeps the
    // historical `/api/v1` cookie path.
    req.tenantPathPrefix = pathSlug ? `/t/${pathSlug}` : '';
    if (pathSlug) stripPathPrefix(req);

    if (slug) {
      const tenant = await getTenantBySlug(slug);
      if (!tenant) return tenantNotFound(res);
      req.tenant = tenant;
      req.tenantSpecified = true;
      return next();
    }

    // No tenant specified anywhere: the default tenant.
    req.tenant = await getDefaultTenant();
    req.tenantSpecified = false;
    return next();
  } catch (err) {
    // The Tenant table is missing (DB not migrated) or unreachable.
    console.error('[resolveTenant] tenant resolution failed:', (err as Error)?.message || err);
    return res.status(503).json({
      success: false,
      message: 'Tenant system is not initialised.',
    });
  }
};
