// MFA login UI — end-to-end browser QA (2026-12-24).
//
// Walks the FULL flow live against a FRESH isolated DB (never the shared
// test.db, never the live local.db):
//   (a) real non-demo Admin first login -> enrolment screen (QR + secret)
//   (b) wrong verify code -> inline error; correct TOTP -> MFA enabled
//   (c) sign in again -> MFA code step; wrong code -> inline error;
//       correct code -> dashboard
//   (d) demo CEO login still works with NO MFA prompt
//   (e) 390px mobile login renders
//   (f) 0 console/page errors throughout
//   (g) the rendered QR decodes (pngjs -> jsQR) to exactly the
//       enrolment otpauth URL for this secret/account — NOT a scan with
//       a physical authenticator app; see report caveat
//   (h) an expired setup token is rejected 401 by POST /auth/mfa/setup
//
// The TOTP secret shown on the enrolment screen is TEST-ONLY (fresh
// isolated DB, deleted at the end of this run). The enrolment screenshot
// masks the secret element anyway.
//
// Run (env set here as defaults if not already set):
//   npm run qa:mfa-login
// (NODE_ENV=test, DATABASE_URL=<redacted>: <redacted>
//  JWT_SECRET is a test-only value below.)

import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn, spawnSync, ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';
import { chromium } from 'playwright';
import { prisma } from '../server/src/prisma';
import { buildOtpAuthUrl, generateTotpCode } from '../server/src/totp';
import { assertIsolatedTestDatabase } from './assertIsolatedTestDatabase';

const DB_FILE = './ci-mfa-20261224.db';
const TEST_JWT_SECRET = 'qa-mfa-test-only-jwt-secret-0123456789abcdef0123456789abcdef';
const REAL_ADMIN_EMAIL = 'mfa-qa-admin@test.invalid';
const REAL_ADMIN_PASSWORD = 'TestPass123!';
const DEMO_CEO_EMAIL = 'ceo@dairyos.enterprise';
const DEMO_CEO_PASSWORD = 'ABCD123';
const API_PORT = 5000;
const WEB_PORT = 3000;

const root = process.cwd();
const engines = path.join(root, 'node_modules/@prisma/engines');
const engineEnv = {
  PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING: '1',
  PRISMA_SCHEMA_ENGINE_BINARY: path.join(engines, 'schema-engine-debian-openssl-3.0.x'),
  PRISMA_QUERY_ENGINE_BINARY: path.join(engines, 'libquery_engine-debian-openssl-3.0.x.so.node'),
  PRISMA_QUERY_ENGINE_LIBRARY: path.join(engines, 'libquery_engine-debian-openssl-3.0.x.so.node'),
};

let passed = 0;
const check = (label: string, cond: boolean) => {
  assert.ok(cond, label);
  passed += 1;
  console.log(`PASS: ${label}`);
};

async function waitFor(url: string, timeoutMs = 30000): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${url}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function main() {
  // Test-only by design: force the isolated DB + test secret. (dotenv
  // loads the live .env at import time, so conditional defaults would
  // keep pointing at the live local.db — exactly what this script must
  // never touch.)
  process.env.DATABASE_URL = `file:${DB_FILE}`;
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  assertIsolatedTestDatabase();
  assert.ok(process.env.JWT_SECRET.length >= 32, 'JWT_SECRET must be 32+ characters');

  const dbPath = path.join(root, 'prisma', DB_FILE.replace('./', ''));
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

  console.log('Migrating isolated DB...');
  const migrate = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: root,
    env: { ...process.env, ...engineEnv },
    encoding: 'utf8',
  });
  assert.ok(migrate.status === 0, `migrate deploy failed: ${migrate.stderr || migrate.stdout}`);
  console.log('Migration applied.');

  // --- Seed: default tenant + real Admin (no MFA) + demo CEO. ---------
  const tenant = await prisma.tenant.findUnique({ where: { slug: 'default' } });
  assert.ok(tenant, 'migration 0006 must create the default tenant');
  const adminHash = await bcrypt.hash(REAL_ADMIN_PASSWORD, 4);
  const admin = await prisma.user.create({
    data: { tenantId: tenant.id, email: REAL_ADMIN_EMAIL, name: 'MFA QA Admin', role: 'Admin', passwordHash: adminHash },
  });
  await prisma.user.create({
    data: {
      tenantId: tenant.id,
      email: DEMO_CEO_EMAIL,
      name: 'Vikramaditya Singhania',
      role: 'CEO',
      passwordHash: await bcrypt.hash(DEMO_CEO_PASSWORD, 4),
    },
  });
  console.log('Seeded real Admin + demo CEO on the default tenant.');

  // --- Boot API + web. -------------------------------------------------
  const serverEnv = {
    ...process.env,
    ...engineEnv,
    NODE_ENV: 'test',
    DATABASE_URL: `file:${DB_FILE}`,
    JWT_SECRET: process.env.JWT_SECRET,
    DEMO_AUTH_ENABLED: 'true',
    PORT: String(API_PORT),
  };
  const apiProc: ChildProcess = spawn('npx', ['tsx', 'server/src/index.ts'], {
    cwd: root,
    env: serverEnv,
    stdio: 'pipe',
    // Detached process group: killing the `npx` wrapper alone leaves
    // the real node server alive (it held port 3000/5000 after a failed
    // run and made the next run talk to a stale server). Kill the group.
    detached: true,
  });
  const webProc: ChildProcess = spawn('npx', ['vite', '--port', String(WEB_PORT)], {
    cwd: root,
    env: { ...process.env },
    stdio: 'pipe',
    detached: true,
  });
  const killAll = () => {
    for (const p of [apiProc, webProc]) {
      try { if (p.pid) process.kill(-p.pid, 'SIGKILL'); } catch { /* already dead */ }
      try { p.kill('SIGKILL'); } catch { /* already dead */ }
    }
  };
  process.on('exit', killAll);
  try {
    await waitFor(`http://127.0.0.1:${API_PORT}/healthz`);
    await waitFor(`http://localhost:${WEB_PORT}/`);
    console.log('API + web are up.');

    const shotsDir = path.join(root, 'qa_evidence/mfa-login-2026-12-24');
    fs.mkdirSync(shotsDir, { recursive: true });

    const browser = await chromium.launch();
    const errors: string[] = [];
    const watch = (page: any) => {
      page.on('pageerror', (e: any) => errors.push(`pageerror: ${e.message}`));
      page.on('console', (m: any) => {
        if (m.type() !== 'error') return;
        const text = m.text();
        // The browser logs every 4xx fetch as a console error. The MFA
        // flow INTENTIONALLY produces them (403 mfaSetupRequired on first
        // login; 401 for a missing/wrong TOTP code) — those are expected
        // responses, not app errors. Anything else still counts.
        if (/^Failed to load resource: the server responded with a status of (401|403)/.test(text)) return;
        errors.push(`console: ${text}`);
      });
    };
    // Fill + verify: React-controlled inputs only keep a typed value
    // after hydration; a fill before hydration silently drops it and
    // the required-field validation then blocks submit with no error.
    const fillVerified = async (page: any, selector: string, value: string) => {
      await page.fill(selector, value);
      const got = await page.locator(selector).inputValue();
      if (got !== value) {
        await page.waitForTimeout(1000);
        await page.fill(selector, value);
        assert.equal(await page.locator(selector).inputValue(), value, `fill stuck on ${selector}`);
      }
    };
    try {
      // --- (a) First login -> enrolment screen. ------------------------
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      watch(page);
      await page.goto(`http://localhost:${WEB_PORT}/`, { waitUntil: 'networkidle' });
      await page.waitForSelector('text=Sign In to DairyOS');
      await page.waitForTimeout(800); // let React hydrate before filling
      await page.screenshot({ path: path.join(shotsDir, '01-login.png') });
      await fillVerified(page, 'input[type="email"]', REAL_ADMIN_EMAIL);
      await fillVerified(page, 'input[type="password"]', REAL_ADMIN_PASSWORD);
      await page.click('button[type="submit"]');
      await page.waitForSelector('text=Set up two-step verification', { timeout: 10000 });
      check('(a) first login shows the MFA enrolment screen', true);
      const qrSrc = await page.locator('img[alt^="QR code"]').getAttribute('src');
      assert.ok(qrSrc && qrSrc.startsWith('data:image/png;base64,'), 'QR image must be a data URL');
      check('(a) enrolment QR image rendered locally', true);
      const secret = (await page.locator('code').first().innerText()).trim();
      assert.ok(/^[A-Z2-7]{32}$/.test(secret), `secret must be 32-char base32, got: ${secret.slice(0, 8)}…`);
      // (g) QR content: decode the rendered QR (pngjs -> jsQR) and check
      // it is exactly the enrolment otpauth URL for this secret/account.
      // (A data-URL byte compare was tried first and is invalid: the
      // browser renders QR via canvas.toDataURL while node uses its own
      // PNG encoder, so identical pixels give different PNG bytes.)
      const qrBuffer = Buffer.from(qrSrc.split(',')[1], 'base64');
      const png = PNG.sync.read(qrBuffer);
      const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
      assert.ok(decoded, 'rendered QR must decode');
      check(
        '(g) rendered QR decodes to exactly the enrolment otpauth URL',
        decoded!.data === buildOtpAuthUrl(secret, REAL_ADMIN_EMAIL),
      );
      // Secret masked in the handed-over screenshot (test-only secret).
      await page.screenshot({
        path: path.join(shotsDir, '02-enrolment.png'),
        mask: [page.locator('code').first()],
      });

      // --- (b) Wrong verify code -> inline error; correct -> enabled. --
      const codeInput = page.locator('input[inputmode="numeric"]').first();
      await codeInput.fill('000000');
      await page.click('button[type="submit"]');
      await page.waitForSelector('text=did not match', { timeout: 5000 });
      check('(b) wrong enrolment code shows an inline error, no login', true);
      await codeInput.fill(generateTotpCode(secret));
      await page.click('button[type="submit"]');
      await page.waitForSelector('text=Two-step verification is on', { timeout: 10000 });
      check('(b) correct TOTP enables MFA', true);
      await page.screenshot({ path: path.join(shotsDir, '03-enrolled.png') });

      // --- (c) Sign in again -> MFA code step. --------------------------
      await page.click('text=Back to sign-in');
      await page.waitForSelector('text=Sign In to DairyOS');
      const keptEmail = await page.locator('input[type="email"]').inputValue();
      check('(c) enrolment success returns to login with email kept', keptEmail === REAL_ADMIN_EMAIL);
      await fillVerified(page, 'input[type="password"]', REAL_ADMIN_PASSWORD);
      await page.click('button[type="submit"]');
      await page.waitForSelector('text=Enter the 6-digit code', { timeout: 10000 });
      check('(c) second login asks for the MFA code', true);
      const mfaInput = page.locator('input[inputmode="numeric"]').first();
      await mfaInput.fill('000000');
      await page.click('button[type="submit"]');
      await page.waitForSelector('text=did not work', { timeout: 5000 });
      check('(d) wrong MFA code shows an inline error, no login', true);
      await mfaInput.fill(generateTotpCode(secret));
      await page.click('button[type="submit"]');
      await page.waitForSelector('text=Executive Overview', { timeout: 15000 });
      check('(c) correct password + TOTP signs in to the dashboard', true);
      await page.screenshot({ path: path.join(shotsDir, '04-dashboard.png') });
      await ctx.close();

      // --- (d) Demo CEO: no MFA prompt. ---------------------------------
      const demoCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const demoPage = await demoCtx.newPage();
      watch(demoPage);
      await demoPage.goto(`http://localhost:${WEB_PORT}/`, { waitUntil: 'networkidle' });
      await demoPage.waitForTimeout(800);
      await fillVerified(demoPage, 'input[type="email"]', DEMO_CEO_EMAIL);
      await fillVerified(demoPage, 'input[type="password"]', DEMO_CEO_PASSWORD);
      await demoPage.click('button[type="submit"]');
      await demoPage.waitForSelector('text=Executive Overview', { timeout: 15000 });
      const mfaPrompt = await demoPage.locator('text=Two-step verification').count();
      check('(d) demo CEO logs in with NO MFA prompt', mfaPrompt === 0);
      await demoPage.screenshot({ path: path.join(shotsDir, '05-demo-login.png') });
      await demoCtx.close();

      // --- (e) Mobile login renders. ------------------------------------
      const mobCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const mobPage = await mobCtx.newPage();
      watch(mobPage);
      await mobPage.goto(`http://localhost:${WEB_PORT}/`, { waitUntil: 'networkidle' });
      await mobPage.waitForSelector('text=Sign In to DairyOS');
      const overflow = await mobPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      check('(e) mobile login renders with no horizontal overflow', !overflow);
      await mobPage.screenshot({ path: path.join(shotsDir, '06-mobile-login.png') });
      await mobCtx.close();

      // --- (h) Expired setup token -> 401 on /auth/mfa/setup. -----------
      const expired = jwt.sign(
        { sub: admin.id, email: REAL_ADMIN_EMAIL, tenantId: tenant.id, purpose: 'mfa-setup', jti: randomUUID() },
        process.env.JWT_SECRET!,
        { expiresIn: '-10s' },
      );
      const res = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/auth/mfa/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${expired}` },
      });
      check('(h) expired setup token is rejected 401', res.status === 401);

      if (errors.length) console.log('Errors seen:', JSON.stringify(errors, null, 1));
      check('(f) 0 console/page errors throughout', errors.length === 0);
    } catch (flowErr) {
      // Failure diagnostics: screenshot whatever the page shows so a
      // flake can be told apart from a real regression.
      try {
        const pages = browser.contexts().flatMap((c: any) => c.pages());
        if (pages.length) {
          await pages[pages.length - 1].screenshot({ path: path.join(shotsDir, '99-failure.png') });
          console.log('Failure screenshot saved as 99-failure.png');
        }
      } catch { /* best effort only */ }
      throw flowErr;
    } finally {
      await browser.close();
    }
  } finally {
    killAll();
    // Give the servers a moment to release the ports, then drop the
    // test-only DB (its TOTP secret dies with it).
    await new Promise((r) => setTimeout(r, 1500));
    try { fs.unlinkSync(dbPath); } catch { /* already gone */ }
    try { fs.unlinkSync(`${dbPath}-journal`); } catch { /* none */ }
  }

  console.log(`\nMFA login QA passed: ${passed}/${passed} checks.`);
}

main().catch((err) => {
  console.error('MFA login QA FAILED:', err);
  process.exit(1);
});
