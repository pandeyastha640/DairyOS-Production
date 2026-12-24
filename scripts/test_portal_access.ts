import 'dotenv/config';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import express from 'express';
import { authRouter } from '../server/src/routes/auth';
import { farmerPortalRouter } from '../server/src/routes/farmerPortal';
import {
  farmerPortalAccessRouter,
  PORTAL_CONSENT_TEXT,
  PORTAL_CONSENT_VERSION,
} from '../server/src/routes/farmerPortalAccess';
import { prisma } from '../server/src/prisma';
import {
  AuthenticatedRequest,
  authenticate,
  authorizeApiRequest,
  hashToken,
} from '../server/src/middleware/auth';
import { resolveTenant } from '../server/src/middleware/tenant';
import { DEFAULT_TENANT_ID } from '../server/src/tenant';
import { assertIsolatedTestDatabase } from './assertIsolatedTestDatabase';

// D6: farmer portal self-registration / consent for an EXISTING farmer.
// Public request (farmerCode + phone prove identity, email is the future
// login, explicit consent stored verbatim) → admin approve provisions a
// Farmer-role User with NO password (the farmer sets it via the existing
// password-reset flow) → the farmer can sign in and sees only their own
// records. Run against an isolated test DB:
//   NODE_ENV=test DATABASE_URL=file:./ci-d6-portal.db npx prisma migrate deploy
//   NODE_ENV=test DATABASE_URL=file:./ci-d6-portal.db npx tsx scripts/test_portal_access.ts
//
// NOTE: the public endpoint is rate-limited to 10 submissions/hour per IP
// (same as R2 registration), so this script makes exactly 10 public
// requests; the approve-path edge cases (link an existing unlinked user,
// 409 for an email already linked to another farmer) seed their request
// rows directly via Prisma instead of going through the public endpoint.

async function main() {
  assertIsolatedTestDatabase();
  assert.ok(process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32, 'Set an isolated test JWT_SECRET (32+ characters).');
  const suffix = randomUUID();
  const adminEmail = `d6-admin-${suffix}@test.invalid`;
  const adminPassword = `test-${randomUUID()}-${randomUUID()}`;
  const farmerPassword = `test-${randomUUID()}-${randomUUID()}`;
  let adminUserId: string | undefined;
  const farmerCodes: string[] = [];
  const userIds: string[] = [];
  const requestIds: string[] = [];

  const app = express();
  app.use(express.json());
  // Tenant-aware (Phase 3): resolveTenant must run before any route, as
  // in server/src/index.ts — login and the scoped client require
  // req.tenant. No tenant is named here, so this resolves to the default
  // tenant and the seeded rows below belong to it.
  app.use(resolveTenant);
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/farmer', farmerPortalAccessRouter);
  app.use('/api/v1', (req, res, next) =>
    authenticate(req as AuthenticatedRequest, res, () =>
      authorizeApiRequest(req as AuthenticatedRequest, res, next)
    )
  );
  app.use('/api/v1/farmer', farmerPortalRouter);
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;

  let passed = 0;
  const check = (label: string, cond: boolean) => {
    assert.ok(cond, label);
    passed += 1;
    console.log(`PASS: ${label}`);
  };

  const postJson = async (url: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => null)) as any;
    return { status: res.status, json };
  };

  try {
    const admin = await prisma.user.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        email: adminEmail,
        name: 'Isolated D6 Portal Access Tester',
        role: 'Operations Manager',
        passwordHash: await bcrypt.hash(adminPassword, 4),
      },
    });
    adminUserId = admin.id;

    const mkFarmer = async (name: string, phone: string) => {
      const code = `FARM-D6${farmerCodes.length + 1}`;
      const farmer = await prisma.farmer.create({
        data: { tenantId: DEFAULT_TENANT_ID, farmerCode: code, name, village: 'Sikhar', contactNumber: phone, cattleCount: 2, status: 'Active' },
      });
      farmerCodes.push(farmer.farmerCode);
      return farmer;
    };
    const farmerA = await mkFarmer('D6 Farmer A', '9000000011');
    const farmerB = await mkFarmer('D6 Farmer B', '9000000022');
    const farmerC = await mkFarmer('D6 Farmer C', '9000000033');
    const farmerD = await mkFarmer('D6 Farmer D', '9000000044');
    const farmerE = await mkFarmer('D6 Farmer E', '9000000055');

    const adminLogin = await postJson(`${baseUrl}/auth/login`, { email: adminEmail, password: adminPassword });
    assert.equal(adminLogin.status, 200, 'A valid isolated admin can authenticate.');
    const adminLoginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    });
    const adminCookie = (adminLoginRes.headers.get('set-cookie') || '').split(';')[0];
    const adminHeaders = { Cookie: adminCookie };

    const consentBody = {
      consent: true,
      consentVersion: PORTAL_CONSENT_VERSION,
      consentText: PORTAL_CONSENT_TEXT,
    };
    const portalEmailA = `d6.portal.a.${suffix}@example.invalid`;

    // 1. Consent endpoint is the single source of truth.
    const consentRes = await fetch(`${baseUrl}/farmer/portal-access/consent`);
    const consentJson = (await consentRes.json()) as any;
    assert.equal(consentRes.status, 200, 'consent endpoint must be reachable');
    check('consent: version v1 + exact text served', consentJson.data.version === 'v1' && consentJson.data.text === PORTAL_CONSENT_TEXT);

    // 2. Unknown farmerCode -> 404, generic message.
    const unknown = await postJson(`${baseUrl}/farmer/portal-access/request`, {
      farmerCode: 'FARM-UNKNOWN', phone: '9000000011', email: portalEmailA, ...consentBody,
    });
    assert.equal(unknown.status, 404, `unknown farmerCode must be 404 (got ${unknown.status})`);
    check('unknown farmerCode -> 404 generic message', unknown.json.message === 'No farmer matches the farmer code and phone number provided. Please check both and retry.');

    // 3. Right code, wrong phone -> the SAME 404 (no leak of which half failed).
    const wrongPhone = await postJson(`${baseUrl}/farmer/portal-access/request`, {
      farmerCode: farmerA.farmerCode, phone: '9000000099', email: portalEmailA, ...consentBody,
    });
    assert.equal(wrongPhone.status, 404, `wrong phone must be 404 (got ${wrongPhone.status})`);
    check('right code + wrong phone -> same 404 message', wrongPhone.json.message === unknown.json.message);

    // 4. Valid request, `contactNumber` spelling (D3 aliasing) -> 201 Pending.
    const reqA = await postJson(`${baseUrl}/farmer/portal-access/request`, {
      farmerCode: farmerA.farmerCode, contactNumber: '9000000011', email: portalEmailA, ...consentBody,
    });
    assert.equal(reqA.status, 201, `valid request must be 201 (got ${reqA.status}: ${reqA.json.message || ''})`);
    check('request via contactNumber -> 201 Pending', reqA.json.data.status === 'Pending' && reqA.json.data.farmerCode === farmerA.farmerCode);
    const requestAId = reqA.json.data.id as string;
    requestIds.push(requestAId);

    // 5. Duplicate pending request -> 409.
    const dup = await postJson(`${baseUrl}/farmer/portal-access/request`, {
      farmerCode: farmerA.farmerCode, phone: '9000000011', email: portalEmailA, ...consentBody,
    });
    assert.equal(dup.status, 409, `duplicate pending must be 409 (got ${dup.status})`);
    check('duplicate pending request -> 409', /already pending/.test(dup.json.message || ''));

    // 6. Consent / validation refusals.
    const noConsent = await postJson(`${baseUrl}/farmer/portal-access/request`, {
      farmerCode: farmerB.farmerCode, phone: '9000000022', email: `d6.b.${suffix}@example.invalid`,
      consent: false, consentVersion: PORTAL_CONSENT_VERSION, consentText: PORTAL_CONSENT_TEXT,
    });
    assert.equal(noConsent.status, 400, 'consent=false must be 400');
    check('consent=false -> 400', /must accept the consent/.test(noConsent.json.message || ''));
    const stale = await postJson(`${baseUrl}/farmer/portal-access/request`, {
      farmerCode: farmerB.farmerCode, phone: '9000000022', email: `d6.b.${suffix}@example.invalid`,
      consent: true, consentVersion: 'v0', consentText: PORTAL_CONSENT_TEXT,
    });
    assert.equal(stale.status, 400, 'stale consent version must be 400');
    check('stale consent version -> 400', /consent statement has changed/.test(stale.json.message || ''));
    const badEmail = await postJson(`${baseUrl}/farmer/portal-access/request`, {
      farmerCode: farmerB.farmerCode, phone: '9000000022', email: 'not-an-email', ...consentBody,
    });
    assert.equal(badEmail.status, 400, 'bad email must be 400');
    check('invalid email -> 400', /valid email address/.test(badEmail.json.message || ''));
    const badPhone = await postJson(`${baseUrl}/farmer/portal-access/request`, {
      farmerCode: farmerB.farmerCode, phone: 9000000022, email: `d6.b.${suffix}@example.invalid`, ...consentBody,
    });
    assert.equal(badPhone.status, 400, 'non-text phone must be 400');
    check('non-text phone -> 400 "Phone number must be text."', badPhone.json.message === 'Phone number must be text.');

    // 7. Admin queue requires auth; admin sees the pending request.
    const unauth = await fetch(`${baseUrl}/farmer/portal-access-requests`);
    assert.equal(unauth.status, 401, 'admin queue without auth must be 401');
    check('admin queue requires auth (401)', true);
    const listRes = await fetch(`${baseUrl}/farmer/portal-access-requests?status=Pending`, { headers: adminHeaders });
    const listJson = (await listRes.json()) as any;
    assert.equal(listRes.status, 200, 'admin queue must list');
    check('admin sees the pending request', Array.isArray(listJson.data) && listJson.data.some((r: any) => r.id === requestAId));

    // 8. Approve: provisions a Farmer-role User, NO password.
    const approve = await postJson(`${baseUrl}/farmer/portal-access-requests/${requestAId}/approve`, {}, adminHeaders);
    assert.equal(approve.status, 200, `approve must be 200 (got ${approve.status}: ${approve.json.message || ''})`);
    const linkedUser = approve.json.data.linkedUser;
    check('approve creates Farmer-role user linked to the farmerCode', linkedUser.role === 'Farmer' && linkedUser.farmerCode === farmerA.farmerCode && linkedUser.email === portalEmailA);
    check('approve response carries no password hash', !('passwordHash' in linkedUser));
    check('approve sets no password (empty hash in DB)', (await prisma.user.findUnique({ where: { id: linkedUser.id } }))?.passwordHash === '');
    check('approve notification: email skipped-smtp-not-configured', approve.json.notification?.email === 'skipped-smtp-not-configured');
    check('approve notification: sms skipped-not-configured', approve.json.notification?.sms === 'skipped-not-configured');
    userIds.push(linkedUser.id);

    // 9. No password yet: login fails.
    const noPwLogin = await postJson(`${baseUrl}/auth/login`, { email: portalEmailA, password: 'anything123' });
    assert.equal(noPwLogin.status, 401, 'login with no password set must be 401');
    check('login before password set -> 401', true);

    // 10. The farmer sets a password via the existing reset flow, then logs in.
    const rawToken = randomUUID() + randomUUID();
    await prisma.passwordResetToken.create({
      data: { tenantId: DEFAULT_TENANT_ID, tokenHash: hashToken(rawToken), userId: linkedUser.id, expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
    });
    const reset = await postJson(`${baseUrl}/auth/reset-password`, { token: rawToken, newPassword: farmerPassword });
    assert.equal(reset.status, 200, `reset-password must be 200 (got ${reset.status}: ${reset.json.message || ''})`);
    check('farmer sets password via reset flow', true);
    const farmerLoginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: portalEmailA, password: farmerPassword }),
    });
    const farmerLoginJson = (await farmerLoginRes.json()) as any;
    assert.equal(farmerLoginRes.status, 200, 'farmer login after reset must be 200');
    check('portal login works after password set (role Farmer)', farmerLoginJson.user?.role === 'Farmer' && farmerLoginJson.user?.farmerCode === farmerA.farmerCode);
    const farmerCookie = (farmerLoginRes.headers.get('set-cookie') || '').split(';')[0];
    const farmerHeaders = { Cookie: farmerCookie };

    // 11. Farmer-scoped portal: /me is own farmer; /collections shows
    // only own rows; the business API is closed to the Farmer role.
    await prisma.milkCollectionRecord.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        collectionCode: `COLL-D6A-${suffix.slice(0, 8)}`, farmerId: farmerA.farmerCode, farmerName: farmerA.name,
        date: '2026-12-21', time: '06:00', shift: 'Morning', centre: 'Sikhar',
        quantityLitres: 10, fat: 4.4, snf: 8.6, temperatureC: 18, ratePerLitre: 36.55, payableAmount: 365,
      },
    });
    await prisma.milkCollectionRecord.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        collectionCode: `COLL-D6B-${suffix.slice(0, 8)}`, farmerId: farmerB.farmerCode, farmerName: farmerB.name,
        date: '2026-12-21', time: '06:00', shift: 'Morning', centre: 'Sikhar',
        quantityLitres: 20, fat: 4.4, snf: 8.6, temperatureC: 18, ratePerLitre: 36.55, payableAmount: 731,
      },
    });
    const meRes = await fetch(`${baseUrl}/farmer/me`, { headers: farmerHeaders });
    const meJson = (await meRes.json()) as any;
    assert.equal(meRes.status, 200, '/farmer/me must be 200 for the farmer');
    check('farmer /me returns own farmer record', meJson.data?.farmerCode === farmerA.farmerCode);
    const collRes = await fetch(`${baseUrl}/farmer/collections`, { headers: farmerHeaders });
    const collJson = (await collRes.json()) as any;
    check('farmer /collections shows only own rows', collJson.count === 1 && collJson.data[0].farmerId === farmerA.farmerCode);
    const bizRes = await fetch(`${baseUrl}/farmers`, { headers: farmerHeaders });
    assert.equal(bizRes.status, 403, 'farmer must be 403 on the business farmers API');
    check('farmer cannot reach the business API (403)', true);

    // 12. Re-approving the same request -> 409.
    const reApprove = await postJson(`${baseUrl}/farmer/portal-access-requests/${requestAId}/approve`, {}, adminHeaders);
    assert.equal(reApprove.status, 409, 're-approve must be 409');
    check('re-approve -> 409', true);

    // 13. Reject flow: rejected farmer has no login; a fresh request after
    // rejection is allowed (unlike R2 registration, whose phone is unique).
    const portalEmailC = `d6.portal.c.${suffix}@example.invalid`;
    const reqC = await postJson(`${baseUrl}/farmer/portal-access/request`, {
      farmerCode: farmerC.farmerCode, phone: '9000000033', email: portalEmailC, ...consentBody,
    });
    assert.equal(reqC.status, 201, 'farmer C request must be 201');
    const requestCId = reqC.json.data.id as string;
    requestIds.push(requestCId);
    const reject = await postJson(`${baseUrl}/farmer/portal-access-requests/${requestCId}/reject`, { reason: 'Phone could not be verified.' }, adminHeaders);
    assert.equal(reject.status, 200, 'reject must be 200');
    check('reject records status + reason', reject.json.data.status === 'Rejected' && reject.json.data.rejectionReason === 'Phone could not be verified.');
    check('rejected request creates no user', (await prisma.user.findFirst({ where: { tenantId: DEFAULT_TENANT_ID, email: portalEmailC } })) === null);
    const reqCAgain = await postJson(`${baseUrl}/farmer/portal-access/request`, {
      farmerCode: farmerC.farmerCode, phone: '9000000033', email: portalEmailC, ...consentBody,
    });
    assert.equal(reqCAgain.status, 201, 're-request after rejection must be 201');
    check('re-request after rejection allowed -> 201', true);
    requestIds.push(reqCAgain.json.data.id as string);

    // 14. Approve links an existing UNLINKED user (and gives it the Farmer
    // role) instead of creating a second account. Seeded directly to stay
    // inside the public rate limit (see header note).
    const preUser = await prisma.user.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        email: `d6.pre.${suffix}@example.invalid`, name: 'Pre-provisioned User',
        role: 'Field Staff', passwordHash: await bcrypt.hash(`test-${randomUUID()}`, 4),
      },
    });
    userIds.push(preUser.id);
    const reqD = await prisma.portalAccessRequest.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        farmerCode: farmerD.farmerCode, farmerName: farmerD.name, phone: '9000000044',
        email: preUser.email, consentText: PORTAL_CONSENT_TEXT, consentVersion: PORTAL_CONSENT_VERSION,
        consentedAt: new Date(), status: 'Pending',
      },
    });
    requestIds.push(reqD.id);
    const approveD = await postJson(`${baseUrl}/farmer/portal-access-requests/${reqD.id}/approve`, {}, adminHeaders);
    assert.equal(approveD.status, 200, `approve with pre-existing user must be 200 (got ${approveD.status})`);
    const linkedD = await prisma.user.findUnique({ where: { id: preUser.id } });
    check('approve links the existing unlinked user (no duplicate)', approveD.json.data.linkedUser.id === preUser.id);
    check('linked user gains the Farmer role', linkedD?.role === 'Farmer' && linkedD?.farmerCode === farmerD.farmerCode);

    // 15. Approve when the email belongs to a user linked to ANOTHER
    // farmer -> 409; approval never re-links an account away.
    const reqE = await prisma.portalAccessRequest.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        farmerCode: farmerE.farmerCode, farmerName: farmerE.name, phone: '9000000055',
        email: portalEmailA, consentText: PORTAL_CONSENT_TEXT, consentVersion: PORTAL_CONSENT_VERSION,
        consentedAt: new Date(), status: 'Pending',
      },
    });
    requestIds.push(reqE.id);
    const approveE = await postJson(`${baseUrl}/farmer/portal-access-requests/${reqE.id}/approve`, {}, adminHeaders);
    assert.equal(approveE.status, 409, `approve with another farmer's email must be 409 (got ${approveE.status})`);
    check('approve with email linked to another farmer -> 409', true);
    check('failed approve leaves the request Pending', (await prisma.portalAccessRequest.findUnique({ where: { id: reqE.id } }))?.status === 'Pending');

    console.log(`\nD6 PORTAL ACCESS: ${passed} passed, 0 failed`);
  } finally {
    server.close();
    // Best-effort cleanup of the synthetic rows (the whole DB file is
    // throwaway and removed after verification anyway).
    if (requestIds.length) {
      await prisma.portalAccessRequest.deleteMany({ where: { id: { in: requestIds } } }).catch(() => undefined);
    }
    await prisma.milkCollectionRecord.deleteMany({ where: { collectionCode: { startsWith: 'COLL-D6' } } }).catch(() => undefined);
    if (farmerCodes.length) {
      await prisma.farmer.deleteMany({ where: { farmerCode: { in: farmerCodes } } }).catch(() => undefined);
    }
    if (userIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => undefined);
    }
    if (adminUserId) {
      await prisma.user.delete({ where: { id: adminUserId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
