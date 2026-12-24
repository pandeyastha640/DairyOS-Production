import { Router, Request, Response } from 'express';
import { getTenantDb } from '../tenant';
import { AuthenticatedRequest } from '../middleware/auth';

export const feedRouter = Router();

/**
 * FeedItem is server-authoritative: closingStockKg is always computed here
 * (openingStockKg + purchasedKg - consumedKg), never trusted from the
 * client. Writes run in a transaction with an audit entry.
 */

function derive(f: { openingStockKg: number; purchasedKg: number; consumedKg: number }) {
  return { closingStockKg: +(f.openingStockKg + f.purchasedKg - f.consumedKg).toFixed(2) };
}

function parseFeed(body: any): { ok: false; message: string } | { ok: true; data: any } {
  const { feedCode, name, type, openingStockKg, purchasedKg, consumedKg, unitCostPerKg, daysRemaining, reorderLevelKg, supplier } = body || {};
  if (typeof feedCode !== 'string' || !feedCode.trim()) return { ok: false, message: 'Feed code is required.' };
  if (typeof name !== 'string' || !name.trim()) return { ok: false, message: 'Feed name is required.' };
  if (typeof type !== 'string' || !type.trim()) return { ok: false, message: 'Feed type is required.' };
  const opening = Number(openingStockKg);
  const purchased = purchasedKg === undefined ? 0 : Number(purchasedKg);
  const consumed = consumedKg === undefined ? 0 : Number(consumedKg);
  const unitCost = Number(unitCostPerKg);
  const days = daysRemaining === undefined ? 0 : Number(daysRemaining);
  const reorder = reorderLevelKg === undefined ? 0 : Number(reorderLevelKg);
  if (![opening, purchased, consumed, unitCost, days, reorder].every((n) => Number.isFinite(n) && n >= 0)) {
    return { ok: false, message: 'Stock, cost, days remaining and reorder level must be numbers >= 0.' };
  }
  if (opening + purchased - consumed < 0) {
    return { ok: false, message: 'Consumed quantity exceeds available feed stock.' };
  }
  return {
    ok: true,
    data: {
      feedCode: feedCode.trim(), name: name.trim(), type: type.trim(),
      openingStockKg: opening, purchasedKg: purchased, consumedKg: consumed,
      unitCostPerKg: unitCost, daysRemaining: days, reorderLevelKg: reorder,
      supplier: typeof supplier === 'string' ? supplier.trim() : '',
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
      module: 'Feed',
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
    return res.status(409).json({ success: false, message: 'A feed item with this code already exists.' });
  }
  if (error?.status && error?.message) {
    return res.status(error.status).json({ success: false, message: error.message });
  }
  return res.status(500).json({ success: false, message: 'Could not save feed item. Please retry.' });
}

// GET /api/v1/feed — list
feedRouter.get('/', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { type, search } = req.query;
    const where: any = {};
    if (typeof type === 'string' && type !== 'All') where.type = type;
    if (typeof search === 'string' && search.trim()) {
      where.OR = [{ feedCode: { contains: search } }, { name: { contains: search } }];
    }
    const items = await db.feedItem.findMany({ where, orderBy: { updatedAt: 'desc' }, take: 100 });
    res.json({ success: true, count: items.length, data: items });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('feed error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/feed/:id — by id or feed code
feedRouter.get('/:id', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const item = await db.feedItem.findFirst({
      where: { OR: [{ id: req.params.id }, { feedCode: req.params.id }] },
    });
    if (!item) return res.status(404).json({ success: false, message: 'Feed item not found.' });
    res.json({ success: true, data: item });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('feed error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/feed — create
feedRouter.post('/', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const parsed = parseFeed(req.body);
    if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
    const d = parsed.data;
    const item = await db.$transaction(async (tx: any) => {
      const created = await tx.feedItem.create({ data: { tenantId, ...d, ...derive(d) } });
      await writeAudit(tx, req, 'FEED_CREATED', d.feedCode, `Feed item ${d.name} (${d.feedCode}) created; closing stock ${derive(d).closingStockKg} kg.`);
      return created;
    });
    res.status(201).json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});

// PUT /api/v1/feed/:id — update
feedRouter.put('/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const parsed = parseFeed(req.body);
    if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
    const d = parsed.data;
    const item = await db.$transaction(async (tx: any) => {
      const existing = await tx.feedItem.findFirst({
        where: { OR: [{ id: req.params.id }, { feedCode: req.params.id }] },
      });
      if (!existing) throw { status: 404, message: 'Feed item not found.' };
      const updated = await tx.feedItem.update({ where: { id: existing.id }, data: { ...d, ...derive(d) } });
      await writeAudit(tx, req, 'FEED_UPDATED', d.feedCode, `Feed item ${d.name} (${d.feedCode}) updated; closing stock ${derive(d).closingStockKg} kg.`);
      return updated;
    });
    res.json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});

// POST /api/v1/feed/:id/purchase — { quantityKg, costPerKg }
// Increases purchasedKg; closing stock is recomputed server-side.
feedRouter.post('/:id/purchase', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const qty = Number((req.body || {}).quantityKg);
    const cost = Number((req.body || {}).costPerKg);
    if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ success: false, message: 'quantityKg must be a number greater than 0.' });
    if (!Number.isFinite(cost) || cost < 0) return res.status(400).json({ success: false, message: 'costPerKg must be a number >= 0.' });
    const item = await db.$transaction(async (tx: any) => {
      const existing = await tx.feedItem.findFirst({
        where: { OR: [{ id: req.params.id }, { feedCode: req.params.id }] },
      });
      if (!existing) throw { status: 404, message: 'Feed item not found.' };
      const next = { ...existing, purchasedKg: existing.purchasedKg + qty };
      const updated = await tx.feedItem.update({
        where: { id: existing.id },
        data: { purchasedKg: next.purchasedKg, ...derive(next) },
      });
      await writeAudit(tx, req, 'FEED_PURCHASED', existing.feedCode, `Purchased ${qty} kg of ${existing.name} (${existing.feedCode}) @ ₹${cost}/kg; closing ${derive(next).closingStockKg} kg.`);
      return updated;
    });
    res.json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});

// POST /api/v1/feed/:id/consume — { quantityKg }
// Increases consumedKg; 409 if it would take closing stock negative.
feedRouter.post('/:id/consume', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const qty = Number((req.body || {}).quantityKg);
    if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ success: false, message: 'quantityKg must be a number greater than 0.' });
    const item = await db.$transaction(async (tx: any) => {
      const existing = await tx.feedItem.findFirst({
        where: { OR: [{ id: req.params.id }, { feedCode: req.params.id }] },
      });
      if (!existing) throw { status: 404, message: 'Feed item not found.' };
      const next = { ...existing, consumedKg: existing.consumedKg + qty };
      if (derive(next).closingStockKg < 0) {
        throw { status: 409, message: `Insufficient feed stock for ${existing.feedCode}. Available: ${derive(existing).closingStockKg} kg, requested: ${qty} kg.` };
      }
      const updated = await tx.feedItem.update({
        where: { id: existing.id },
        data: { consumedKg: next.consumedKg, ...derive(next) },
      });
      await writeAudit(tx, req, 'FEED_CONSUMED', existing.feedCode, `Consumed ${qty} kg of ${existing.name} (${existing.feedCode}); closing ${derive(next).closingStockKg} kg.`);
      return updated;
    });
    res.json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});
