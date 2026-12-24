import { Router, Response } from 'express';
import { getTenantDb } from '../tenant';
import { AuthenticatedRequest } from '../middleware/auth';
import { writeAudit, genCode, today, asNumber, handleRouteError } from './svkkHelpers';

export const soilRouter = Router();

const SOIL_KINDS = ['Vermicompost', 'Biochar', 'VChar'] as const;

// GET /api/v1/soil — list soil inputs
soilRouter.get('/', async (_req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(_req);
  try {
    const inputs = await db.soilInput.findMany({ orderBy: { createdAt: 'desc' } });
    return res.json({ success: true, count: inputs.length, data: inputs });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not list soil inputs.');
  }
});

// GET /api/v1/soil/sales — list soil input sales
soilRouter.get('/sales', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { soilInputId } = req.query;
    const where: any = {};
    if (typeof soilInputId === 'string' && soilInputId) where.soilInputId = soilInputId;
    const sales = await db.soilInputSale.findMany({ where, orderBy: { createdAt: 'desc' } });
    return res.json({ success: true, count: sales.length, data: sales });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not list soil input sales.');
  }
});

// GET /api/v1/soil/:id — one soil input, 404 if missing (no fabrication)
soilRouter.get('/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const input = await db.soilInput.findFirst({
      where: { OR: [{ id: req.params.id }, { code: req.params.id }] },
    });
    if (!input) return res.status(404).json({ success: false, message: 'Soil input not found.' });
    return res.json({ success: true, data: input });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not load soil input.');
  }
});

// POST /api/v1/soil — create a soil input
soilRouter.post('/', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const { code, kind, name, stockKg, unitCostPerKg, source = '', batchNo = '' } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ success: false, message: 'name is required.' });
    }
    if (!SOIL_KINDS.includes(kind)) {
      return res.status(400).json({
        success: false,
        message: `kind must be one of: ${SOIL_KINDS.join(', ')}.`,
      });
    }
    const stock = asNumber(stockKg) ?? 0;
    const unitCost = asNumber(unitCostPerKg) ?? 0;
    if (stock < 0 || unitCost < 0) {
      return res.status(400).json({ success: false, message: 'stockKg and unitCostPerKg must be 0 or more.' });
    }
    const assignedCode = code && typeof code === 'string' && code.trim() ? code.trim() : genCode('SOIL');
    const created = await db.$transaction(async (tx) => {
      const row = await tx.soilInput.create({
        data: { tenantId, code: assignedCode, kind, name: name.trim(), stockKg: stock, unitCostPerKg: unitCost, source, batchNo },
      });
      await writeAudit(tx, req, {
        module: 'Soil Inputs',
        action: 'SOIL_INPUT_CREATED',
        recordId: assignedCode,
        description: `Registered ${kind} "${name.trim()}" (${assignedCode}) with ${stock} kg in stock.`,
      });
      return row;
    });
    return res.status(201).json({ success: true, data: created });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not create soil input.');
  }
});

// PUT /api/v1/soil/:id — update a soil input (stock is only changed by sales, never trusted from the client here)
soilRouter.put('/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { name, kind, unitCostPerKg, source, batchNo } = req.body;
    const existing = await db.soilInput.findFirst({
      where: { OR: [{ id: req.params.id }, { code: req.params.id }] },
    });
    if (!existing) return res.status(404).json({ success: false, message: 'Soil input not found.' });
    if (kind !== undefined && !SOIL_KINDS.includes(kind)) {
      return res.status(400).json({ success: false, message: `kind must be one of: ${SOIL_KINDS.join(', ')}.` });
    }
    const unitCost = unitCostPerKg === undefined ? undefined : asNumber(unitCostPerKg);
    if (unitCost !== undefined && unitCost !== null && unitCost < 0) {
      return res.status(400).json({ success: false, message: 'unitCostPerKg must be 0 or more.' });
    }
    const updated = await db.$transaction(async (tx) => {
      const row = await tx.soilInput.update({
        where: { id: existing.id },
        data: {
          ...(name !== undefined ? { name: String(name).trim() } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(unitCost !== undefined && unitCost !== null ? { unitCostPerKg: unitCost } : {}),
          ...(source !== undefined ? { source } : {}),
          ...(batchNo !== undefined ? { batchNo } : {}),
        },
      });
      await writeAudit(tx, req, {
        module: 'Soil Inputs',
        action: 'SOIL_INPUT_UPDATED',
        recordId: existing.code,
        description: `Updated soil input ${existing.code} (${row.name}).`,
      });
      return row;
    });
    return res.json({ success: true, data: updated });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not update soil input.');
  }
});

// DELETE /api/v1/soil/:id — blocked with 409 while sales reference it
soilRouter.delete('/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const existing = await db.soilInput.findFirst({
      where: { OR: [{ id: req.params.id }, { code: req.params.id }] },
    });
    if (!existing) return res.status(404).json({ success: false, message: 'Soil input not found.' });
    const saleCount = await db.soilInputSale.count({ where: { soilInputId: existing.id } });
    if (saleCount > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete ${existing.code}: ${saleCount} recorded sale(s) reference it.`,
      });
    }
    await db.$transaction(async (tx) => {
      await tx.soilInput.delete({ where: { id: existing.id } });
      await writeAudit(tx, req, {
        module: 'Soil Inputs',
        action: 'SOIL_INPUT_DELETED',
        recordId: existing.code,
        description: `Deleted soil input ${existing.code} (${existing.name}).`,
      });
    });
    return res.json({ success: true, message: 'Soil input deleted.' });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not delete soil input.');
  }
});

// POST /api/v1/soil/sales — record a sale; stock decrements transactionally, 409 on insufficient stock
soilRouter.post('/sales', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const { soilInputId, quantityKg, ratePerKg, buyer, channel = 'Direct', saleDate } = req.body;
    if (!soilInputId || typeof soilInputId !== 'string') {
      return res.status(400).json({ success: false, message: 'soilInputId is required.' });
    }
    if (!buyer || typeof buyer !== 'string' || !buyer.trim()) {
      return res.status(400).json({ success: false, message: 'buyer is required.' });
    }
    const qty = asNumber(quantityKg);
    const rate = asNumber(ratePerKg);
    if (qty === null || qty <= 0) {
      return res.status(400).json({ success: false, message: 'quantityKg must be a positive number.' });
    }
    if (rate === null || rate < 0) {
      return res.status(400).json({ success: false, message: 'ratePerKg must be 0 or more.' });
    }
    const result = await db.$transaction(async (tx) => {
      const input = await tx.soilInput.findFirst({
        where: { OR: [{ id: soilInputId }, { code: soilInputId }] },
      });
      if (!input) {
        const err: any = new Error('Soil input not found.');
        err.status = 404;
        throw err;
      }
      if (input.stockKg < qty) {
        const err: any = new Error(
          `Insufficient stock: ${input.code} has ${input.stockKg} kg available, but ${qty} kg was requested.`
        );
        err.status = 409;
        throw err;
      }
      const totalAmount = +(qty * rate).toFixed(2);
      const sale = await tx.soilInputSale.create({
        data: {
          tenantId,
          soilInputId: input.id,
          quantityKg: qty,
          ratePerKg: rate,
          totalAmount,
          buyer: buyer.trim(),
          channel,
          saleDate: saleDate || today(),
        },
      });
      await tx.soilInput.update({
        where: { id: input.id },
        data: { stockKg: +(input.stockKg - qty).toFixed(3) },
      });
      await writeAudit(tx, req, {
        module: 'Soil Inputs',
        action: 'SOIL_INPUT_SOLD',
        recordId: input.code,
        description: `Sold ${qty} kg of ${input.name} (${input.code}) to ${buyer.trim()} for ₹${totalAmount.toLocaleString('en-IN')}. Stock is now ${+(input.stockKg - qty).toFixed(3)} kg.`,
        financialImpact: `+₹${totalAmount.toLocaleString('en-IN')} revenue`,
      });
      return sale;
    });
    return res.status(201).json({ success: true, data: result });
  } catch (error: any) {
    if (error?.status === 404 || error?.status === 409) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    return handleRouteError(res, error, 'Could not record soil input sale.');
  }
});
