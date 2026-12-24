import { Router, Request, Response } from 'express';
import { getTenantDb } from '../tenant';

export const chillingRouter = Router();

// GET /api/v1/chilling/tanks
chillingRouter.get('/tanks', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const tanks = await db.chillingTank.findMany({
      orderBy: { tankCode: 'asc' },
    });

    const totalCapacity = tanks.reduce((acc, t) => acc + t.capacityLitres, 0);
    const totalVolume = tanks.reduce((acc, t) => acc + t.currentVolumeLitres, 0);

    res.json({
      success: true,
      summary: {
        totalCapacity,
        totalVolume,
        utilizationPct: totalCapacity > 0 ? +((totalVolume / totalCapacity) * 100).toFixed(1) : 0,
        averageTempC: tanks.length > 0 ? +(tanks.reduce((acc, t) => acc + t.temperatureC, 0) / tanks.length).toFixed(1) : 4.0,
      },
      data: tanks,
    });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('chilling error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/chilling/tanks/:id/transfer
chillingRouter.post('/tanks/:id/transfer', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const { id } = req.params;
    const { targetTankId, litres, operator = 'Silo Operator' } = req.body;

    const transferVolume = Number(litres);
    if (!transferVolume || transferVolume <= 0) {
      return res.status(400).json({ success: false, message: 'Valid positive litres required' });
    }

    if (!targetTankId) {
      return res.status(400).json({ success: false, message: 'Target tank ID is required' });
    }

    const result = await db.$transaction(async (tx) => {
      // Find source tank
      const source = await tx.chillingTank.findFirst({
        where: { OR: [{ id }, { tankCode: id }] },
      });
      if (!source) throw new Error(`Source tank ${id} not found.`);
      if (source.currentVolumeLitres < transferVolume) {
        throw new Error(`Insufficient volume in ${source.name}. Available: ${source.currentVolumeLitres}L, requested: ${transferVolume}L.`);
      }

      // Find target tank
      const target = await tx.chillingTank.findFirst({
        where: { OR: [{ id: targetTankId }, { tankCode: targetTankId }] },
      });
      if (!target) throw new Error(`Target tank ${targetTankId} not found.`);

      const availableHeadroom = target.capacityLitres - target.currentVolumeLitres;
      if (availableHeadroom < transferVolume) {
        throw new Error(`Target tank ${target.name} cannot accommodate ${transferVolume}L. Available headroom: ${availableHeadroom}L.`);
      }

      // Perform transfer
      const updatedSource = await tx.chillingTank.update({
        where: { id: source.id },
        data: { currentVolumeLitres: source.currentVolumeLitres - transferVolume },
      });

      const updatedTarget = await tx.chillingTank.update({
        where: { id: target.id },
        data: { currentVolumeLitres: target.currentVolumeLitres + transferVolume },
      });

      // Audit Log
      await tx.auditLogEntry.create({
        data: {
          tenantId,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          userName: operator,
          userRole: 'Operations Manager',
          module: 'Chilling & Silos',
          action: 'INTER_TANK_TRANSFER',
          recordId: `${source.tankCode}->${target.tankCode}`,
          description: `Transferred ${transferVolume}L cold milk from ${source.name} to ${target.name}`,
          milkImpactLitres: 0,
          severity: 'info',
        },
      });

      return { source: updatedSource, target: updatedTarget, transferVolume };
    });

    res.json({
      success: true,
      message: `Successfully transferred ${transferVolume}L from ${result.source.name} to ${result.target.name}`,
      data: result,
    });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    res.status(400).json({ success: false, message: error.message });
  }
});

// GET /api/v1/chilling/reconciliation
// Mass-balance reconciliation. Baselines come ONLY from SystemSetting keys
// (chilling.openingBaselineLitres, chilling.cipLossLitres,
// chilling.herdFallbackLitresPerDay) — no hard-coded litres anywhere.
// The result is ALWAYS labelled 'ESTIMATE' unless measured opening, inflow
// and outflow are all present for the window; no measured opening/inflow/
// outflow is persisted yet, so this endpoint never claims RECONCILED or a
// verified mass balance.
chillingRouter.get('/reconciliation', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const settingRows = await db.systemSetting.findMany({
      where: { key: { in: ['chilling.openingBaselineLitres', 'chilling.cipLossLitres', 'chilling.herdFallbackLitresPerDay'] } },
    });
    const settings = new Map(settingRows.map((r: any) => [r.key, Number(r.value)]));
    const baselineOpeningStockL = settings.get('chilling.openingBaselineLitres');
    const estimatedSpillageL = settings.get('chilling.cipLossLitres');
    const herdFallbackL = settings.get('chilling.herdFallbackLitresPerDay');
    const missing = ['chilling.openingBaselineLitres', 'chilling.cipLossLitres', 'chilling.herdFallbackLitresPerDay'].filter(
      (k) => !Number.isFinite(settings.get(k) as number),
    );
    if (missing.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'chilling baseline not configured',
        missing,
      });
    }

    // 1. Inward Farmer Milk Collections
    const collections = await db.milkCollectionRecord.aggregate({
      _sum: { quantityLitres: true },
    });
    const farmerProcurementL = collections._sum.quantityLitres || 0;

    // 2. Herd Own Farm Yield — summed cattle yield when recorded; otherwise
    // the configured fallback estimate (never a hard-coded number).
    const cattleCount = await db.cattle.aggregate({
      _sum: { milkYieldLPerDay: true },
    });
    const herdYieldSum = cattleCount._sum.milkYieldLPerDay || 0;
    const herdDailyYieldL = herdYieldSum > 0 ? herdYieldSum : (herdFallbackL as number);
    const herdIsEstimate = herdYieldSum <= 0;

    // 3. Processing Outflow (milk deducted to processing lines)
    const batches = await db.processingBatch.aggregate({
      _sum: { inputMilkLitres: true, wastageLitres: true },
    });
    const processingInputL = batches._sum.inputMilkLitres || 0;
    const processWastageL = batches._sum.wastageLitres || 0;

    // 4. Current Physical Silo Inventory
    const tanks = await db.chillingTank.findMany();
    const physicalStockL = tanks.reduce((acc: number, t: any) => acc + t.currentVolumeLitres, 0);

    // 5. Mass Balance Theoretical Formula:
    // Opening Baseline + Herd + Farmers - Processed - Washing/CIP Spillage
    const theoreticalStockL = +((baselineOpeningStockL as number) + herdDailyYieldL + farmerProcurementL - processingInputL - (estimatedSpillageL as number)).toFixed(1);

    // Physical Discrepancy
    const discrepancyLitres = +(physicalStockL - theoreticalStockL).toFixed(1);
    const variancePercentage = theoreticalStockL > 0
      ? +((Math.abs(discrepancyLitres) / theoreticalStockL) * 100).toFixed(2)
      : 0;

    const isWithinTolerance = variancePercentage <= 0.50; // Enterprise threshold is 0.5%
    // Honest labelling: measured opening / inflow / outflow per window are
    // NOT persisted anywhere yet, so this can never be called reconciled.
    // The opening baseline is a configured setting, herd yield is a
    // fallback estimate when no cattle yield is recorded, and CIP loss is
    // a configured estimate — all three make this an ESTIMATE.
    const measured = { opening: false, inflow: false, outflow: false };
    const status = 'ESTIMATE';

    res.json({
      success: true,
      status,
      timestamp: new Date().toISOString(),
      formula: 'Closing Physical = Opening + Herd + Farmer Procurement - Processing Outflow - Line Loss',
      measured,
      basis: {
        openingBaselineLitres: { value: baselineOpeningStockL, source: 'setting:chilling.openingBaselineLitres', measured: false },
        herdYieldL: { value: herdDailyYieldL, source: herdIsEstimate ? 'setting:chilling.herdFallbackLitresPerDay (fallback estimate)' : 'recorded cattle yield', measured: !herdIsEstimate },
        cipLossLitres: { value: estimatedSpillageL, source: 'setting:chilling.cipLossLitres', measured: false },
      },
      data: {
        openingStockL: baselineOpeningStockL,
        inflow: {
          herdYieldL: herdDailyYieldL,
          farmerProcurementL,
          totalInflowL: +(herdDailyYieldL + farmerProcurementL).toFixed(1),
        },
        outflow: {
          processingBatchesL: processingInputL,
          processWastageL,
          pipingAndCIPLossL: estimatedSpillageL,
          totalOutflowL: +(processingInputL + (estimatedSpillageL as number)).toFixed(1),
        },
        theoreticalStockL,
        physicalStockL,
        discrepancyLitres,
        variancePercentage,
        toleranceThresholdPct: 0.5,
        isWithinTolerance,
        auditAlert: !isWithinTolerance
          ? `Estimate discrepancy of ${Math.abs(discrepancyLitres)}L (${variancePercentage}%) exceeds the 0.5% tolerance. This is an ESTIMATE, not a verified mass balance — measured opening/inflow/outflow for the window are not recorded.`
          : 'Estimate is within the 0.5% tolerance. This is an ESTIMATE, not a verified mass balance — measured opening/inflow/outflow for the window are not recorded.',
      },
    });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('chilling error:', error);
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again later.' });
  }
});
