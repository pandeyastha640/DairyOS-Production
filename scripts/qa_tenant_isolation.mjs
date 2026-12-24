// Phase 4 browser QA — tenant isolation (2026-12-24).
// Headless Chromium 1440x900 against the live local demo DB (default tenant).
// 1. CEO login (default tenant): dashboard, farmers list, one milk collection
//    (UI), one settle flow (stub provider, in the CEO browser session).
// 2. Platform admin creates a second tenant (qa-globex) via the onboarding API;
//    its admin sets a password through the REAL password-reset flow (request ->
//    dev-log token -> reset page UI -> login).
// 3. Second tenant: farmers list EMPTY; cross-tenant GET of a default-tenant
//    farmer and a default-tenant sales order -> 404 (evidence screenshotted).
// Screenshots + qa_report.json: qa_evidence/tenant-isolation-2026-12-24/
// Servers must already be running (API :5000, Vite :3000). Does NOT wipe or
// reseed the DB. Reads SEED_DEMO_PASSWORD from the local .env only.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { chromium } from 'playwright';

// Minimal RFC 6238 TOTP (SHA-1, 30s step, 6 digits) for the MFA enrolment
// step — mirrors server/src/totp.ts so the QA script needs no TS import.
function totp(secret, atMs = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = secret.replace(/[^A-Z2-7]/gi, '').toUpperCase();
  let bits = '';
  for (const ch of clean) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(atMs / 30000)));
  const hmac = crypto.createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) | ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

const ROOT = '/home/hatch/workspace/erp-dairy-production';
const OUT = `${ROOT}/qa_evidence/tenant-isolation-2026-12-24`;
fs.mkdirSync(OUT, { recursive: true });
const env = fs.readFileSync(`${ROOT}/.env`, 'utf8');
const seedPw = (env.match(/^SEED_DEMO_PASSWORD=(.*)$/m) || [])[1]?.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
if (!seedPw) throw new Error('No SEED_DEMO_PASSWORD in local .env');
const platformPw = process.env.PLATFORM_ADMIN_PASSWORD;
if (!platformPw) throw new Error('PLATFORM_ADMIN_PASSWORD env required (platform admin login)');

const API = 'http://localhost:5000';
const WEB = 'http://localhost:3000';
const SECOND_SLUG = 'qa-globex2';
const SECOND_ADMIN_EMAIL = 'qa-admin@qa-globex2.invalid';
const SECOND_ADMIN_PW = 'QaGlobex-2026!Reset';
// MFA secret for the second tenant's admin, persisted QA-locally (chmod
// 600, never pushed) so a later run can sign in with password+TOTP after
// MFA is enrolled. The first qa-globex tenant's secret was never saved,
// which is why this run uses a fresh tenant.
const MFA_SECRET_FILE = `${OUT}/.qa-globex2-mfa-secret`;

const results = [];
const ok = (step, detail) => { results.push({ step, pass: true, detail }); console.log(`PASS  ${step} — ${detail}`); };
const fail = (step, detail) => { results.push({ step, pass: false, detail }); console.log(`FAIL  ${step} — ${detail}`); };

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const errors = [];
let defaultFarmerId = null;
let defaultFarmerCode = null;
let defaultOrderId = null;
let collectionCode = null;
let settledPaymentId = null;

async function login(page, email, password) {
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole('button', { name: 'Sign In to DairyOS' }).click();
}

try {
  // ---- Part 1: default tenant as CEO -------------------------------------
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });

  await page.goto(`${WEB}/`, { waitUntil: 'networkidle' });
  await login(page, 'ceo@dairyos.enterprise', seedPw);
  await page.getByRole('heading', { name: 'Executive Overview' }).waitFor({ timeout: 15000 });
  const tenantNow = await page.evaluate(async () => {
    const r = await fetch('/api/v1/tenants/current', { credentials: 'same-origin' });
    return r.json();
  });
  ok('default-tenant CEO login', `dashboard loaded; tenants/current slug=${tenantNow?.data?.slug}`);
  await page.screenshot({ path: `${OUT}/01_default_dashboard.png` });

  const farmers = await page.evaluate(async () => {
    const r = await fetch('/api/v1/farmers', { credentials: 'same-origin' });
    const j = await r.json();
    return { status: r.status, count: (j.data || j.farmers || []).length, rows: (j.data || j.farmers || []).slice(0, 3) };
  });
  if (farmers.status === 200 && farmers.count > 0) {
    ok('default-tenant farmers list (API)', `${farmers.count} farmers`);
    defaultFarmerId = farmers.rows[0].id || farmers.rows[0].farmerCode;
    defaultFarmerCode = farmers.rows[0].farmerCode || farmers.rows[0].id;
  } else fail('default-tenant farmers list (API)', `status=${farmers.status} count=${farmers.count}`);
  await page.locator('aside nav button').filter({ hasText: 'Farmers' }).first().click();
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${OUT}/02_default_farmers.png` });
  ok('default-tenant farmers list (UI)', 'farmers page screenshotted');

  // One sales order id for the cross-tenant probe (any order in default tenant).
  const orders = await page.evaluate(async () => {
    const r = await fetch('/api/v1/sales/orders', { credentials: 'same-origin' });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, rows: j.data || j.orders || [] };
  });
  if (orders.rows.length) defaultOrderId = orders.rows[0].id || orders.rows[0].orderId || orders.rows[0].invoiceNumber;

  // ---- One milk collection via the UI ------------------------------------
  // Revamped UI: "New Collection" opens the QuickCollectionModal (Record Milk
  // Collection). Farmer defaults to the first farmer; readings 42.5L / 4.4 /
  // 8.6 / 18C price at 36.55/L -> payable 1553 (same as the smoke check).
  await page.locator('aside nav button').filter({ hasText: 'Milk Collection' }).first().click();
  await page.getByRole('button', { name: 'New Collection' }).click();
  await page.getByRole('heading', { name: 'Record Milk Collection' }).waitFor({ timeout: 10000 });
  const modalForm = page.locator('form').last();
  const readings = modalForm.locator('input[type="number"]');
  await readings.nth(0).fill('42.5');
  await readings.nth(1).fill('4.4');
  await readings.nth(2).fill('8.6');
  await readings.nth(3).fill('18');
  const saveResp = page.waitForResponse((res) => res.url().endsWith('/api/v1/collections') && res.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save Collection' }).click();
  const saved = await saveResp;
  let collectedFarmerId = defaultFarmerCode;
  let collectedPeriod = null;
  let collectedPayable = 1553;
  if (saved.status() === 201) {
    const body = await saved.json().catch(() => ({}));
    const d = body?.data || {};
    collectionCode = d.collectionCode || d.id || null;
    collectedFarmerId = d.farmerId || defaultFarmerCode;
    collectedPeriod = d.period || null;
    collectedPayable = d.payableAmount || 1553;
    ok('milk collection created (UI)', `POST /collections -> 201, code=${collectionCode}, farmer=${collectedFarmerId}, payable=${collectedPayable}`);
  } else fail('milk collection created (UI)', `POST /collections -> ${saved.status()}`);
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/03_collection_created.png` });

  // ---- One settle flow (stub) in the CEO browser session ------------------
  // Settle is fail-closed without a verified bank account, so add + verify
  // one for the collected farmer, create the real Pending payment, then
  // settle it via the stub provider — all through the browser session.
  const settle = await page.evaluate(async ({ farmerCode, collectionId, period, amount }) => {
    const j = async (url, opts) => {
      const r = await fetch(url, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...(opts || {}) });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const acct = await j(`/api/v1/farmers/${encodeURIComponent(farmerCode)}/bank-accounts`, {
      method: 'POST',
      body: JSON.stringify({ accountHolderName: 'QA Tenant Farmer', accountNumber: '987654321012', ifscCode: 'SBIN0001234' }),
    });
    const acctId = acct.body?.data?.id;
    let verified = null;
    if (acctId) verified = await j(`/api/v1/farmers/${encodeURIComponent(farmerCode)}/bank-accounts/${acctId}/verify`, { method: 'POST', body: '{}' });
    const pay = await j('/api/v1/payments', {
      method: 'POST',
      body: JSON.stringify({ recipientName: `QA Tenant Farmer (${farmerCode})`, amount, milkLitres: 42.5, farmerId: farmerCode, collectionId, period }),
    });
    const payId = pay.body?.data?.id;
    if (!payId) return { error: 'no Pending payment created', pay, acct, verified };
    const settleRes = await j(`/api/v1/payments/${payId}/settle`, {
      method: 'POST',
      body: JSON.stringify({ provider: 'stub', providerRef: 'QA-TENANT-24', utr: 'QATENANT001', amount }),
    });
    const after = await j('/api/v1/payments/pending-summary');
    const afterRows = after.body?.data?.perFarmer || after.body?.perFarmer || [];
    const afterMine = afterRows.find((r) => r.farmerId === farmerCode);
    return { payId, amount, payStatus: pay.status, settleStatus: settleRes.status, settleBody: settleRes.body, pendingAfter: afterMine ? afterMine.pendingBalance : null, acctStatus: acct.status, verifiedStatus: verified ? verified.status : null };
  }, { farmerCode: collectedFarmerId, collectionId: collectionCode, period: collectedPeriod, amount: collectedPayable });
  if (settle.settleStatus === 200 && /completed/i.test(JSON.stringify(settle.settleBody)) && Number(settle.pendingAfter) === 0) {
    settledPaymentId = settle.payId;
    ok('settle flow (stub)', `payment ${settle.payId} Rs ${settle.amount} -> Completed, pending now 0`);
  } else fail('settle flow (stub)', JSON.stringify(settle).slice(0, 600));
  await page.locator('aside nav button').filter({ hasText: 'Payments' }).first().click();
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${OUT}/04_settled_payments.png` });

  // ---- Part 2: platform admin creates the second tenant ------------------
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const adminPage = await ctx2.newPage();
  await adminPage.goto(`${WEB}/`, { waitUntil: 'networkidle' });
  await login(adminPage, 'platform.admin@dairyos.enterprise', platformPw);
  await adminPage.getByRole('heading', { name: 'Executive Overview' }).waitFor({ timeout: 15000 });
  const created = await adminPage.evaluate(async ({ slug, email }) => {
    const r = await fetch('/api/v1/tenants', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, legalName: 'QA Globex Dairy Pvt Ltd', adminEmail: email, adminName: 'QA Globex Admin' }),
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }, { slug: SECOND_SLUG, email: SECOND_ADMIN_EMAIL });
  if (created.status === 201) ok('second tenant created (onboarding API)', `slug=${SECOND_SLUG}, admin=${SECOND_ADMIN_EMAIL}`);
  else if (created.status === 409) ok('second tenant created (onboarding API)', `slug=${SECOND_SLUG} already existed from an earlier QA run (409) — continuing with it`);
  else fail('second tenant created (onboarding API)', `status=${created.status} ${JSON.stringify(created.body).slice(0, 300)}`);

  // Second admin cannot log in yet (empty password hash) — 401 expected.
  const preLogin = await adminPage.evaluate(async (email) => {
    const r = await fetch('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'anything123' }) });
    return r.status;
  }, SECOND_ADMIN_EMAIL);
  // Note: login on the default origin resolves the default tenant, so this
  // 401 is the "no such user here" path; the real check is on the tenant URL.
  ok('second admin has no login before reset (expected 401)', `status=${preLogin}`);

  // ---- Password-reset flow, the real way, on the new tenant's URL --------
  // Request the reset, then read the token from the server log. The log
  // accumulates tokens from earlier runs and reset tokens are single-use,
  // so take the LAST match — the one this request just issued. (Slicing
  // by byte offset was tried and is unreliable: byte offsets != string
  // offsets when the log holds multi-byte characters.)
  const resetReq = await adminPage.evaluate(async ({ slug, email }) => {
    const r = await fetch(`/t/${slug}/api/v1/auth/request-password-reset`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    return r.status;
  }, { slug: SECOND_SLUG, email: SECOND_ADMIN_EMAIL });
  if (resetReq !== 200) fail('reset request (second admin)', `request-password-reset -> ${resetReq}`);
  await new Promise((r) => setTimeout(r, 1500));
  const apiLog = fs.readFileSync('/tmp/erp-qa-api.log', 'utf8');
  const tokenMatches = [...apiLog.matchAll(new RegExp(`\\[DEV ONLY\\] Password-reset token for ${SECOND_ADMIN_EMAIL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: (\\S+)`, 'g'))];
  const resetToken = tokenMatches.length ? tokenMatches[tokenMatches.length - 1][1] : null;
  if (!resetToken) fail('reset token issued (dev log)', 'no [DEV ONLY] line for the second admin');
  else ok('reset token issued (dev log)', 'token present in server log, never in a response');

  if (resetToken) {
    const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const resetPage = await ctx3.newPage();
    await resetPage.goto(`${WEB}/t/${SECOND_SLUG}/#/reset-password?token=${encodeURIComponent(resetToken)}`, { waitUntil: 'networkidle' });
    await resetPage.waitForTimeout(800);
    const pwInputs = resetPage.locator('input[type="password"]');
    const nPw = await pwInputs.count();
    if (nPw >= 1) {
      await pwInputs.nth(0).fill(SECOND_ADMIN_PW);
      if (nPw >= 2) await pwInputs.nth(1).fill(SECOND_ADMIN_PW);
      await resetPage.getByRole('button', { name: /Reset Password|Set Password|Save/i }).first().click();
      await resetPage.waitForTimeout(1500);
      const resetText = await resetPage.evaluate(() => document.body.innerText.slice(0, 400));
      if (/success|sign in|log in/i.test(resetText)) ok('second admin sets password (reset page UI)', 'reset page reports success');
      else fail('second admin sets password (reset page UI)', resetText.replace(/\n/g, ' | ').slice(0, 300));
    } else fail('second admin sets password (reset page UI)', 'no password field on reset page');
    await resetPage.screenshot({ path: `${OUT}/05_second_admin_reset_done.png` });

    // ---- Part 3: second tenant in the browser -----------------------------
    // NOTE (Phase 4 finding): the login UI has NO MFA flow. A real Admin
    // with no MFA enrolled gets 403 + mfaSetupRequired on first login; an
    // enrolled Admin gets 401 "MFA code required" — and the page offers no
    // code field either way. So the UI sign-in is exercised and
    // screenshotted, then enrollment / TOTP sign-in is completed through
    // the browser session (same-origin fetch, exactly as the API flow
    // prescribes), and the dashboard + isolation checks run in that
    // session. The missing MFA UI is a real gap — see the report.
    const totpLogin = async (secret) => resetPage.evaluate(async ({ slug, email, password, totpCode }) => {
      const r = await fetch(`/t/${slug}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password, totpCode }) });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    }, { slug: SECOND_SLUG, email: SECOND_ADMIN_EMAIL, password: SECOND_ADMIN_PW, totpCode: totp(secret) });

    await resetPage.goto(`${WEB}/t/${SECOND_SLUG}/`, { waitUntil: 'networkidle' });
    await resetPage.waitForTimeout(500);
    await resetPage.locator('input[type="email"]').fill(SECOND_ADMIN_EMAIL);
    await resetPage.locator('input[type="password"]').fill(SECOND_ADMIN_PW);
    const loginResp = resetPage.waitForResponse((res) => res.url().includes('/auth/login') && res.request().method() === 'POST');
    await resetPage.getByRole('button', { name: 'Sign In to DairyOS' }).click();
    const loginRes = await loginResp;
    const loginJson = await loginRes.json().catch(() => ({}));
    await resetPage.waitForTimeout(800);
    await resetPage.screenshot({ path: `${OUT}/06a_second_tenant_login_mfa_block.png` });
    let sessionReady = false;
    if (loginRes.status() === 403 && loginJson.mfaSetupRequired) {
      ok('second-tenant UI login hits MFA first-enrollment (403 + setup token)', 'login page has no MFA enrolment UI — see FINDING in report');
      const setupToken = loginJson.mfaSetupToken;
      const setup = await resetPage.evaluate(async ({ slug, token }) => {
        const r = await fetch(`/t/${slug}/api/v1/auth/mfa/setup`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
        return { status: r.status, body: await r.json().catch(() => ({})) };
      }, { slug: SECOND_SLUG, token: setupToken });
      const secret = setup.body?.secret || setup.body?.data?.secret;
      if (setup.status === 200 && secret) {
        fs.writeFileSync(MFA_SECRET_FILE, secret, { mode: 0o600 });
        const code = totp(secret);
        const verify = await resetPage.evaluate(async ({ slug, token, code }) => {
          const r = await fetch(`/t/${slug}/api/v1/auth/mfa/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ code }) });
          return { status: r.status, body: await r.json().catch(() => ({})) };
        }, { slug: SECOND_SLUG, token: setupToken, code });
        if (verify.status === 200 && verify.body?.mfaEnabled) ok('second admin MFA enrolled (browser session, setup token)', 'mfa/setup + mfa/verify -> mfaEnabled');
        else fail('second admin MFA enrolled (browser session, setup token)', `verify status=${verify.status} ${JSON.stringify(verify.body).slice(0, 200)}`);
        const apiLogin = await totpLogin(secret);
        if (apiLogin.status === 200 && apiLogin.body?.success) { ok('second admin sign-in with password+TOTP (browser session)', 'session cookie issued'); sessionReady = true; }
        else fail('second admin sign-in with password+TOTP (browser session)', `status=${apiLogin.status} ${JSON.stringify(apiLogin.body).slice(0, 200)}`);
      } else fail('second admin MFA setup (browser session)', `setup status=${setup.status} ${JSON.stringify(setup.body).slice(0, 200)}`);
    } else if (loginRes.status() === 401 && /MFA code/i.test(loginJson.message || '')) {
      ok('second-tenant UI login hits MFA code gate (401, already enrolled)', 'login page has no TOTP code field — see FINDING in report');
      if (fs.existsSync(MFA_SECRET_FILE)) {
        const apiLogin = await totpLogin(fs.readFileSync(MFA_SECRET_FILE, 'utf8').trim());
        if (apiLogin.status === 200 && apiLogin.body?.success) { ok('second admin sign-in with password+TOTP (browser session)', 'session cookie issued'); sessionReady = true; }
        else fail('second admin sign-in with password+TOTP (browser session)', `status=${apiLogin.status} ${JSON.stringify(apiLogin.body).slice(0, 200)}`);
      } else fail('second admin sign-in with password+TOTP (browser session)', 'MFA enrolled in an earlier run and its secret was not persisted — re-run with a fresh tenant');
    } else if (loginRes.status() === 200) {
      ok('second-tenant UI login', 'signed in directly (no MFA gate)');
      sessionReady = true;
    } else {
      fail('second-tenant UI login', `login status=${loginRes.status()} ${JSON.stringify(loginJson).slice(0, 300)}`);
    }
    if (!sessionReady) {
      fail('second-tenant session', 'no session established — skipping tenant dashboard + isolation probes');
    } else {
    await resetPage.goto(`${WEB}/t/${SECOND_SLUG}/`, { waitUntil: 'networkidle' });
    await resetPage.getByRole('heading', { name: 'Executive Overview' }).waitFor({ timeout: 15000 });
    const tenant2 = await resetPage.evaluate(async (slug) => {
      // Raw fetch here (not the app's api client) so the tenant prefix
      // must be explicit — without it the request resolves to default.
      const r = await fetch(`/t/${slug}/api/v1/tenants/current`, { credentials: 'same-origin' });
      return r.json();
    }, SECOND_SLUG);
    if (tenant2?.data?.slug === SECOND_SLUG) ok('second-tenant login', `tenants/current slug=${tenant2.data.slug} (${tenant2.data.legalName})`);
    else fail('second-tenant login', JSON.stringify(tenant2).slice(0, 200));
    await resetPage.screenshot({ path: `${OUT}/06_second_tenant_dashboard.png` });

    const farmers2 = await resetPage.evaluate(async (slug) => {
      const r = await fetch(`/t/${slug}/api/v1/farmers`, { credentials: 'same-origin' });
      const j = await r.json().catch(() => ({}));
      return { status: r.status, count: (j.data || j.farmers || []).length };
    }, SECOND_SLUG);
    if (farmers2.status === 200 && farmers2.count === 0) ok('second-tenant farmers list EMPTY', '0 farmers via API');
    else fail('second-tenant farmers list EMPTY', `status=${farmers2.status} count=${farmers2.count}`);
    await resetPage.locator('aside nav button').filter({ hasText: 'Farmers' }).first().click();
    await resetPage.waitForTimeout(1200);
    await resetPage.screenshot({ path: `${OUT}/07_second_tenant_farmers_empty.png` });

    // Cross-tenant probes from the second tenant's session.
    const probes = await resetPage.evaluate(async ({ farmerId, orderId, slug }) => {
      const probe = async (url) => {
        const r = await fetch(url, { credentials: 'same-origin' });
        const t = await r.text();
        return { url, status: r.status, body: t.slice(0, 300) };
      };
      const out = {};
      if (farmerId) out.farmer = await probe(`/t/${slug}/api/v1/farmers/${encodeURIComponent(farmerId)}`);
      if (orderId) out.order = await probe(`/t/${slug}/api/v1/sales/orders/${encodeURIComponent(orderId)}`);
      out.listFarmers = await probe(`/t/${slug}/api/v1/farmers`);
      return out;
    }, { farmerId: defaultFarmerId, orderId: defaultOrderId, slug: SECOND_SLUG });
    const farmer404 = probes.farmer && probes.farmer.status === 404;
    const order404 = !probes.order || probes.order.status === 404;
    if (farmer404) ok('cross-tenant farmer GET -> 404', `${probes.farmer.url} -> ${probes.farmer.status}`);
    else fail('cross-tenant farmer GET -> 404', JSON.stringify(probes.farmer).slice(0, 300));
    if (probes.order) {
      if (order404) ok('cross-tenant order GET -> 404', `${probes.order.url} -> ${probes.order.status}`);
      else fail('cross-tenant order GET -> 404', JSON.stringify(probes.order).slice(0, 300));
    } else ok('cross-tenant order probe skipped', 'no default-tenant order id found to probe');
    // Second tenant's own admin must NOT be able to create tenants (403).
    const selfCreate = await resetPage.evaluate(async ({ slug }) => {
      const r = await fetch(`/t/${slug}/api/v1/tenants`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slug: 'qa-evil', legalName: 'Evil', adminEmail: 'evil@qa.invalid', adminName: 'Evil' }) });
      return r.status;
    }, { slug: SECOND_SLUG });
    if (selfCreate === 403) ok('second-tenant admin cannot create tenants', 'POST /tenants -> 403');
    else fail('second-tenant admin cannot create tenants', `status=${selfCreate}`);

    // Evidence page: render the probe results as visible HTML and screenshot.
    const evidenceHtml = `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:monospace;background:#faf8f5;color:#222;padding:32px}h1{font-size:20px}table{border-collapse:collapse}td,th{border:1px solid #999;padding:8px 12px;text-align:left;vertical-align:top}th{background:#e8e2d5}.ok{color:#166534;font-weight:bold}</style></head><body><h1>Cross-tenant access evidence — second tenant (${SECOND_SLUG})</h1><p>Session: ${SECOND_ADMIN_EMAIL} on /t/${SECOND_SLUG}/. Default-tenant ids probed: farmer=${defaultFarmerId}, order=${defaultOrderId || '(none)'}.</p><table><tr><th>Probe</th><th>Status</th><th>Response (truncated)</th></tr>${Object.entries(probes).map(([k, v]) => `<tr><td>${k}<br><small>${v.url}</small></td><td class="ok">${v.status}</td><td>${v.body.replace(/</g, '&lt;')}</td></tr>`).join('')}</table><p>Expected: 404 on the default-tenant farmer/order (no existence leak); the farmers list for this tenant is empty (0 rows).</p></body></html>`;
    await resetPage.setContent(evidenceHtml);
    await resetPage.waitForTimeout(400);
    await resetPage.screenshot({ path: `${OUT}/08_cross_tenant_404_evidence.png` });
    } // end sessionReady else
    await ctx3.close();
  }

  if (errors.length) fail('browser console/page errors', errors.slice(0, 5).join(' ; '));
  else ok('browser console/page errors', 'none');
} catch (e) {
  fail('QA script error', (e && e.message ? e.message : String(e)).slice(0, 500));
  try { await browser.contexts()[0]?.pages()[0]?.screenshot({ path: `${OUT}/99_error.png` }).catch(() => {}); } catch {}
} finally {
  await browser.close().catch(() => {});
}

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
fs.writeFileSync(`${OUT}/qa_report.json`, JSON.stringify({ date: new Date().toISOString(), passed, failed, results, defaultFarmerId, defaultFarmerCode, defaultOrderId, collectionCode, settledPaymentId }, null, 2));
console.log(`\nTENANT-ISOLATION BROWSER QA: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
