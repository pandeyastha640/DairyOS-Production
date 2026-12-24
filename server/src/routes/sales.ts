import { Router, Request, Response } from 'express';
import { getTenantDb } from '../tenant';
import type { AuthenticatedRequest } from '../middleware/auth';
import { requirePermission, normalizeRole } from '../permissions';

export const salesRouter = Router();

// GET /api/v1/sales/orders
salesRouter.get('/orders', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const orders = await db.salesOrder.findMany({
      orderBy: { createdAt: 'desc' },
    });
    return res.json({ success: true, count: orders.length, data: orders });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('sales error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// POST /api/v1/sales/orders
// Validation is fail-closed: quantities/rates must be finite positive
// numbers (a NaN from Number() coercion is 400, never 500); `date` must be
// YYYY-MM-DD; `channel`, `paymentStatus` and `fulfillmentStatus` must be
// values the app actually uses; and the total is ALWAYS computed server-
// side as quantityUnits * unitRate — a client-supplied totalAmount is
// ignored and can never override it.
const SALES_CHANNELS = [
  'Distributor',
  'Retail',
  'Retail Supermarket',
  'Direct',
  'Direct Consumer',
  'Online',
  'Wholesale',
  'Institutional / Horeca',
] as const;
const SALES_PAYMENT_STATUSES = ['Pending', 'Paid', 'Partially Paid'] as const;
const SALES_FULFILLMENT_STATUSES = [
  'Pending Dispatch',
  'Dispatched',
  'Dispatched / In Transit',
  'Delivered',
] as const;

salesRouter.post('/orders', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const {
      orderNumber,
      date = new Date().toISOString().split('T')[0],
      customerName,
      channel = 'Distributor',
      product,
      quantityUnits,
      unitRate,
      paymentStatus = 'Pending',
      fulfillmentStatus = 'Pending Dispatch',
    } = req.body;

    if (typeof customerName !== 'string' || !customerName.trim() || typeof product !== 'string' || !product.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Missing mandatory sales order fields: customerName, product, quantityUnits, unitRate',
      });
    }

    const parsedQuantity = Number(quantityUnits);
    const parsedRate = Number(unitRate);
    if (!Number.isFinite(parsedQuantity) || parsedQuantity <= 0 || !Number.isFinite(parsedRate) || parsedRate <= 0) {
      return res.status(400).json({
        success: false,
        message: 'quantityUnits and unitRate must be positive numbers.',
      });
    }

    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
      return res.status(400).json({
        success: false,
        message: 'date must use YYYY-MM-DD.',
      });
    }
    if (typeof channel !== 'string' || !(SALES_CHANNELS as readonly string[]).includes(channel)) {
      return res.status(400).json({
        success: false,
        message: `channel must be one of: ${SALES_CHANNELS.join(', ')}.`,
      });
    }
    if (typeof paymentStatus !== 'string' || !(SALES_PAYMENT_STATUSES as readonly string[]).includes(paymentStatus)) {
      return res.status(400).json({
        success: false,
        message: `paymentStatus must be one of: ${SALES_PAYMENT_STATUSES.join(', ')}.`,
      });
    }
    if (typeof fulfillmentStatus !== 'string' || !(SALES_FULFILLMENT_STATUSES as readonly string[]).includes(fulfillmentStatus)) {
      return res.status(400).json({
        success: false,
        message: `fulfillmentStatus must be one of: ${SALES_FULFILLMENT_STATUSES.join(', ')}.`,
      });
    }
    if (orderNumber !== undefined && typeof orderNumber !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'orderNumber must be text.',
      });
    }

    const assignedOrderNumber = orderNumber || `SO-${Date.now().toString().slice(-6)}`;
    // Server-computed total: any client-supplied totalAmount is ignored.
    const calculatedTotal = parsedQuantity * parsedRate;

    const order = await db.salesOrder.create({
      data: {
        tenantId,
        orderNumber: assignedOrderNumber,
        date,
        customerName,
        channel,
        product,
        quantityUnits: parsedQuantity,
        unitRate: parsedRate,
        totalAmount: calculatedTotal,
        paymentStatus,
        fulfillmentStatus,
      },
    });

    // Write audit entry
    await db.auditLogEntry.create({
      data: {
        tenantId,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        userName: 'Sales Officer',
        userRole: 'Commercial Sales',
        module: 'Sales & Invoicing',
        action: 'ORDER_CREATED',
        recordId: assignedOrderNumber,
        description: `Logged sales order ${assignedOrderNumber} for ${customerName} (${channel}): ${quantityUnits} units ${product}`,
        financialImpact: `+₹${calculatedTotal.toLocaleString('en-IN')} revenue`,
        severity: 'info',
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Sales order recorded successfully',
      data: order,
    });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('sales error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// Seller + GST configuration live in SystemSetting (R1 schema), NOT in code.
// Keys: seller.legalName, seller.gstin, seller.fssaiLicense, seller.address,
// seller.contact, seller.stateCode, seller.state,
// gst.rate.ghee, gst.rate.milk, gst.rate.paneer, gst.rate.default.
// GST output is UNVERIFIED (gstUnverified: true) until a tax review confirms
// the rates / place-of-supply treatment; sellerConfigured is false until the
// seller keys are present.
async function getSellerSettings(db: any): Promise<Record<string, string>> {
  const settings = await db.systemSetting.findMany({
    where: { key: { in: [
      'seller.legalName', 'seller.gstin', 'seller.fssaiLicense', 'seller.address', 'seller.contact',
      'seller.stateCode', 'seller.state',
      'gst.rate.ghee', 'gst.rate.milk', 'gst.rate.paneer', 'gst.rate.default',
    ] } },
  });
  const map: Record<string, string> = {};
  for (const s of settings) map[s.key] = s.value;
  return map;
}

function gstRateForProduct(product: string, settings: Record<string, string>): { hsnCode: string; gstRate: number } {
  const pLower = product.toLowerCase();
  const parse = (key: string, fallback: number): number => {
    const v = Number(settings[key]);
    return Number.isFinite(v) && v >= 0 && v < 1 ? v : fallback;
  };
  if (pLower.includes('ghee') || pLower.includes('butter')) {
    return { hsnCode: '0405', gstRate: parse('gst.rate.ghee', 0.12) };
  }
  if (pLower.includes('paneer') || pLower.includes('cheese')) {
    return { hsnCode: '0406', gstRate: parse('gst.rate.paneer', 0.05) };
  }
  if (pLower.includes('powder')) {
    return { hsnCode: '0402', gstRate: parse('gst.rate.default', 0.05) };
  }
  return { hsnCode: '0401', gstRate: parse('gst.rate.milk', 0.05) };
}

// GET /api/v1/sales/orders/:id/invoice
// 404 if the order does not exist. The fabricated-order fallback that used
// to auto-create a fixed example order has been DELETED entirely.
//
// GST model (UNVERIFIED — see gstUnverified): order.totalAmount is treated
// as the GST-INCLUSIVE gross for the single line. The taxable value is
// total / (1 + rate), tax = total - taxable. Intra-state sales split the
// tax equally into CGST + SGST; inter-state sales charge the full rate as
// IGST. Place of supply comes from the buyer state: pass
// ?buyerState=<name>&buyerStateCode=<2-digit code> (and optionally
// buyerGstin=<GSTIN>); the seller state comes from SystemSetting
// seller.stateCode. When either state code is missing the sale is treated
// as intra-state and a warning is returned — confirm the buyer state
// before issuing an inter-state invoice. No GST compliance is claimed.
salesRouter.get('/orders/:id/invoice', async (req: Request, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { id } = req.params;
    const order = await db.salesOrder.findFirst({
      where: { OR: [{ id }, { orderNumber: id }] },
    });

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    const settings = await getSellerSettings(db);
    const { hsnCode, gstRate } = gstRateForProduct(order.product, settings);

    const buyerState = typeof req.query.buyerState === 'string' ? req.query.buyerState.trim() : '';
    const buyerStateCode = typeof req.query.buyerStateCode === 'string' ? req.query.buyerStateCode.trim().toUpperCase() : '';
    const buyerGstin = typeof req.query.buyerGstin === 'string' ? req.query.buyerGstin.trim() : '';
    const sellerStateCode = (settings['seller.stateCode'] || '').trim().toUpperCase();
    const sellerState = (settings['seller.state'] || '').trim();

    // Inter-state only when BOTH state codes are known and differ.
    // Anything else is treated as intra-state, with a warning (see below).
    const isInterState = Boolean(sellerStateCode && buyerStateCode && sellerStateCode !== buyerStateCode);
    const placeOfSupply = buyerState || buyerStateCode || '';

    const taxableValue = +(order.totalAmount / (1 + gstRate)).toFixed(2);
    const totalGst = +(order.totalAmount - taxableValue).toFixed(2);
    let cgst = 0;
    let sgst = 0;
    let igst = 0;
    if (isInterState) {
      igst = totalGst;
    } else {
      // Split so cgst + sgst === totalGst exactly (no 1-paise drift).
      cgst = +(totalGst / 2).toFixed(2);
      sgst = +(totalGst - cgst).toFixed(2);
    }
    // Round-off: residual between the rounded components and the gross.
    // Whole-rupee rounding of the grand total is NOT applied — that is a
    // CA decision (see docs/GST_CA_CHECKLIST.md). Normally 0.00.
    const roundOff = +(taxableValue + cgst + sgst + igst - order.totalAmount).toFixed(2);

    const sellerConfigured = Boolean(settings['seller.legalName']?.trim() && settings['seller.gstin']?.trim());

    const warnings: string[] = [];
    if (!sellerConfigured) {
      warnings.push('Seller legal name / GSTIN are not configured in SystemSetting seller.* — do not issue this as a tax invoice until they are set.');
    }
    if (!buyerStateCode) {
      warnings.push('Buyer state / place of supply was not supplied — treated as intra-state (CGST + SGST). Confirm the buyer state before issuing; an inter-state sale must charge IGST instead.');
    } else if (!sellerStateCode) {
      warnings.push('Seller state code (seller.stateCode) is not configured — inter-state treatment cannot be determined. Set it in SystemSetting before issuing an inter-state invoice.');
    }
    warnings.push('GST treatment is unverified: rates, HSN codes and place of supply must be confirmed with a Chartered Accountant before a live invoice is issued.');

    const invoicePayload = {
      invoiceNumber: `INV-${order.orderNumber.replace(/[^0-9]/g, '') || '2026-001'}`,
      invoiceDate: order.date,
      orderNumber: order.orderNumber,
      // D7 — portal-issued GST numbers, recorded ONLY. These are the
      // numbers the GST portal issued for this order, typed in by an
      // authorised user; the ERP generates none of them. Null until
      // recorded (see PATCH /orders/:id/portal-numbers).
      portalNumbers: {
        ewayBillNo: order.ewayBillNo ?? null,
        ewayBillDate: order.ewayBillDate ?? null,
        einvoiceIrn: order.einvoiceIrn ?? null,
        einvoiceAckNo: order.einvoiceAckNo ?? null,
        einvoiceAckDate: order.einvoiceAckDate ?? null,
      },
      taxTreatment: isInterState ? 'inter-state' : 'intra-state',
      placeOfSupply,
      seller: {
        legalName: settings['seller.legalName'] || '',
        fssaiLicense: settings['seller.fssaiLicense'] || '',
        gstin: settings['seller.gstin'] || '',
        plantAddress: settings['seller.address'] || '',
        contact: settings['seller.contact'] || '',
        state: sellerState,
        stateCode: sellerStateCode,
      },
      buyer: {
        customerName: order.customerName,
        channel: order.channel,
        state: buyerState,
        stateCode: buyerStateCode,
        gstin: buyerGstin,
        placeOfSupply,
      },
      lineItems: [
        {
          itemNo: 1,
          description: order.product,
          hsnCode,
          gstRatePct: +(gstRate * 100).toFixed(2),
          quantity: order.quantityUnits,
          unit: 'Units / Packets',
          unitRate: order.unitRate,
          taxableValue,
          cgstRatePct: isInterState ? 0 : +(gstRate * 50).toFixed(2),
          cgstAmount: cgst,
          sgstRatePct: isInterState ? 0 : +(gstRate * 50).toFixed(2),
          sgstAmount: sgst,
          igstRatePct: isInterState ? +(gstRate * 100).toFixed(2) : 0,
          igstAmount: igst,
          grossAmount: order.totalAmount,
        },
      ],
      totals: {
        taxableSubtotal: taxableValue,
        cgstTotal: cgst,
        sgstTotal: sgst,
        igstTotal: igst,
        totalGstAmount: totalGst,
        roundOff,
        grandTotalINR: order.totalAmount,
        paymentStatus: order.paymentStatus,
        fulfillmentStatus: order.fulfillmentStatus,
      },
      declaration: 'Certified that the particulars given above are true and correct, and the goods comply with FSSAI regulations.',
    };

    return res.json({
      success: true,
      // GST treatment is NOT verified for tax compliance; the rates come
      // from SystemSetting and must be reviewed before this invoice is used.
      gstUnverified: true,
      sellerConfigured,
      warnings,
      data: invoicePayload,
    });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('sales error:', error);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});

// PATCH /api/v1/sales/orders/:id/portal-numbers
// D7 — record GST portal-issued numbers on an existing order. RECORD-ONLY:
// the server NEVER generates an e-way bill number, an e-invoice IRN or an
// acknowledgement number; it stores verbatim what an authorised user typed
// in after obtaining the number from the GST portal. 404 if the order does
// not exist. Guarded the same way as the other sales writes: the global
// /api/v1 gate enforces authenticate + sales:write, and this route adds
// requirePermission('sales:write') plus a role check for Finance Manager /
// CEO / Admin. Body: any subset of the five fields; a field may be null to
// clear it. Each supplied value must be a non-empty string within its max
// length — anything else is 400. The change is audit-logged.
const PORTAL_NUMBER_FIELDS = [
  'ewayBillNo',
  'ewayBillDate',
  'einvoiceIrn',
  'einvoiceAckNo',
  'einvoiceAckDate',
] as const;
type PortalNumberField = (typeof PORTAL_NUMBER_FIELDS)[number];
const PORTAL_NUMBER_MAX_LENGTH: Record<PortalNumberField, number> = {
  ewayBillNo: 64,
  ewayBillDate: 32,
  einvoiceIrn: 128,
  einvoiceAckNo: 64,
  einvoiceAckDate: 32,
};
const PORTAL_NUMBER_ROLES = ['Finance Manager', 'CEO', 'Admin'];

salesRouter.patch(
  '/orders/:id/portal-numbers',
  requirePermission('sales:write'),
  async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
    try {
      const role = normalizeRole(req.user?.role || '');
      if (!PORTAL_NUMBER_ROLES.includes(role)) {
        return res.status(403).json({
          success: false,
          message: 'Only a Finance Manager, CEO or Admin may record portal-issued GST numbers.',
        });
      }

      const { id } = req.params;
      const order = await db.salesOrder.findFirst({
        where: { OR: [{ id }, { orderNumber: id }] },
      });
      if (!order) {
        return res.status(404).json({ success: false, message: 'Order not found.' });
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const unknownKeys = Object.keys(body).filter(
        (k) => !(PORTAL_NUMBER_FIELDS as readonly string[]).includes(k),
      );
      if (unknownKeys.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Unknown field(s): ${unknownKeys.join(', ')}. Only ${PORTAL_NUMBER_FIELDS.join(', ')} may be recorded.`,
        });
      }

      const updates: Partial<Record<PortalNumberField, string | null>> = {};
      for (const field of PORTAL_NUMBER_FIELDS) {
        if (!(field in body)) continue;
        const value = body[field];
        if (value === null) {
          updates[field] = null;
          continue;
        }
        if (typeof value !== 'string') {
          return res.status(400).json({ success: false, message: `${field} must be a string (the number exactly as issued by the GST portal) or null to clear it.` });
        }
        const trimmed = value.trim();
        if (!trimmed) {
          return res.status(400).json({ success: false, message: `${field} must not be empty — supply the number exactly as issued by the GST portal, or omit the field.` });
        }
        if (trimmed.length > PORTAL_NUMBER_MAX_LENGTH[field]) {
          return res.status(400).json({ success: false, message: `${field} must be at most ${PORTAL_NUMBER_MAX_LENGTH[field]} characters.` });
        }
        updates[field] = trimmed;
      }

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({
          success: false,
          message: `Supply at least one of: ${PORTAL_NUMBER_FIELDS.join(', ')}.`,
        });
      }

      const changedFields = (Object.keys(updates) as PortalNumberField[]).filter(
        (f) => (order[f] ?? null) !== updates[f],
      );

      const updated = await db.salesOrder.update({
        where: { id: order.id },
        data: updates,
      });

      await db.auditLogEntry.create({
        data: {
          tenantId,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          userName: req.user?.name || 'Finance',
          userRole: req.user?.role || role,
          module: 'Sales & Invoicing',
          action: 'PORTAL_NUMBERS_RECORDED',
          recordId: updated.orderNumber,
          description:
            `Recorded portal-issued GST numbers on order ${updated.orderNumber} ` +
            `(${(Object.keys(updates) as string[]).join(', ')}${changedFields.length ? `; changed: ${changedFields.join(', ')}` : '; no values changed'}) — ` +
            `numbers as issued by the GST portal; the ERP generated none.`,
          severity: 'info',
        },
      });

      return res.json({
        success: true,
        message: `Portal-issued GST numbers recorded on order ${updated.orderNumber}.`,
        data: {
          orderNumber: updated.orderNumber,
          portalNumbers: {
            ewayBillNo: updated.ewayBillNo ?? null,
            ewayBillDate: updated.ewayBillDate ?? null,
            einvoiceIrn: updated.einvoiceIrn ?? null,
            einvoiceAckNo: updated.einvoiceAckNo ?? null,
            einvoiceAckDate: updated.einvoiceAckDate ?? null,
          },
        },
      });
    } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
      console.error('sales error:', error);
      return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
    }
  },
);

// PATCH /api/v1/sales/orders/:id/dispatch
// 404 if the order does not exist. The fabricated-order fallback has been
// DELETED entirely. When the product matches an InventoryItem (by name),
// stock is decremented transactionally with the dispatch; if that would
// take stock negative the dispatch is refused with 409 'insufficient stock'.
// Products with no matching inventory record dispatch without a stock change.
salesRouter.patch('/orders/:id/dispatch', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const { id } = req.params;
    const { vehicleNumber = '', driverName = '' } = req.body;

    const order = await db.salesOrder.findFirst({
      where: { OR: [{ id }, { orderNumber: id }] },
    });

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    const result = await db.$transaction(async (tx: any) => {
      // Match inventory by product name (case-insensitive).
      const items = await tx.inventoryItem.findMany();
      const matched = items.find((item: any) => item.name.trim().toLowerCase() === order.product.trim().toLowerCase())
        || items.find((item: any) => item.name.trim().toLowerCase().includes(order.product.trim().toLowerCase())
          || order.product.trim().toLowerCase().includes(item.name.trim().toLowerCase()));

      let inventoryAdjusted = false;
      if (matched) {
        const newClosing = matched.closingBalance - order.quantityUnits;
        if (newClosing < 0) {
          // Thrown inside the transaction: the whole dispatch rolls back.
          const err: any = new Error('insufficient stock');
          err.statusCode = 409;
          throw err;
        }
        await tx.inventoryItem.update({
          where: { id: matched.id },
          data: {
            outward: matched.outward + order.quantityUnits,
            closingBalance: newClosing,
            totalValue: newClosing * matched.unitValue,
          },
        });
        await tx.inventoryMovement.create({
          data: {
            tenantId,
            sku: matched.sku,
            type: 'Out',
            quantity: order.quantityUnits,
            reason: `Dispatch of order ${order.orderNumber}`,
            refId: order.orderNumber,
            userName: driverName || 'Dispatch',
          },
        });
        inventoryAdjusted = true;
      }

      const dispatched = await tx.salesOrder.update({
        where: { id: order.id },
        data: { fulfillmentStatus: 'Dispatched / In Transit' },
      });

      await tx.auditLogEntry.create({
        data: {
          tenantId,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          userName: driverName || 'Logistics Driver',
          userRole: 'Logistics Driver',
          module: 'Distribution & Fleet',
          action: 'ORDER_DISPATCHED',
          recordId: dispatched.orderNumber,
          description: `Dispatched order ${dispatched.orderNumber} (${dispatched.quantityUnits}x ${dispatched.product}) on vehicle ${vehicleNumber}`,
          severity: 'info',
        },
      });

      return { dispatched, inventoryAdjusted };
    });

    return res.json({
      success: true,
      message: `Order ${result.dispatched.orderNumber} dispatched${vehicleNumber ? ` on vehicle ${vehicleNumber}` : ''}`,
      inventoryAdjusted: result.inventoryAdjusted,
      data: result.dispatched,
    });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found.' });
    }
    console.error('sales error:', error);
    if (error?.statusCode === 409 || error?.message === 'insufficient stock') {
      return res.status(409).json({ success: false, message: 'insufficient stock' });
    }
    return res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
  }
});
