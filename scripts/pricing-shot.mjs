// Focused retry: Milk Collection pricing preview shot (no save, no mutation).
import fs from 'node:fs';
import { chromium } from 'playwright';

const OUT = '/home/hatch/workspace/erp-dairy-production/qa_evidence/show-2026-12-20';
const env = fs.readFileSync('/home/hatch/workspace/erp-dairy-production/.env', 'utf8');
const pw = (env.match(/^SEED_DEMO_PASSWORD=(.*)$/m) || [])[1]?.trim().replace(/^"(.*)"$/, '$1');

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
try {
  await page.goto('http://localhost:3000', { waitUntil: 'networkidle' });
  await page.locator('input[type="email"]').fill('ceo@dairyos.enterprise');
  await page.locator('input[type="password"]').fill(pw);
  await page.getByRole('button', { name: 'Sign In to DairyOS' }).click();
  await page.getByText('Farmer Supply', { exact: true }).waitFor({ timeout: 15000 });
  await page.locator('aside nav button').filter({ hasText: 'Milk Collection' }).first().click();
  await page.waitForTimeout(1200);
  // Dump the entry buttons present on this page for diagnosis
  const buttons = await page.locator('button').allTextContents();
  console.log('buttons:', JSON.stringify(buttons.filter((t) => /collection|manual|entry|new/i.test(t))));
  const entryBtn = page.getByRole('button', { name: 'Manual Entry' });
  if (await entryBtn.count()) {
    await entryBtn.first().click();
  } else {
    await page.getByRole('button', { name: 'New Collection' }).first().click();
  }
  await page.waitForTimeout(1000);
  const form = page.locator('form').last();
  // Select a farmer first (rate preview may need one)
  const selects = form.locator('select');
  const nSel = await selects.count();
  console.log('selects in form:', nSel);
  for (let i = 0; i < nSel; i++) {
    const opts = await selects.nth(i).locator('option').allTextContents();
    console.log(`select ${i} options:`, JSON.stringify(opts.slice(0, 6)));
  }
  // Try selecting FARM-033 in any select that has it
  for (let i = 0; i < nSel; i++) {
    try {
      const val = await selects.nth(i).evaluate((s) => {
        const o = Array.from(s.options).find((op) => op.value.includes('FARM-033') || op.text.includes('FARM-033'));
        return o ? o.value : null;
      });
      if (val) { await selects.nth(i).selectOption(val); console.log('selected farmer in select', i); break; }
    } catch (e) { /* next */ }
  }
  const readings = form.locator('input[type="number"]');
  console.log('number inputs:', await readings.count());
  await readings.nth(0).fill('42.5');
  await readings.nth(1).fill('4.4');
  await readings.nth(2).fill('8.6');
  await readings.nth(3).fill('18');
  await page.waitForTimeout(800);
  const rateVisible = await page.getByText('₹36.55 / L', { exact: true }).count();
  console.log('₹36.55/L visible:', rateVisible);
  await page.screenshot({ path: `${OUT}/03b-collection-pricing-42-5L.png` });
  console.log('saved 03b-collection-pricing-42-5L.png');
} finally {
  await browser.close();
}
console.log('DONE');
