import { Router, Response } from 'express';
import { getTenantDb } from '../tenant';
import { AuthenticatedRequest } from '../middleware/auth';
import { requirePermission } from '../permissions';

// Farmer bank-account (beneficiary) registry.
//
// Mounted in server/src/index.ts under
// /api/v1/farmers/:farmerCode/bank-accounts. The global /api/v1 auth gate
// maps this path to the /farmers policy (GET -> farmers:read, POST ->
// farmers:write); the write routes below additionally enforce
// farmers:write themselves, so the permission is explicit at the route.
//
// The full account number is stored server-side and is NEVER returned or
// logged — every response carries only the masked form (****1234). At
// most one account per farmer is active + Verified at a time: verifying
// one deactivates every other active account for that farmer in the same
// transaction. Deactivation keeps the record for audit; there is no
// delete endpoint. The legacy Farmer.bankAccount / Farmer.ifscCode
// string fields are untouched — this registry is additive.
// See docs/PAYMENTS.md §5.

export const bankAccountsRouter = Router({ mergeParams: true });

const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const ACCOUNT_NUMBER_REGEX = /^\d{9,18}$/;

function maskAccountNumber(accountNumber: string): string {
  return `****${accountNumber.slice(-4)}`;
}

function serialize(account: any) {
  return {
    id: account.id,
    farmerId: account.farmerId,
    accountHolderName: account.accountHolderName,
    // Masked only — the full number never leaves the server.
    accountNumberMasked: maskAccountNumber(account.accountNumber),
    ifscCode: account.ifscCode,
    verificationStatus: account.verificationStatus,
    isActive: account.isActive,
    verifiedBy: account.verifiedBy,
    verifiedAt: account.verifiedAt,
    rejectionReason: account.rejectionReason,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
  };
}

async function findFarmerOr404(req: AuthenticatedRequest, res: Response) {
  const db = getTenantDb(req);
  const farmerCode = req.params.farmerCode;
  const farmer = await db.farmer.findFirst({ where: { farmerCode } });
  if (!farmer) {
    res.status(404).json({ success: false, message: 'Farmer not found.' });
    return null;
  }
  return farmer;
}

// GET /api/v1/farmers/:farmerCode/bank-accounts — list, masked numbers.
bankAccountsRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const farmer = await findFarmerOr404(req, res);
    if (!farmer) return;
    const accounts = await db.bankAccount.findMany({
      where: { farmerId: farmer.farmerCode },
      orderBy: { createdAt: 'desc' },
    });
    return res.json({ success: true, count: accounts.length, data: accounts.map(serialize) });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('bankAccounts error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/farmers/:farmerCode/bank-accounts — add account (Unverified).
bankAccountsRouter.post('/', requirePermission('farmers:write'), async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const farmer = await findFarmerOr404(req, res);
    if (!farmer) return;

    const holderName = typeof req.body?.accountHolderName === 'string' ? req.body.accountHolderName.trim() : '';
    const accountNumber = typeof req.body?.accountNumber === 'string' ? req.body.accountNumber.replace(/\s+/g, '') : '';
    const ifscCode = typeof req.body?.ifscCode === 'string' ? req.body.ifscCode.trim().toUpperCase() : '';

    if (!holderName) {
      return res.status(400).json({ success: false, message: 'Account holder name is required.' });
    }
    if (holderName.length > 100) {
      return res.status(400).json({ success: false, message: 'Account holder name must be at most 100 characters.' });
    }
    if (!ACCOUNT_NUMBER_REGEX.test(accountNumber)) {
      return res.status(400).json({ success: false, message: 'Account number must be 9–18 digits.' });
    }
    if (!IFSC_REGEX.test(ifscCode)) {
      return res.status(400).json({ success: false, message: 'IFSC must look like SBIN0123456 (4 letters, 0, then 6 letters/digits).' });
    }

    const account = await db.bankAccount.create({
      data: {
        tenantId,
        farmerId: farmer.farmerCode,
        accountHolderName: holderName,
        accountNumber,
        ifscCode,
        verificationStatus: 'Unverified',
        isActive: true,
      },
    });
    // Never log the full account number.
    return res.status(201).json({ success: true, message: 'Bank account added. It must be verified before it can receive payouts.', data: serialize(account) });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('bankAccounts error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/farmers/:farmerCode/bank-accounts/:id/verify
// Marks the account Verified + active and deactivates every other active
// account for the farmer in the SAME transaction, so a farmer never has
// two active verified beneficiaries at once.
bankAccountsRouter.post('/:id/verify', requirePermission('farmers:write'), async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const farmer = await findFarmerOr404(req, res);
    if (!farmer) return;

    const existing = await db.bankAccount.findUnique({ where: { id: req.params.id } });
    if (!existing || existing.farmerId !== farmer.farmerCode) {
      return res.status(404).json({ success: false, message: 'Bank account not found for this farmer.' });
    }

    const verified = await db.$transaction(async (tx: any) => {
      await tx.bankAccount.updateMany({
        where: { farmerId: farmer.farmerCode, isActive: true, id: { not: existing.id } },
        data: { isActive: false },
      });
      return tx.bankAccount.update({
        where: { id: existing.id },
        data: {
          verificationStatus: 'Verified',
          isActive: true,
          verifiedBy: req.user?.name || req.user?.email || 'Unknown',
          verifiedAt: new Date(),
          rejectionReason: null,
        },
      });
    });

    return res.json({ success: true, message: 'Bank account verified. Any other active account for this farmer was deactivated.', data: serialize(verified) });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('bankAccounts error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/farmers/:farmerCode/bank-accounts/:id/deactivate
// Sets isActive false. The record is kept for audit; there is no delete.
bankAccountsRouter.post('/:id/deactivate', requirePermission('farmers:write'), async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const farmer = await findFarmerOr404(req, res);
    if (!farmer) return;

    const existing = await db.bankAccount.findUnique({ where: { id: req.params.id } });
    if (!existing || existing.farmerId !== farmer.farmerCode) {
      return res.status(404).json({ success: false, message: 'Bank account not found for this farmer.' });
    }

    const deactivated = await db.bankAccount.update({
      where: { id: existing.id },
      data: { isActive: false },
    });
    return res.json({ success: true, message: 'Bank account deactivated. The record is kept for audit.', data: serialize(deactivated) });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('bankAccounts error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});
