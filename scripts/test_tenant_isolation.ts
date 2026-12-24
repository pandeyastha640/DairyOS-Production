import 'dotenv/config';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import express from 'express';
import { authRouter } from '../server/src/routes/auth';
import { tenantsRouter } from '../server/src/routes/tenants';
import { farmersRouter } from '../server/src/routes/farmers';
import { collectionsRouter } from '../server/src/routes/collections';
import { salesRouter } from '../server/src/routes/sales';
import { settingsRouter } from '../server/src/routes/settings';
import { inventoryRouter } from '../server/src/routes/inventory';
import { soilRouter } from '../server/src/routes/soil';
import { prisma } from '../server/src/prisma';
import { AuthenticatedRequest, authenticate, authorizeApiRequest } from '../server/src/middleware/auth';
import { resolveTenant } from '../server/src/middleware/tenant';
import { tenantDb } from '../server/src/tenant';
import { generateTotpCode } from '../server/src/totp';
import { assertIsolatedTestDatabase } from './assertIsolatedTestDatabase';

// Tenant isolation (Phase 3, checklist §C step 6): two tenants — acme and
// globex — seeded on a FRESH isolated DB, then every cross-tenant
// assertion is exercised over real HTTP through the same middleware stack
// the production server mounts (resolveTenant -> auth -> scoped client).
//
// Run against an isolated test DB (never the shared test.db):
//   NODE_ENV=test DATABASE_URL=<redacted>: <redacted>
//   NODE_ENV=test DATABASE_URL=<redacted>: <redacted>
//     JWT_SECRET=<32+ chars, test-only> npx tsx scripts/test_tenant_isolation.ts
//
// NOTE: on this VM the Prisma CLI cannot reach its engine CDN (the egress
// proxy resets TLS to binaries.prisma.sh), so `migrate deploy` needs the
// already-installed local schema engine:
//   PRISMA_SCHEMA_ENGINE_BINARY=$PWD/node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x \
//     npx prisma migrate deploy
// (with direct network access the plain `npx prisma migrate deploy` works).
//
// What is asserted (each `check()` below counts as one assertion):
//  (a) A user cannot read any B row (farmers, collections, sales orders,
//      settings, audit log — the audit log has no read API, so it is
//      asserted through the scoped client, the only query path);
//  (b) GET/PUT/DELETE on B's farmer/order -> 404, never 403 (no existence
//      leak). Farmers and sales orders expose no PUT/DELETE routes, so the
//      PUT probe uses inventory and the DELETE probe uses soil, which do;
//  (c) a forged tenantId in a create/update body is ignored — the row
//      lands in the caller's tenant;
//  (d) A's JWT fails on B (401);
//  (e) the same email works as a separate admin in both tenants;
//  (f) a pricing/GSTIN change in A does not touch B;
//  (g) FARM-001 + the same SKU are allowed in both tenants;
//  (h) the MFA first-enrollment flow works for a real (non-demo) admin:
//      login -> 403 + setup token -> setup -> verify -> full login, and
//      the setup token authorises nothing else.

const ACME_SLUG = 'acme';
const GLOBEX_SLUG = 'globex';

async function main() {
  assertIsolatedTestDatabase();
  assert.ok(process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32, 'Set an isolated test JWT_SECRET (32+ characters).');
  const suffix = randomUUID();
  const sharedEmail = `shared-admin-${suffix}@test.invalid`;
  const password = `test-${randomUUID()}-${randomUUID()}`;
  const passwordHash = await bcrypt.hash(password, 4);
  const today = new Date().toISOString().slice(0, 10);

  // --- Setup: two tenants + the SAME email as an Admin in each. --------
  // No MFA enrolled yet on purpose: the first-enrollment flow (h) is
  // exercised before either admin can hold a session.
  const acme = await prisma.tenant.create({
    data: { slug: ACME_SLUG, legalName: 'Acme Dairy Pvt Ltd', status: 'Active' },
  });
  const globex = await prisma.tenant.create({
    data: { slug: GLOBEX_SLUG, legalName: 'Globex Milk Co', status: 'Active' },
  });
  const acmeAdmin = await prisma.user.create({
    data: { tenantId: acme.id, email: sharedEmail, name: 'Acme Shared Admin', role: 'Admin', passwordHash },
  });
  const globexAdmin = await prisma.user.create({
    data: { tenantId: globex.id, email: sharedEmail, name: 'Globex Shared Admin', role: 'Admin', passwordHash },
  });

  const app = express();
  app.use(express.json());
  app.use(resolveTenant);
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/tenants', tenantsRouter);
  app.use('/api/v1', (req, res, next) =>
    authenticate(req as AuthenticatedRequest, res, () =>
      authorizeApiRequest(req as AuthenticatedRequest, res, next),
    ),
  );
  app.use('/api/v1/farmers', farmersRouter);
  app.use('/api/v1/collections', collectionsRouter);
  app.use('/api/v1/sales', salesRouter);
  app.use('/api/v1/settings', settingsRouter);
  app.use('/api/v1/inventory', inventoryRouter);
  app.use('/api/v1/soil', soilRouter);
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = (slug: string) => `${origin}/t/${slug}/api/v1`;
  const defaultApi = `${origin}/api/v1`;

  let passed = 0;
  const check = (label: string, cond: boolean) => {
    assert.ok(cond, label);
    passed += 1;
    console.log(`PASS: ${label}`);
  };

  const sessionCookie = (res: Response) => (res.headers.get('set-cookie') || '').split(';')[0];
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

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
    return { status: res.status, json, res };
  };
  const getJson = async (url: string, headers: Record<string, string> = {}) => requestJson('GET', url, undefined, headers);

  // Enrol MFA for a fresh Admin via the first-enrollment flow and return
  // a working session cookie. Shared by (h) and by the globex setup.
  const enrolMfaAndLogin = async (slug: string, label: string) => {
    const firstLogin = await requestJson('POST', `${api(slug)}/auth/login`, { email: sharedEmail, password });
    assert.equal(firstLogin.status, 403, `${label}: login before MFA enrolment must be 403`);
    check(`${label}: login without MFA returns 403 mfaSetupRequired`, firstLogin.json?.mfaSetupRequired === true);
    const setupToken = firstLogin.json?.mfaSetupToken as string | undefined;
    check(`${label}: login returns a setup token (and no session cookie)`, typeof setupToken === 'string' && setupToken.length > 0 && !sessionCookie(firstLogin.res as any).startsWith('dairyos_session='));
    // The setup token authorises nothing but setup/verify.
    const misuse = await getJson(`${api(slug)}/farmers`, bearer(setupToken!));
    assert.equal(misuse.status, 401, `${label}: setup token must not read business data`);
    check(`${label}: setup token on a business route -> 401`, true);
    const setup = await requestJson('POST', `${api(slug)}/auth/mfa/setup`, {}, bearer(setupToken!));
    assert.equal(setup.status, 200, `${label}: mfa/setup with the setup token must be 200`);
    const secret = setup.json?.secret as string;
    check(`${label}: mfa/setup returns a TOTP secret`, typeof secret === 'string' && secret.length > 0);
    const badCode = await requestJson('POST', `${api(slug)}/auth/mfa/verify`, { code: '000000' }, bearer(setupToken!));
    assert.equal(badCode.status, 401, `${label}: wrong TOTP code must be 401`);
    check(`${label}: wrong TOTP code -> 401 (token stays usable)`, true);
    const verify = await requestJson(
      'POST',
      `${api(slug)}/auth/mfa/verify`,
      { code: generateTotpCode(secret) },
      bearer(setupToken!),
    );
    assert.equal(verify.status, 200, `${label}: mfa/verify with a valid code must be 200`);
    check(`${label}: mfa/verify enables MFA`, verify.json?.mfaEnabled === true);
    // The token dies the moment MFA is enabled: no second enrolment.
    const reuse = await requestJson('POST', `${api(slug)}/auth/mfa/setup`, {}, bearer(setupToken!));
    assert.equal(reuse.status, 401, `${label}: setup token must be dead after enrolment`);
    check(`${label}: setup token cannot enrol twice -> 401`, true);
    // Full login now works (password + TOTP) and names this tenant.
    const login = await requestJson('POST', `${api(slug)}/auth/login`, {
      email: sharedEmail,
      password,
      totpCode: generateTotpCode(secret),
    });
    assert.equal(login.status, 200, `${label}: full login after enrolment must be 200`);
    check(`${label}: full login returns this tenant`, login.json?.tenant?.slug === slug);
    return { cookie: sessionCookie(login.res as any), secret };
  };

  // Wrong password for an unenrolled admin: 401 and NO setup token.
  const wrongPw = await requestJson('POST', `${api(ACME_SLUG)}/auth/login`, { email: sharedEmail, password: 'wrong-password' });
  assert.equal(wrongPw.status, 401, 'wrong password must be 401');
  check('(h) wrong password issues no setup token', wrongPw.json?.mfaSetupToken === undefined && wrongPw.json?.mfaSetupRequired !== true);

  let acmeCookie = '';
  let globexCookie = '';
  let acmeFarmerCode = '';
  let globexFarmerCode = '';
  let acmeOrderId = '';
  let globexOrderId = '';
  let acmeItemId = '';
  let globexItemId = '';
  let acmeSoilId = '';
  let globexSoilId = '';
  let acmeCollectionId = '';

  try {
    // --- (e) same email, separate admins; (h) first-enrollment. ---------
    check('(e) same email is two different admin rows', acmeAdmin.id !== globexAdmin.id);
    const acmeSession = await enrolMfaAndLogin(ACME_SLUG, 'acme admin');
    acmeCookie = acmeSession.cookie;
    check('(h) acme admin: login -> setup token -> setup -> verify -> full login', acmeCookie.startsWith('dairyos_session='));
    // Enrolling acme did not enrol globex (same email, separate account).
    const globexFirst = await requestJson('POST', `${api(GLOBEX_SLUG)}/auth/login`, { email: sharedEmail, password });
    assert.equal(globexFirst.status, 403, 'globex admin must still be unenrolled after acme enrolment');
    check('(e) enrolment in acme does not enrol the same email in globex', globexFirst.json?.mfaSetupRequired === true);
    const globexSession = await enrolMfaAndLogin(GLOBEX_SLUG, 'globex admin');
    globexCookie = globexSession.cookie;
    check('(e) same email logs in as a separate admin in both tenants', globexCookie.startsWith('dairyos_session='));
    // No such user on the default tenant.
    const defaultLogin = await requestJson('POST', `${defaultApi}/auth/login`, { email: sharedEmail, password });
    assert.equal(defaultLogin.status, 401, 'shared email must not log in on the default tenant');
    check('(e) shared email is unknown on the default tenant (401)', true);

    const acmeHeaders = { Cookie: acmeCookie };
    const globexHeaders = { Cookie: globexCookie };

    // Tenant-aware login page data: /tenants/current names the tenant.
    const current = await getJson(`${api(ACME_SLUG)}/tenants/current`);
    check('login page data: /tenants/current names acme', current.json?.data?.slug === ACME_SLUG && current.json?.data?.legalName === 'Acme Dairy Pvt Ltd');

    // --- Seed one tenant's data through the API. ------------------------
    const farmerA = await requestJson('POST', `${api(ACME_SLUG)}/farmers`, { name: 'Acme Farmer', village: 'Acme Village', contactNumber: '9000000011', cattleCount: 2 }, acmeHeaders);
    assert.equal(farmerA.status, 201, 'acme farmer create must be 201');
    acmeFarmerCode = farmerA.json?.data?.farmerCode as string;
    check('(g) first farmer in acme is FARM-001', acmeFarmerCode === 'FARM-001');

    const collA = await requestJson(
      'POST',
      `${api(ACME_SLUG)}/collections`,
      { farmerId: acmeFarmerCode, date: today, shift: 'Morning', centre: 'Acme Centre', quantityLitres: 10, fat: 4.0, snf: 8.5, temperatureC: 18, testedBy: 'Isolation Test' },
      acmeHeaders,
    );
    assert.equal(collA.status, 201, 'acme collection create must be 201');
    acmeCollectionId = collA.json?.data?.id as string;
    check('acme collection prices at the default base rate (34.5)', collA.json?.data?.ratePerLitre === 34.5);

    const orderA = await requestJson(
      'POST',
      `${api(ACME_SLUG)}/sales/orders`,
      { customerName: 'Acme Buyer', product: 'A2 Bilona Ghee 1L', quantityUnits: 10, unitRate: 1000 },
      acmeHeaders,
    );
    assert.equal(orderA.status, 201, 'acme order create must be 201');
    acmeOrderId = orderA.json?.data?.id as string;

    const itemA = await requestJson(
      'POST',
      `${api(ACME_SLUG)}/inventory`,
      { sku: 'SHARED-SKU', name: 'Shared Item', category: 'Test', openingBalance: 10, inward: 0, outward: 0, unitValue: 100 },
      acmeHeaders,
    );
    assert.equal(itemA.status, 201, 'acme inventory create must be 201');
    acmeItemId = itemA.json?.data?.id as string;

    const soilA = await requestJson(
      'POST',
      `${api(ACME_SLUG)}/soil`,
      { kind: 'Vermicompost', name: 'Acme Compost', stockKg: 100, unitCostPerKg: 10 },
      acmeHeaders,
    );
    assert.equal(soilA.status, 201, 'acme soil create must be 201');
    acmeSoilId = soilA.json?.data?.id as string;

    // --- Same codes in globex (g). --------------------------------------
    const farmerB = await requestJson('POST', `${api(GLOBEX_SLUG)}/farmers`, { name: 'Globex Farmer', village: 'Globex Village', contactNumber: '9000000022', cattleCount: 3 }, globexHeaders);
    assert.equal(farmerB.status, 201, 'globex farmer create must be 201');
    globexFarmerCode = farmerB.json?.data?.farmerCode as string;
    check('(g) first farmer in globex is also FARM-001', globexFarmerCode === 'FARM-001');

    const itemB = await requestJson(
      'POST',
      `${api(GLOBEX_SLUG)}/inventory`,
      { sku: 'SHARED-SKU', name: 'Shared Item', category: 'Test', openingBalance: 5, inward: 0, outward: 0, unitValue: 100 },
      globexHeaders,
    );
    assert.equal(itemB.status, 201, 'globex inventory create with the same SKU must be 201');
    globexItemId = itemB.json?.data?.id as string;
    check('(g) same SKU allowed in both tenants', true);

    const orderB = await requestJson(
      'POST',
      `${api(GLOBEX_SLUG)}/sales/orders`,
      { customerName: 'Globex Buyer', product: 'A2 Bilona Ghee 1L', quantityUnits: 5, unitRate: 1000 },
      globexHeaders,
    );
    assert.equal(orderB.status, 201, 'globex order create must be 201');
    globexOrderId = orderB.json?.data?.id as string;

    const soilB = await requestJson(
      'POST',
      `${api(GLOBEX_SLUG)}/soil`,
      { kind: 'Vermicompost', name: 'Globex Compost', stockKg: 50, unitCostPerKg: 10 },
      globexHeaders,
    );
    assert.equal(soilB.status, 201, 'globex soil create must be 201');
    globexSoilId = soilB.json?.data?.id as string;

    const collB = await requestJson(
      'POST',
      `${api(GLOBEX_SLUG)}/collections`,
      { farmerId: globexFarmerCode, date: today, shift: 'Morning', centre: 'Globex Centre', quantityLitres: 10, fat: 4.0, snf: 8.5, temperatureC: 18, testedBy: 'Isolation Test' },
      globexHeaders,
    );
    assert.equal(collB.status, 201, 'globex collection create must be 201');

    // A second globex farmer, so (b) has a farmer code that exists ONLY
    // in globex (FARM-001 exists in both, so it cannot prove a 404).
    const farmerB2 = await requestJson('POST', `${api(GLOBEX_SLUG)}/farmers`, { name: 'Globex Farmer Two', village: 'Globex Village', contactNumber: '9000000033', cattleCount: 1 }, globexHeaders);
    assert.equal(farmerB2.status, 201, 'second globex farmer create must be 201');
    const globexOnlyCode = farmerB2.json?.data?.farmerCode as string;

    // --- (f) pricing + GSTIN change in acme only. -----------------------
    const priceSet = await requestJson('PUT', `${api(ACME_SLUG)}/settings`, { key: 'pricing.baseRate', value: '50' }, acmeHeaders);
    assert.equal(priceSet.status, 200, 'acme pricing change must be 200');
    const gstinSet = await requestJson('PUT', `${api(ACME_SLUG)}/settings`, { key: 'seller.gstin', value: '09AAAAA0000A1Z5' }, acmeHeaders);
    assert.equal(gstinSet.status, 200, 'acme GSTIN change must be 200');

    const pricingA = await getJson(`${api(ACME_SLUG)}/settings/pricing`, acmeHeaders);
    const pricingB = await getJson(`${api(GLOBEX_SLUG)}/settings/pricing`, globexHeaders);
    check('(f) acme pricing.baseRate is now 50', pricingA.json?.data?.params?.baseRate === 50);
    check('(f) globex pricing.baseRate is still the 34.5 default', pricingB.json?.data?.params?.baseRate === 34.5);

    const settingsA = await getJson(`${api(ACME_SLUG)}/settings`, acmeHeaders);
    const settingsB = await getJson(`${api(GLOBEX_SLUG)}/settings`, globexHeaders);
    check('(f) acme settings carry its GSTIN', settingsA.json?.data?.['seller.gstin'] === '09AAAAA0000A1Z5');
    check('(f) globex settings carry no GSTIN', settingsB.json?.data?.['seller.gstin'] === undefined);

    // Per-tenant pricing on the collection path (Phase 2a/2b conflict
    // resolution): a collection priced in globex must use globex's
    // pricing (34.5), not acme's 50; acme's must use 50.
    const collB2 = await requestJson(
      'POST',
      `${api(GLOBEX_SLUG)}/collections`,
      { farmerId: globexFarmerCode, date: today, shift: 'Evening', centre: 'Globex Centre', quantityLitres: 10, fat: 4.0, snf: 8.5, temperatureC: 18, testedBy: 'Isolation Test' },
      globexHeaders,
    );
    assert.equal(collB2.status, 201, 'globex second collection must be 201');
    check('collection in globex prices at 34.5, not acme\'s 50', collB2.json?.data?.ratePerLitre === 34.5 && collB2.json?.data?.payableAmount === 345);
    const collA2 = await requestJson(
      'POST',
      `${api(ACME_SLUG)}/collections`,
      { farmerId: acmeFarmerCode, date: today, shift: 'Evening', centre: 'Acme Centre', quantityLitres: 10, fat: 4.0, snf: 8.5, temperatureC: 18, testedBy: 'Isolation Test' },
      acmeHeaders,
    );
    assert.equal(collA2.status, 201, 'acme second collection must be 201');
    check('collection in acme prices at its own 50', collA2.json?.data?.ratePerLitre === 50 && collA2.json?.data?.payableAmount === 500);

    // --- (a) A cannot read any B row. -----------------------------------
    const farmersA = await getJson(`${api(ACME_SLUG)}/farmers`, acmeHeaders);
    check('(a) acme farmer list has only acme farmers', farmersA.json?.count === 1 && farmersA.json?.data?.every((f: any) => f.name === 'Acme Farmer'));
    const farmersB = await getJson(`${api(GLOBEX_SLUG)}/farmers`, globexHeaders);
    check('(a) globex farmer list has only globex farmers', farmersB.json?.count === 2 && farmersB.json?.data?.every((f: any) => f.name.startsWith('Globex Farmer')));

    const collsA = await getJson(`${api(ACME_SLUG)}/collections`, acmeHeaders);
    check('(a) acme collection list has only acme collections', Array.isArray(collsA.json?.data) && collsA.json.data.length === 2 && collsA.json.data.every((c: any) => c.centre === 'Acme Centre'));
    const collsB = await getJson(`${api(GLOBEX_SLUG)}/collections`, globexHeaders);
    check('(a) globex collection list has only globex collections', Array.isArray(collsB.json?.data) && collsB.json.data.length === 2 && collsB.json.data.every((c: any) => c.centre === 'Globex Centre'));

    const ordersA = await getJson(`${api(ACME_SLUG)}/sales/orders`, acmeHeaders);
    check('(a) acme order list has only acme orders', ordersA.json?.count === 1 && ordersA.json?.data?.[0]?.customerName === 'Acme Buyer');
    const ordersB = await getJson(`${api(GLOBEX_SLUG)}/sales/orders`, globexHeaders);
    check('(a) globex order list has only globex orders', ordersB.json?.count === 1 && ordersB.json?.data?.[0]?.customerName === 'Globex Buyer');

    // Audit log has no read API: assert through the scoped client — the
    // only query path — that each tenant's read sees only its own rows.
    const auditA = await tenantDb(acme.id).auditLogEntry.findMany({});
    const auditB = await tenantDb(globex.id).auditLogEntry.findMany({});
    check('(a) scoped audit read for acme sees only acme rows', auditA.length > 0 && auditA.every((r) => r.tenantId === acme.id));
    check('(a) scoped audit read for globex sees only globex rows', auditB.length > 0 && auditB.every((r) => r.tenantId === globex.id));
    check('(a) no audit row is visible to both tenants', auditA.every((r) => !auditB.some((s) => s.id === r.id)));

    // --- (b) cross-tenant single-record access -> 404, never 403. ------
    const crossFarmer = await getJson(`${api(ACME_SLUG)}/farmers/${globexOnlyCode}`, acmeHeaders);
    assert.equal(crossFarmer.status, 404, 'acme GET of a globex-only farmer must be 404');
    check('(b) GET globex-only farmer as acme -> 404 (not 403)', true);
    const ownFarmerB2 = await getJson(`${api(GLOBEX_SLUG)}/farmers/${globexOnlyCode}`, globexHeaders);
    assert.equal(ownFarmerB2.status, 200, 'globex GET of its own farmer must be 200');
    check('(b) same farmer code is 200 for its own tenant (row exists)', true);

    const crossInvoice = await getJson(`${api(ACME_SLUG)}/sales/orders/${globexOrderId}/invoice`, acmeHeaders);
    assert.equal(crossInvoice.status, 404, 'acme GET of a globex invoice must be 404');
    check('(b) GET globex order invoice as acme -> 404 (not 403)', true);
    const crossDispatch = await requestJson('PATCH', `${api(ACME_SLUG)}/sales/orders/${globexOrderId}/dispatch`, { vehicleNumber: 'UP65AB1234', driverName: 'Test' }, acmeHeaders);
    assert.equal(crossDispatch.status, 404, 'acme PATCH dispatch of a globex order must be 404');
    check('(b) PATCH globex order dispatch as acme -> 404 (not 403)', true);
    const crossPut = await requestJson(
      'PUT',
      `${api(ACME_SLUG)}/inventory/${globexItemId}`,
      { sku: 'SHARED-SKU', name: 'Shared Item', category: 'Test', openingBalance: 5, inward: 0, outward: 0, unitValue: 100 },
      acmeHeaders,
    );
    assert.equal(crossPut.status, 404, 'acme PUT of a globex inventory item must be 404');
    check('(b) PUT globex inventory item as acme -> 404 (not 403)', true);
    const crossDelete = await requestJson('DELETE', `${api(ACME_SLUG)}/soil/${globexSoilId}`, undefined, acmeHeaders);
    assert.equal(crossDelete.status, 404, 'acme DELETE of a globex soil input must be 404');
    check('(b) DELETE globex soil input as acme -> 404 (not 403)', true);
    const soilStillThere = await getJson(`${api(GLOBEX_SLUG)}/soil`, globexHeaders);
    check('(b) failed cross-tenant DELETE left the globex row intact', Array.isArray(soilStillThere.json?.data) && soilStillThere.json.data.some((s: any) => s.id === globexSoilId));

    // --- (c) forged tenantId in a body is ignored. ----------------------
    const forgedFarmer = await requestJson(
      'POST',
      `${api(ACME_SLUG)}/farmers`,
      { name: 'Forged Tenant Farmer', village: 'Acme Village', contactNumber: '9000000044', cattleCount: 1, tenantId: globex.id },
      acmeHeaders,
    );
    assert.equal(forgedFarmer.status, 201, 'farmer create with a forged tenantId must still be 201');
    const forgedFarmerRow = await prisma.farmer.findUnique({ where: { id: forgedFarmer.json?.data?.id } });
    check('(c) forged tenantId on farmer create is ignored (row is acme\'s)', forgedFarmerRow?.tenantId === acme.id);
    const globexFarmersAfter = await getJson(`${api(GLOBEX_SLUG)}/farmers`, globexHeaders);
    check('(c) forged farmer is invisible to globex', !globexFarmersAfter.json?.data?.some((f: any) => f.name === 'Forged Tenant Farmer'));

    const forgedColl = await requestJson(
      'POST',
      `${api(ACME_SLUG)}/collections`,
      { farmerId: acmeFarmerCode, date: today, shift: 'Morning', centre: 'Acme Centre', quantityLitres: 5, fat: 4.0, snf: 8.5, temperatureC: 18, testedBy: 'Isolation Test', tenantId: globex.id },
      acmeHeaders,
    );
    assert.equal(forgedColl.status, 201, 'collection create with a forged tenantId must still be 201');
    const forgedCollRow = await prisma.milkCollectionRecord.findUnique({ where: { id: forgedColl.json?.data?.id } });
    check('(c) forged tenantId on collection create is ignored (row is acme\'s)', forgedCollRow?.tenantId === acme.id);

    const forgedPut = await requestJson(
      'PUT',
      `${api(ACME_SLUG)}/inventory/${acmeItemId}`,
      { sku: 'SHARED-SKU', name: 'Shared Item', category: 'Test', openingBalance: 10, inward: 0, outward: 0, unitValue: 100, tenantId: globex.id },
      acmeHeaders,
    );
    assert.equal(forgedPut.status, 200, 'inventory update with a forged tenantId must still be 200');
    const forgedPutRow = await prisma.inventoryItem.findUnique({ where: { id: acmeItemId } });
    check('(c) forged tenantId on inventory update is ignored (row stays acme\'s)', forgedPutRow?.tenantId === acme.id);

    // --- (d) A's JWT fails on B. ----------------------------------------
    const jwtOnB = await getJson(`${api(GLOBEX_SLUG)}/farmers`, acmeHeaders);
    assert.equal(jwtOnB.status, 401, 'acme JWT on globex must be 401');
    check('(d) acme JWT on globex -> 401', true);
    const jwtOnA = await getJson(`${api(ACME_SLUG)}/farmers`, globexHeaders);
    assert.equal(jwtOnA.status, 401, 'globex JWT on acme must be 401');
    check('(d) globex JWT on acme -> 401', true);

    console.log(`\nTENANT ISOLATION: ${passed} passed, 0 failed`);
  } finally {
    server.close();
    // Best-effort cleanup of the synthetic rows (the whole DB file is
    // throwaway and removed after verification anyway). Children first
    // so the composite FKs do not block the parent deletes.
    const tenantIds = [acme.id, globex.id];
    await prisma.milkCollectionRecord.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => undefined);
    await prisma.salesOrder.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => undefined);
    await prisma.inventoryMovement.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => undefined);
    await prisma.inventoryItem.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => undefined);
    await prisma.soilInput.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => undefined);
    await prisma.auditLogEntry.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => undefined);
    await prisma.systemSetting.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => undefined);
    await prisma.refreshToken.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => undefined);
    await prisma.farmer.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => undefined);
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } }).catch(() => undefined);
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
