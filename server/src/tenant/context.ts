/**
 * Tenant context — the shared Tenant registry lookups (Phase 1).
 *
 * The `Tenant` table is the ONE table that is intentionally shared across
 * tenants (the registry itself). Everything else is tenant-owned and is
 * only ever reached through the scoped client in `./scoped`.
 *
 * Lookups are cached in memory for 60s. A tenant that is suspended (or a
 * slug that is created) therefore takes up to 60s to be honoured by a
 * running server; restart the server (or wait out the TTL) for an
 * immediate effect. The cache is process-local — every API replica has
 * its own copy.
 */
import { prisma } from '../prisma';

export const DEFAULT_TENANT_ID = '00000000-0000-0000-0000-000000000001';
export const DEFAULT_TENANT_SLUG = 'default';

export interface TenantContext {
  id: string;
  slug: string;
  legalName: string;
  /** 'Active' | 'Suspended' — only 'Active' tenants may authenticate. */
  status: string;
}

const CACHE_TTL_MS = 60 * 1000;

type CacheEntry = { tenant: TenantContext; at: number };
const bySlugCache = new Map<string, CacheEntry>();
const byIdCache = new Map<string, CacheEntry>();

function toContext(row: {
  id: string;
  slug: string;
  legalName: string;
  status: string;
}): TenantContext {
  return { id: row.id, slug: row.slug, legalName: row.legalName, status: row.status };
}

function cached(map: Map<string, CacheEntry>, key: string): TenantContext | null | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    map.delete(key);
    return undefined;
  }
  return entry.tenant;
}

function store(tenant: TenantContext): void {
  const entry = { tenant, at: Date.now() };
  bySlugCache.set(tenant.slug, entry);
  byIdCache.set(tenant.id, entry);
}

/** Look a tenant up by slug. Returns null when no such tenant exists. */
export async function getTenantBySlug(slug: string): Promise<TenantContext | null> {
  const hit = cached(bySlugCache, slug);
  if (hit !== undefined) return hit;
  const row = await prisma.tenant.findUnique({
    where: { slug },
    select: { id: true, slug: true, legalName: true, status: true },
  });
  if (!row) return null;
  const tenant = toContext(row);
  store(tenant);
  return tenant;
}

/** Look a tenant up by id. Returns null when no such tenant exists. */
export async function getTenantById(id: string): Promise<TenantContext | null> {
  const hit = cached(byIdCache, id);
  if (hit !== undefined) return hit;
  const row = await prisma.tenant.findUnique({
    where: { id },
    select: { id: true, slug: true, legalName: true, status: true },
  });
  if (!row) return null;
  const tenant = toContext(row);
  store(tenant);
  return tenant;
}

/**
 * The default tenant (slug 'default'). The 0006 migration inserts it, so
 * a migrated database always has it. Throws when it is missing — that
 * means the database has not been migrated, and the request cannot be
 * served as any tenant.
 */
export async function getDefaultTenant(): Promise<TenantContext> {
  const tenant = await getTenantBySlug(DEFAULT_TENANT_SLUG);
  if (!tenant) {
    throw new Error(
      'Default tenant is missing: the database has not had migration 0006_tenant_isolation applied.',
    );
  }
  return tenant;
}

export async function getDefaultTenantId(): Promise<string> {
  return (await getDefaultTenant()).id;
}

/** True when the tenant may authenticate and serve traffic. */
export function isTenantActive(tenant: TenantContext | null | undefined): boolean {
  return !!tenant && tenant.status === 'Active';
}
