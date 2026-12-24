import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { getTenantDb } from '../tenant';
import { broadcastSSE } from './iot';
import { AuthenticatedRequest } from '../middleware/auth';
import { requirePermission } from '../permissions';
import { getPaymentProvider } from '../payments/provider';
import { verifyPaymentWebhook } from '../payments/webhook';

export const paymentsRouter = Router();

type AllocationTarget = { farmerId: string; period: string; collectionId?: string };

function periodFromDate(date: string): string {
  return /^\d{4}-\d{2}/.test(date) ? date.slice(0, 7) : new Date().toISOString().slice(0, 7);
}

/**
 * Resolve the farmer/period allocation targets for a payment, in order:
 * 1. payment.collectionId -> that collection's farmer + period;
 * 2. payment.farmerId (+ payment.period, else the farmer's latest period);
 * 3. legacy fallback: farmer code parsed from recipientName "Name (FARM-001)"
 *    (auto-created TXN-AUTO-* payments carry no farmerId/collectionId).
 * Returns [] when nothing can be derived — the settlement still records,
 * but no allocation row is created (see settle/webhook notes).
 */
async function resolveAllocationTargets(db: any, payment: any): Promise<AllocationTarget[]> {
  if (payment.collectionId) {
    const collection = await db.milkCollectionRecord.findUnique({ where: { id: payment.collectionId } });
    if (collection) {
      return [{
        farmerId: collection.farmerId,
        period: collection.period || periodFromDate(collection.date),
        collectionId: collection.id,
      }];
    }
  }
  if (payment.farmerId) {
    let period = typeof payment.period === 'string' && payment.period ? payment.period : '';
    if (!period) {
      const latest = await db.milkCollectionRecord.findFirst({
        where: { farmerId: payment.farmerId },
        orderBy: { date: 'desc' },
      });
      period = latest ? latest.period || periodFromDate(latest.date) : periodFromDate(new Date().toISOString().slice(0, 10));
    }
    return [{ farmerId: payment.farmerId, period }];
  }
  const match = typeof payment.recipientName === 'string'
    ? payment.recipientName.match(/\((FARM-[A-Za-z0-9-]+)\)/)
    : null;
  if (match) {
    const farmerId = match[1];
    const latest = await db.milkCollectionRecord.findFirst({
      where: { farmerId },
      orderBy: { date: 'desc' },
    });
    const period = latest ? latest.period || periodFromDate(latest.date) : periodFromDate(new Date().toISOString().slice(0, 10));
    return [{ farmerId, period }];
  }
  return [];
}

/**
 * Resolve the farmer code for a payment, in the same order as
 * resolveAllocationTargets: collection -> farmerId -> the "(FARM-NNN)"
 * suffix in recipientName. Returns null when no farmer can be derived
 * (e.g. a non-farmer party payment) — such payments have no beneficiary
 * requirement (see the settle route).
 */
async function resolveFarmerCode(db: any, payment: any): Promise<string | null> {
  if (payment.collectionId) {
    const collection = await db.milkCollectionRecord.findUnique({ where: { id: payment.collectionId } });
    if (collection) return collection.farmerId;
  }
  if (payment.farmerId) return payment.farmerId;
  const match = typeof payment.recipientName === 'string'
    ? payment.recipientName.match(/\((FARM-[A-Za-z0-9-]+)\)/)
    : null;
  return match ? match[1] : null;
}

async function audit(tx: any, fields: any): Promise<void> {
  // NOTE: no tenantId here on purpose — audit() has no request in scope;
  // the scoped tx client auto-fills tenantId on this create (see tenant/scoped.ts).
  await tx.auditLogEntry.create({
    data: {
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      severity: 'info',
      ...fields,
    },
  });
}

// GET /api/v1/payments
paymentsRouter.get('/', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const payments = await db.paymentTransaction.findMany({
      orderBy: { createdAt: 'desc' },
    });
    return res.json({ success: true, count: payments.length, data: payments });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('payments error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/payments — Pending only. A client may never create a
// Completed/Simulated payment directly; settlement goes through /:id/settle
// or the verified webhook.
paymentsRouter.post('/', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const {
      transactionRef,
      recipientName,
      partyType = 'Farmer',
      milkLitres,
      amount,
      paymentDate = new Date().toISOString().split('T')[0],
      paymentMethod = 'Direct Bank IMPS',
      status = 'Pending',
      notes = '',
      farmerId,
      collectionId,
      period,
    } = req.body;

    const parsedAmount = Number(amount);
    if (typeof recipientName !== 'string' || !recipientName.trim() || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Recipient and a positive amount are required.',
      });
    }
    if (status !== 'Pending') {
      return res.status(400).json({
        success: false,
        message: 'New payment entries must remain Pending until a verified provider confirmation is received.',
      });
    }
    if (farmerId !== undefined && typeof farmerId !== 'string') {
      return res.status(400).json({ success: false, message: 'farmerId must be text.' });
    }
    if (collectionId !== undefined && typeof collectionId !== 'string') {
      return res.status(400).json({ success: false, message: 'collectionId must be text.' });
    }
    if (period !== undefined && (typeof period !== 'string' || !/^\d{4}-\d{2}$/.test(period))) {
      return res.status(400).json({ success: false, message: 'period must use YYYY-MM.' });
    }

    const assignedRef = transactionRef || `PAY-${crypto.randomUUID()}`;

    const payment = await db.paymentTransaction.create({
      data: {
        tenantId,
        transactionRef: assignedRef,
        recipientName,
        partyType,
        milkLitres: milkLitres ? Number(milkLitres) : null,
        amount: parsedAmount,
        paymentDate,
        paymentMethod,
        status,
        notes,
        ...(farmerId ? { farmerId } : {}),
        ...(collectionId ? { collectionId } : {}),
        ...(period ? { period } : {}),
      },
    });

    broadcastSSE('PAYMENT_RECORDED', payment);

    return res.status(201).json({
      success: true,
      message: 'Payment transaction logged successfully',
      data: payment,
    });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('payments error:', error);
    if (error?.code === 'P2002') {
      return res.status(409).json({ success: false, message: 'This payment reference already exists.' });
    }
    return res.status(500).json({ success: false, message: 'Could not record payment entry.' });
  }
});

// GET /api/v1/payments/pending-summary
// Pending is computed PER FARMER / PER PERIOD:
//   sum(collections.payable per farmer/period)
//   minus sum(allocations per farmer/period where the linked payment is Completed).
// Completed payments are NEVER subtracted globally: an allocation only
// reduces the pending balance of its own farmer and period.
paymentsRouter.get('/pending-summary', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const collections = await db.milkCollectionRecord.findMany({
      select: { farmerId: true, farmerName: true, date: true, period: true, payableAmount: true, quantityLitres: true },
    });
    const allocations = await db.paymentAllocation.findMany();
    const completedPayments = await db.paymentTransaction.findMany({
      where: { status: 'Completed' },
      select: { id: true },
    });
    const completedIds = new Set(completedPayments.map((p: any) => p.id));

    const payableByFarmer = new Map<string, { farmerId: string; farmerName: string; payable: number; litres: number }>();
    const payableByPeriod = new Map<string, { period: string; payable: number; litres: number }>();
    let totalPayableGross = 0;
    let totalLitresCollected = 0;

    for (const c of collections) {
      const period = c.period || periodFromDate(c.date);
      totalPayableGross += c.payableAmount;
      totalLitresCollected += c.quantityLitres;
      const byFarmer = payableByFarmer.get(c.farmerId) || { farmerId: c.farmerId, farmerName: c.farmerName, payable: 0, litres: 0 };
      byFarmer.payable += c.payableAmount;
      byFarmer.litres += c.quantityLitres;
      payableByFarmer.set(c.farmerId, byFarmer);
      const byPeriod = payableByPeriod.get(period) || { period, payable: 0, litres: 0 };
      byPeriod.payable += c.payableAmount;
      byPeriod.litres += c.quantityLitres;
      payableByPeriod.set(period, byPeriod);
    }

    const settledByFarmer = new Map<string, number>();
    const settledByPeriod = new Map<string, number>();
    let totalDisbursed = 0;
    for (const a of allocations) {
      if (!completedIds.has(a.paymentId)) continue; // Simulated/Pending allocations settle nothing.
      totalDisbursed += a.amount;
      settledByFarmer.set(a.farmerId, (settledByFarmer.get(a.farmerId) || 0) + a.amount);
      settledByPeriod.set(a.period, (settledByPeriod.get(a.period) || 0) + a.amount);
    }

    const perFarmer = [...payableByFarmer.values()].map((f) => {
      const settled = settledByFarmer.get(f.farmerId) || 0;
      return {
        farmerId: f.farmerId,
        farmerName: f.farmerName,
        totalPayable: +f.payable.toFixed(2),
        totalSettled: +settled.toFixed(2),
        pendingBalance: Math.max(0, +(f.payable - settled).toFixed(2)),
        totalLitres: +f.litres.toFixed(1),
      };
    });
    const perPeriod = [...payableByPeriod.values()].map((p) => {
      const settled = settledByPeriod.get(p.period) || 0;
      return {
        period: p.period,
        totalPayable: +p.payable.toFixed(2),
        totalSettled: +settled.toFixed(2),
        pendingBalance: Math.max(0, +(p.payable - settled).toFixed(2)),
        totalLitres: +p.litres.toFixed(1),
      };
    });

    const pendingBalance = Math.max(0, +(totalPayableGross - totalDisbursed).toFixed(2));

    return res.json({
      success: true,
      data: {
        totalPayableGross: +totalPayableGross.toFixed(2),
        totalDisbursed: +totalDisbursed.toFixed(2),
        pendingBalance,
        totalLitresCollected: +totalLitresCollected.toFixed(1),
        perFarmer,
        perPeriod,
      },
    });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('payments error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/payments/disburse-all-pending
// PREVIEW ONLY. Creates Simulated payment rows plus PaymentAllocation rows
// with settled amount 0 (documented below). It MUST NOT reduce pending:
// pending-summary subtracts only allocations whose payment is Completed,
// so Simulated rows and their zero allocations leave every pending balance
// untouched. No bank transfer, UTR, or notification is sent.
paymentsRouter.post('/disburse-all-pending', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const farmers = await db.farmer.findMany();
    const collections = await db.milkCollectionRecord.findMany();
    const allocations = await db.paymentAllocation.findMany();
    const completedPayments = await db.paymentTransaction.findMany({
      where: { status: 'Completed' },
      select: { id: true },
    });
    const completedIds = new Set(completedPayments.map((p: any) => p.id));
    const existingPayments = await db.paymentTransaction.findMany({
      where: { partyType: 'Farmer' },
    });

    const dateStr = new Date().toISOString().split('T')[0];
    const simulations: any[] = [];

    await db.$transaction(async (tx: any) => {
      for (const f of farmers) {
        const farmerCollections = collections.filter((c: any) => c.farmerId === f.farmerCode || c.farmerId === f.id);
        const totalEarned = farmerCollections.reduce((acc: number, c: any) => acc + c.payableAmount, 0);
        // Settled only via Completed-payment allocations for THIS farmer.
        const totalSettled = allocations
          .filter((a: any) => a.farmerId === f.farmerCode && completedIds.has(a.paymentId))
          .reduce((acc: number, a: any) => acc + a.amount, 0);

        const netDue = Math.max(0, +(totalEarned - totalSettled).toFixed(2));
        const alreadySimulatedToday = existingPayments.some((p: any) =>
          p.status === 'Simulated'
          && p.paymentDate === dateStr
          && (p.recipientName.includes(f.name) || p.recipientName.includes(f.farmerCode))
        );
        if (netDue > 0 && !alreadySimulatedToday) {
          const totalLitres = farmerCollections.reduce((acc: number, c: any) => acc + c.quantityLitres, 0);
          // Per-period breakdown for the zero-amount allocation rows.
          const byPeriod = new Map<string, number>();
          for (const c of farmerCollections) {
            const period = c.period || periodFromDate(c.date);
            byPeriod.set(period, (byPeriod.get(period) || 0) + c.payableAmount);
          }

          const txn = await tx.paymentTransaction.create({
            data: {
              tenantId,
              transactionRef: `SIM-PAYOUT-${dateStr}-${f.farmerCode}`,
              recipientName: `${f.name} (${f.farmerCode})`,
              partyType: 'Farmer',
              milkLitres: totalLitres,
              amount: netDue,
              paymentDate: dateStr,
              paymentMethod: 'Direct Bank IMPS',
              status: 'Simulated',
              settlementStatus: 'Pending',
              farmerId: f.farmerCode,
              notes: 'DEMO SIMULATION ONLY: preview, no bank transfer, UTR, or notification was sent. Allocations are amount 0 and do not reduce pending.',
            },
          });
          // Zero-amount allocations: they record WHICH farmer/periods this
          // preview covers without settling anything.
          for (const [period] of byPeriod) {
            await tx.paymentAllocation.create({
              data: { tenantId, paymentId: txn.id, farmerId: f.farmerCode, period, amount: 0 },
            });
          }
          simulations.push(txn);
        }
      }

      if (simulations.length > 0) {
        const totalAmountSimulated = simulations.reduce((acc: number, d: any) => acc + d.amount, 0);
        await audit(tx, {
          userName: 'Authenticated Finance Operator',
          userRole: 'Authorized Finance Role',
          module: 'Banking & Payouts',
          action: 'BATCH_PAYOUT_SIMULATION',
          recordId: `BATCH-SIM-${dateStr}`,
          description: `Created ${simulations.length} synthetic payout preview(s). No bank settlement occurred. Total preview: ₹${totalAmountSimulated.toLocaleString('en-IN')}`,
          financialImpact: `₹${totalAmountSimulated.toLocaleString('en-IN')} simulated; no funds moved`,
        });
      }
    });

    broadcastSSE('BATCH_PAYOUT_SIMULATED', {
      count: simulations.length,
      totalAmount: simulations.reduce((acc: number, d: any) => acc + d.amount, 0),
    });

    return res.json({
      success: true,
      simulationOnly: true,
      message: 'Payout simulation recorded. No bank transfer, UTR, or notification was sent. Pending balances are unchanged.',
      simulatedCount: simulations.length,
      totalAmountSimulated: simulations.reduce((acc: number, d: any) => acc + d.amount, 0),
      simulations,
    });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('payments error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/payments/:id/settle
// Settles a Pending (or Failed — retry) payment through the configured
// payment provider. Requires payments:settle (Finance Manager / CEO).
//
// BENEFICIARY (fail-closed, provider-independent): when the payment
// resolves to a farmer, a verified active BankAccount is REQUIRED. The
// caller may pass bankAccountId (it must belong to that farmer AND be
// verified AND active) or omit it, in which case the farmer's single
// active verified account is used. Any other case is a 400 naming the
// problem — no payout is attempted without a verified beneficiary.
// Payments with no resolvable farmer have no beneficiary requirement;
// a bankAccountId passed for one is forwarded to the provider as-is.
// The resolved account id is passed to the provider as
// opts.beneficiaryId and recorded on the PaymentSettlement row.
//
// STATE MACHINE: Pending -> Processing -> Completed / Failed (and
// Failed -> Pending retry via a fresh settle). A provider result of
// 'settled' completes the payment in ONE transaction (settlement row,
// payment Completed + Settled + provider/providerRef/UTR + reconciledAt,
// PaymentAllocation rows, audit entry). Any other non-error provider
// status ('queued', 'processing', 'pending', ...) records a Processing
// settlement, marks the payment Processing, creates NO allocations
// (money has not settled — pending is unchanged), and returns 202; the
// verified webhook completes or fails it. Re-settling a Processing
// payment is a 409 ('settlement already in progress'); a Failed payment
// may be re-settled. The provider is the StubProvider unless
// PAYMENT_PROVIDER is configured — no real money moves on stub.
paymentsRouter.post('/:id/settle', requirePermission('payments:settle'), async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const { id } = req.params;
    const { provider, providerRef, utr, amount, bankAccountId } = req.body;

    const payment = await db.paymentTransaction.findFirst({
      where: { OR: [{ id }, { transactionRef: id }] },
    });
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment not found.' });
    }
    if (payment.status === 'Completed') {
      return res.status(409).json({ success: false, message: 'Payment is already settled.' });
    }
    if (payment.status === 'Simulated') {
      return res.status(409).json({ success: false, message: 'A simulated preview cannot be settled. Create a real Pending payment first.' });
    }
    if (payment.status === 'Processing') {
      return res.status(409).json({ success: false, message: 'Settlement already in progress for this payment. Wait for the provider webhook to complete or fail it before retrying.' });
    }

    const settleAmount = amount === undefined ? payment.amount : Number(amount);
    if (!Number.isFinite(settleAmount) || settleAmount <= 0) {
      return res.status(400).json({ success: false, message: 'A positive settlement amount is required.' });
    }
    if (settleAmount > payment.amount) {
      return res.status(400).json({ success: false, message: 'Settlement amount cannot exceed the payment amount.' });
    }

    // --- Beneficiary resolution (before any provider call) ---
    const farmerCode = await resolveFarmerCode(db, payment);
    const requestedAccountId = typeof bankAccountId === 'string' && bankAccountId.trim() ? bankAccountId.trim() : null;
    let beneficiaryAccountId: string | null = null;
    if (farmerCode) {
      if (requestedAccountId) {
        const account = await db.bankAccount.findUnique({ where: { id: requestedAccountId } });
        if (!account) {
          return res.status(400).json({ success: false, message: 'The specified bank account does not exist.' });
        }
        if (account.farmerId !== farmerCode) {
          return res.status(400).json({ success: false, message: `The specified bank account belongs to another farmer (${account.farmerId}), not ${farmerCode}.` });
        }
        if (account.verificationStatus !== 'Verified') {
          return res.status(400).json({ success: false, message: `The specified bank account is not verified (status: ${account.verificationStatus}). Verify it before settling.` });
        }
        if (!account.isActive) {
          return res.status(400).json({ success: false, message: 'The specified bank account is deactivated. Verify an active account before settling.' });
        }
        beneficiaryAccountId = account.id;
      } else {
        const verified = await db.bankAccount.findMany({
          where: { farmerId: farmerCode, verificationStatus: 'Verified', isActive: true },
        });
        if (verified.length === 0) {
          return res.status(400).json({ success: false, message: `No verified bank account is registered for farmer ${farmerCode}. Add a bank account and verify it before settling this payment.` });
        }
        if (verified.length > 1) {
          return res.status(400).json({ success: false, message: `Farmer ${farmerCode} has more than one verified active bank account. Pass an explicit bankAccountId to choose which one to pay.` });
        }
        beneficiaryAccountId = verified[0].id;
      }
    } else if (requestedAccountId) {
      // No resolvable farmer: beneficiary is optional; forward as given.
      beneficiaryAccountId = requestedAccountId;
    }

    let providerResult: { providerRef: string; utr: string; status: string };
    let providerName = '';
    try {
      const providerClient = getPaymentProvider();
      providerName = providerClient.name;
      providerResult = await providerClient.settle(
        payment.transactionRef,
        settleAmount,
        beneficiaryAccountId ? { beneficiaryId: beneficiaryAccountId } : undefined,
      );
    } catch (err: any) {
      return res.status(502).json({
        success: false,
        message: err?.message || 'Payment provider unavailable; settlement not recorded.',
      });
    }

    // SECURITY: with a live (non-stub) provider the provider's own result
    // is authoritative. Client-supplied `provider`, `providerRef` and `utr`
    // are IGNORED so a caller cannot forge settlement references or make a
    // payout look like it came from another provider. The stub keeps the
    // old behaviour (a client-supplied label is allowed) for local dev only.
    const isLiveProvider = providerName !== 'stub';
    const finalProvider = isLiveProvider
      ? providerName
      : (typeof provider === 'string' && provider.trim() ? provider.trim() : getPaymentProviderName());
    const finalProviderRef = isLiveProvider
      ? providerResult.providerRef
      : (typeof providerRef === 'string' && providerRef.trim() ? providerRef.trim() : providerResult.providerRef);
    const finalUtr = isLiveProvider
      ? providerResult.utr
      : (typeof utr === 'string' && utr.trim() ? utr.trim() : providerResult.utr);

    // --- Async provider result: payout accepted, not settled yet. ---
    // Record Processing, create NO allocations (pending is unchanged —
    // pending-summary only subtracts allocations of Completed payments),
    // and let the verified webhook complete or fail it.
    if (providerResult.status !== 'settled') {
      const processing = await db.$transaction(async (tx: any) => {
        const settlement = await tx.paymentSettlement.upsert({
          where: { paymentId: payment.id },
          update: {
            provider: finalProvider,
            providerRef: finalProviderRef,
            utr: finalUtr || null,
            amount: settleAmount,
            status: 'Processing',
            bankAccountId: beneficiaryAccountId,
          },
          create: {
            tenantId,
            settlementRef: `STL-${crypto.randomUUID()}`,
            paymentId: payment.id,
            provider: finalProvider,
            providerRef: finalProviderRef,
            utr: finalUtr || null,
            amount: settleAmount,
            status: 'Processing',
            bankAccountId: beneficiaryAccountId,
          },
        });
        const updated = await tx.paymentTransaction.update({
          where: { id: payment.id },
          data: {
            status: 'Processing',
            settlementStatus: 'Processing',
            provider: finalProvider,
            providerRef: finalProviderRef,
            utr: finalUtr || null,
          },
        });
        await audit(tx, {
          userName: req.user?.name || 'Finance Operator',
          userRole: req.user?.role || 'Finance Manager',
          module: 'Banking & Payouts',
          action: 'PAYMENT_PROCESSING',
          recordId: payment.transactionRef,
          description: `Payout ${payment.transactionRef} (₹${settleAmount}) accepted by ${finalProvider} (status: ${providerResult.status}). Awaiting webhook completion; no money has settled yet.`,
          financialImpact: `₹${settleAmount.toLocaleString('en-IN')} in flight; not settled`,
        });
        return { settlement, updated };
      });

      broadcastSSE('PAYMENT_PROCESSING', processing.updated);
      return res.status(202).json({
        success: true,
        message: `Payout accepted by ${finalProvider} (provider status: ${providerResult.status}). The payment is Processing — completion arrives via the verified webhook. Do not re-settle; the payout already exists at the provider.`,
        data: processing.updated,
        settlement: processing.settlement,
        allocations: [],
      });
    }

    const result = await db.$transaction(async (tx: any) => {
      // Upsert (not create): a Failed payment being re-settled already has
      // a Failed settlement row, and re-settling must replace it, not 409.
      const settlement = await tx.paymentSettlement.upsert({
        where: { paymentId: payment.id },
        update: {
          provider: finalProvider,
          providerRef: finalProviderRef,
          utr: finalUtr,
          amount: settleAmount,
          status: 'Settled',
          bankAccountId: beneficiaryAccountId,
        },
        create: {
          tenantId,
          settlementRef: `STL-${crypto.randomUUID()}`,
          paymentId: payment.id,
          provider: finalProvider,
          providerRef: finalProviderRef,
          utr: finalUtr,
          amount: settleAmount,
          status: 'Settled',
          bankAccountId: beneficiaryAccountId,
        },
      });
      const updated = await tx.paymentTransaction.update({
        where: { id: payment.id },
        data: {
          status: 'Completed',
          settlementStatus: 'Settled',
          provider: finalProvider,
          providerRef: finalProviderRef,
          utr: finalUtr,
          reconciledAt: new Date(),
        },
      });
      const targets = await resolveAllocationTargets(tx, payment);
      const allocations = [];
      for (const target of targets) {
        allocations.push(await tx.paymentAllocation.create({
          data: {
            tenantId,
            paymentId: payment.id,
            farmerId: target.farmerId,
            period: target.period,
            amount: settleAmount,
            ...(target.collectionId ? { collectionId: target.collectionId } : {}),
          },
        }));
      }
      await audit(tx, {
        userName: req.user?.name || 'Finance Operator',
        userRole: req.user?.role || 'Finance Manager',
        module: 'Banking & Payouts',
        action: 'PAYMENT_SETTLED',
        recordId: payment.transactionRef,
        description: `Settled payment ${payment.transactionRef} (₹${settleAmount}) via ${finalProvider}, UTR ${finalUtr}.`,
        financialImpact: `₹${settleAmount.toLocaleString('en-IN')} settled`,
      });
      return { settlement, updated, allocations };
    });

    broadcastSSE('PAYMENT_SETTLED', result.updated);
    return res.json({
      success: true,
      message: 'Payment settled.',
      data: result.updated,
      settlement: result.settlement,
      allocations: result.allocations,
    });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('payments error:', error);
    if (error?.code === 'P2002') {
      return res.status(409).json({ success: false, message: 'This payment already has a settlement.' });
    }
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

function getPaymentProviderName(): string {
  return (process.env.PAYMENT_PROVIDER || 'stub').trim().toLowerCase() || 'stub';
}

// POST /api/v1/payments/webhook
// Webhook endpoint for RazorpayX, Cashfree Payouts, or Banking API Callbacks.
// Verification is fail-closed and happens BEFORE anything is recorded:
// verifyPaymentWebhook() (server/src/payments/webhook.ts) picks the scheme
// from PAYMENT_PROVIDER — RazorpayX x-razorpay-signature with
// RAZORPAYX_WEBHOOK_SECRET, Cashfree x-cf-signature with
// CASHFREE_CLIENT_SECRET, otherwise the legacy shared PAYMENT_WEBHOOK_SECRET
// HMAC. Missing secret -> 503, missing/invalid signature -> 401.
// The webhook log is upserted by eventId: a replay returns 200
// {replayed:true} with NO double-settle. A payment is marked Completed only
// when the matching PaymentTransaction exists, the event indicates the
// payout was processed, AND the payment is Pending or Processing;
// settlement + allocations are created in the same transaction as the
// status change. A failed/rejected event for a Processing payment marks
// the payment and its settlement row Failed (never settled, never left
// stuck in Processing); a Failed payment is then re-settled deliberately
// via /:id/settle, never re-completed by a later webhook.
paymentsRouter.post('/webhook', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    // Verify FIRST: no log row, no settlement, no state change on failure.
    const verification = verifyPaymentWebhook(req);
    if (!verification.ok) {
      return res.status(verification.status).json({ success: false, message: verification.message });
    }
    // The gateway recorded is the VERIFIED provider, never an
    // attacker-controlled payload field (except on the legacy generic path,
    // where the payload's gateway label is kept for backwards compatibility).
    const payload = req.body || {};
    const verifiedGateway =
      verification.provider === 'razorpayx' ? 'RazorpayX'
      : verification.provider === 'cashfree' ? 'Cashfree'
      : (payload.gateway || 'RazorpayX');

    const eventType = payload.event || payload.type || 'payout.processed';
    const eventId =
      payload.id ||
      payload.eventId ||
      payload?.data?.transferId ||
      payload?.transferId ||
      payload?.data?.referenceId ||
      `EVT-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

    // Replay guard: an already-processed eventId is acknowledged, not re-applied.
    const existingLog = await db.paymentWebhookLog.findFirst({ where: { eventId } });
    if (existingLog && existingLog.status === 'Processed') {
      return res.status(200).json({ success: true, replayed: true, message: 'Webhook event already processed.', eventId });
    }

    const eventText = `${eventType} ${String(payload.status || '')} ${String(payload?.data?.status || '')}`.toLowerCase();
    const indicatesProcessed =
      eventText.includes('processed') ||
      eventText.includes('success') ||
      eventText.includes('completed') ||
      eventText.includes('paid');
    // A terminal failure: never settle on it, and never leave a payout
    // that the provider failed stuck in Processing.
    const indicatesFailed =
      eventText.includes('failed') ||
      eventText.includes('rejected') ||
      eventText.includes('reversed');

    const txnRef =
      payload?.payload?.payout?.entity?.reference_id ||
      payload?.data?.referenceId ||
      payload?.referenceId ||
      payload?.reference_id;
    const providerRef =
      payload?.payload?.payout?.entity?.id ||
      payload?.data?.transferId ||
      payload?.data?.providerRef ||
      payload?.providerRef;
    const utr =
      payload?.payload?.payout?.entity?.utr ||
      payload?.data?.utr ||
      payload?.utr;

    let settledPayment: any = null;
    let failedPayment: any = null;

    await db.$transaction(async (tx: any) => {
      await tx.paymentWebhookLog.upsert({
        where: { eventId },
        update: { status: 'Processed', payloadJson: JSON.stringify(payload), signatureVerified: true },
        create: {
          tenantId,
          eventId,
          gateway: verifiedGateway,
          eventType,
          payloadJson: JSON.stringify(payload),
          signatureVerified: true,
          status: 'Processed',
        },
      });

      // Only settle when the matching payment exists, the event says
      // processed, AND the payment is still awaiting settlement
      // (Pending, or Processing after an async settle). A Failed payment
      // is never re-completed by a webhook — it is re-settled deliberately
      // via /:id/settle.
      if (txnRef && indicatesProcessed) {
        const payment = await tx.paymentTransaction.findFirst({ where: { transactionRef: txnRef } });
        if (payment && (payment.status === 'Pending' || payment.status === 'Processing')) {
          const settleAmount = payment.amount;
          const settlementRef = `STL-${crypto.randomUUID()}`;
          await tx.paymentSettlement.upsert({
            where: { paymentId: payment.id },
            update: {
              provider: verifiedGateway,
              providerRef: providerRef ? String(providerRef) : null,
              utr: utr ? String(utr) : null,
              amount: settleAmount,
              status: 'Settled',
            },
            create: {
              tenantId,
              settlementRef,
              paymentId: payment.id,
              provider: verifiedGateway,
              providerRef: providerRef ? String(providerRef) : null,
              utr: utr ? String(utr) : null,
              amount: settleAmount,
              status: 'Settled',
            },
          });
          settledPayment = await tx.paymentTransaction.update({
            where: { id: payment.id },
            data: {
              status: 'Completed',
              settlementStatus: 'Settled',
              provider: verifiedGateway,
              providerRef: providerRef ? String(providerRef) : null,
              utr: utr ? String(utr) : null,
              reconciledAt: new Date(),
            },
          });
          // Allocations in the same transaction as the settlement.
          // resolveAllocationTargets reads via the main client; targets are
          // derived from the payment row itself, which is already loaded.
          const targets = await resolveAllocationTargets(tx, payment);
          for (const target of targets) {
            await tx.paymentAllocation.create({
              data: {
                tenantId,
                paymentId: payment.id,
                farmerId: target.farmerId,
                period: target.period,
                amount: settleAmount,
                ...(target.collectionId ? { collectionId: target.collectionId } : {}),
              },
            });
          }
        } else if (payment && payment.status === 'Completed') {
          // Already settled (e.g. via /:id/settle): log only, no double-settle.
          settledPayment = payment;
        }
      }

      // A failed/rejected event for a Processing payment: fail it outright
      // — payment Failed, settlement row Failed, no allocations. The
      // payment can then be re-settled deliberately via /:id/settle.
      // (A failed event for a Pending payment has no payout in flight, so
      // there is nothing to fail; it is logged only.)
      if (txnRef && indicatesFailed && !indicatesProcessed) {
        const payment = await tx.paymentTransaction.findFirst({ where: { transactionRef: txnRef } });
        if (payment && payment.status === 'Processing') {
          await tx.paymentSettlement.upsert({
            where: { paymentId: payment.id },
            update: {
              provider: verifiedGateway,
              providerRef: providerRef ? String(providerRef) : undefined,
              utr: utr ? String(utr) : undefined,
              status: 'Failed',
            },
            create: {
              tenantId,
              settlementRef: `STL-${crypto.randomUUID()}`,
              paymentId: payment.id,
              provider: verifiedGateway,
              providerRef: providerRef ? String(providerRef) : null,
              utr: utr ? String(utr) : null,
              amount: payment.amount,
              status: 'Failed',
            },
          });
          failedPayment = await tx.paymentTransaction.update({
            where: { id: payment.id },
            data: { status: 'Failed', settlementStatus: 'Failed' },
          });
        }
      }
    });

    broadcastSSE('PAYMENT_WEBHOOK', { eventType, eventId, signatureVerified: true });

    return res.status(200).json({
      success: true,
      message: settledPayment
        ? 'Webhook received & payment settled'
        : failedPayment
          ? 'Webhook received & payment marked failed'
          : 'Webhook received & processed',
      eventId,
      settled: Boolean(settledPayment),
      failed: Boolean(failedPayment),
    });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('payments error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/payments/webhook-logs
paymentsRouter.get('/webhook-logs', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const logs = await db.paymentWebhookLog.findMany({
      take: 20,
      orderBy: { createdAt: 'desc' },
    });
    return res.json({ success: true, data: logs });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('payments error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});
