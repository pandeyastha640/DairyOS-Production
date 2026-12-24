import { createHash } from 'crypto';
import { Router, Response } from 'express';
import { getTenantDb } from '../tenant';
import { AuthenticatedRequest } from '../middleware/auth';
import { writeAudit, genCode, today, asNumber, handleRouteError } from './svkkHelpers';

export const bilonaRouter = Router();

export const BILONA_STAGES = ['Collection', 'Chilling', 'Processing', 'Bilona', 'Packing', 'Sale'] as const;
export const BILONA_METHODS = ['Bilona', 'HTST'] as const;

/**
 * Hash chain: hash = sha256(prevHash + batchCode + stage + details + recordedAt),
 * exactly as specified in R1_SCHEMA.md. recordedAt is the ISO string stored
 * on the event, so verification recomputes from stored values.
 */
export function traceHash(
  prevHash: string,
  batchCode: string,
  stage: string,
  details: string,
  recordedAtIso: string
): string {
  return createHash('sha256')
    .update(`${prevHash}${batchCode}${stage}${details}${recordedAtIso}`)
    .digest('hex');
}

// GET /api/v1/bilona/batches — list Bilona batches
bilonaRouter.get('/batches', async (_req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(_req);
  try {
    const batches = await db.bilonaBatch.findMany({ orderBy: { createdAt: 'desc' } });
    return res.json({ success: true, count: batches.length, data: batches });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not list Bilona batches.');
  }
});

// POST /api/v1/bilona/batches — create a batch; method 'Bilona' is the default path,
// 'HTST' is accepted alongside it. A Collection traceability event opens the chain.
bilonaRouter.post('/batches', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const {
      batchCode,
      date,
      milkLitres,
      gheeKg = 0,
      method = 'Bilona',
      status = 'In Progress',
      processingBatchId,
    } = req.body;
    if (!BILONA_METHODS.includes(method)) {
      return res.status(400).json({
        success: false,
        message: `method must be one of: ${BILONA_METHODS.join(', ')}.`,
      });
    }
    const milk = asNumber(milkLitres);
    const ghee = asNumber(gheeKg) ?? 0;
    if (milk === null || milk <= 0) {
      return res.status(400).json({ success: false, message: 'milkLitres must be a positive number.' });
    }
    if (ghee < 0) {
      return res.status(400).json({ success: false, message: 'gheeKg must be 0 or more.' });
    }
    const assignedCode = batchCode && typeof batchCode === 'string' && batchCode.trim()
      ? batchCode.trim()
      : genCode('BILONA');
    const batchDate = date || today();
    const details = `${milk} L milk received for ${method} processing.`;
    const created = await db.$transaction(async (tx) => {
      const batch = await tx.bilonaBatch.create({
        data: {
          tenantId,
          batchCode: assignedCode,
          date: batchDate,
          milkLitres: milk,
          gheeKg: ghee,
          method,
          status,
          processingBatchId: processingBatchId ? String(processingBatchId) : null,
        },
      });
      const recordedAt = new Date();
      const hash = traceHash('', assignedCode, 'Collection', details, recordedAt.toISOString());
      await tx.traceabilityEvent.create({
        data: {
          tenantId,
          batchCode: assignedCode,
          stage: 'Collection',
          actor: req.user?.name ?? 'System',
          details,
          prevHash: '',
          hash,
          recordedAt,
        },
      });
      await writeAudit(tx, req, {
        module: 'Bilona',
        action: 'BILONA_BATCH_CREATED',
        recordId: assignedCode,
        description: `Created Bilona batch ${assignedCode}: ${milk} L milk in, ${ghee} kg ghee out (method ${method}). Traceability chain opened at Collection.`,
        milkImpactLitres: milk,
      });
      return batch;
    });
    return res.status(201).json({ success: true, data: created });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not create Bilona batch.');
  }
});

// GET /api/v1/bilona/batches/:batchCode — 404 if missing
bilonaRouter.get('/batches/:batchCode', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const batch = await db.bilonaBatch.findFirst({ where: { batchCode: req.params.batchCode } });
    if (!batch) return res.status(404).json({ success: false, message: 'Bilona batch not found.' });
    return res.json({ success: true, data: batch });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not load Bilona batch.');
  }
});

// PUT /api/v1/bilona/batches/:batchCode — update gheeKg / status / method
bilonaRouter.put('/batches/:batchCode', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { gheeKg, status, method } = req.body;
    const existing = await db.bilonaBatch.findFirst({ where: { batchCode: req.params.batchCode } });
    if (!existing) return res.status(404).json({ success: false, message: 'Bilona batch not found.' });
    if (method !== undefined && !BILONA_METHODS.includes(method)) {
      return res.status(400).json({ success: false, message: `method must be one of: ${BILONA_METHODS.join(', ')}.` });
    }
    const ghee = gheeKg === undefined ? undefined : asNumber(gheeKg);
    if (ghee !== undefined && (ghee === null || ghee < 0)) {
      return res.status(400).json({ success: false, message: 'gheeKg must be 0 or more.' });
    }
    const updated = await db.$transaction(async (tx) => {
      const row = await tx.bilonaBatch.update({
        where: { id: existing.id },
        data: {
          ...(ghee !== undefined && ghee !== null ? { gheeKg: ghee } : {}),
          ...(status !== undefined ? { status: String(status) } : {}),
          ...(method !== undefined ? { method } : {}),
        },
      });
      await writeAudit(tx, req, {
        module: 'Bilona',
        action: 'BILONA_BATCH_UPDATED',
        recordId: existing.batchCode,
        description: `Updated Bilona batch ${existing.batchCode}: ghee ${row.gheeKg} kg, status ${row.status}.`,
      });
      return row;
    });
    return res.json({ success: true, data: updated });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not update Bilona batch.');
  }
});

// POST /api/v1/bilona/batches/:batchCode/events — append a stage transition to the hash chain
bilonaRouter.post('/batches/:batchCode/events', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const { stage, actor = '', details = '' } = req.body;
    if (!BILONA_STAGES.includes(stage)) {
      return res.status(400).json({
        success: false,
        message: `stage must be one of: ${BILONA_STAGES.join(', ')}.`,
      });
    }
    const batch = await db.bilonaBatch.findFirst({ where: { batchCode: req.params.batchCode } });
    if (!batch) return res.status(404).json({ success: false, message: 'Bilona batch not found.' });
    const created = await db.$transaction(async (tx) => {
      const last = await tx.traceabilityEvent.findFirst({
        where: { batchCode: batch.batchCode },
        orderBy: [{ recordedAt: 'desc' }, { id: 'desc' }],
      });
      const prevHash = last?.hash ?? '';
      const recordedAt = new Date();
      const hash = traceHash(prevHash, batch.batchCode, stage, String(details), recordedAt.toISOString());
      const event = await tx.traceabilityEvent.create({
        data: {
          tenantId,
          batchCode: batch.batchCode,
          stage,
          actor: actor || req.user?.name || '',
          details: String(details),
          prevHash,
          hash,
          recordedAt,
        },
      });
      await tx.bilonaBatch.update({
        where: { id: batch.id },
        data: { status: stage },
      });
      await writeAudit(tx, req, {
        module: 'Bilona',
        action: 'TRACEABILITY_EVENT',
        recordId: batch.batchCode,
        description: `Batch ${batch.batchCode} moved to stage ${stage}.`,
      });
      return event;
    });
    return res.status(201).json({ success: true, data: created });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not append traceability event.');
  }
});

// GET /api/v1/bilona/:batchCode/trace — full chain in order, with a recomputed verify flag
bilonaRouter.get('/:batchCode/trace', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const batch = await db.bilonaBatch.findFirst({ where: { batchCode: req.params.batchCode } });
    if (!batch) return res.status(404).json({ success: false, message: 'Bilona batch not found.' });
    const events = await db.traceabilityEvent.findMany({
      where: { batchCode: batch.batchCode },
      orderBy: [{ recordedAt: 'asc' }, { id: 'asc' }],
    });
    let expectedPrev = '';
    let verified = true;
    const chain = events.map((event) => {
      const recomputed = traceHash(
        event.prevHash,
        event.batchCode,
        event.stage,
        event.details,
        new Date(event.recordedAt).toISOString()
      );
      const linkOk = event.prevHash === expectedPrev;
      const hashOk = recomputed === event.hash;
      if (!linkOk || !hashOk) verified = false;
      expectedPrev = event.hash;
      return { ...event, valid: linkOk && hashOk };
    });
    return res.json({
      success: true,
      data: { batch, verified, events: chain },
    });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not load traceability chain.');
  }
});
