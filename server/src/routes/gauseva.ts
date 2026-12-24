import { Router, Response } from 'express';
import { getTenantDb } from '../tenant';
import { AuthenticatedRequest } from '../middleware/auth';
import { writeAudit, today, handleRouteError } from './svkkHelpers';

export const gausevaRouter = Router();

const GAUSEVA_EVENT_TYPES = ['Checkup', 'Vaccination', 'Feed', 'Shelter', 'Retirement'] as const;

// GET /api/v1/gauseva — list Gau Seva records, optionally filtered by cattleTag / eventType
gausevaRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { cattleTag, eventType } = req.query;
    const where: any = {};
    if (typeof cattleTag === 'string' && cattleTag) where.cattleTag = cattleTag;
    if (typeof eventType === 'string' && eventType) where.eventType = eventType;
    const records = await db.gausevaRecord.findMany({ where, orderBy: { createdAt: 'desc' } });
    return res.json({ success: true, count: records.length, data: records });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not list Gau Seva records.');
  }
});

// POST /api/v1/gauseva — record a Gau Seva event. A Retirement event also marks
// the animal retired in the herd record when a matching cattle tag exists.
gausevaRouter.post('/', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const { cattleTag, eventType, eventDate, notes = '', veterinarian = '' } = req.body;
    if (!cattleTag || typeof cattleTag !== 'string' || !cattleTag.trim()) {
      return res.status(400).json({ success: false, message: 'cattleTag is required.' });
    }
    if (!GAUSEVA_EVENT_TYPES.includes(eventType)) {
      return res.status(400).json({
        success: false,
        message: `eventType must be one of: ${GAUSEVA_EVENT_TYPES.join(', ')}.`,
      });
    }
    const created = await db.$transaction(async (tx) => {
      const row = await tx.gausevaRecord.create({
        data: {
          tenantId,
          cattleTag: cattleTag.trim(),
          eventType,
          eventDate: eventDate || today(),
          notes,
          veterinarian,
        },
      });
      if (eventType === 'Retirement') {
        await tx.cattle.updateMany({
          where: { tagNumber: cattleTag.trim() },
          data: { gausevaStatus: 'Retired', status: 'Retired' },
        });
      }
      await writeAudit(tx, req, {
        module: 'Gau Seva',
        action: 'GAUSEVA_EVENT_RECORDED',
        recordId: cattleTag.trim(),
        description: `Gau Seva ${eventType} recorded for ${cattleTag.trim()}${veterinarian ? ` by ${veterinarian}` : ''}.`,
      });
      return row;
    });
    return res.status(201).json({ success: true, data: created });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not record Gau Seva event.');
  }
});

// GET /api/v1/gauseva/:id — 404 if missing
gausevaRouter.get('/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const record = await db.gausevaRecord.findUnique({ where: { id: req.params.id } });
    if (!record) return res.status(404).json({ success: false, message: 'Gau Seva record not found.' });
    return res.json({ success: true, data: record });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not load Gau Seva record.');
  }
});

// PUT /api/v1/gauseva/:id
gausevaRouter.put('/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { eventType, eventDate, notes, veterinarian } = req.body;
    const existing = await db.gausevaRecord.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ success: false, message: 'Gau Seva record not found.' });
    if (eventType !== undefined && !GAUSEVA_EVENT_TYPES.includes(eventType)) {
      return res.status(400).json({ success: false, message: `eventType must be one of: ${GAUSEVA_EVENT_TYPES.join(', ')}.` });
    }
    const updated = await db.$transaction(async (tx) => {
      const row = await tx.gausevaRecord.update({
        where: { id: existing.id },
        data: {
          ...(eventType !== undefined ? { eventType } : {}),
          ...(eventDate !== undefined ? { eventDate } : {}),
          ...(notes !== undefined ? { notes } : {}),
          ...(veterinarian !== undefined ? { veterinarian } : {}),
        },
      });
      await writeAudit(tx, req, {
        module: 'Gau Seva',
        action: 'GAUSEVA_EVENT_UPDATED',
        recordId: existing.cattleTag,
        description: `Updated Gau Seva ${row.eventType} record for ${existing.cattleTag}.`,
      });
      return row;
    });
    return res.json({ success: true, data: updated });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not update Gau Seva record.');
  }
});

// DELETE /api/v1/gauseva/:id
gausevaRouter.delete('/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const existing = await db.gausevaRecord.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ success: false, message: 'Gau Seva record not found.' });
    await db.$transaction(async (tx) => {
      await tx.gausevaRecord.delete({ where: { id: existing.id } });
      await writeAudit(tx, req, {
        module: 'Gau Seva',
        action: 'GAUSEVA_EVENT_DELETED',
        recordId: existing.cattleTag,
        description: `Deleted Gau Seva ${existing.eventType} record for ${existing.cattleTag} (${existing.eventDate}).`,
      });
    });
    return res.json({ success: true, message: 'Gau Seva record deleted.' });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not delete Gau Seva record.');
  }
});
