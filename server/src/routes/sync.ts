import { Router, Response } from 'express';
import { getTenantDb } from '../tenant';
import { resolveContactNumber } from '../utils/contactNumber';
import { calculateMilkRate, calculatePayable, loadPricingParams } from '../pricing';
import { AuthenticatedRequest } from '../middleware/auth';

export const syncRouter = Router();

type SyncResult = {
  operationId: string;
  status: 'Acked' | 'Conflict' | 'Failed';
  serverRecordId?: string;
  error?: string;
  replayed?: boolean;
};

// R1: pricing comes from the ONE shared module (server/src/pricing.ts,
// which re-exports src/services/pricing.ts). No local formula literals.
async function priceCollection(tenantId: string, q: number, f: number, s: number, t: number): Promise<{ rate: number; quality: string; payable: number }> {
  const params = await loadPricingParams(tenantId);
  const { ratePerLitre: rate, quality } = calculateMilkRate({ fat: f, snf: s, temperatureC: t }, params);
  return { rate, quality, payable: calculatePayable(q, rate) };
}

async function applyCollection(db: any, tenantId: string, userId: string, payload: any): Promise<string> {
  const { farmerId, date, shift, centre, quantityLitres, fat, snf, temperatureC, testedBy, requestId, pricedFromCachedSettings, cachedPricingVersion } = payload || {};
  const q = Number(quantityLitres);
  const f = Number(fat);
  const s = Number(snf);
  const t = Number(temperatureC);
  const collectionDate = typeof date === 'string' && date ? date : new Date().toISOString().slice(0, 10);

  if (typeof farmerId !== 'string' || !farmerId.trim()) throw new Error('Select a valid farmer.');
  if (!Number.isFinite(q) || q <= 0 || q > 10000) throw new Error('Quantity must be greater than 0 and no more than 10,000 litres.');
  if (!Number.isFinite(f) || f < 0 || f > 15 || !Number.isFinite(s) || s < 0 || s > 15) throw new Error('FAT and SNF readings must be between 0 and 15.');
  if (!Number.isFinite(t) || t < -5 || t > 60) throw new Error('Temperature must be between -5°C and 60°C.');
  if (shift !== undefined && shift !== 'Morning' && shift !== 'Evening') throw new Error('Shift must be Morning or Evening.');
  const parsed = new Date(`${collectionDate}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(collectionDate) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== collectionDate) {
    throw new Error('Collection date must use YYYY-MM-DD.');
  }

  const farmer = await db.farmer.findFirst({ where: { farmerCode: farmerId } });
  if (!farmer) throw new Error('Farmer not found');

  const { rate, quality, payable } = await priceCollection(tenantId, q, f, s, t);
  const now = new Date();
  const collectionCode = requestId
    ? `CC-01-${requestId}`
    : `CC-01-${now.getHours()}H-${Math.floor(100 + Math.random() * 900)}`;
  const period = collectionDate.slice(0, 7);

  const collection = await db.$transaction(async (tx: any) => {
    const created = await tx.milkCollectionRecord.create({
      data: {
        tenantId,
        collectionCode,
        farmerId: farmer.farmerCode,
        farmerName: farmer.name,
        date: collectionDate,
        time: now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        shift: shift || 'Morning',
        centre: centre || 'Anand Collection Centre',
        quantityLitres: q,
        fat: f,
        snf: s,
        temperatureC: t,
        quality,
        ratePerLitre: rate,
        payableAmount: payable,
        period,
        pricingVersion: 1,
        idempotencyKey: requestId || collectionCode,
        testedBy: testedBy || 'QC Lab Desk',
      },
    });
    if (payable > 0) {
      await tx.paymentTransaction.create({
        data: {
          tenantId,
          transactionRef: `TXN-AUTO-${created.collectionCode}`,
          recipientName: `${farmer.name} (${farmer.farmerCode})`,
          partyType: 'Farmer',
          milkLitres: q,
          amount: payable,
          paymentDate: now.toISOString().split('T')[0],
          paymentMethod: 'Direct Bank IMPS',
          status: 'Pending',
          farmerId: farmer.farmerCode,
          collectionId: created.id,
          period,
          notes: `${shift || 'Morning'} shift milk inward clearance @ ₹${rate}/L (via offline sync)`,
        },
      });
    }
    await tx.auditLogEntry.create({
      data: {
        tenantId,
        timestamp: now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        userName: 'Offline Sync',
        userRole: 'Field Staff',
        module: 'Milk Collection',
        action: 'COLLECTION_RECORDED',
        recordId: created.collectionCode,
        description: `Received ${q} L from ${farmer.name} (${farmer.farmerCode}) [${quality}] via offline sync${pricedFromCachedSettings === true ? `; device priced from cached pricing v${Number(cachedPricingVersion) || 1}, server re-priced with current settings` : ''}`,
        financialImpact: `+₹${payable.toLocaleString()} generated`,
        milkImpactLitres: q,
        severity: quality === 'FAIL' ? 'warning' : 'info',
      },
    });
    return created;
  });
  return collection.id;
}

async function applyFarmer(db: any, tenantId: string, payload: any): Promise<string> {
  const { name, village, contactNumber, phone, cattleCount, bankAccount, ifscCode } = payload || {};
  if (typeof name !== 'string' || !name.trim() || typeof village !== 'string' || !village.trim()) {
    throw new Error('Farmer name and village are required.');
  }
  // D3: same aliasing as POST /farmers — accept `phone` as well as
  // `contactNumber`, `contactNumber` wins; validation unchanged.
  if (
    (contactNumber !== undefined && typeof contactNumber !== 'string') ||
    (phone !== undefined && typeof phone !== 'string')
  ) {
    throw new Error('Phone number must be text.');
  }
  const parsedCattleCount = cattleCount === undefined || cattleCount === '' ? 0 : Number(cattleCount);
  if (!Number.isInteger(parsedCattleCount) || parsedCattleCount < 0 || parsedCattleCount > 500) {
    throw new Error('Cattle count must be a whole number from 0 to 500.');
  }

  let nextCode = (await db.farmer.count()) + 1;
  let farmerCode = `FARM-${String(nextCode).padStart(3, '0')}`;
  while (await db.farmer.findFirst({ where: { farmerCode } })) {
    nextCode += 1;
    farmerCode = `FARM-${String(nextCode).padStart(3, '0')}`;
  }

  try {
    const farmer = await db.farmer.create({
      data: {
        tenantId,
        farmerCode,
        name: name.trim(),
        village: village.trim(),
        contactNumber: resolveContactNumber({ contactNumber, phone }) ?? '',
        cattleCount: parsedCattleCount,
        bankAccount: typeof bankAccount === 'string' ? bankAccount.trim() : '',
        ifscCode: typeof ifscCode === 'string' ? ifscCode.trim() : '',
        status: 'Active',
      },
    });
    return farmer.id;
  } catch (error: any) {
    if (error?.code === 'P2002') {
      const conflict: any = new Error('A farmer with this identifier already exists.');
      conflict.status = 'Conflict';
      throw conflict;
    }
    throw error;
  }
}

// POST /api/v1/sync/queue
// Each op carries a client-generated operationId (uuid). An op whose
// operationId is already Acked returns its replayed ack — no duplicate
// record is created. Supported entities: 'collection', 'farmer'.
// Anything else -> Conflict 'unsupported entity'. Validation failures ->
// Failed with the error message. Queue entries are removed client-side
// ONLY on Ack; Conflicts stay visible for the user to resolve.
syncRouter.post('/queue', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const operations = (req.body as any)?.operations;
    if (!Array.isArray(operations) || operations.length === 0) {
      return res.status(400).json({ success: false, message: 'operations must be a non-empty array.' });
    }
    if (operations.length > 100) {
      return res.status(400).json({ success: false, message: 'At most 100 operations per sync request.' });
    }

    const results: SyncResult[] = [];

    for (const op of operations) {
      const operationId = op?.operationId;
      const entity = op?.entity;
      const payload = op?.payload;

      if (typeof operationId !== 'string' || !operationId.trim()) {
        results.push({ operationId: String(operationId ?? ''), status: 'Failed', error: 'operationId is required.' });
        continue;
      }
      if (typeof entity !== 'string' || !entity.trim()) {
        results.push({ operationId, status: 'Failed', error: 'entity is required.' });
        continue;
      }

      // Replay guard: already-Acked ops return their ack, nothing is re-applied.
      const existing = await db.syncOperation.findFirst({ where: { operationId } });
      if (existing && existing.status === 'Acked') {
        results.push({
          operationId,
          status: 'Acked',
          serverRecordId: existing.serverRecordId || undefined,
          replayed: true,
        });
        continue;
      }

      // Persist the op (Queued) before applying, so a crash mid-apply
      // leaves a durable record instead of a silent loss.
      const record = existing
        ? await db.syncOperation.update({
            where: { id: existing.id },
            data: { userId: req.user!.id, entity, payloadJson: JSON.stringify(payload ?? {}), status: 'Queued', error: null, serverRecordId: null },
          })
        : await db.syncOperation.create({
            data: {
              tenantId,
              operationId,
              userId: req.user!.id,
              entity,
              payloadJson: JSON.stringify(payload ?? {}),
              status: 'Queued',
            },
          });

      try {
        let serverRecordId: string;
        if (entity === 'collection') {
          serverRecordId = await applyCollection(db, tenantId, req.user!.id, payload);
        } else if (entity === 'farmer') {
          serverRecordId = await applyFarmer(db, tenantId, payload);
        } else {
          await db.syncOperation.update({
            where: { id: record.id },
            data: { status: 'Conflict', error: 'unsupported entity' },
          });
          results.push({ operationId, status: 'Conflict', error: 'unsupported entity' });
          continue;
        }
        await db.syncOperation.update({
          where: { id: record.id },
          data: { status: 'Acked', serverRecordId, error: null },
        });
        results.push({ operationId, status: 'Acked', serverRecordId });
      } catch (error: any) {
        if (error?.status === 'Conflict') {
          await db.syncOperation.update({
            where: { id: record.id },
            data: { status: 'Conflict', error: error.message },
          });
          results.push({ operationId, status: 'Conflict', error: error.message });
        } else if (error?.code === 'P2002') {
          await db.syncOperation.update({
            where: { id: record.id },
            data: { status: 'Conflict', error: 'A record with this identifier already exists.' },
          });
          results.push({ operationId, status: 'Conflict', error: 'A record with this identifier already exists.' });
        } else {
          await db.syncOperation.update({
            where: { id: record.id },
            data: { status: 'Failed', error: error?.message || 'Failed to apply operation.' },
          });
          results.push({ operationId, status: 'Failed', error: error?.message || 'Failed to apply operation.' });
        }
      }
    }

    return res.json({ success: true, results });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('sync error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/sync/status — queued/acked/conflict counts for this user.
syncRouter.get('/status', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const ops = await db.syncOperation.findMany({
      where: { userId: req.user!.id },
      select: { status: true },
    });
    const counts = { queued: 0, acked: 0, conflict: 0, failed: 0 };
    for (const op of ops) {
      if (op.status === 'Queued') counts.queued += 1;
      else if (op.status === 'Acked') counts.acked += 1;
      else if (op.status === 'Conflict') counts.conflict += 1;
      else if (op.status === 'Failed') counts.failed += 1;
    }
    return res.json({ success: true, data: { ...counts, total: ops.length } });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('sync error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});
