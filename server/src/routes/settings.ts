import { Router, Request, Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { getTenantDb, requireTenant } from '../tenant';
import {
  PRICING_VERSION,
  DEFAULT_PRICING_PARAMS,
  PRICING_SETTING_KEYS,
  loadPricingParams,
  clearPricingParamsCache,
} from '../pricing';
import type { PricingParams } from '../pricing';

export const settingsRouter = Router();

const SETTINGS_WRITE_ROLES = ['Admin', 'Administrator', 'Operations Manager'];

// Loose GSTIN check: 15 chars, 2 digits + 10-char PAN block + 1 char + 'Z' + 1 char.
// Deliberately loose (format only) — a GSTIN's validity is verified against
// the GST portal, never by this regex. Exported for the tenant-onboarding
// route, which validates an optional GSTIN the same way.
export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

function isFiniteNumberString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value));
}

function validateSetting(key: string, value: unknown): string | null {
  if (typeof key !== 'string' || !key.trim() || typeof value !== 'string') {
    return 'Setting key and value are required and must be text.';
  }
  if (key.startsWith('pricing.')) {
    const name = key.slice('pricing.'.length);
    if (!(PRICING_SETTING_KEYS as string[]).includes(name)) {
      return `Unknown pricing setting: ${key}.`;
    }
    if (!isFiniteNumberString(value)) {
      return `pricing setting ${key} must be a finite number.`;
    }
  }
  if (key.startsWith('gst.rate.')) {
    if (!isFiniteNumberString(value) || Number(value) < 0 || Number(value) > 1) {
      return `GST rate ${key} must be a finite number between 0 and 1.`;
    }
  }
  if (key === 'seller.gstin' && value.trim() !== '') {
    if (!GSTIN_RE.test(value.trim().toUpperCase())) {
      return 'seller.gstin must be a 15-character GSTIN (e.g. 09AAAAA0000A1Z5).';
    }
  }
  if (key.startsWith('chilling.')) {
    if (!isFiniteNumberString(value) || Number(value) < 0) {
      return `chilling setting ${key} must be a finite non-negative number.`;
    }
  }
  return null;
}

async function writeAudit(tx: any, req: AuthenticatedRequest, tenantId: string, key: string, value: string): Promise<void> {
  await tx.auditLogEntry.create({
    data: {
      tenantId,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      userName: req.user?.name || 'System',
      userRole: req.user?.role || '',
      module: 'Settings',
      action: 'SETTING_UPSERTED',
      recordId: key,
      description: `Setting ${key} updated.`,
      financialImpact: key.startsWith('pricing.') || key.startsWith('gst.rate.') ? 'Pricing/tax setting changed' : undefined,
      severity: 'info',
    },
  });
}

// GET /api/v1/settings — all settings FOR THE CALLER'S TENANT ONLY.
// `data` is the key->value map (the shape the committed client expects);
// `items` carries the full rows.
settingsRouter.get('/', async (req: Request, res: Response) => {
  try {
    const db = getTenantDb(req);
    const rows = await db.systemSetting.findMany({ orderBy: { key: 'asc' } });
    const data: Record<string, string> = {};
    for (const row of rows) data[row.key] = row.value;
    res.json({ success: true, count: rows.length, data, items: rows });
  } catch (error: any) {
    console.error('settings error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/settings/pricing — effective pricing params + version,
// for the caller's tenant only.
settingsRouter.get('/pricing', async (req: Request, res: Response) => {
  try {
    const tenant = requireTenant(req);
    const db = getTenantDb(req);
    const params = await loadPricingParams(tenant.id);
    const overrides = (Object.keys(params) as Array<keyof PricingParams>).filter(
      (k) => params[k] !== DEFAULT_PRICING_PARAMS[k],
    );
    const versionRow = await db.pricingVersion.findFirst({ where: { version: PRICING_VERSION } }).catch(() => null);
    res.json({
      success: true,
      data: {
        version: PRICING_VERSION,
        params,
        defaults: DEFAULT_PRICING_PARAMS,
        overrides,
        pricingVersionRowPresent: Boolean(versionRow),
        source: overrides.length > 0 ? 'settings-override' : 'defaults',
      },
    });
  } catch (error: any) {
    console.error('settings error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// PUT /api/v1/settings — upsert settings, IN THE CALLER'S TENANT ONLY.
// Accepts one setting { key, value }, an array { settings: [{ key, value }] },
// or a map { settings: { key: value } } (the shape the committed client
// sends). Admin / Operations Manager only; writes an audit entry per key.
// A setting key in another tenant is untouched — the scoped client can
// only ever upsert rows belonging to this tenant.
settingsRouter.put('/', async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!req.user || !SETTINGS_WRITE_ROLES.includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Only Admin or Operations Manager can change settings.' });
    }
    const tenant = requireTenant(req);
    const db = getTenantDb(req);
    const body = req.body || {};
    let entries: Array<{ key: unknown; value: unknown }>;
    if (Array.isArray(body.settings)) {
      entries = body.settings as Array<{ key: unknown; value: unknown }>;
    } else if (body.settings && typeof body.settings === 'object') {
      entries = Object.entries(body.settings).map(([key, value]) => ({ key, value }));
    } else {
      entries = [{ key: body.key, value: body.value }];
    }
    // Coerce JSON numbers/booleans to text: pricing/GST/chilling values are
    // numbers in the API contract, but SystemSetting stores text.
    entries = entries.map((e) => ({
      key: e.key,
      value:
        typeof e.value === 'number' || typeof e.value === 'boolean'
          ? String(e.value)
          : e.value,
    }));
    if (entries.length === 0 || entries.length > 100) {
      return res.status(400).json({ success: false, message: 'Provide one setting or a settings array of 1–100 entries.' });
    }
    for (const entry of entries) {
      const err = validateSetting(entry.key as string, entry.value);
      if (err) return res.status(400).json({ success: false, message: err });
    }

    const saved = await db.$transaction(async (tx: any) => {
      const out = [];
      for (const entry of entries) {
        const key = (entry.key as string).trim();
        const value = (entry.value as string).trim();
        const row = await tx.systemSetting.upsert({
          where: { key },
          update: { value },
          create: { tenantId: tenant.id, key, value },
        });
        await writeAudit(tx, req, tenant.id, key, value);
        out.push(row);
      }
      return out;
    });

    // Drop the cached params for THIS tenant only, so the next collection
    // prices with the new values immediately (the 60s cache in
    // loadPricingParams is only a read-through optimisation, not a
    // correctness window). Other tenants' cached params are untouched.
    clearPricingParamsCache(tenant.id);
    const settingsMap: Record<string, string> = {};
    for (const row of saved) settingsMap[row.key] = row.value;
    res.json({ success: true, count: saved.length, data: saved, settings: settingsMap });
  } catch (error: any) {
    console.error('settings error:', error);
    // The scoped client throws P2025 when an update targets a row that is
    // not in this tenant — surface it as 404, never 403 (no existence leak).
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Setting not found.' });
    }
    res.status(500).json({ success: false, message: 'Could not save setting. Please retry.' });
  }
});
