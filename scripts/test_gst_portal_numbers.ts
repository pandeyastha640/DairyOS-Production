import 'dotenv/config';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import express from 'express';
import { authRouter } from '../server/src/routes/auth';
import { salesRouter } from '../server/src/routes/sales';
import { prisma } from '../server/src/prisma';
import {
  AuthenticatedRequest,
  authenticate,
  authorizeApiRequest,
} from '../server/src/middleware/auth';
import { resolveTenant } from '../server/src/middleware/tenant';
import { DEFAULT_TENANT_ID } from '../server/src/tenant';
import { assertIsolatedTestDatabase } from './assertIsolatedTestDatabase';
import { encryptTotpSecret, generateTotpCode, generateTotpSecret } from '../server/src/totp';

// D7 — GST portal-issued numbers, record-only. The ERP never generates an
// e-way bill number or an e-invoice IRN / acknowledgement: an authorised
// user (Finance Manager / CEO / Admin) types in the number the GST portal
// issued and the server stores it verbatim. Run against an isolated test DB:
//   NODE_ENV=test DATABASE_URL=<redacted>: <redacted>
//   NODE_ENV=test DATABASE_URL=<redacted>: <redacted>
//   NODE_ENV=test DATABASE_URL=<redacted>: <redacted>
//     JWT_SECRET=<32+ chars, test-only> npx tsx scripts/test_gst_portal_numbers.ts

async function main() {
  assertIsolatedTestDatabase();
  assert.ok(process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32, 'Set an isolated test JWT_SECRET (32+ characters).');
  const suffix = randomUUID();
  const password = `test-${randomUUID()}-${randomUUID()}`;
  const passwordHash = await bcrypt.hash(password, 4);
  const userIds: string[] = [];
  let orderId = '';

  const app = express();
  app.use(express.json());
  // Tenant-aware (Phase 3): resolveTenant must run before any route, as
  // in server/src/index.ts — login and the scoped client require
  // req.tenant. No tenant is named here, so this resolves to the default
  // tenant and the seeded rows below belong to it.
  app.use(resolveTenant);
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1', (req, res, next) =>
    authenticate(req as AuthenticatedRequest, res, () =>
      authorizeApiRequest(req as AuthenticatedRequest, res, next)
    )
  );
  app.use('/api/v1/sales', salesRouter);
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;

  let passed = 0;
  const check = (label: string, cond: boolean) => {
    assert.ok(cond, label);
    passed += 1;
    console.log(`PASS: ${label}`);
  };

  // Admin / Finance Manager accounts must have MFA enrolled to log in
  // (login enforces MFA for those roles on non-demo accounts). Enrol a
  // TOTP secret for them here and send a valid code at login.
  const totpSecrets = new Map<string, string>();
  const loginCookie = async (email: string) => {
    const totpCode = totpSecrets.get(email);
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, ...(totpCode ? { totpCode: generateTotpCode(totpCode) } : {}) }),
    });
    assert.equal(res.status, 200, `login succeeds for ${email}`);
    return (res.headers.get('set-cookie') || '').split(';')[0];
  };

  const requestJson = async (
    method: string,
    url: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) => {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await res.json().catch(() => null)) as any;
    return { status: res.status, json };
  };

  try {
    const mkUser = async (role: string) => {
      const email = `d7-${role.toLowerCase().replace(/[^a-z]+/g, '-')}-${suffix}@test.invalid`;
      const needsMfa = role === 'Finance Manager' || role === 'Admin';
      const totpSecret = needsMfa ? generateTotpSecret() : null;
      if (totpSecret) totpSecrets.set(email, totpSecret);
      const user = await prisma.user.create({
        data: {
          tenantId: DEFAULT_TENANT_ID,
          email,
          name: `Isolated D7 ${role} Tester`,
          role,
          passwordHash,
          ...(totpSecret ? { mfaEnabled: true, mfaSecret: encryptTotpSecret(totpSecret) } : {}),
        },
      });
      userIds.push(user.id);
      return email;
    };
    const financeEmail = await mkUser('Finance Manager');
    const ceoEmail = await mkUser('CEO');
    const adminEmail = await mkUser('Admin');
    const opsEmail = await mkUser('Operations Manager');

    const order = await prisma.salesOrder.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        orderNumber: `SO-D7-${suffix.slice(0, 8)}`,
        date: '2026-12-21',
        customerName: 'D7 Test Distributor',
        channel: 'Distributor',
        product: 'A2 Bilona Ghee 1L',
        quantityUnits: 60,
        unitRate: 1000,
        totalAmount: 60000,
        paymentStatus: 'Pending',
        fulfillmentStatus: 'Pending Dispatch',
      },
    });
    orderId = order.id;

    const financeHeaders = { Cookie: await loginCookie(financeEmail) };
    const ceoHeaders = { Cookie: await loginCookie(ceoEmail) };
    const adminHeaders = { Cookie: await loginCookie(adminEmail) };
    const opsHeaders = { Cookie: await loginCookie(opsEmail) };

    // 1. Invoice payload returns portalNumbers, all null before anything
    //    is recorded — and the server invented nothing.
    const invBefore = await requestJson('GET', `${baseUrl}/sales/orders/${order.orderNumber}/invoice`, undefined, financeHeaders);
    check('invoice payload returns portalNumbers with all five fields null before recording', invBefore.status === 200
      && invBefore.json?.data?.portalNumbers?.ewayBillNo === null
      && invBefore.json?.data?.portalNumbers?.ewayBillDate === null
      && invBefore.json?.data?.portalNumbers?.einvoiceIrn === null
      && invBefore.json?.data?.portalNumbers?.einvoiceAckNo === null
      && invBefore.json?.data?.portalNumbers?.einvoiceAckDate === null);
    check('invoice payload still carries gstUnverified: true (G3 open)', invBefore.json?.gstUnverified === true);
    check('invoice payload returns the orderNumber for the modal save', invBefore.json?.data?.orderNumber === order.orderNumber);

    // 2. Unauthenticated PATCH is refused.
    const noAuth = await requestJson('PATCH', `${baseUrl}/sales/orders/${order.orderNumber}/portal-numbers`, { ewayBillNo: '121000000001' });
    check('unauthenticated PATCH returns 401', noAuth.status === 401);

    // 3. Operations Manager holds sales:write but is NOT a portal-numbers
    //    role, so the role check refuses with 403.
    const opsPatch = await requestJson('PATCH', `${baseUrl}/sales/orders/${order.orderNumber}/portal-numbers`, { ewayBillNo: '121000000001' }, opsHeaders);
    check('Operations Manager PATCH returns 403 (Finance/CEO/Admin only)', opsPatch.status === 403);

    // 4. Missing order returns 404.
    const missing = await requestJson('PATCH', `${baseUrl}/sales/orders/SO-DOES-NOT-EXIST/portal-numbers`, { ewayBillNo: '121000000001' }, financeHeaders);
    check('PATCH on a missing order returns 404', missing.status === 404);

    // 5. Validation: empty string, over-long value, unknown field, and an
    //    empty body are all refused with 400 — nothing is stored.
    const emptyStr = await requestJson('PATCH', `${baseUrl}/sales/orders/${order.orderNumber}/portal-numbers`, { ewayBillNo: '   ' }, financeHeaders);
    check('empty-string ewayBillNo returns 400', emptyStr.status === 400);
    const tooLong = await requestJson('PATCH', `${baseUrl}/sales/orders/${order.orderNumber}/portal-numbers`, { einvoiceIrn: 'x'.repeat(129) }, financeHeaders);
    check('over-long IRN (>128 chars) returns 400', tooLong.status === 400);
    const unknown = await requestJson('PATCH', `${baseUrl}/sales/orders/${order.orderNumber}/portal-numbers`, { ewayBillNo: '121000000001', inventedField: 'x' }, financeHeaders);
    check('unknown field returns 400', unknown.status === 400);
    const emptyBody = await requestJson('PATCH', `${baseUrl}/sales/orders/${order.orderNumber}/portal-numbers`, {}, financeHeaders);
    check('empty body returns 400', emptyBody.status === 400);
    const stillNull = await prisma.salesOrder.findUnique({ where: { id: orderId } });
    check('no failed PATCH stored anything (ewayBillNo still null)', stillNull?.ewayBillNo === null);

    // 6. Finance Manager records an e-way bill no. + IRN. The server
    //    stores them verbatim and generates nothing else: the fields not
    //    supplied stay null.
    const finPatch = await requestJson('PATCH', `${baseUrl}/sales/orders/${order.orderNumber}/portal-numbers`,
      { ewayBillNo: '121000000001', ewayBillDate: '2026-12-21', einvoiceIrn: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2' }, financeHeaders);
    check('Finance Manager PATCH returns 200 with the stored portalNumbers', finPatch.status === 200
      && finPatch.json?.data?.portalNumbers?.ewayBillNo === '121000000001'
      && finPatch.json?.data?.portalNumbers?.ewayBillDate === '2026-12-21'
      && finPatch.json?.data?.portalNumbers?.einvoiceIrn === 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2');
    check('fields not supplied stay null (server generated nothing)', finPatch.json?.data?.portalNumbers?.einvoiceAckNo === null
      && finPatch.json?.data?.portalNumbers?.einvoiceAckDate === null);

    // 7. The invoice payload now returns the recorded values.
    const invAfter = await requestJson('GET', `${baseUrl}/sales/orders/${order.orderNumber}/invoice`, undefined, financeHeaders);
    check('invoice payload returns the recorded e-way bill no. and IRN', invAfter.status === 200
      && invAfter.json?.data?.portalNumbers?.ewayBillNo === '121000000001'
      && invAfter.json?.data?.portalNumbers?.einvoiceIrn === 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2');

    // 8. CEO records the acknowledgement; Admin clears the e-way bill no.
    const ceoPatch = await requestJson('PATCH', `${baseUrl}/sales/orders/${order.id}/portal-numbers`,
      { einvoiceAckNo: '152612210000001', einvoiceAckDate: '2026-12-21' }, ceoHeaders);
    check('CEO PATCH (by order id) returns 200 with the ack recorded', ceoPatch.status === 200
      && ceoPatch.json?.data?.portalNumbers?.einvoiceAckNo === '152612210000001'
      && ceoPatch.json?.data?.portalNumbers?.ewayBillNo === '121000000001');
    const adminClear = await requestJson('PATCH', `${baseUrl}/sales/orders/${order.orderNumber}/portal-numbers`,
      { ewayBillNo: null }, adminHeaders);
    check('Admin PATCH with null clears the e-way bill no.', adminClear.status === 200
      && adminClear.json?.data?.portalNumbers?.ewayBillNo === null
      && adminClear.json?.data?.portalNumbers?.einvoiceAckNo === '152612210000001');

    // 9. Every successful recording was audit-logged.
    const audits = await prisma.auditLogEntry.findMany({
      where: { recordId: order.orderNumber, action: 'PORTAL_NUMBERS_RECORDED' },
      orderBy: { createdAt: 'asc' },
    });
    check('three PORTAL_NUMBERS_RECORDED audit entries exist (Finance, CEO, Admin)', audits.length === 3);
    check('audit entries record the acting roles', audits.map((a) => a.userRole).sort().join(',') === 'Admin,CEO,Finance Manager');

    // 10. Final stored state matches the last write exactly.
    const final = await prisma.salesOrder.findUnique({ where: { id: orderId } });
    check('final stored state: e-way bill cleared, IRN + ack kept', final?.ewayBillNo === null
      && final?.einvoiceIrn === 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2'
      && final?.einvoiceAckNo === '152612210000001'
      && final?.einvoiceAckDate === '2026-12-21');

    console.log(`\nD7 GST portal numbers: ${passed}/19 checks passed.`);
  } finally {
    await prisma.auditLogEntry.deleteMany({ where: { recordId: { startsWith: 'SO-D7-' } } });
    if (orderId) await prisma.salesOrder.deleteMany({ where: { id: orderId } });
    for (const id of userIds) await prisma.user.deleteMany({ where: { id } });
    server.close();
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('D7 GST portal numbers test FAILED:', err);
  process.exit(1);
});
