// Calf theme QA (2026-12-24): login + dashboard + milk collection + SVKK shots.
// Uses the already-running API :5000 + Vite :3000. Reads SEED_DEMO_PASSWORD
// from the local .env only; never prints it.
import fs from 'node:fs';
import { chromium } from 'playwright';

const ROOT = '/home/hatch/workspace/erp-dairy-production';
const OUT = `${ROOT}/qa_evidence/calf-theme-2026-12-24`;
fs.mkdirSync(OUT, { recursive: true });
const env = fs.readFileSync(`${ROOT}/.env`, 'utf8');
const pw = (env.match(/^SEED_DEMO_PASSWORD=(.*)$/m) || [])[1]?.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
if (!pw) throw new Error('No SEED_DEMO_PASSWORD in local .env');

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto('http://localhost:3000', { waitUntil: 'networkidle' });
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/01-login.png` });
console.log('01 login shot done');

// computed cursor + body background on the login page
const loginChecks = await page.evaluate(() => ({
  bodyCursor: getComputedStyle(document.body).cursor,
  bodyBg: getComputedStyle(document.body).backgroundColor,
  htmlCursor: getComputedStyle(document.documentElement).cursor,
}));
console.log('login checks:', JSON.stringify(loginChecks));

await page.locator('input[type="email"]').fill('ceo@dairyos.enterprise');
await page.locator('input[type="password"]').fill(pw);
await page.getByRole('button', { name: 'Sign In to DairyOS' }).click();
await page.getByText('Farmer Supply', { exact: true }).waitFor({ timeout: 15000 });
await page.waitForTimeout(1500);
await page.screenshot({ path: `${OUT}/02-dashboard.png` });
console.log('02 dashboard shot done');

const dashChecks = await page.evaluate(() => ({
  bodyCursor: getComputedStyle(document.body).cursor,
  bodyBg: getComputedStyle(document.body).backgroundColor,
  buttonCursor: (() => { const b = document.querySelector('aside nav button'); return b ? getComputedStyle(b).cursor : 'no-nav-btn'; })(),
  hOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
}));
console.log('dashboard checks:', JSON.stringify(dashChecks));

// Milk Collection page
await page.locator('aside nav button').filter({ hasText: 'Milk Collection' }).first().click();
await page.waitForTimeout(1500);
await page.screenshot({ path: `${OUT}/03-milk-collection.png` });
console.log('03 milk collection shot done');

// SVKK page
const svkkBtn = page.locator('aside nav button').filter({ hasText: 'SVKK' }).first();
if (await svkkBtn.count()) {
  await svkkBtn.click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/04-svkk.png` });
  console.log('04 svkk shot done');
} else {
  console.log('04 svkk: no SVKK nav button found, skipped');
}

console.log('console/page errors:', JSON.stringify(errors.slice(0, 10)));
await browser.close();
console.log('DONE');
