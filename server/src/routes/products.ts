import { Router, Request, Response } from 'express';
import { getTenantDb } from '../tenant';
import { AuthenticatedRequest } from '../middleware/auth';

export const productsRouter = Router();

/** ProductMaster CRUD. Prices/stock are validated server-side; writes run in a transaction with an audit entry. */

function parseProduct(body: any): { ok: false; message: string } | { ok: true; data: any } {
  const { sku, name, category, packSize, mrp, sellingPrice, productionCost, currentStockUnits, expiryDays } = body || {};
  if (typeof sku !== 'string' || !sku.trim()) return { ok: false, message: 'SKU is required.' };
  if (typeof name !== 'string' || !name.trim()) return { ok: false, message: 'Product name is required.' };
  if (typeof category !== 'string' || !category.trim()) return { ok: false, message: 'Category is required.' };
  if (typeof packSize !== 'string' || !packSize.trim()) return { ok: false, message: 'Pack size is required.' };
  const mrpNum = Number(mrp);
  const sellNum = Number(sellingPrice);
  const costNum = Number(productionCost);
  const stock = currentStockUnits === undefined ? 0 : Number(currentStockUnits);
  const expiry = expiryDays === undefined ? 3 : Number(expiryDays);
  if (![mrpNum, sellNum, costNum].every((n) => Number.isFinite(n) && n >= 0)) {
    return { ok: false, message: 'MRP, selling price and production cost must be numbers >= 0.' };
  }
  if (!Number.isInteger(stock) || stock < 0) {
    return { ok: false, message: 'currentStockUnits must be a whole number >= 0.' };
  }
  if (!Number.isInteger(expiry) || expiry <= 0) {
    return { ok: false, message: 'expiryDays must be a whole number greater than 0.' };
  }
  return {
    ok: true,
    data: {
      sku: sku.trim(), name: name.trim(), category: category.trim(), packSize: packSize.trim(),
      mrp: mrpNum, sellingPrice: sellNum, productionCost: costNum,
      currentStockUnits: stock, expiryDays: expiry,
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
      module: 'Products',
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
    return res.status(409).json({ success: false, message: 'A product with this SKU already exists.' });
  }
  if (error?.status && error?.message) {
    return res.status(error.status).json({ success: false, message: error.message });
  }
  return res.status(500).json({ success: false, message: 'Could not save product. Please retry.' });
}

// GET /api/v1/products — list
productsRouter.get('/', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { category, search } = req.query;
    const where: any = {};
    if (typeof category === 'string' && category !== 'All') where.category = category;
    if (typeof search === 'string' && search.trim()) {
      where.OR = [{ sku: { contains: search } }, { name: { contains: search } }];
    }
    const items = await db.productMaster.findMany({ where, orderBy: { updatedAt: 'desc' }, take: 100 });
    res.json({ success: true, count: items.length, data: items });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('products error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/products/:id — by id or SKU
productsRouter.get('/:id', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const item = await db.productMaster.findFirst({
      where: { OR: [{ id: req.params.id }, { sku: req.params.id }] },
    });
    if (!item) return res.status(404).json({ success: false, message: 'Product not found.' });
    res.json({ success: true, data: item });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('products error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/products — create
productsRouter.post('/', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const parsed = parseProduct(req.body);
    if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
    const d = parsed.data;
    const item = await db.$transaction(async (tx: any) => {
      const created = await tx.productMaster.create({ data: d });
      await writeAudit(tx, req, 'PRODUCT_CREATED', d.sku, `Product ${d.name} (${d.sku}) created at ₹${d.sellingPrice}.`);
      return created;
    });
    res.status(201).json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});

// PUT /api/v1/products/:id — update
productsRouter.put('/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const parsed = parseProduct(req.body);
    if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
    const d = parsed.data;
    const item = await db.$transaction(async (tx: any) => {
      const existing = await tx.productMaster.findFirst({
        where: { OR: [{ id: req.params.id }, { sku: req.params.id }] },
      });
      if (!existing) throw { status: 404, message: 'Product not found.' };
      const updated = await tx.productMaster.update({ where: { id: existing.id }, data: d });
      await writeAudit(tx, req, 'PRODUCT_UPDATED', d.sku, `Product ${d.name} (${d.sku}) updated; selling price ₹${d.sellingPrice}.`);
      return updated;
    });
    res.json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});
