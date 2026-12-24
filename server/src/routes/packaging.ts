import { Router, Request, Response } from 'express';
import { getTenantDb } from '../tenant';
import { AuthenticatedRequest } from '../middleware/auth';

export const packagingRouter = Router();

/**
 * PackagingItem is server-authoritative: closingStock is always computed
 * here (openingStock + purchased - consumed - damaged) and status is
 * derived from closing stock vs reorder level — neither is trusted from
 * the client. Writes run in a transaction with an audit entry.
 */

function derive(p: { openingStock: number; purchased: number; consumed: number; damaged: number; reorderLevel: number }) {
  const closingStock = p.openingStock + p.purchased - p.consumed - p.damaged;
  const status = closingStock <= 0 ? 'Out of Stock' : closingStock <= p.reorderLevel ? 'Low Stock' : 'Sufficient';
  return { closingStock, status };
}

function parsePackaging(body: any): { ok: false; message: string } | { ok: true; data: any } {
  const { itemCode, name, materialType, size, openingStock, purchased, consumed, damaged, unitCost, reorderLevel, daysRemaining } = body || {};
  if (typeof itemCode !== 'string' || !itemCode.trim()) return { ok: false, message: 'Item code is required.' };
  if (typeof name !== 'string' || !name.trim()) return { ok: false, message: 'Item name is required.' };
  if (typeof materialType !== 'string' || !materialType.trim()) return { ok: false, message: 'Material type is required.' };
  if (typeof size !== 'string' || !size.trim()) return { ok: false, message: 'Size is required.' };
  const opening = Number(openingStock);
  const purch = purchased === undefined ? 0 : Number(purchased);
  const cons = consumed === undefined ? 0 : Number(consumed);
  const dmg = damaged === undefined ? 0 : Number(damaged);
  const cost = Number(unitCost);
  const reorder = Number(reorderLevel);
  const days = daysRemaining === undefined ? 0 : Number(daysRemaining);
  if (![opening, purch, cons, dmg, reorder].every((n) => Number.isInteger(n) && n >= 0)) {
    return { ok: false, message: 'Opening, purchased, consumed, damaged and reorder level must be whole numbers >= 0.' };
  }
  if (!Number.isFinite(cost) || cost < 0 || !Number.isFinite(days) || days < 0) {
    return { ok: false, message: 'Unit cost and days remaining must be numbers >= 0.' };
  }
  if (opening + purch - cons - dmg < 0) {
    return { ok: false, message: 'Consumed + damaged quantity exceeds available packaging stock.' };
  }
  return {
    ok: true,
    data: {
      itemCode: itemCode.trim(), name: name.trim(), materialType: materialType.trim(), size: size.trim(),
      openingStock: opening, purchased: purch, consumed: cons, damaged: dmg,
      unitCost: cost, reorderLevel: reorder, daysRemaining: days,
    },
  };
}

async function writeAudit(tx: any, req: AuthenticatedRequest, action: string, recordId: string, description: string): Promise<void> {
  await tx.auditLogEntry.create({
    data: {
      tenantId: req.tenant!.id,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      userName: req.user?.name || 'System',
      userRole: req.user?.role || '',
      module: 'Packaging',
      action,
      recordId,
      description,
      severity: 'info',
    },
  });
}

function handleError(res: Response, error: any) {
  if (error?.code === 'P2025') {
    return res.status(404).json({ success: false, message: 'Record not found.' });
  }
  if (error?.code === 'P2002') {
    return res.status(409).json({ success: false, message: 'A packaging item with this code already exists.' });
  }
  if (error?.status && error?.message) {
    return res.status(error.status).json({ success: false, message: error.message });
  }
  return res.status(500).json({ success: false, message: 'Could not save packaging item. Please retry.' });
}

// GET /api/v1/packaging — list
packagingRouter.get('/', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { status, search } = req.query;
    const where: any = {};
    if (typeof status === 'string' && status !== 'All') where.status = status;
    if (typeof search === 'string' && search.trim()) {
      where.OR = [{ itemCode: { contains: search } }, { name: { contains: search } }];
    }
    const items = await db.packagingItem.findMany({ where, orderBy: { updatedAt: 'desc' }, take: 100 });
    res.json({ success: true, count: items.length, data: items });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('packaging error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/packaging/:id — by id or item code
packagingRouter.get('/:id', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const item = await db.packagingItem.findFirst({
      where: { OR: [{ id: req.params.id }, { itemCode: req.params.id }] },
    });
    if (!item) return res.status(404).json({ success: false, message: 'Packaging item not found.' });
    res.json({ success: true, data: item });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('packaging error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/packaging — create
packagingRouter.post('/', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const parsed = parsePackaging(req.body);
    if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
    const d = parsed.data;
    const derived = derive(d);
    const item = await db.$transaction(async (tx: any) => {
      const created = await tx.packagingItem.create({ data: { tenantId, ...d, ...derived } });
      await writeAudit(tx, req, 'PACKAGING_CREATED', d.itemCode, `Packaging item ${d.name} (${d.itemCode}) created; closing stock ${derived.closingStock}.`);
      return created;
    });
    res.status(201).json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});

// PUT /api/v1/packaging/:id — update
packagingRouter.put('/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const parsed = parsePackaging(req.body);
    if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
    const d = parsed.data;
    const derived = derive(d);
    const item = await db.$transaction(async (tx: any) => {
      const existing = await tx.packagingItem.findFirst({
        where: { OR: [{ id: req.params.id }, { itemCode: req.params.id }] },
      });
      if (!existing) throw { status: 404, message: 'Packaging item not found.' };
      const updated = await tx.packagingItem.update({ where: { id: existing.id }, data: { ...d, ...derived } });
      await writeAudit(tx, req, 'PACKAGING_UPDATED', d.itemCode, `Packaging item ${d.name} (${d.itemCode}) updated; closing stock ${derived.closingStock} (${derived.status}).`);
      return updated;
    });
    res.json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});

// POST /api/v1/packaging/:id/restock — { quantity }
// Increases purchased; closing stock and status are recomputed server-side.
packagingRouter.post('/:id/restock', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const qty = Number((req.body || {}).quantity);
    if (!Number.isInteger(qty) || qty <= 0) return res.status(400).json({ success: false, message: 'quantity must be a whole number greater than 0.' });
    const item = await db.$transaction(async (tx: any) => {
      const existing = await tx.packagingItem.findFirst({
        where: { OR: [{ id: req.params.id }, { itemCode: req.params.id }] },
      });
      if (!existing) throw { status: 404, message: 'Packaging item not found.' };
      const next = { ...existing, purchased: existing.purchased + qty };
      const derived = derive(next);
      const updated = await tx.packagingItem.update({
        where: { id: existing.id },
        data: { purchased: next.purchased, ...derived },
      });
      await writeAudit(tx, req, 'PACKAGING_RESTOCKED', existing.itemCode, `Restocked ${qty} units of ${existing.name} (${existing.itemCode}); closing ${derived.closingStock} (${derived.status}).`);
      return updated;
    });
    res.json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});
