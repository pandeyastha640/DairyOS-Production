import { Router, Request, Response } from 'express';
import { getTenantDb } from '../tenant';
import { AuthenticatedRequest } from '../middleware/auth';

export const distributionRouter = Router();

/** DistributionRoute CRUD. Delivered + returned units can never exceed dispatched units. Writes run in a transaction with an audit entry. */

function parseRoute(body: any): { ok: false; message: string } | { ok: true; data: any } {
  const { routeCode, routeName, shift, vehicleNumber, driverName, distributorName, totalDispatchUnits, deliveredUnits, returnUnits, logisticsCost, revenueGenerated, departureTime, status, stopsCount } = body || {};
  if (typeof routeCode !== 'string' || !routeCode.trim()) return { ok: false, message: 'Route code is required.' };
  if (typeof routeName !== 'string' || !routeName.trim()) return { ok: false, message: 'Route name is required.' };
  if (typeof vehicleNumber !== 'string' || !vehicleNumber.trim()) return { ok: false, message: 'Vehicle number is required.' };
  if (typeof driverName !== 'string' || !driverName.trim()) return { ok: false, message: 'Driver name is required.' };
  if (typeof distributorName !== 'string' || !distributorName.trim()) return { ok: false, message: 'Distributor name is required.' };
  if (typeof departureTime !== 'string' || !departureTime.trim()) return { ok: false, message: 'Departure time is required.' };
  const total = Number(totalDispatchUnits);
  const delivered = deliveredUnits === undefined ? 0 : Number(deliveredUnits);
  const returned = returnUnits === undefined ? 0 : Number(returnUnits);
  const logistics = Number(logisticsCost);
  const revenue = Number(revenueGenerated);
  const stops = stopsCount === undefined ? 5 : Number(stopsCount);
  if (![total, delivered, returned, stops].every((n) => Number.isInteger(n) && n >= 0)) {
    return { ok: false, message: 'Dispatch, delivered, return and stop counts must be whole numbers >= 0.' };
  }
  if (![logistics, revenue].every((n) => Number.isFinite(n) && n >= 0)) {
    return { ok: false, message: 'Logistics cost and revenue must be numbers >= 0.' };
  }
  if (delivered + returned > total) {
    return { ok: false, message: 'Delivered + returned units cannot exceed total dispatched units.' };
  }
  return {
    ok: true,
    data: {
      routeCode: routeCode.trim(), routeName: routeName.trim(),
      shift: typeof shift === 'string' && shift.trim() ? shift.trim() : 'Morning',
      vehicleNumber: vehicleNumber.trim(), driverName: driverName.trim(), distributorName: distributorName.trim(),
      totalDispatchUnits: total, deliveredUnits: delivered, returnUnits: returned,
      logisticsCost: logistics, revenueGenerated: revenue, departureTime: departureTime.trim(),
      status: typeof status === 'string' && status.trim() ? status.trim() : 'Preparing',
      stopsCount: stops,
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
      module: 'Distribution',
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
    return res.status(409).json({ success: false, message: 'A distribution route with this code already exists.' });
  }
  if (error?.status && error?.message) {
    return res.status(error.status).json({ success: false, message: error.message });
  }
  return res.status(500).json({ success: false, message: 'Could not save distribution route. Please retry.' });
}

// GET /api/v1/distribution — list
distributionRouter.get('/', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { status, search } = req.query;
    const where: any = {};
    if (typeof status === 'string' && status !== 'All') where.status = status;
    if (typeof search === 'string' && search.trim()) {
      where.OR = [{ routeCode: { contains: search } }, { routeName: { contains: search } }, { driverName: { contains: search } }];
    }
    const items = await db.distributionRoute.findMany({ where, orderBy: { updatedAt: 'desc' }, take: 100 });
    res.json({ success: true, count: items.length, data: items });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('distribution error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/distribution/:id — by id or route code
distributionRouter.get('/:id', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const item = await db.distributionRoute.findFirst({
      where: { OR: [{ id: req.params.id }, { routeCode: req.params.id }] },
    });
    if (!item) return res.status(404).json({ success: false, message: 'Distribution route not found.' });
    res.json({ success: true, data: item });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('distribution error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/distribution — create
distributionRouter.post('/', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const parsed = parseRoute(req.body);
    if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
    const d = parsed.data;
    const item = await db.$transaction(async (tx: any) => {
      const created = await tx.distributionRoute.create({ data: d });
      await writeAudit(tx, req, 'ROUTE_CREATED', d.routeCode, `Distribution route ${d.routeName} (${d.routeCode}) created; ${d.totalDispatchUnits} units dispatched.`);
      return created;
    });
    res.status(201).json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});

// PUT /api/v1/distribution/:id — update
distributionRouter.put('/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const parsed = parseRoute(req.body);
    if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
    const d = parsed.data;
    const item = await db.$transaction(async (tx: any) => {
      const existing = await tx.distributionRoute.findFirst({
        where: { OR: [{ id: req.params.id }, { routeCode: req.params.id }] },
      });
      if (!existing) throw { status: 404, message: 'Distribution route not found.' };
      const updated = await tx.distributionRoute.update({ where: { id: existing.id }, data: d });
      await writeAudit(tx, req, 'ROUTE_UPDATED', d.routeCode, `Distribution route ${d.routeName} (${d.routeCode}) updated; delivered ${d.deliveredUnits}/${d.totalDispatchUnits}.`);
      return updated;
    });
    res.json({ success: true, data: item });
  } catch (error: any) {
    return handleError(res, error);
  }
});
