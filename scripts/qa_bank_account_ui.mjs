// D1 browser test — Bank Accounts (Payout Beneficiaries) in the farmer profile modal.
// Logs in as CEO, uses FARM-017 (no bank accounts at start), and exercises in the
// browser: add valid, add with bad IFSC (expect UI rejection), add with too-short
// number (expect HTML5 rejection), verify, deactivate. Every step is cross-checked
// via the API (masked numbers only — the full number must never be returned).
// Reads SEED_DEMO_PASSWORD from the local .env only; never prints it.
// Screenshots: qa_evidence/bank-account-ui-2026-12-20/
import fs from 'node:fs';
import { chromium } from 'playwright';

const ROOT = '/home/hatch/workspace/erp-dairy-production';
const OUT = `${ROOT}/qa_evidence/bank-account-ui-2026-12-20`;
fs.mkdirSync(OUT, { recursive: true });
const env = fs.readFileSync(`${ROOT}/.env`, 'utf8');
const pw = (env.match(/^SEED_DEMO_PASSWORD=(.*)$/m) || [])[1]?.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
if (!pw) throw new Error('No SEED_DEMO_PASSWORD in local .env');

const FARMER = 'FARM-017';
const VALID_NUM = '987654321012';   // masked as ****1012
const BAD_IFSC_NUM = '987654321013'; // masked as ****1013 (must NOT be created)
const SHORT_NUM = '12345';
const results = [];
const ok = (step, detail) => { results.push({ step, pass: true, detail }); console.log(`PASS  ${step} — ${detail}`); };
const fail = (step, detail) => { results.push({ step, pass: false, detail }); console.log(`FAIL  ${step} — ${detail}`); };

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });

const shot = async (name) => { await page.screenshot({ path: `${OUT}/${name}` }); console.log('saved', name); };
// API cross-check using the browser's own logged-in session (same-origin cookies).
const apiList = async () => page.evaluate(async (code) => {
  const res = await fetch(`/api/v1/farmers/${encodeURIComponent(code)}/bank-accounts`, { credentials: 'same-origin' });
  const text = await res.text();
  return { status: res.status, text };
}, FARMER);
const parseList = (r) => { try { return JSON.parse(r.text)?.data ?? null; } catch { return null; } };

try {
  // --- Login as CEO ---
  await page.goto('http://localhost:3000', { waitUntil: 'networkidle' });
  await page.locator('input[type="email"]').fill('ceo@dairyos.enterprise');
  await page.locator('input[type="password"]').fill(pw);
  await page.getByRole('button', { name: 'Sign In to DairyOS' }).click();
  await page.getByText('Farmer Supply', { exact: true }).waitFor({ timeout: 15000 });
  ok('login-ceo', 'Signed in as CEO, dashboard loaded');

  // --- Open Farmers & Procurement, open FARM-017 profile ---
  await page.locator('aside nav button').filter({ hasText: 'Farmers & Procurement' }).first().click();
  await page.waitForTimeout(1200);
  await page.locator('table tbody tr', { hasText: FARMER }).first().click();
  await page.getByText(`Farmer Profile:`, { exact: false }).waitFor({ timeout: 10000 });
  await page.waitForTimeout(1000);
  const heading = await page.getByText('Bank Accounts (Payout Beneficiaries)').first();
  await heading.scrollIntoViewIfNeeded();
  await page.waitForTimeout(600);

  const bankForm = page.locator('form', { hasText: 'Add a bank account' });
  const section = page.locator('div', { hasText: 'Bank Accounts (Payout Beneficiaries)' }).last();

  // --- Baseline: API list before any action ---
  const base = apiList();
  const baseData = parseList(await base);
  if (Array.isArray(baseData) && baseData.length === 0) ok('baseline-api', 'API list empty for FARM-017 before test');
  else fail('baseline-api', `expected empty list, got ${JSON.stringify(baseData)?.slice(0, 200)}`);

  // --- 1. Add a valid account ---
  await bankForm.getByPlaceholder('As on the bank account').fill('QA Test Holder');
  await bankForm.getByPlaceholder('e.g. 123456789012').fill(VALID_NUM);
  await bankForm.getByPlaceholder('SBIN0123456').fill('SBIN0123456');
  await shot('01-add-form.png');
  await bankForm.getByRole('button', { name: 'Add Account (Unverified)' }).click();
  try {
    await page.getByRole('status').filter({ hasText: 'Bank account added as Unverified' }).waitFor({ timeout: 8000 });
    ok('add-valid-ui', 'Notice shown: "Bank account added as Unverified…"');
  } catch { fail('add-valid-ui', 'success notice did not appear'); }
  await page.waitForTimeout(800);
  await heading.scrollIntoViewIfNeeded();
  await shot('02-added-unverified.png');
  const afterAdd = parseList(await apiList());
  const added = Array.isArray(afterAdd) ? afterAdd.find((a) => a.accountNumberMasked?.endsWith('1012')) : null;
  if (added && added.verificationStatus === 'Unverified' && added.isActive === true) {
    ok('add-valid-api', `API: masked ${added.accountNumberMasked}, Unverified, active, holder "${added.accountHolderName}"`);
  } else fail('add-valid-api', `API row not as expected: ${JSON.stringify(afterAdd)?.slice(0, 300)}`);
  const rawAdd = await apiList();
  if (!rawAdd.text.includes(VALID_NUM)) ok('masking-add', 'Full account number NOT present in API response');
  else fail('masking-add', 'FULL account number leaked in API response');
  const rowVisible = await page.getByText('****1012').first().isVisible().catch(() => false);
  rowVisible ? ok('add-valid-row-ui', 'Row ****1012 visible in the modal list') : fail('add-valid-row-ui', 'row ****1012 not visible');

  // --- 2. Bad IFSC (expect server 400 surfaced in the UI alert) ---
  await bankForm.getByPlaceholder('As on the bank account').fill('QA Bad IFSC');
  await bankForm.getByPlaceholder('e.g. 123456789012').fill(BAD_IFSC_NUM);
  await bankForm.getByPlaceholder('SBIN0123456').fill('BADIFSC1');
  await bankForm.getByRole('button', { name: 'Add Account (Unverified)' }).click();
  try {
    await page.getByRole('alert').filter({ hasText: 'IFSC must look like' }).waitFor({ timeout: 8000 });
    ok('add-bad-ifsc-ui', 'UI alert shown: "IFSC must look like SBIN0123456…"');
  } catch { fail('add-bad-ifsc-ui', 'IFSC error alert did not appear'); }
  await page.waitForTimeout(500);
  await heading.scrollIntoViewIfNeeded();
  await shot('03-bad-ifsc-rejected.png');
  const afterBad = parseList(await apiList());
  const badCreated = Array.isArray(afterBad) && afterBad.some((a) => a.accountNumberMasked?.endsWith('1013'));
  if (!badCreated && Array.isArray(afterBad) && afterBad.length === 1) ok('add-bad-ifsc-api', 'API: no ****1013 created, still exactly 1 account');
  else fail('add-bad-ifsc-api', `API list after bad IFSC: ${JSON.stringify(afterBad)?.slice(0, 300)}`);

  // --- 3. Too-short account number (expect HTML5 pattern rejection, no submit) ---
  await bankForm.getByPlaceholder('As on the bank account').fill('QA Short Number');
  await bankForm.getByPlaceholder('e.g. 123456789012').fill(SHORT_NUM);
  await bankForm.getByPlaceholder('SBIN0123456').fill('SBIN0123456');
  await bankForm.getByRole('button', { name: 'Add Account (Unverified)' }).click();
  await page.waitForTimeout(800);
  const validity = await page.evaluate(() => {
    const input = [...document.querySelectorAll('input')].find((i) => i.placeholder === 'e.g. 123456789012');
    return input ? { valid: input.validity.valid, patternMismatch: input.validity.patternMismatch, value: input.value } : null;
  });
  if (validity && !validity.valid && validity.patternMismatch) ok('add-short-number-ui', `HTML5 pattern blocked submit (valid=${validity.valid}, patternMismatch=${validity.patternMismatch}, value="${validity.value}")`);
  else fail('add-short-number-ui', `input validity not blocking: ${JSON.stringify(validity)}`);
  await heading.scrollIntoViewIfNeeded();
  await shot('04-short-number-rejected.png');
  const afterShort = parseList(await apiList());
  if (Array.isArray(afterShort) && afterShort.length === 1) ok('add-short-number-api', 'API: still exactly 1 account — nothing created');
  else fail('add-short-number-api', `API list after short number: ${JSON.stringify(afterShort)?.slice(0, 300)}`);

  // --- 4. Verify the valid account ---
  const row = page.locator('div.rounded-xl', { hasText: '****1012' }).first();
  await row.scrollIntoViewIfNeeded();
  await row.getByRole('button', { name: 'Verify' }).click();
  try {
    await page.getByRole('status').filter({ hasText: 'Bank account verified' }).waitFor({ timeout: 8000 });
    ok('verify-ui', 'Notice shown: "Bank account verified…"');
  } catch { fail('verify-ui', 'verify notice did not appear'); }
  await page.waitForTimeout(800);
  await heading.scrollIntoViewIfNeeded();
  await shot('05-verified.png');
  const afterVerify = parseList(await apiList());
  const verified = Array.isArray(afterVerify) ? afterVerify.find((a) => a.accountNumberMasked?.endsWith('1012')) : null;
  if (verified && verified.verificationStatus === 'Verified' && verified.isActive === true && verified.verifiedBy) {
    ok('verify-api', `API: ****1012 Verified, active, verifiedBy="${verified.verifiedBy}"`);
  } else fail('verify-api', `API row after verify: ${JSON.stringify(verified)?.slice(0, 300)}`);
  const verifiedBadge = await page.getByText(/Verified by/).first().isVisible().catch(() => false);
  verifiedBadge ? ok('verify-badge-ui', '"Verified by …" line visible in the modal row') : fail('verify-badge-ui', 'no "Verified by" line visible');

  // --- 5. Deactivate the verified account ---
  const row2 = page.locator('div.rounded-xl', { hasText: '****1012' }).first();
  await row2.scrollIntoViewIfNeeded();
  await row2.getByRole('button', { name: 'Deactivate' }).click();
  try {
    await page.getByRole('status').filter({ hasText: 'Bank account deactivated' }).waitFor({ timeout: 8000 });
    ok('deactivate-ui', 'Notice shown: "Bank account deactivated…"');
  } catch { fail('deactivate-ui', 'deactivate notice did not appear'); }
  await page.waitForTimeout(800);
  await heading.scrollIntoViewIfNeeded();
  await shot('06-deactivated.png');
  const afterDeact = parseList(await apiList());
  const deacted = Array.isArray(afterDeact) ? afterDeact.find((a) => a.accountNumberMasked?.endsWith('1012')) : null;
  if (deacted && deacted.isActive === false) ok('deactivate-api', `API: ****1012 isActive=false (record kept, status ${deacted.verificationStatus})`);
  else fail('deactivate-api', `API row after deactivate: ${JSON.stringify(deacted)?.slice(0, 300)}`);
  const deactPill = await page.getByText('Deactivated', { exact: true }).first().isVisible().catch(() => false);
  deactPill ? ok('deactivate-pill-ui', '"Deactivated" pill visible in the modal row') : fail('deactivate-pill-ui', 'no Deactivated pill visible');
  const rawFinal = await apiList();
  if (!rawFinal.text.includes(VALID_NUM) && !rawFinal.text.includes(BAD_IFSC_NUM)) ok('masking-final', 'No full account number in final API response');
  else fail('masking-final', 'full number present in final API response');
} catch (e) {
  fail('script-error', String(e).split('\n')[0]);
  try { await shot('99-error.png'); } catch {}
} finally {
  await browser.close();
}

console.log('\n--- page errors during run ---');
console.log(errors.length ? errors.join('\n') : '(none)');
const passed = results.filter((r) => r.pass).length;
console.log(`\nD1 RESULT: ${passed}/${results.length} checks passed`);
if (passed !== results.length) process.exitCode = 1;
