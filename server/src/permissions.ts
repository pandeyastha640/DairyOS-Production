// Canonical permission catalogue (R1, Blocker 5).
// This is the ONE source of truth for roles -> permissions. server/src/middleware/auth.ts
// imports API_ACCESS from here; no second copy of the policy may exist elsewhere.
// UI role lists (src/App.tsx, Sidebar) must use the same role names.

import { Response, NextFunction } from 'express';
import type { AuthenticatedRequest } from './middleware/auth';

export const ROLES = [
  'CEO',
  'COO',
  'Admin',
  'Operations Manager',
  'Plant Manager',
  'Procurement Manager',
  'Finance Manager',
  'Field Staff',
  'Collection Operator',
  'Farmer',
] as const;

export type Role = (typeof ROLES)[number];

/** Legacy alias: pre-R1 code used 'Administrator'. It maps to 'Admin'. */
export function normalizeRole(role: string): string {
  if (role === 'Administrator') return 'Admin';
  return role;
}

const READ_ALL_BUSINESS = [
  'farmers:read',
  'cattle:read',
  'collections:read',
  'chilling:read',
  'processing:read',
  'sales:read',
  'payments:read',
  'quality:read',
  'metrics:read',
  'iot:read',
  'ai:read',
  'notifications:read',
  'federation:read',
  'inventory:read',
  'feed:read',
  'products:read',
  'distribution:read',
  'settings:read',
  'packaging:read',
  'soil:read',
  'shg:read',
  'bilona:read',
  'whatsapp:read',
  'gauseva:read',
  'sync:read',
];

/** Role -> permission strings. Farmer gets ONLY farmer:self. */
export const PERMISSIONS: Record<string, string[]> = {
  CEO: [
    ...READ_ALL_BUSINESS,
    'farmers:write',
    'cattle:write',
    'collections:write',
    'chilling:write',
    'processing:write',
    'sales:write',
    'payments:write',
    'payments:settle',
    'quality:write',
    'iot:write',
    'notifications:write',
    'inventory:write',
    'feed:write',
    'products:write',
    'distribution:write',
    'packaging:write',
    'soil:write',
    'shg:write',
    'bilona:write',
    'whatsapp:write',
    'gauseva:write',
    'sync:write',
    'settings:write',
    'users:read',
  ],
  COO: [
    ...READ_ALL_BUSINESS,
    'farmers:write',
    'cattle:write',
    'collections:write',
    'chilling:write',
    'processing:write',
    'sales:write',
    'payments:write',
    'quality:write',
    'iot:write',
    'notifications:write',
    'inventory:write',
    'feed:write',
    'products:write',
    'distribution:write',
    'packaging:write',
    'soil:write',
    'shg:write',
    'bilona:write',
    'whatsapp:write',
    'gauseva:write',
    'sync:write',
    'users:read',
  ],
  Admin: [
    ...READ_ALL_BUSINESS,
    'farmers:write',
    'cattle:write',
    'collections:write',
    'chilling:write',
    'processing:write',
    'sales:write',
    'payments:write',
    'quality:write',
    'iot:write',
    'notifications:write',
    'inventory:write',
    'feed:write',
    'products:write',
    'distribution:write',
    'packaging:write',
    'soil:write',
    'shg:write',
    'bilona:write',
    'whatsapp:write',
    'gauseva:write',
    'sync:write',
    'settings:write',
    'users:read',
    'users:write',
    // Tenant onboarding (Phase 2b): ONLY the Admin role holds these, and
    // the tenants router additionally requires the caller to belong to
    // the default tenant (the platform-admin rule) — a tenant's own
    // Admin can never create another tenant.
    'tenants:read',
    'tenants:write',
  ],
  'Operations Manager': [
    ...READ_ALL_BUSINESS,
    'farmers:write',
    'cattle:write',
    'collections:write',
    'chilling:write',
    'processing:write',
    'sales:write',
    'payments:write',
    'quality:write',
    'iot:write',
    'notifications:write',
    'inventory:write',
    'feed:write',
    'products:write',
    'distribution:write',
    'packaging:write',
    'soil:write',
    'shg:write',
    'bilona:write',
    'whatsapp:write',
    'gauseva:write',
    'sync:write',
    'settings:write',
  ],
  'Plant Manager': [
    'farmers:read',
    'cattle:read',
    'collections:read',
    'chilling:read',
    'chilling:write',
    'processing:read',
    'processing:write',
    'sales:read',
    'payments:read',
    'quality:read',
    'quality:write',
    'metrics:read',
    'iot:read',
    'iot:write',
    'ai:read',
    'notifications:read',
    'inventory:read',
    'inventory:write',
    'feed:read',
    'products:read',
    'distribution:read',
    'distribution:write',
    'packaging:read',
    'packaging:write',
    'soil:read',
    'shg:read',
    'bilona:read',
    'bilona:write',
    'whatsapp:read',
    'gauseva:read',
    'sync:read',
    'sync:write',
  ],
  'Procurement Manager': [
    'farmers:read',
    'farmers:write',
    'cattle:read',
    'cattle:write',
    'collections:read',
    'collections:write',
    'chilling:read',
    'processing:read',
    'sales:read',
    'payments:read',
    'quality:read',
    'quality:write',
    'metrics:read',
    'iot:read',
    'ai:read',
    'notifications:read',
    'notifications:write',
    'federation:read',
    'inventory:read',
    'feed:read',
    'feed:write',
    'products:read',
    'distribution:read',
    'settings:read',
    'packaging:read',
    'soil:read',
    'shg:read',
    'shg:write',
    'bilona:read',
    'whatsapp:read',
    'gauseva:read',
    'sync:read',
    'sync:write',
  ],
  'Finance Manager': [
    'farmers:read',
    'cattle:read',
    'collections:read',
    'chilling:read',
    'processing:read',
    'sales:read',
    'sales:write',
    'payments:read',
    'payments:write',
    'payments:settle',
    'quality:read',
    'metrics:read',
    'iot:read',
    'ai:read',
    'notifications:read',
    'federation:read',
    'inventory:read',
    'feed:read',
    'products:read',
    'distribution:read',
    'settings:read',
    'packaging:read',
    'soil:read',
    'soil:write',
    'shg:read',
    'bilona:read',
    'whatsapp:read',
    'whatsapp:write',
    'gauseva:read',
    'sync:read',
  ],
  'Field Staff': [
    'farmers:read',
    'cattle:read',
    'collections:read',
    'collections:write',
    'chilling:read',
    'processing:read',
    'quality:read',
    'iot:read',
    'notifications:read',
    'notifications:write',
    'inventory:read',
    'feed:read',
    'products:read',
    'distribution:read',
    'soil:read',
    'shg:read',
    'bilona:read',
    'gauseva:read',
    'gauseva:write',
    'sync:read',
    'sync:write',
  ],
  'Collection Operator': [
    'farmers:read',
    'collections:read',
    'collections:write',
    'chilling:read',
    'quality:read',
    'quality:write',
    'iot:read',
    'iot:write',
    'notifications:read',
    'notifications:write',
    'inventory:read',
    'sync:read',
    'sync:write',
  ],
  // Farmer role: ONLY farmer:self. Denied every other business route by
  // construction — no other permission string is granted here.
  Farmer: ['farmer:self'],
};

export function hasPermission(role: string, perm: string): boolean {
  const perms = PERMISSIONS[normalizeRole(role)];
  if (!perms) return false;
  return perms.includes(perm);
}

/** Path -> {read, write} roles, derived from PERMISSIONS (never hand-written). */
export interface ApiAccessEntry {
  path: string;
  read: string[];
  write: string[];
}

function rolesWith(perm: string): string[] {
  return ROLES.filter((role) => hasPermission(role, perm));
}

const PATH_PERMISSIONS: Array<{ path: string; read: string; write: string | null }> = [
  { path: '/farmers', read: 'farmers:read', write: 'farmers:write' },
  { path: '/cattle', read: 'cattle:read', write: 'cattle:write' },
  { path: '/collections', read: 'collections:read', write: 'collections:write' },
  { path: '/chilling', read: 'chilling:read', write: 'chilling:write' },
  { path: '/processing', read: 'processing:read', write: 'processing:write' },
  { path: '/sales', read: 'sales:read', write: 'sales:write' },
  { path: '/payments', read: 'payments:read', write: 'payments:write' },
  { path: '/quality', read: 'quality:read', write: 'quality:write' },
  { path: '/metrics', read: 'metrics:read', write: null },
  { path: '/iot', read: 'iot:read', write: 'iot:write' },
  // AI POST endpoints calculate reports and do not mutate business records.
  { path: '/ai', read: 'ai:read', write: null },
  { path: '/notifications', read: 'notifications:read', write: 'notifications:write' },
  { path: '/federation', read: 'federation:read', write: null },
  { path: '/inventory', read: 'inventory:read', write: 'inventory:write' },
  { path: '/feed', read: 'feed:read', write: 'feed:write' },
  { path: '/products', read: 'products:read', write: 'products:write' },
  { path: '/distribution', read: 'distribution:read', write: 'distribution:write' },
  { path: '/settings', read: 'settings:read', write: 'settings:write' },
  { path: '/packaging', read: 'packaging:read', write: 'packaging:write' },
  { path: '/soil', read: 'soil:read', write: 'soil:write' },
  { path: '/shg', read: 'shg:read', write: 'shg:write' },
  { path: '/bilona', read: 'bilona:read', write: 'bilona:write' },
  { path: '/whatsapp', read: 'whatsapp:read', write: 'whatsapp:write' },
  { path: '/gauseva', read: 'gauseva:read', write: 'gauseva:write' },
  { path: '/sync', read: 'sync:read', write: 'sync:write' },
  // Farmer portal: only the Farmer role (farmer:self); both read and write
  // are gated on that single permission. Row scoping happens in the router.
  { path: '/farmer', read: 'farmer:self', write: 'farmer:self' },
  // Tenant onboarding (Phase 2b): Admin role only, and the router enforces
  // the platform-admin rule on top (default tenant only). The router is
  // mounted before the global auth gate (GET /current is public), so this
  // entry documents the policy; the router's own guards enforce it.
  { path: '/tenants', read: 'tenants:read', write: 'tenants:write' },
];

export const API_ACCESS: ApiAccessEntry[] = PATH_PERMISSIONS.map(({ path, read, write }) => ({
  path,
  read: rolesWith(read),
  write: write ? rolesWith(write) : [],
}));

/** Route-level guard for a single permission (e.g. payments:settle). */
export function requirePermission(perm: string) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }
    if (!hasPermission(req.user.role, perm)) {
      return res.status(403).json({ success: false, message: `Permission '${perm}' is required for this operation.` });
    }
    return next();
  };
}
