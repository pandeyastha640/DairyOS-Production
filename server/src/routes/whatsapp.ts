import { Router, Response } from 'express';
import { getTenantDb } from '../tenant';
import { AuthenticatedRequest } from '../middleware/auth';
import { writeAudit, genCode, today, asNumber, handleRouteError } from './svkkHelpers';

export const whatsappRouter = Router();

const ORDER_STATUSES = ['Received', 'Confirmed', 'Fulfilled'] as const;
// Forward-only transitions: Received -> Confirmed -> Fulfilled.
const NEXT_STATUS: Record<string, string> = { Received: 'Confirmed', Confirmed: 'Fulfilled' };

// GET /api/v1/whatsapp/orders — list WhatsApp orders
whatsappRouter.get('/orders', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { status, phone } = req.query;
    const where: any = {};
    if (typeof status === 'string' && status) where.status = status;
    if (typeof phone === 'string' && phone) where.phone = phone;
    const orders = await db.whatsappOrder.findMany({ where, orderBy: { createdAt: 'desc' } });
    return res.json({ success: true, count: orders.length, data: orders });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not list WhatsApp orders.');
  }
});

// POST /api/v1/whatsapp/orders — create from a WhatsApp-style payload
whatsappRouter.post('/orders', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const { customerName, phone, product, quantity, channel = 'WhatsApp' } = req.body;
    if (!customerName || typeof customerName !== 'string' || !customerName.trim()) {
      return res.status(400).json({ success: false, message: 'customerName is required.' });
    }
    if (!phone || typeof phone !== 'string' || !phone.trim()) {
      return res.status(400).json({ success: false, message: 'phone is required.' });
    }
    if (!product || typeof product !== 'string' || !product.trim()) {
      return res.status(400).json({ success: false, message: 'product is required.' });
    }
    const qty = asNumber(quantity);
    if (qty === null || !Number.isInteger(qty) || qty <= 0) {
      return res.status(400).json({ success: false, message: 'quantity must be a positive whole number.' });
    }
    const orderRef = genCode('WA');
    const created = await db.$transaction(async (tx) => {
      const row = await tx.whatsappOrder.create({
        data: {
          tenantId,
          orderRef,
          customerName: customerName.trim(),
          phone: phone.trim(),
          product: product.trim(),
          quantity: qty,
          channel,
          status: 'Received',
        },
      });
      await writeAudit(tx, req, {
        module: 'WhatsApp Orders',
        action: 'WHATSAPP_ORDER_RECEIVED',
        recordId: orderRef,
        description: `WhatsApp order ${orderRef}: ${qty} x ${product.trim()} for ${customerName.trim()} (${phone.trim()}).`,
      });
      return row;
    });
    return res.status(201).json({ success: true, data: created });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not create WhatsApp order.');
  }
});

// GET /api/v1/whatsapp/orders/:id — 404 if missing
whatsappRouter.get('/orders/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const order = await db.whatsappOrder.findFirst({
      where: { OR: [{ id: req.params.id }, { orderRef: req.params.id }] },
    });
    if (!order) return res.status(404).json({ success: false, message: 'WhatsApp order not found.' });
    return res.json({ success: true, data: order });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not load WhatsApp order.');
  }
});

// PUT /api/v1/whatsapp/orders/:id — forward-only status transitions; details editable while Received
whatsappRouter.put('/orders/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { status, customerName, phone, product, quantity } = req.body;
    const existing = await db.whatsappOrder.findFirst({
      where: { OR: [{ id: req.params.id }, { orderRef: req.params.id }] },
    });
    if (!existing) return res.status(404).json({ success: false, message: 'WhatsApp order not found.' });
    if (status !== undefined) {
      if (!ORDER_STATUSES.includes(status)) {
        return res.status(400).json({ success: false, message: `status must be one of: ${ORDER_STATUSES.join(', ')}.` });
      }
      if (status !== existing.status && NEXT_STATUS[existing.status] !== status) {
        return res.status(400).json({
          success: false,
          message: `Invalid status transition: ${existing.status} cannot move to ${status}. Expected next step: ${NEXT_STATUS[existing.status] ?? 'none — order is already Fulfilled'}.`,
        });
      }
    }
    if (quantity !== undefined) {
      const qty = asNumber(quantity);
      if (qty === null || !Number.isInteger(qty) || qty <= 0) {
        return res.status(400).json({ success: false, message: 'quantity must be a positive whole number.' });
      }
      if (existing.status !== 'Received') {
        return res.status(409).json({ success: false, message: 'Order details can only be changed while the order is Received.' });
      }
    }
    const updated = await db.$transaction(async (tx) => {
      const row = await tx.whatsappOrder.update({
        where: { id: existing.id },
        data: {
          ...(status !== undefined ? { status } : {}),
          ...(customerName !== undefined ? { customerName: String(customerName).trim() } : {}),
          ...(phone !== undefined ? { phone: String(phone).trim() } : {}),
          ...(product !== undefined ? { product: String(product).trim() } : {}),
          ...(quantity !== undefined ? { quantity: Number(quantity) } : {}),
        },
      });
      await writeAudit(tx, req, {
        module: 'WhatsApp Orders',
        action: 'WHATSAPP_ORDER_UPDATED',
        recordId: existing.orderRef,
        description: `WhatsApp order ${existing.orderRef} updated (status ${row.status}).`,
      });
      return row;
    });
    return res.json({ success: true, data: updated });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not update WhatsApp order.');
  }
});

// POST /api/v1/whatsapp/orders/:id/convert — creates a real SalesOrder from the
// WhatsApp order's own fields (customer, product, quantity) and links salesOrderId.
// No order facts are fabricated: the unit rate must come from the request body or
// from the matching ProductMaster selling price; without either, this returns 409.
whatsappRouter.post('/orders/:id/convert', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const existing = await db.whatsappOrder.findFirst({
      where: { OR: [{ id: req.params.id }, { orderRef: req.params.id }] },
    });
    if (!existing) return res.status(404).json({ success: false, message: 'WhatsApp order not found.' });
    if (existing.salesOrderId) {
      return res.status(409).json({
        success: false,
        message: `WhatsApp order ${existing.orderRef} is already linked to sales order ${existing.salesOrderId}.`,
      });
    }
    if (existing.status !== 'Confirmed') {
      return res.status(409).json({
        success: false,
        message: `Only a Confirmed WhatsApp order can be converted to a sales order. Current status: ${existing.status}.`,
      });
    }
    const bodyRate = asNumber(req.body?.unitRate);
    if (bodyRate !== null && bodyRate !== undefined && bodyRate < 0) {
      return res.status(400).json({ success: false, message: 'unitRate must be 0 or more.' });
    }
    const result = await db.$transaction(async (tx) => {
      let unitRate = bodyRate ?? null;
      let rateSource = 'request';
      if (unitRate === null) {
        const product = await tx.productMaster.findFirst({
          where: { name: { equals: existing.product, mode: 'insensitive' } },
        });
        if (product) {
          unitRate = product.sellingPrice;
          rateSource = `ProductMaster ${product.sku}`;
        }
      }
      if (unitRate === null) {
        const err: any = new Error(
          `Cannot convert ${existing.orderRef}: no unit rate is on record for "${existing.product}". Pass unitRate in the request or add the product to the catalogue first.`
        );
        err.status = 409;
        throw err;
      }
      const totalAmount = +(existing.quantity * unitRate).toFixed(2);
      const salesOrder = await tx.salesOrder.create({
        data: {
          tenantId,
          orderNumber: existing.orderRef,
          date: today(),
          customerName: existing.customerName,
          channel: 'WhatsApp',
          product: existing.product,
          quantityUnits: existing.quantity,
          unitRate,
          totalAmount,
          paymentStatus: 'Pending',
          fulfillmentStatus: 'Pending Dispatch',
        },
      });
      const updated = await tx.whatsappOrder.update({
        where: { id: existing.id },
        data: { salesOrderId: salesOrder.id },
      });
      await writeAudit(tx, req, {
        module: 'WhatsApp Orders',
        action: 'WHATSAPP_ORDER_CONVERTED',
        recordId: existing.orderRef,
        description: `Converted WhatsApp order ${existing.orderRef} to sales order ${salesOrder.orderNumber}: ${existing.quantity} x ${existing.product} @ ₹${unitRate}/unit (rate from ${rateSource}), total ₹${totalAmount.toLocaleString('en-IN')}.`,
        financialImpact: `+₹${totalAmount.toLocaleString('en-IN')} revenue`,
      });
      return { whatsappOrder: updated, salesOrder };
    });
    return res.status(201).json({ success: true, data: result });
  } catch (error: any) {
    if (error?.status === 409) {
      return res.status(409).json({ success: false, message: error.message });
    }
    return handleRouteError(res, error, 'Could not convert WhatsApp order.');
  }
});

// DELETE /api/v1/whatsapp/orders/:id — blocked once converted to a sales order
whatsappRouter.delete('/orders/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const existing = await db.whatsappOrder.findFirst({
      where: { OR: [{ id: req.params.id }, { orderRef: req.params.id }] },
    });
    if (!existing) return res.status(404).json({ success: false, message: 'WhatsApp order not found.' });
    if (existing.salesOrderId) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete ${existing.orderRef}: it is linked to sales order ${existing.salesOrderId}.`,
      });
    }
    await db.$transaction(async (tx) => {
      await tx.whatsappOrder.delete({ where: { id: existing.id } });
      await writeAudit(tx, req, {
        module: 'WhatsApp Orders',
        action: 'WHATSAPP_ORDER_DELETED',
        recordId: existing.orderRef,
        description: `Deleted WhatsApp order ${existing.orderRef} (${existing.customerName}).`,
      });
    });
    return res.json({ success: true, message: 'WhatsApp order deleted.' });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not delete WhatsApp order.');
  }
});
