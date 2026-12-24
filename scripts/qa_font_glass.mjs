// Font + glass QA (2026-12-24 polish): one Bookman family everywhere,
// no grey text, glass cards/panels/inputs with hover pop, final cursor.
// Uses the already-running API :5000 + Vite :3000. Reads SEED_DEMO_PASSWORD
// from the local .env only; never prints it.
import fs from 'node:fs';
import { chromium } from 'playwright';

const ROOT = '/home/hatch/workspace/erp-dairy-production';
const OUT = `${ROOT}/qa_evidence/font-glass-2026-12-24`;
fs.mkdirSync(OUT, { recursive: true });
const env = fs.readFileSync(`${ROOT}/.env`, 'utf8');
const pw = (env.match(/^SEED_DEMO_PASSWORD=(.*)$/m) || [])[1]?.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
if (!pw) throw new Error('No SEED_DEMO_PASSWORD in local .env');

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures.push(name);
};

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto('http://localhost:3000', { waitUntil: 'networkidle' });
await page.waitForTimeout(800);

// 1. Final cursor (computed only — cursors never appear in screenshots)
const loginCursor = await page.evaluate(() => getComputedStyle(document.body).cursor);
console.log('login body cursor:', loginCursor);
check('cursor is final L (14 4)', loginCursor.includes('calf-cursor.png') && loginCursor.includes('14 4'), loginCursor);

await page.locator('input[type="email"]').fill('ceo@dairyos.enterprise');
await page.locator('input[type="password"]').fill(pw);
await page.getByRole('button', { name: 'Sign In to DairyOS' }).click();
await page.getByText('Farmer Supply', { exact: true }).waitFor({ timeout: 15000 });
await page.waitForTimeout(1500);

const fontProbe = () => {
  const pick = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { font: cs.fontFamily, color: cs.color };
  };
  return {
    h1: pick('h1'),
    body: { font: getComputedStyle(document.body).fontFamily, color: getComputedStyle(document.body).color },
    sidebar: pick('aside nav button'),
    tableCell: pick('main td') || pick('main table td'),
    input: pick('main input') || pick('input'),
    chartText: (() => { const el = document.querySelector('main svg text'); return el ? { font: getComputedStyle(el).fontFamily, color: getComputedStyle(el).fill } : null; })(),
    sidebarBg: (() => { const el = document.querySelector('aside'); return el ? { bg: getComputedStyle(el).backgroundColor, blur: getComputedStyle(el).backdropFilter } : null; })(),
    topbarBg: (() => { const el = document.querySelector('header'); return el ? { bg: getComputedStyle(el).backgroundColor, blur: getComputedStyle(el).backdropFilter } : null; })(),
    dashCursor: getComputedStyle(document.body).cursor,
  };
};
const fonts = await page.evaluate(fontProbe);
console.log('fonts:', JSON.stringify(fonts, null, 1));
const BOOKMAN = 'Bookman Old Style';
for (const [k, v] of Object.entries(fonts)) {
  if (!v || !v.font) continue;
  check(`font ${k} is Bookman stack`, v.font.includes(BOOKMAN), v.font.slice(0, 60));
}
check('dashboard cursor still final L', fonts.dashCursor.includes('14 4'), fonts.dashCursor);

// 2. Grey-text sweep: every visible text node's computed color on dashboard
const colorSweep = async (label) => {
  const res = await page.evaluate(() => {
    const seen = {};
    const isGreyish = (r, g, b) => {
      if (r === 255 && g === 255 && b === 255) return false; // white on coloured buttons
      if (r === 0 && g === 0 && b === 0) return false;
      if (r >= 240 && g >= 240 && b >= 240) return false; // near-white cream
      // Warm browns always run R > G > B with a clear spread. A true grey
      // is near-neutral (tiny spread) or cool-ordered (B >= G >= R).
      const spread = Math.max(r, g, b) - Math.min(r, g, b);
      const warmOrdered = r > g && g > b && (r - b) >= 15;
      if (warmOrdered) return false;
      return spread <= 25;
    };
    const walk = document.querySelectorAll('main *, aside *, header *');
    for (const el of walk) {
      if (el.children.length) continue;
      const t = (el.textContent || '').trim();
      if (!t) continue;
      const cs = getComputedStyle(el);
      const m = cs.color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) continue;
      const [r, g, b] = [+m[1], +m[2], +m[3]];
      const key = `rgb(${r}, ${g}, ${b})`;
      seen[key] = (seen[key] || 0) + 1;
      if (isGreyish(r, g, b)) {
        seen['GREYISH:' + key] = (seen['GREYISH:' + key] || 0) + 1;
      }
    }
    return seen;
  });
  const greyKeys = Object.keys(res).filter((k) => k.startsWith('GREYISH:'));
  const distinct = Object.keys(res).filter((k) => !k.startsWith('GREYISH:'));
  console.log(`--- colours on ${label} (${distinct.length} distinct) ---`);
  console.log(JSON.stringify(res, null, 0).slice(0, 1200));
  check(`no greyish text on ${label}`, greyKeys.length === 0, greyKeys.join(', ') || 'all warm');
  return res;
};
await colorSweep('dashboard');
await page.screenshot({ path: `${OUT}/01-dashboard.png` });

// 3. Hover pop on a dashboard card (mouse parked where no card sits,
// so the "before" reading is the true resting state)
await page.mouse.move(5, 5);
await page.waitForTimeout(500);
const cardSel = 'main div[class*="bg-white"][class*="rounded-2xl"], main div[class*="bg-[#fdfcfb]"][class*="rounded-2xl"]';
const card = page.locator(cardSel).first();
await card.scrollIntoViewIfNeeded();
const before = await card.evaluate((el) => {
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  return { transform: cs.transform, bg: cs.backgroundColor, border: cs.borderColor, y: r.y, h: r.height };
});
await page.screenshot({ path: `${OUT}/05-hover-before.png` });
await card.hover({ position: { x: 50, y: 20 } });
await page.waitForTimeout(600);
const after = await card.evaluate((el) => {
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  return { transform: cs.transform, bg: cs.backgroundColor, border: cs.borderColor, y: r.y, h: r.height };
});
await page.screenshot({ path: `${OUT}/06-hover-after.png` });
console.log('card hover before:', JSON.stringify(before));
console.log('card hover after:', JSON.stringify(after));
check('card lifts on hover (transform changes)', before.transform !== after.transform, `before=${before.transform} after=${after.transform}`);
check('card brightens on hover (bg opacity up)', before.bg !== after.bg, `before=${before.bg} after=${after.bg}`);
check('card border warms to gold on hover', after.border.includes('197, 155, 39') || after.border.includes('197,155,39'), after.border);

// 4. Farmers page: screenshot + input focus pop + colours
await page.locator('aside nav button').filter({ hasText: 'Farmers' }).first().click();
await page.waitForTimeout(1500);
await page.screenshot({ path: `${OUT}/02-farmers.png` });
await colorSweep('farmers');
// table-cell + input font probes (dashboard has no table/input)
const farmersFonts = await page.evaluate(() => {
  const pick = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { font: cs.fontFamily, color: cs.color };
  };
  return { tableCell: pick('main td'), input: pick('main input'), placeholder: (() => { const el = document.querySelector('main input'); return el ? { color: getComputedStyle(el, '::placeholder').color } : null; })() };
});
console.log('farmers fonts:', JSON.stringify(farmersFonts));
if (farmersFonts.tableCell) check('font table cell is Bookman stack', farmersFonts.tableCell.font.includes(BOOKMAN), farmersFonts.tableCell.font.slice(0, 60));
if (farmersFonts.input) check('font input is Bookman stack', farmersFonts.input.font.includes(BOOKMAN), farmersFonts.input.font.slice(0, 60));
if (farmersFonts.placeholder) check('placeholder is warm, not grey', !farmersFonts.placeholder.color.includes('107, 114') && !farmersFonts.placeholder.color.includes('156, 163'), farmersFonts.placeholder.color);
const input = page.locator('main input').first();
if (await input.count()) {
  const ib = await input.evaluate((el) => { const cs = getComputedStyle(el); return { bg: cs.backgroundColor, border: cs.borderColor, shadow: cs.boxShadow, font: cs.fontFamily }; });
  await page.screenshot({ path: `${OUT}/07-input-before.png` });
  await input.focus();
  await page.waitForTimeout(500);
  const ia = await input.evaluate((el) => { const cs = getComputedStyle(el); return { bg: cs.backgroundColor, border: cs.borderColor, shadow: cs.boxShadow, transform: cs.transform }; });
  await page.screenshot({ path: `${OUT}/08-input-after-focus.png` });
  console.log('input before:', JSON.stringify(ib));
  console.log('input after focus:', JSON.stringify(ia));
  check('input font is Bookman stack', ib.font.includes(BOOKMAN), ib.font.slice(0, 50));
  check('input brightens + gold ring on focus', ib.bg !== ia.bg || ia.shadow.includes('197, 155, 39'), `before=${ib.bg} after=${ia.bg} shadow=${ia.shadow.slice(0, 80)}`);
  check('input lifts slightly on focus', ia.transform !== 'none', ia.transform);
} else {
  console.log('no main input found on farmers page — focus check skipped');
}

// 5. Milk Collection + SVKK screenshots + colours
await page.locator('aside nav button').filter({ hasText: 'Milk Collection' }).first().click();
await page.waitForTimeout(1500);
await page.screenshot({ path: `${OUT}/03-milk-collection.png` });
await colorSweep('milk-collection');
const svkkBtn = page.locator('aside nav button').filter({ hasText: 'SVKK' }).first();
if (await svkkBtn.count()) {
  await svkkBtn.click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/04-svkk.png` });
  await colorSweep('svkk');
} else {
  console.log('04 svkk: no SVKK nav button found, skipped');
}

console.log('console/page errors:', JSON.stringify(errors.slice(0, 10)));
check('zero console/page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
check('no horizontal overflow at 1440px', !overflow);
await browser.close();
console.log(failures.length ? `DONE WITH ${failures.length} FAILURES: ${failures.join(', ')}` : 'DONE — ALL CHECKS PASSED');
process.exit(failures.length ? 1 : 0);
