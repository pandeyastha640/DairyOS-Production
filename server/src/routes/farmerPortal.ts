import { Router, Response } from 'express';
import { prisma } from '../prisma';
import { AuthenticatedRequest } from '../middleware/auth';

export const farmerPortalRouter = Router();

// Farmer portal (R1 Auth): only for users with farmerCode set on their
// account. EVERY query is scoped to that farmerCode; there is no
// request-supplied farmer identifier. 403 otherwise (including Farmer-role
// users whose account has no farmerCode linked yet).
function requireFarmerCode(req: AuthenticatedRequest, res: Response): string | null {
  const farmerCode = req.user?.farmerCode;
  if (!farmerCode) {
    res.status(403).json({
      success: false,
      message: 'This portal is only available to farmer accounts linked to a farmer record.',
    });
    return null;
  }
  return farmerCode;
}

// GET /api/v1/farmer/me
farmerPortalRouter.get('/me', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const farmerCode = requireFarmerCode(req, res);
    if (!farmerCode) return;
    const farmer = await prisma.farmer.findUnique({ where: { farmerCode } });
    if (!farmer) {
      return res.status(404).json({ success: false, message: 'Farmer record not found for this account.' });
    }
    return res.json({ success: true, data: farmer });
  } catch (error: any) {
    console.error('farmerPortal error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/farmer/collections — only this farmer's collections.
farmerPortalRouter.get('/collections', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const farmerCode = requireFarmerCode(req, res);
    if (!farmerCode) return;
    const collections = await prisma.milkCollectionRecord.findMany({
      where: { farmerId: farmerCode },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const totalLitres = collections.reduce((acc: number, c: any) => acc + c.quantityLitres, 0);
    const totalPayable = collections.reduce((acc: number, c: any) => acc + c.payableAmount, 0);
    return res.json({
      success: true,
      count: collections.length,
      summary: { totalLitres: +totalLitres.toFixed(1), totalPayable: Math.round(totalPayable) },
      data: collections,
    });
  } catch (error: any) {
    console.error('farmerPortal error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// GET /api/v1/farmer/payments — only this farmer's payments.
// Scoped by farmerId, plus legacy auto-created payments that carry no
// farmerId but name the farmer as "Name (FARM-xxx)" in recipientName.
// Both match ONLY this account's farmerCode.
farmerPortalRouter.get('/payments', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const farmerCode = requireFarmerCode(req, res);
    if (!farmerCode) return;
    const payments = await prisma.paymentTransaction.findMany({
      where: {
        OR: [
          { farmerId: farmerCode },
          { recipientName: { contains: `(${farmerCode})` } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return res.json({ success: true, count: payments.length, data: payments });
  } catch (error: any) {
    console.error('farmerPortal error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});
