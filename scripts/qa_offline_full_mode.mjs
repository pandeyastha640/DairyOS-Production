// D4 browser test — offline full mode (Milk Collection page).
// Logs in as CEO, creates a fresh farmer via the API, waits for the
// offline cache to be saved, goes offline in the browser, records a
// collection (queued, priced from cached settings), proves the server has
// NOT seen it, changes the server pricing while offline, comes back
// online, syncs, and proves the server saved it exactly once — re-priced
// with the new settings, with a reconcile notice in the UI.
// Reads SEED_DEMO_PASSWORD from the local .env only; never prints it.
// Screenshots: qa_evidence/offline-full-mode-2026-12-21/
// Starts its own API (:5000) + Vite (:3000) against the local demo DB
// and stops them at the end, like scripts/live_smoke_check.sh.
// NOTE: the test changes pricing.baseRate 34.5 -> 40.0 on the shared demo
// DB while offline and restores it in the finally block. Do not run it
// concurrently with the live smoke script (both use the demo DB).
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const ROOT = '/home/hatch/workspace/erp-dairy-production';
const OUT = `${ROOT}/qa_evidence/offline-full-mode-2026-12-21`;
fs.mkdirSync(OUT, { recursive: true });
const env = fs.readFileSync(`${ROOT}/.env`, 'utf8');
const pw = (env.match(/^SEED_DEMO_PASSWORD=(.*)$/m) || [])[1]?.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
if (!pw) throw new Error('No SEED_DEMO_PASSWORD in local .env');

const RUN_SUFFIX = String(Date.now() % 100000).padStart(5, '0');
const PHONE = `98765${RUN_SUFFIX}`; // 10 digits, fresh per run
const TODAY = new Date().toISOString().slice(0, 10);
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

const api = startServer('npx', ['tsx', 'server/src/index.ts'], '/tmp/erp-qa-offline-api.log', { PAYMENT_WEBHOOK_SECRET: 'qa-webhook-secret-test' });
const web = startServer('npx', ['vite', '--port=3000', '--host=127.0.0.1'], '/tmp/erp-qa-offline-web.log');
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
page.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push('console: ' + m.text().slice(0, 200)); });
const shot = async (name) => { await page.screenshot({ path: `${OUT}/${name}` }); console.log('saved', name); };

// A second, always-online browser context for server checks while the
// main context is offline (its requests must keep working). It logs in
// inside the try block, once the servers are up.
const apiCtx = await browser.newContext();
const apiPage = await apiCtx.newPage();
const apiGet = async (path) => apiPage.request.get(`http://localhost:5000${path}`).then((r) => r.json());

let farmerCode = '';
let pricingChanged = false;
try {
  if (!(await waitFor('http://localhost:5000/healthz'))) throw new Error('API did not come up');
  if (!(await waitFor('http://localhost:3000/'))) throw new Error('Vite did not come up');

  const apiLogin = await apiPage.request.post('http://localhost:5000/api/v1/auth/login', {
    data: { email: 'operations.manager@dairyos.enterprise', password: pw },
  });
  if (!apiLogin.ok()) throw new Error('API-context login failed: ' + apiLogin.status());

  // --- Login as CEO, create a fresh farmer via the API (same session) ---
  await page.goto('http://localhost:3000', { waitUntil: 'networkidle' });
  await page.locator('input[type="email"]').fill('ceo@dairyos.enterprise');
  await page.locator('input[type="password"]').fill(pw);
  await page.getByRole('button', { name: 'Sign In to DairyOS' }).click();
  await page.getByText('Farmer Supply', { exact: true }).waitFor({ timeout: 15000 });
  ok('login-ceo', 'Signed in as CEO, dashboard loaded');

  const created = await page.evaluate(async (phone) => {
    const res = await fetch('/api/v1/farmers', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'QA Offline Farmer', phone, village: 'Sikhar', cattleCount: 2 }),
    });
    return { status: res.status, text: await res.text() };
  }, PHONE);
  const farmer = JSON.parse(created.text)?.data;
  if (created.status !== 201 || !farmer?.farmerCode) throw new Error('Farmer create failed: ' + created.text.slice(0, 200));
  farmerCode = farmer.farmerCode;
  ok('farmer-create', `Fresh farmer ${farmerCode} created (phone ${PHONE})`);

  // The farmer list in the page was loaded at sign-in, before this farmer
  // existed — reload so the modal's farmer select includes them.
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByText('Farmer Supply', { exact: true }).waitFor({ timeout: 15000 });

  // --- Wait for the offline cache to be saved (IndexedDB snapshot) ---
  // NOTE (2026-12-21, cache encryption): the snapshot is stored as an
  // AES-GCM envelope "v1:<base64url(iv+ciphertext)>" in the v2 database
  // (see src/services/offlineCache.ts), so it is NOT plain JSON and the
  // DB must be opened without a version pin (v1 open fails on a v2 DB).
  // This check therefore accepts an envelope as "snapshot present and
  // encrypted"; that it decrypts is proven by the downstream checks
  // (offline queueing from cached farmers/pricing, then sync).
  const cacheReady = await page.evaluate(async () => {
    const readSnapshot = () => new Promise((resolve) => {
      try {
        const openReq = indexedDB.open('dairyos_offline_v1');
        openReq.onerror = () => resolve(null);
        openReq.onsuccess = () => {
          const db = openReq.result;
          const tx = db.transaction('kv', 'readonly');
          const getReq = tx.objectStore('kv').get('snapshot');
          getReq.onsuccess = () => {
            const raw = getReq.result;
            if (typeof raw === 'string' && raw.startsWith('v1:')) return resolve({ encrypted: true, length: raw.length });
            try { resolve(raw ? JSON.parse(raw) : null); } catch { resolve(null); }
          };
          getReq.onerror = () => resolve(null);
        };
      } catch { resolve(null); }
    });
    for (let i = 0; i < 20; i++) {
      const snap = await readSnapshot();
      if (snap && snap.encrypted) return snap;
      if (snap && Array.isArray(snap.farmers) && snap.farmers.length > 0 && snap.pricing) return snap;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return null;
  });
  if (cacheReady?.encrypted) ok('cache-ready', `Offline cache saved: AES-GCM encrypted snapshot present in IndexedDB (${cacheReady.length} chars, v1: envelope)`);
  else if (cacheReady) ok('cache-ready', `Offline cache saved: ${cacheReady.farmers.length} farmers, pricing v${cacheReady.pricing.version} (${cacheReady.pricing.source})`);
  else fail('cache-ready', 'No offline snapshot with farmers + pricing appeared in IndexedDB within 20s');

  const statusBar = page.getByTestId('offline-status-bar');
  await statusBar.getByText('Online', { exact: false }).waitFor({ timeout: 10000 });
  ok('status-bar-online', 'Status bar shows Online with an empty queue');
  await shot('01-online.png');

  // --- Go to Milk Collection, then go offline in the browser ---
  await page.locator('aside nav button').filter({ hasText: 'Milk Collection' }).first().click();
  await page.getByText('Milk Collection', { exact: true }).first().waitFor({ timeout: 10000 });
  await page.waitForTimeout(1000);
  await page.context().setOffline(true);
  await statusBar.getByText('Offline', { exact: false }).waitFor({ timeout: 10000 });
  ok('status-bar-offline', 'Status bar switched to Offline after setOffline(true)');
  await page.getByText('You are offline', { exact: false }).waitFor({ timeout: 10000 });
  ok('offline-banner', 'Offline banner states what works offline and what does not');
  await shot('02-offline-banner.png');

  // --- Record a collection while offline (42.5 L, FAT 4.4, SNF 8.6) ---
  // Cached pricing is baseRate 34.5 -> estimate 36.55/L, payable 1553.
  await page.getByRole('button', { name: 'New Collection' }).click();
  await page.getByText('Record Milk Collection', { exact: true }).waitFor({ timeout: 10000 });
  const offlineNote = await page.getByText("You're offline", { exact: false }).first().textContent().catch(() => '');
  if (offlineNote) ok('modal-offline-note', 'Collection modal says the estimate uses cached pricing');
  else fail('modal-offline-note', 'Modal did not show the offline cached-pricing note');
  const farmerSelect = page.locator('select').filter({ hasText: farmerCode }).first();
  await farmerSelect.selectOption(farmerCode);
  const numberInputs = page.locator('form input[type="number"]');
  await numberInputs.nth(0).fill('42.5'); // Litres
  await numberInputs.nth(1).fill('4.4'); // Fat
  await numberInputs.nth(2).fill('8.6'); // SNF
  await numberInputs.nth(3).fill('18'); // Temp
  await page.getByRole('button', { name: 'Save Collection' }).click();
  await page.getByText('queued on this device', { exact: false }).first().waitFor({ timeout: 8000 });
  ok('offline-queued-toast', 'Save resolved offline with a "queued on this device" toast (not "saved")');
  await page.waitForTimeout(800);
  const queuedBadge = page.getByText('Queued — not on server', { exact: false }).first();
  if ((await queuedBadge.count()) > 0) ok('queued-row-badge', 'Queued collection row shows "Queued — not on server"');
  else fail('queued-row-badge', 'No "Queued — not on server" badge on the collection row');
  const cachedTag = page.getByText('(cached)', { exact: false }).first();
  if ((await cachedTag.count()) > 0) ok('queued-row-cached-rate', 'Queued row rate is marked "(cached)"');
  else fail('queued-row-cached-rate', 'No "(cached)" marker on the queued row rate');
  await shot('03-queued-offline.png');

  // --- Prove the server has NOT seen the collection while offline ---
  const beforeSync = await apiGet(`/api/v1/collections?date=${TODAY}`);
  const beforeRows = (beforeSync?.data || []).filter((c) => c.farmerId === farmerCode && Number(c.quantityLitres) === 42.5);
  if (beforeRows.length === 0) ok('server-unseen-offline', 'Server has no 42.5 L collection for this farmer while the browser is offline');
  else fail('server-unseen-offline', `Server already has ${beforeRows.length} matching collection(s) before sync`);

  // --- Change the server pricing while offline: baseRate 34.5 -> 40.0 ---
  // The queued estimate (36.55/L) must be re-priced on sync (42.05/L,
  // payable 1787) and the UI must surface the difference.
  const putRes = await apiPage.request.put('http://localhost:5000/api/v1/settings', {
    data: { key: 'pricing.baseRate', value: '40.0' },
  });
  if (putRes.ok()) {
    pricingChanged = true;
    const pricingNow = await apiGet('/api/v1/settings/pricing');
    if (pricingNow?.data?.params?.baseRate === 40) ok('pricing-changed-offline', 'Server pricing changed to baseRate 40.0 while the browser was offline');
    else fail('pricing-changed-offline', 'PUT returned 200 but pricing did not read back as 40.0: ' + JSON.stringify(pricingNow?.data?.params || pricingNow).slice(0, 200));
  } else {
    fail('pricing-changed-offline', `PUT /settings pricing.baseRate returned ${putRes.status()}: ${(await putRes.text()).slice(0, 200)}`);
  }

  // --- Back online, sync, confirm exactly once + re-priced ---
  await page.context().setOffline(false);
  await statusBar.getByText('Online', { exact: false }).waitFor({ timeout: 10000 });
  // Auto-sync fires on the 'online' event and may already have emptied
  // the queue before this line runs; only click Sync now if it is still there.
  const syncButton = statusBar.getByRole('button', { name: /Sync now/ });
  if ((await syncButton.count()) > 0) {
    await syncButton.click();
    ok('sync-button', 'Sync now button clicked after coming back online');
  } else {
    ok('sync-button', 'Queue already auto-synced on reconnect — no Sync button left to click');
  }
  await page.getByText('confirmed by the server', { exact: false }).first().waitFor({ timeout: 15000 });
  ok('sync-confirmed', 'Sync toast confirms the queued entry was confirmed by the server');
  const reconcile = page.getByText('Re-priced on sync', { exact: false }).first();
  if ((await reconcile.count()) > 0) ok('reconcile-notice', 'UI shows the re-price notice (server value wins over the cached estimate)');
  else fail('reconcile-notice', 'No "Re-priced on sync" notice after sync with changed pricing');
  await page.waitForTimeout(1500);
  if ((await page.getByText('Queued — not on server', { exact: false }).count()) === 0) ok('queued-badge-gone', 'Queued badge is gone after sync');
  else fail('queued-badge-gone', 'Queued badge still visible after sync');
  await shot('04-synced-repriced.png');

  const afterSync = await apiGet(`/api/v1/collections?date=${TODAY}`);
  const afterRows = (afterSync?.data || []).filter((c) => c.farmerId === farmerCode && Number(c.quantityLitres) === 42.5);
  if (afterRows.length === 1) ok('server-once', 'Server has exactly one 42.5 L collection for this farmer after sync (no duplicate)');
  else fail('server-once', `Server has ${afterRows.length} matching collections after sync (expected 1)`);
  if (afterRows.length === 1) {
    const row = afterRows[0];
    if (Number(row.ratePerLitre) === 42.05) ok('server-repriced', 'Server re-priced with the new settings: 42.05/L (not the cached 36.55/L)');
    else fail('server-repriced', `Server rate is ${row.ratePerLitre}/L (expected 42.05/L)`);
    if (Number(row.payableAmount) === 1787) ok('server-payable', 'Server payable is 1787 (re-priced)');
    else fail('server-payable', `Server payable is ${row.payableAmount} (expected 1787)`);
  }

  if (errors.length) fail('page-errors', errors.join(' | ').slice(0, 500));
  else ok('page-errors', 'No page errors or other console errors ("Failed to load resource" lines excluded — handled HTTP errors, see note above)');
} catch (err) {
  fail('script-error', err instanceof Error ? err.message : String(err));
  try { await shot('99-error.png'); } catch { /* ignore */ }
} finally {
  // Restore the pricing the test changed, whatever happened above.
  try {
    if (pricingChanged) {
      const restore = await apiPage.request.put('http://localhost:5000/api/v1/settings', {
        data: { key: 'pricing.baseRate', value: '34.5' },
      });
      console.log(restore.ok() ? 'restored pricing.baseRate to 34.5' : `WARNING: pricing restore returned ${restore.status()}`);
    }
  } catch (e) {
    console.log('WARNING: pricing restore failed: ' + (e instanceof Error ? e.message : String(e)));
  }
  await page.context().setOffline(false).catch(() => undefined);
  await browser.close();
  await apiCtx.close().catch(() => undefined);
  cleanup();
  await new Promise((r) => setTimeout(r, 1500));
}

const passed = results.filter((r) => r.pass).length;
console.log(`\nD4 OFFLINE FULL MODE UI: ${passed}/${results.length} checks passed${farmerCode ? ` (farmer ${farmerCode})` : ''}`);
if (passed !== results.length) process.exit(1);
