// D6 browser test — Farmer Portal Access (public request form + admin
// approval queue in Farmer Management).
// Logs in as CEO, creates a fresh farmer via the API, submits a portal-
// access request from the public form (wrong phone first, then the right
// one), and approves it from the admin queue in the browser. Every step
// is cross-checked via the API (same logged-in session). The farmer login
// itself (password via reset flow + farmer-scoped portal) is covered by
// the API-level test (scripts/test_portal_access.ts, 30/30) and the live
// smoke script, not repeated here.
// Reads SEED_DEMO_PASSWORD from the local .env only; never prints it.
// Screenshots: qa_evidence/portal-access-ui-2026-12-21/
// Starts its own API (:5000) + Vite (:3000) against the local demo DB
// and stops them at the end, like scripts/live_smoke_check.sh.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const ROOT = '/home/hatch/workspace/erp-dairy-production';
const OUT = `${ROOT}/qa_evidence/portal-access-ui-2026-12-21`;
fs.mkdirSync(OUT, { recursive: true });
const env = fs.readFileSync(`${ROOT}/.env`, 'utf8');
const pw = (env.match(/^SEED_DEMO_PASSWORD=(.*)$/m) || [])[1]?.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
if (!pw) throw new Error('No SEED_DEMO_PASSWORD in local .env');

const RUN_SUFFIX = String(Date.now() % 100000).padStart(5, '0');
const PHONE = `98765${RUN_SUFFIX}`; // 10 digits, fresh per run
const PORTAL_EMAIL = `d6.qa.${RUN_SUFFIX}@example.invalid`;
const results = [];
const ok = (step, detail) => { results.push({ step, pass: true, detail }); console.log(`PASS  ${step} — ${detail}`); };
const fail = (step, detail) => { results.push({ step, pass: false, detail }); console.log(`FAIL  ${step} — ${detail}`); };

// --- servers (own process groups so cleanup kills the children too) ---
const startServer = (cmd, args, logFile, envExtra = {}) => {
  const log = fs.openSync(logFile, 'w');
  const child = spawn(cmd, args, {
    cwd: ROOT, detached: true, stdio: ['ignore', log, log],
    env: { ...process.env, ...envExtra },
  });
  return child;
};
const waitFor = async (url, tries = 30) => {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
};

const api = startServer('npx', ['tsx', 'server/src/index.ts'], '/tmp/erp-qa-portal-api.log', { PAYMENT_WEBHOOK_SECRET: 'qa-webhook-secret-test' });
const web = startServer('npx', ['vite', '--port=3000', '--host=127.0.0.1'], '/tmp/erp-qa-portal-web.log');
const cleanup = () => {
  for (const child of [api, web]) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
  }
};
process.on('SIGINT', () => { cleanup(); process.exit(1); });

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
// "Failed to load resource" console lines are the browser logging HTTP
// error responses the app handles and shows in the UI — this script
// deliberately triggers two (wrong phone -> 404, duplicate -> 409), and
// the signed-out first load 401s on the business lists (pre-existing,
// verified by probe: zero 401s once signed in). Neither is an app error;
// any other console error, and any uncaught pageerror, still fails.
page.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push('console: ' + m.text().slice(0, 200)); });
const shot = async (name) => { await page.screenshot({ path: `${OUT}/${name}` }); console.log('saved', name); };

let farmerCode = '';
try {
  if (!(await waitFor('http://localhost:5000/healthz'))) throw new Error('API did not come up');
  if (!(await waitFor('http://localhost:3000/'))) throw new Error('Vite did not come up');

  // --- Login as CEO, create a fresh farmer via the API (same session) ---
  await page.goto('http://localhost:3000', { waitUntil: 'networkidle' });
  await page.locator('input[type="email"]').fill('ceo@dairyos.enterprise');
  await page.locator('input[type="password"]').fill(pw);
  await page.getByRole('button', { name: 'Sign In to DairyOS' }).click();
  await page.getByText('Farmer Supply', { exact: true }).waitFor({ timeout: 15000 });
  ok('login-ceo', 'Signed in as CEO, dashboard loaded');

  // The sign-in screen carries the public portal-access link (D6).
  // It is only visible while signed out, so check it on a fresh context below.
  const created = await page.evaluate(async (phone) => {
    const res = await fetch('/api/v1/farmers', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'QA Portal Farmer', phone, village: 'Sikhar', cattleCount: 2 }),
    });
    return { status: res.status, text: await res.text() };
  }, PHONE);
  const farmer = JSON.parse(created.text)?.data;
  if (created.status !== 201 || !farmer?.farmerCode) throw new Error('Farmer create failed: ' + created.text.slice(0, 200));
  farmerCode = farmer.farmerCode;
  ok('farmer-create', `Fresh farmer ${farmerCode} created (phone ${PHONE})`);

  // --- Public form: wrong phone first, then the right one ---
  await page.goto('http://localhost:3000/#/farmer-portal-access', { waitUntil: 'networkidle' });
  await page.getByText('Request Farmer Portal Access', { exact: true }).waitFor({ timeout: 10000 });
  const consentText = await page.locator('text=I consent to the dairy cooperative creating a farmer portal login').first().textContent().catch(() => '');
  if (consentText) ok('public-form-consent', 'Public form loads with the D6 consent text');
  else fail('public-form-consent', 'Consent text not found on the public form');

  const fillForm = async (code, phone, email) => {
    await page.locator('input[placeholder="e.g. FARM-017"]').fill(code);
    await page.locator('input[placeholder="10-digit mobile on record"]').fill(phone);
    await page.locator('input[placeholder="you@example.com"]').fill(email);
    await page.locator('input[type="checkbox"]').check();
  };
  await fillForm(farmerCode, '9000000099', PORTAL_EMAIL);
  await page.getByRole('button', { name: 'Submit Request' }).click();
  await page.getByRole('alert').waitFor({ timeout: 10000 });
  const wrongPhoneAlert = await page.getByRole('alert').textContent();
  if ((wrongPhoneAlert || '').includes('No farmer matches')) ok('public-form-wrong-phone', 'Wrong phone rejected with the generic message in the UI');
  else fail('public-form-wrong-phone', 'Unexpected alert: ' + (wrongPhoneAlert || '').slice(0, 120));
  await shot('01-wrong-phone-rejected.png');

  await fillForm(farmerCode, PHONE, PORTAL_EMAIL);
  await page.getByRole('button', { name: 'Submit Request' }).click();
  await page.getByText('Request received', { exact: true }).waitFor({ timeout: 10000 });
  ok('public-form-submit', 'Valid request submitted — "Request received" shown');
  await shot('02-request-received.png');

  // Duplicate from the public form must be refused (409 -> alert).
  // Navigate away and back first: the success screen replaces the form,
  // and re-going to the same hash would not remount it.
  await page.goto('http://localhost:3000/#/farmer-register', { waitUntil: 'networkidle' });
  await page.goto('http://localhost:3000/#/farmer-portal-access', { waitUntil: 'networkidle' });
  await page.getByText('Request Farmer Portal Access', { exact: true }).waitFor({ timeout: 10000 });
  await fillForm(farmerCode, PHONE, PORTAL_EMAIL);
  await page.getByRole('button', { name: 'Submit Request' }).click();
  await page.getByRole('alert').waitFor({ timeout: 10000 });
  const dupAlert = await page.getByRole('alert').textContent();
  if ((dupAlert || '').includes('already pending')) ok('public-form-duplicate', 'Duplicate pending request refused in the UI');
  else fail('public-form-duplicate', 'Unexpected alert: ' + (dupAlert || '').slice(0, 120));

  // --- Admin queue: approve from the browser ---
  await page.goto('http://localhost:3000', { waitUntil: 'networkidle' });
  await page.locator('aside nav button').filter({ hasText: 'Farmers & Procurement' }).first().click();
  await page.waitForTimeout(1200);
  const queueHeading = await page.getByText('Portal Access Requests', { exact: true }).first();
  await queueHeading.scrollIntoViewIfNeeded();
  await page.waitForTimeout(800);
  const row = page.locator('table tbody tr', { hasText: PORTAL_EMAIL }).first();
  if ((await row.count()) === 0) fail('admin-queue-row', 'Pending request row not visible in the queue');
  else ok('admin-queue-row', `Pending request for ${farmerCode} visible in the queue`);
  await shot('03-queue-pending.png');
  await row.locator('button', { hasText: 'Approve' }).click();
  await page.getByText('Confirm Approval', { exact: true }).waitFor({ timeout: 10000 });
  // The confirm panel states plainly that no password is set.
  const confirmText = await page.locator('text=No password is set').first().textContent().catch(() => '');
  if (confirmText) ok('approve-panel-note', 'Approve panel states no password is set (reset link instead)');
  else fail('approve-panel-note', 'Approve panel note about no password not found');
  await page.getByRole('button', { name: 'Confirm Approval' }).click();
  await page.getByText(`Approved — portal login created for ${PORTAL_EMAIL}`, { exact: false }).waitFor({ timeout: 10000 });
  ok('admin-approve', 'Approved in the browser — notice names the portal login');
  await shot('04-approved.png');

  // API cross-check: the request is Approved and the user exists linked.
  const approved = await page.evaluate(async () => {
    const res = await fetch('/api/v1/farmer/portal-access-requests?status=Approved', { credentials: 'same-origin' });
    return { status: res.status, text: await res.text() };
  });
  const approvedRows = JSON.parse(approved.text)?.data || [];
  if (approvedRows.some((r) => r.email === PORTAL_EMAIL && r.status === 'Approved')) ok('api-approved', 'API confirms the request is Approved');
  else fail('api-approved', 'Approved request not found via API: ' + approved.text.slice(0, 200));

  // --- Sign-in screen link (fresh context, signed out) ---
  // Note: a signed-out load makes the app fetch its business lists and
  // get 401s (pre-existing: the context fetches before sign-in — the
  // probe shows the same 401s on /settings, /sales/orders, /products,
  // etc. with no D6 code involved, and zero 401s once signed in). Those
  // surface as "Failed to load resource" lines, ignored like on the main
  // page; any other error on the signed-out page still fails.
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page2 = await ctx2.newPage();
  const errors2 = [];
  page2.on('pageerror', (e) => errors2.push('pageerror: ' + e.message));
  page2.on('console', (m) => {
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors2.push('console: ' + m.text().slice(0, 200));
  });
  await page2.goto('http://localhost:3000', { waitUntil: 'networkidle' });
  const link = page2.locator('a[href="/#/farmer-portal-access"]');
  if ((await link.count()) > 0 && (await link.textContent() || '').includes('Request farmer portal access')) ok('signin-link', 'Sign-in screen links to the portal-access form');
  else fail('signin-link', 'Portal-access link not found on the sign-in screen');
  await ctx2.close();

  if (errors.length || errors2.length) fail('page-errors', [...errors, ...errors2].join(' | ').slice(0, 500));
  else ok('page-errors', 'No page errors or other console errors ("Failed to load resource" lines excluded — handled HTTP errors, see note above)');
} catch (err) {
  fail('script-error', err instanceof Error ? err.message : String(err));
  try { await shot('99-error.png'); } catch { /* ignore */ }
} finally {
  await browser.close();
  cleanup();
  await new Promise((r) => setTimeout(r, 1500));
}

const passed = results.filter((r) => r.pass).length;
console.log(`\nD6 PORTAL ACCESS UI: ${passed}/${results.length} checks passed${farmerCode ? ` (farmer ${farmerCode})` : ''}`);
if (passed !== results.length) process.exit(1);
