/**
 * Tenant isolation (Phase 1) — public surface for later phases.
 *
 * - `./context` — Tenant registry lookups + the default tenant constants.
 * - `./scoped` — the tenant-scoped Prisma client. This is the ONLY way
 *   route code may touch tenant-owned data (enforced by the CI grep gate
 *   `scripts/check_tenant_scoping.sh`).
 *
 * See README.md in this folder for the full API contract.
 */
export {
  DEFAULT_TENANT_ID,
  DEFAULT_TENANT_SLUG,
  getDefaultTenant,
  getDefaultTenantId,
  getTenantById,
  getTenantBySlug,
  isTenantActive,
  type TenantContext,
} from './context';
export { getTenantDb, requireTenant, tenantDb, tenantDbChecked } from './scoped';
