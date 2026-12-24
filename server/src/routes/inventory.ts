import { Router, Request, Response } from 'express';
import { getTenantDb } from '../tenant';
import { AuthenticatedRequest } from '../middleware/auth';

export const inventoryRouter = Router();

/**
 * InventoryItem is server-authoritative: closingBalance and totalValue are
 * always computed here (openingBalance + inward - outward), never trusted
 * from the client. Every create / update / adjust writes an
 * InventoryMovement ledger row in the same transaction as the item and an
 * audit entry. Stock can never go negative (409 on insufficient stock).
 */

function derive(item: { openingBalance: number; inward: number; outward: number; unitValue: number }) {
  const closingBalance = item.openingBalance + item.inward - item.outward;
  return {
    closingBalance,
    totalValue: +(closingBalance * item.unitValue).toFixed(2),
    status: closingBalance <= 0 ? 'Out of Stock' : 'Sufficient',
  };
}

function bad(res: Response, message: string) {
  return res.status(400).json({ success: false, message });
}

function validInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function parseItem(body: any): { ok: false; message: string } | { ok: true; data: any } {
  const { sku, name, category, openingBalance, inward, outward, unitValue } = body || {};
  if (typeof sku !== 'string' || !sku.trim()) return { ok: false, message: 'SKU is required.' };
  if (typeof name !== 'string' || !name.trim()) return { ok: false, message: 'Item name is required.' };
  if (typeof category !== 'string' || !category.trim()) return { ok: false, message: 'Category is required.' };
  const opening = openingBalance === undefined ? 0 : Number(openingBalance);
  const inQty = inward === undefined ? 0 : Number(inward);
  const outQty = outward === undefined ? 0 : Number(outward);
  const unit = Number(unitValue);
  if (![opening, inQty, outQty].every((n) => Number.isInteger(n) && n >= 0)) {
    return { ok: false, message: 'openingBalance, inward and outward must be whole numbers >= 0.' };
  }
  if (!Number.isFinite(unit) || unit < 0) {
    return { ok: false, message: 'unitValue must be a number >= 0.' };
  }
  if (opening + inQty - outQty < 0) {
    return { ok: false, message: 'Outward quantity exceeds available stock.' };
  }
  return {
    ok: true,
    data: { sku: sku.trim(), name: name.trim(), category: category.trim(), openingBalance: opening, inward: inQty, outward: outQty, unitValue: unit },
  };
}

async function writeAudit(tx: any, req: AuthenticatedRequest, action: string, recordId: string, description: string): Promise<void> {
  await tx.auditLogEntry.create({
    data: {
      tenantId: req.tenant!.id,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      userName: req.user?.name || 'System',
      userRole: req.user?.role || '',
      module: 'Inventory',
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
    return res.status(409).json({ success: false, message: 'An inventory item with this SKU already exists.' });
  }
  if (error?.status && error?.message) {
    return res.status(error.status).json({ success: false, message: error.message });
  }
  return res.status(500).json({ success: false, message: 'Could not save inventory item. Please retry.' });
}

// GET /api/v1/inventory — list
inventoryRouter.get('/', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { category, search } = req.query;
    const where: any = {};
    if (typeof category === 'string' && category !== 'All') where.category = category;
    if (typeof search === 'string' && search.trim()) {
      where.OR = [{ sku: { contains: search } }, { name: { contains: search } }];
    }
    const items = await db.inventoryItem.findMany({ where, orderBy: { updatedAt: 'desc' }, take: 100 });
    res.json({ success: true, count: items.length, data: items });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('inventory error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/inventory/:sku/movements — ledger for one SKU
inventoryRouter.get('/:sku/movements', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const movements = await db.inventoryMovement.findMany({
      where: { sku: req.params.sku },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    res.json({ success: true, count: movements.length, data: movements });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('inventory error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/inventory/:id — by id or SKU
inventoryRouter.get('/:id', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const item = await db.inventoryItem.findFirst({
      where: { OR: [{ id: req.params.id }, { sku: req.params.id }] },
    });
    if (!item) return res.status(404).json({ success: false, message: 'Inventory item not found.' });
    res.json({ success: true, data: item });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('inventory error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/inventory — create (server computes closing/total/status)
inventoryRouter.post('/', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const parsed = parseItem(req.body);
    if (!parsed.ok) return bad(res, parsed.message);
    const d = parsed.data;
    const derived = derive(d);
    const item = await db.$transaction(async (tx: any) => {
      const created = await tx.inventoryItem.create({
        data: { tenantId, ...d, closingBalance: derived.closingBalance, totalValue: derived.totalValue, status: derived.status },
      });
      if (d.openingBalance > 0) {
        await tx.inventoryMovement.create({
          data: { tenantId, sku: d.sku, type: 'In', quantity: d.openingBalance, reason: 'Opening balance', refId: created.id, userName: req.user?.name || '' },
        });
      }
      await writeAudit(tx, req, 'INVENTORY_CREATED', d.sku, `Inventory item ${d.name} (${d.sku}) created with opening balance ${d.openingBalance}.`);
      return created;
    });
    res.status(201).json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});

// PUT /api/v1/inventory/:id — update; closing delta is written as an Adjustment movement
inventoryRouter.put('/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const parsed = parseItem(req.body);
    if (!parsed.ok) return bad(res, parsed.message);
    const d = parsed.data;
    const derived = derive(d);
    const item = await db.$transaction(async (tx: any) => {
      const existing = await tx.inventoryItem.findFirst({
        where: { OR: [{ id: req.params.id }, { sku: req.params.id }] },
      });
      if (!existing) throw { status: 404, message: 'Inventory item not found.' };
      const delta = derived.closingBalance - existing.closingBalance;
      const updated = await tx.inventoryItem.update({
        where: { id: existing.id },
        data: { ...d, closingBalance: derived.closingBalance, totalValue: derived.totalValue, status: derived.status },
      });
      if (delta !== 0) {
        await tx.inventoryMovement.create({
          data: { tenantId, sku: d.sku, type: 'Adjustment', quantity: delta, reason: `Stock adjusted by ${delta} via item update`, refId: existing.id, userName: req.user?.name || '' },
        });
      }
      await writeAudit(tx, req, 'INVENTORY_UPDATED', d.sku, `Inventory item ${d.name} (${d.sku}) updated; closing balance ${derived.closingBalance}.`);
      return updated;
    });
    res.json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});

// POST /api/v1/inventory/:id/adjust — { quantity, type: In|Out|Adjustment, reason }
// In: inward += qty. Out: outward += qty (409 if stock insufficient).
// Adjustment: signed qty applied to closing (409 if it would go negative).
inventoryRouter.post('/:id/adjust', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const { quantity, type, reason } = req.body || {};
    const qty = Number(quantity);
    if (!Number.isInteger(qty)) {
      return bad(res, 'quantity must be a whole number (negative allowed only for Adjustment).');
    }
    if (!['In', 'Out', 'Adjustment'].includes(type)) {
      return bad(res, 'type must be In, Out or Adjustment.');
    }
    if (type !== 'Adjustment' && qty <= 0) {
      return bad(res, 'quantity must be positive for In/Out adjustments.');
    }
    if (typeof reason !== 'string' || !reason.trim()) {
      (req.body as any).reason = 'Manual adjustment';
    }
    const adjReason = (typeof reason === 'string' && reason.trim()) ? reason.trim() : 'Manual adjustment';
    const item = await db.$transaction(async (tx: any) => {
      const existing = await tx.inventoryItem.findFirst({
        where: { OR: [{ id: req.params.id }, { sku: req.params.id }] },
      });
      if (!existing) throw { status: 404, message: 'Inventory item not found.' };
      let inward = existing.inward;
      let outward = existing.outward;
      if (type === 'In') inward += qty;
      else if (type === 'Out') {
        if (existing.closingBalance < qty) {
          throw { status: 409, message: `Insufficient stock for ${existing.sku}. Available: ${existing.closingBalance}, requested: ${qty}.` };
        }
        outward += qty;
      } else {
        // Adjustment: keep opening+inward-outward identity by moving the delta through inward/outward.
        if (qty >= 0) inward += qty;
        else {
          if (existing.closingBalance + qty < 0) {
            throw { status: 409, message: `Adjustment would take stock negative for ${existing.sku}. Available: ${existing.closingBalance}.` };
          }
          outward += Math.abs(qty);
        }
      }
      const derived = derive({ openingBalance: existing.openingBalance, inward, outward, unitValue: existing.unitValue });
      const updated = await tx.inventoryItem.update({
        where: { id: existing.id },
        data: { inward, outward, closingBalance: derived.closingBalance, totalValue: derived.totalValue, status: derived.status },
      });
      await tx.inventoryMovement.create({
        data: { tenantId, sku: existing.sku, type, quantity: qty, reason: adjReason, refId: existing.id, userName: req.user?.name || '' },
      });
      await writeAudit(tx, req, 'INVENTORY_ADJUSTED', existing.sku, `Stock ${type} ${qty} for ${existing.name} (${existing.sku}): ${adjReason}. Closing ${derived.closingBalance}.`);
      return updated;
    });
    res.json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});
