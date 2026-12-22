// Demo show-run screenshots for DairyOS production build.
// Reads the demo password from the local .env only; never prints it.
import fs from 'node:fs';
import { chromium } from 'playwright';

const OUT = '/home/hatch/workspace/erp-dairy-production/qa_evidence/show-2026-12-20';
const env = fs.readFileSync('/home/hatch/workspace/erp-dairy-production/.env', 'utf8');
const pw = (env.match(/^SEED_DEMO_PASSWORD=(.*)$/m) || [])[1]?.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
if (!pw) throw new Error('No SEED_DEMO_PASSWORD in local .env');

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });

const shot = async (name) => {
  await page.screenshot({ path: `${OUT}/${name}` });
  console.log('saved', name);
};
const nav = async (label, waitMs = 1500) => {
  await page.locator('aside nav button').filter({ hasText: label }).first().click();
  await page.waitForTimeout(waitMs);
};

try {
  await page.goto('http://localhost:3000', { waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  await shot('01-login.png');

  // Cow cursor check (custom cursors don't render in screenshots — verify via computed style)
  const cursor = await page.evaluate(() => getComputedStyle(document.body).cursor);
  console.log('body computed cursor:', cursor.slice(0, 120));

  await page.locator('input[type="email"]').fill('ceo@dairyos.enterprise');
  await page.locator('input[type="password"]').fill(pw);
  await page.getByRole('button', { name: 'Sign In to DairyOS' }).click();
  await page.getByText('Farmer Supply', { exact: true }).waitFor({ timeout: 15000 });
  await page.waitForTimeout(1200);
  await shot('02-dashboard.png');

  // Milk Collection + pricing preview (fill form, do NOT save — no mutation)
  await nav('Milk Collection');
  await shot('03-milk-collection.png');
  try {
    await page.getByRole('button', { name: 'Manual Entry' }).click();
    await page.waitForTimeout(800);
    const form = page.locator('form').last();
    const readings = form.locator('input[type="number"]');
    await readings.nth(0).fill('42.5');
    await readings.nth(1).fill('4.4');
    await readings.nth(2).fill('8.6');
    await readings.nth(3).fill('18');
    await page.getByText('₹36.55 / L', { exact: true }).waitFor({ timeout: 5000 });
    await page.waitForTimeout(500);
    await shot('03b-collection-pricing-42-5L.png');
    await page.keyboard.press('Escape');
  } catch (e) { console.log('pricing preview step skipped:', String(e).split('\n')[0]); }

  // SVKK page (Bilona batches + traceability are sections on this page)
  await nav('SVKK — Gaon Se');
  await shot('04-svkk.png');
  try {
    await page.getByText('Bilona Batches', { exact: false }).first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(800);
    await shot('04b-bilona-trace.png');
    await page.screenshot({ path: `${OUT}/04c-svkk-full.png`, fullPage: true });
    console.log('saved 04c-svkk-full.png');
  } catch (e) { console.log('bilona section step skipped:', String(e).split('\n')[0]); }

  // Farmers + bank-account section
  await nav('Farmers & Procurement');
  await shot('05-farmers.png');
  try {
    // Open first farmer row/profile — click the first farmer code/name button in the table
    const row = page.locator('table tbody tr').first();
    await row.click({ timeout: 5000 });
    await page.waitForTimeout(1200);
    await shot('05b-farmer-profile-bank-accounts.png');
  } catch (e) { console.log('farmer profile step skipped:', String(e).split('\n')[0]); }

  console.log('console/page errors:', errors.length ? errors : 'none');
} finally {
  await browser.close();
}
console.log('DONE');
