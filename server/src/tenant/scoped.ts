/**
 * Tenant-scoped Prisma access (Phase 1) — THE only way Phase 2+ route
 * code may touch tenant-owned data.
 *
 * IMPLEMENTATION CHOICE: an explicit per-model Proxy wrapper around the
 * single shared `prisma` client — NOT a Prisma Client extension
 * (`$extends` query middleware). The extension hooks cannot rewrite a
 * `findUnique` into a `findFirst` (the hook is bound to one operation),
 * and they cannot do the ownership-checked update/delete this wrapper
 * does. The Proxy intercepts every model-delegate method and rewrites its
 * arguments before the call reaches Prisma, so the scoping is enforced in
 * exactly one place and no route can forget it.
 *
 * Rules enforced for every tenant-owned model (all 39 models that carry
 * a `tenantId` column — see TENANT_MODELS):
 *
 *  (a) Reads inject `tenantId` into `where`, AND-ed with the caller's
 *      filter. `findUnique`/`findUniqueOrThrow` are rewritten to
 *      `findFirst`/`findFirstOrThrow` with the tenant filter, because a
 *      bare `{ id }` / `{ email }` is no longer a unique key on its own
 *      (the unique is now `@@unique([tenantId, ...])`). The return shape
 *      is identical (one row or null / throw).
 *  (b) Creates auto-fill `tenantId` from the context (top-level
 *      record). Nested creates inherit it: both tenant-owned relations
 *      are composite with `tenantId` in their fields, so Prisma fills
 *      the child's tenantId from the parent — and rejects an explicit
 *      one in a nested create input, so the wrapper deliberately does
 *      NOT inject it there (see scopedCreateData).
 *  (c) Any client-supplied `tenantId` in `where` or `data` is STRIPPED
 *      and ignored, never trusted. Do NOT pass composite
 *      `tenantId_<field>` where inputs through this wrapper — strip them
 *      would break the input; use plain `{ id }` / `{ email }` instead
 *      and let the wrapper scope it.
 *  (d) `update` / `delete` / `upsert` are ownership-checked: a scoped
 *      read first proves the row belongs to this tenant; otherwise the
 *      call throws a Prisma P2025 "record not found" error, exactly as
 *      if the row did not exist. `updateMany` / `deleteMany` scope the
 *      `where` directly, so another tenant's rows are never touched.
 *      The ownership check fetches the whole row (no `select`): not every
 *      model has an `id` field (RevokedToken's PK is `jti`;
 *      SystemSetting / PricingVersion have composite PKs).
 *      NOTE: the update/delete/upsert check-then-act is TWO queries and
 *      is not atomic — a row deleted between the check and the write
 *      makes the write throw P2025 instead of succeeding. Inside an
 *      interactive `$transaction` the check and the write run in the same
 *      transaction, so the window only exists for concurrent writers.
 *  (e) `$transaction` works: the callback form receives a scoped
 *      transaction client (`tenantDb(...).$transaction(async (tx) => ...)`
 *      — `tx` is already scoped, use it directly). The array form
 *      (`$transaction([op1, op2])`) works only for single-step
 *      operations; a two-step operation (update/delete/upsert) inside an
 *      array transaction throws a clear error telling the caller to use
 *      the callback form.
 *  (f) Raw queries are allowlisted: `$queryRaw` / `$queryRawUnsafe`
 *      accept ONLY the literal `SELECT 1` health probe (the only raw
 *      query in the codebase). `$executeRaw` is always rejected.
 *
 * `Tenant` itself is NOT scoped — it is the shared registry, and the
 * wrapper passes `tenantDb(...).tenant` through to the raw delegate.
 * Tenant-registry access from application code should use the helpers in
 * `./context` instead.
 *
 * The wrapper returns the delegate's own PrismaPromise for single-step
 * operations (so `await`, `.then` and the array-form `$transaction`
 * behave exactly like raw Prisma). Two-step operations return a native
 * Promise tagged `__tenantScopedTwoStep` so the array-form transaction
 * can reject them with a useful message instead of silently running
 * them outside the transaction.
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from '../prisma';
import { getTenantById, isTenantActive, type TenantContext } from './context';

// CamelCase Prisma delegate names for every model that carries tenantId.
// Tenant itself is deliberately absent (shared registry, unscoped).
const TENANT_MODELS = new Set([
  'user',
  'farmer',
  'cattle',
  'feedItem',
  'milkCollectionRecord',
  'qualityTestRecord',
  'chillingTank',
  'processingBatch',
  'productMaster',
  'packagingItem',
  'inventoryItem',
  'distributionRoute',
  'salesOrder',
  'paymentTransaction',
  'auditLogEntry',
  'systemSetting',
  'cattleReproductionRecord',
  'vaccinationRecord',
  'ioTDevice',
  'paymentWebhookLog',
  'pricingVersion',
  'refreshToken',
  'revokedToken',
  'passwordResetToken',
  'paymentAllocation',
  'paymentSettlement',
  'bankAccount',
  'inventoryMovement',
  'soilInput',
  'soilInputSale',
  'shgGroup',
  'shgMember',
  'bilonaBatch',
  'traceabilityEvent',
  'whatsappOrder',
  'gausevaRecord',
  'syncOperation',
  'farmerRegistration',
  'portalAccessRequest',
]);

const TWO_STEP = '__tenantScopedTwoStep';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively remove every `tenantId` key from a `where` filter
 * (including inside AND / OR / NOT and nested relation filters).
 * The caller-supplied tenant is never trusted; the context tenant is
 * AND-ed in afterwards by scopeWhere().
 */
function stripTenantIdFromWhere(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripTenantIdFromWhere);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'tenantId') continue;
    out[key] = stripTenantIdFromWhere(entry);
  }
  return out;
}

/** `where` with the context tenant AND-ed in (after stripping). */
function scopeWhere(where: unknown, tenantId: string): Record<string, unknown> {
  const clean = stripTenantIdFromWhere(where ?? {});
  return { AND: [clean, { tenantId }] };
}

/** Recursively remove every `tenantId` key from a `data` payload. */
function stripTenantIdFromData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripTenantIdFromData);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'tenantId') continue;
    out[key] = stripTenantIdFromData(entry);
  }
  return out;
}

/**
 * `data` for a create: forged tenantId stripped, context tenant filled
 * at the TOP level only. Nested creates are NOT filled here: in this
 * schema every tenant-owned relation is composite with `tenantId` in its
 * fields (Farmer -> collections / bankAccounts), so Prisma fills the
 * child's tenantId from the parent automatically — and rejects an
 * explicit tenantId in a nested create input. A future relation added
 * WITHOUT tenantId in its fields would make nested creates fail loudly
 * (missing required tenantId): fail-closed, fix by making it composite.
 */
function scopedCreateData(data: unknown, tenantId: string): Record<string, unknown> {
  const clean = stripTenantIdFromData(data ?? {});
  if (!isPlainObject(clean)) return { tenantId };
  return { ...clean, tenantId };
}

/** `data` for an update/upsert: same treatment, no top-level overwrite. */
function scopedUpdateData(data: unknown, tenantId: string): Record<string, unknown> {
  const clean = stripTenantIdFromData(data ?? {});
  return isPlainObject(clean) ? clean : {};
}

function notFoundError(): Error {
  return new Prisma.PrismaClientKnownRequestError(
    'An operation failed because it depends on one or more records that were required but not found.',
    { code: 'P2025', clientVersion: Prisma.prismaVersion.client },
  );
}

/**
 * A lazy two-step operation: like a PrismaPromise, it does NOT start
 * until awaited (or .then/.catch is called). This matters because
 * array-form $transaction callers construct the operations BEFORE
 * passing them in — an eager operation would already have run (and
 * written) by the time $transaction rejects it. The marker lets
 * $transaction reject two-step ops with a clear error instead.
 */
function lazyTwoStep<T>(fn: () => Promise<T>): Promise<T> {
  let started: Promise<T> | null = null;
  const run = (): Promise<T> => (started ??= fn());
  const p = {
    then: (
      onFulfilled?: ((value: T) => unknown) | null,
      onRejected?: ((reason: unknown) => unknown) | null,
    ) => run().then(onFulfilled as never, onRejected as never),
    catch: (onRejected?: ((reason: unknown) => unknown) | null) =>
      run().catch(onRejected as never),
    finally: (onFinally?: (() => void) | null) => run().finally(onFinally as never),
    [Symbol.toStringTag]: 'Promise',
    [TWO_STEP]: true,
  } as unknown as Promise<T>;
  return p;
}

function isTwoStep(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)[TWO_STEP] === true
  );
}

const READ_METHODS = new Set(['findMany', 'findFirst', 'findFirstOrThrow', 'count', 'aggregate', 'groupBy']);

/**
 * Wrap one model delegate so every method is tenant-scoped. `delegate` is
 * the raw Prisma delegate (from the shared client or a transaction
 * client); `tenantId` is the context tenant, already verified by the
 * caller (resolution middleware / auth).
 */
function wrapModel(delegate: Record<string, unknown>, tenantId: string): unknown {
  return new Proxy(delegate, {
    get(target, prop: string | symbol) {
      if (typeof prop !== 'string') return (target as Record<string | symbol, unknown>)[prop];
      const original = (target as Record<string, unknown>)[prop];

      // findUnique is not unique without the tenant: rewrite to findFirst.
      if (prop === 'findUnique' || prop === 'findUniqueOrThrow') {
        const first = prop === 'findUnique' ? 'findFirst' : 'findFirstOrThrow';
        return (args: Record<string, unknown> = {}) => {
          const { where, ...rest } = args;
          return (target as Record<string, (...a: unknown[]) => unknown>)[first]({
            ...rest,
            where: scopeWhere(where, tenantId),
          });
        };
      }

      if (READ_METHODS.has(prop)) {
        return (args: Record<string, unknown> = {}) => {
          const { where, ...rest } = args;
          return (target as Record<string, (...a: unknown[]) => unknown>)[prop]({
            ...rest,
            where: scopeWhere(where, tenantId),
          });
        };
      }

      if (prop === 'create') {
        return (args: Record<string, unknown> = {}) => {
          const { data, ...rest } = args;
          return (target as Record<string, (...a: unknown[]) => unknown>).create({
            ...rest,
            data: scopedCreateData(data, tenantId),
          });
        };
      }

      if (prop === 'createMany') {
        return (args: Record<string, unknown> = {}) => {
          const { data, ...rest } = args;
          const rows = Array.isArray(data) ? data : [data];
          return (target as Record<string, (...a: unknown[]) => unknown>).createMany({
            ...rest,
            data: rows.map((row) => scopedCreateData(row, tenantId)),
          });
        };
      }

      if (prop === 'update') {
        return (args: Record<string, unknown> = {}) => {
          const { where, data, ...rest } = args;
          return lazyTwoStep(async () => {
            const existing = await (
              target as Record<string, (...a: unknown[]) => Promise<unknown>>
            ).findFirst({ where: scopeWhere(where, tenantId) });
            if (!existing) throw notFoundError();
            return (target as Record<string, (...a: unknown[]) => unknown>).update({
              ...rest,
              where,
              data: scopedUpdateData(data, tenantId),
            });
          });
        };
      }

      if (prop === 'updateMany') {
        return (args: Record<string, unknown> = {}) => {
          const { where, data, ...rest } = args;
          return (target as Record<string, (...a: unknown[]) => unknown>).updateMany({
            ...rest,
            where: scopeWhere(where, tenantId),
            data: scopedUpdateData(data, tenantId),
          });
        };
      }

      if (prop === 'delete') {
        return (args: Record<string, unknown> = {}) => {
          const { where, ...rest } = args;
          return lazyTwoStep(async () => {
            const existing = await (
              target as Record<string, (...a: unknown[]) => Promise<unknown>>
            ).findFirst({ where: scopeWhere(where, tenantId) });
            if (!existing) throw notFoundError();
            return (target as Record<string, (...a: unknown[]) => unknown>).delete({
              ...rest,
              where,
            });
          });
        };
      }

      if (prop === 'deleteMany') {
        return (args: Record<string, unknown> = {}) => {
          const { where, ...rest } = args;
          return (target as Record<string, (...a: unknown[]) => unknown>).deleteMany({
            ...rest,
            where: scopeWhere(where, tenantId),
          });
        };
      }

      if (prop === 'upsert') {
        return (args: Record<string, unknown> = {}) => {
          const { where, create, update, ...rest } = args;
          return lazyTwoStep(async () => {
            const existing = await (
              target as Record<string, (...a: unknown[]) => Promise<unknown>>
            ).findFirst({ where: scopeWhere(where, tenantId) });
            if (existing) {
              await (target as Record<string, (...a: unknown[]) => unknown>).updateMany({
                where: scopeWhere(where, tenantId),
                data: scopedUpdateData(update, tenantId),
              });
              return (target as Record<string, (...a: unknown[]) => unknown>).findFirst({
                ...rest,
                where: scopeWhere(where, tenantId),
              });
            }
            return (target as Record<string, (...a: unknown[]) => unknown>).create({
              ...rest,
              data: scopedCreateData(create, tenantId),
            });
          });
        };
      }

      if (prop === 'findRaw' || prop === 'aggregateRaw') {
        return () => {
          throw new Error(
            `tenant-scoped client: ${prop} is not available (MongoDB-only and unscoped).`,
          );
        };
      }

      return typeof original === 'function' ? original.bind(target) : original;
    },
  });
}

const RAW_QUERY_ALLOWLIST = /^\s*SELECT\s+1\s*;?\s*$/i;

/** Extract the static SQL text from a $queryRaw(Unsafe) call's arguments. */
function rawQuerySql(args: unknown[]): string | null {
  const first = args[0];
  if (Array.isArray(first) && 'raw' in first) {
    return (first as unknown as { raw: string[] }).raw.join('');
  }
  if (typeof first === 'string') return first;
  return null;
}

function wrapClient(base: PrismaClient, tenantId: string): PrismaClient {
  return new Proxy(base, {
    get(target, prop: string | symbol) {
      if (typeof prop !== 'string') {
        return (target as unknown as Record<string | symbol, unknown>)[prop];
      }

      // Tenant-owned model delegate -> scoped wrapper.
      if (TENANT_MODELS.has(prop)) {
        return wrapModel(
          (target as unknown as Record<string, unknown>)[prop] as Record<string, unknown>,
          tenantId,
        );
      }

      // The Tenant registry is shared by design; pass it through raw.
      if (prop === 'tenant') {
        return (target as unknown as Record<string, unknown>)[prop];
      }

      if (prop === '$transaction') {
        // Bound: Prisma's $transaction reads `this._engineConfig`.
        const rawTx = (
          target as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> }
        ).$transaction.bind(target);
        return (...args: unknown[]) => {
          const first = args[0];
          if (typeof first === 'function') {
            // Callback form: the callback receives a SCOPED tx client.
            return rawTx(
              async (tx: PrismaClient) =>
                (first as (tx: PrismaClient) => unknown)(wrapClient(tx, tenantId)),
              ...args.slice(1),
            );
          }
          if (Array.isArray(first)) {
            for (const op of first) {
              if (isTwoStep(op)) {
                throw new Error(
                  'tenant-scoped client: update/delete/upsert cannot run in an array-form $transaction ' +
                    '(they need an ownership check first). Use the callback form: ' +
                    'tenantDb(...).$transaction(async (tx) => { ... }).',
                );
              }
            }
            return rawTx(first, ...args.slice(1));
          }
          throw new Error('tenant-scoped client: $transaction needs a callback or an array of operations.');
        };
      }

      if (prop === '$queryRaw' || prop === '$queryRawUnsafe') {
        return (...args: unknown[]) => {
          const sql = rawQuerySql(args);
          if (sql !== null && RAW_QUERY_ALLOWLIST.test(sql)) {
            return (target as unknown as Record<string, (...a: unknown[]) => unknown>)[prop](...args);
          }
          throw new Error(
            'tenant-scoped client: raw queries are allowlisted to the `SELECT 1` health probe only. ' +
              'Use the scoped model delegates for data access.',
          );
        };
      }

      if (prop === '$executeRaw' || prop === '$executeRawUnsafe') {
        return () => {
          throw new Error(
            'tenant-scoped client: $executeRaw is not allowed. Use the scoped model delegates.',
          );
        };
      }

      if (prop === '$extends' || prop === '$use') {
        return () => {
          throw new Error(
            'tenant-scoped client: $extends/$use would escape tenant scoping and are not allowed.',
          );
        };
      }

      const value = (target as unknown as Record<string, unknown>)[prop];
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as PrismaClient;
}

/**
 * A tenant-scoped Prisma client for `tenantId`.
 *
 * The tenant is NOT verified here — the caller must already know it is a
 * real, Active tenant (the resolution middleware verified it for request
 * flows; use `tenantDbChecked` for scripts / onboarding flows that have
 * not verified it yet). Scoping to an unknown tenantId fails closed for
 * reads (empty results) but would write rows under a bogus tenantId, so
 * never call this with an unverified id.
 */
export function tenantDb(tenantId: string): PrismaClient {
  if (!tenantId || typeof tenantId !== 'string') {
    throw new Error('tenantDb requires a tenant id.');
  }
  return wrapClient(prisma, tenantId);
}

/**
 * Like `tenantDb`, but verifies first (cached lookup) that the tenant
 * exists and is Active. For scripts, CLIs and onboarding flows — request
 * handlers should use `getTenantDb(req)` instead, because the resolution
 * middleware already verified the tenant.
 */
export async function tenantDbChecked(tenantId: string): Promise<PrismaClient> {
  const tenant = await getTenantById(tenantId);
  if (!isTenantActive(tenant)) {
    throw new Error('Unknown or inactive tenant.');
  }
  return tenantDb(tenantId);
}

/**
 * The scoped client for the current request. The resolution middleware
 * (`server/src/middleware/tenant.ts`) sets `req.tenant` before any route
 * runs; this throws when it is missing, so a route can never silently
 * run unscoped. Prefer this over `tenantDb(...)` in routes.
 */
export function getTenantDb(req: { tenant?: TenantContext }): PrismaClient {
  if (!req.tenant?.id) {
    throw new Error(
      'Tenant context is missing on the request: resolveTenant did not run before this route.',
    );
  }
  return tenantDb(req.tenant.id);
}

/**
 * The resolved tenant for the current request, or throws when the
 * resolution middleware did not run. Use in routes that need the tenant
 * itself (id / slug / legalName) rather than a client.
 */
export function requireTenant(req: { tenant?: TenantContext }): TenantContext {
  if (!req.tenant) {
    throw new Error(
      'Tenant context is missing on the request: resolveTenant did not run before this route.',
    );
  }
  return req.tenant;
}
