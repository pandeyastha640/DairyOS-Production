import { Response } from 'express';
import { getTenantDb } from '../tenant';
import { AuthenticatedRequest } from '../middleware/auth';

/**
 * Shared helpers for the SVKK routers (soil, shg, bilona, whatsapp, gauseva).
 * Every write goes through a transaction that also records an audit entry,
 * and every handler returns a real 404 instead of fabricating a record.
 */

export function reqUser(req: AuthenticatedRequest) {
  return {
    userName: req.user?.name ?? 'System',
    userRole: req.user?.role ?? '',
  };
}

export async function writeAudit(
  tx: any,
  req: AuthenticatedRequest,
  entry: {
    module: string;
    action: string;
    recordId?: string;
    description: string;
    financialImpact?: string;
    milkImpactLitres?: number;
    severity?: string;
  }
) {
  const { userName, userRole } = reqUser(req);
  await tx.auditLogEntry.create({
    data: {
      tenantId: req.tenant!.id,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      userName,
      userRole,
      module: entry.module,
      action: entry.action,
      recordId: entry.recordId ?? null,
      description: entry.description,
      financialImpact: entry.financialImpact ?? null,
      milkImpactLitres: entry.milkImpactLitres ?? null,
      severity: entry.severity ?? 'info',
    },
  });
}

export function genCode(prefix: string): string {
  const stamp = Date.now().toString().slice(-6);
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `${prefix}-${stamp}${rand}`;
}

export function today(): string {
  return new Date().toISOString().split('T')[0];
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function asNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Map Prisma errors to honest HTTP statuses: P2002 duplicate -> 409, P2025 missing -> 404. */
export function handleRouteError(res: Response, error: any, fallbackMessage: string) {
  if (error?.code === 'P2002') {
    return res.status(409).json({
      success: false,
      message: 'A record with this unique code already exists. Use a different code.',
    });
  }
  if (error?.code === 'P2025') {
    return res.status(404).json({ success: false, message: 'Record not found.' });
  }
  // Never leak internals: the client gets the generic fallback only; the
  // real error goes to the server log.
  console.error('Route error:', error);
  return res.status(500).json({ success: false, message: fallbackMessage });
}

