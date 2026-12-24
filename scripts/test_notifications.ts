import 'dotenv/config';
import assert from 'node:assert/strict';
import net, { AddressInfo } from 'node:net';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import express from 'express';
import { authRouter } from '../server/src/routes/auth';
import {
  farmerPortalAccessRouter,
  PORTAL_CONSENT_TEXT,
  PORTAL_CONSENT_VERSION,
} from '../server/src/routes/farmerPortalAccess';
import { prisma } from '../server/src/prisma';
import { resolveTenant } from '../server/src/middleware/tenant';
import { DEFAULT_TENANT_ID } from '../server/src/tenant';
import { assertIsolatedTestDatabase } from './assertIsolatedTestDatabase';
import {
  sendPasswordResetEmail,
  sendFarmerApprovalEmail,
  sendPortalAccessApprovalEmail,
} from '../server/src/email/mailer';
import {
  MSG91_API_URL,
  getMsg91ApiUrl,
  getSmsProvider,
  buildFarmerApprovalSms,
  buildPortalAccessApprovalSms,
} from '../server/src/sms/sms';

// D2: notification `sent` path — email (SMTP) + SMS (MSG91) against LOCAL
// MOCK servers only. No real SMTP host, no real MSG91, no real credentials,
// no production DB. The mock SMTP server is plain TCP (no TLS) and accepts
// AUTH PLAIN; the mock MSG91 server is plain HTTP on localhost. Both run
// on port 0 (ephemeral) and are pointed at via env vars read at call time.
// Run against an isolated test DB:
//   NODE_ENV=test DATABASE_URL=file:./ci-d2-notifications.db npx prisma migrate deploy
//   NODE_ENV=test DATABASE_URL=file:./ci-d2-notifications.db JWT_SECRET=<32+ chars> npx tsx scripts/test_notifications.ts
//
// Env vars this harness sets (all local/test-only):
//   SMTP_HOST=127.0.0.1 SMTP_PORT=<mock> SMTP_SECURE=false
//   SMTP_FROM="DairyOS Test <no-reply@test.invalid>" SMTP_USER=testuser SMTP_PASS=testpass
//   SMS_PROVIDER=msg91 MSG91_AUTH_KEY=test-auth-key MSG91_SENDER_ID=DAIRYO
//   MSG91_ROUTE=4 MSG91_API_URL=http://127.0.0.1:<mock>/api/v5/sms
// Real SMTP/MSG91 delivery is NOT verified here — that still needs the
// gate G2 credentials against the real providers.

// ---------------------------------------------------------------------------
// Mock SMTP server (plain TCP, no TLS). Records every accepted message and
// every AUTH attempt. When rejectRcpt is true it answers 550 to RCPT TO,
// exercising the failure path end to end.
// ---------------------------------------------------------------------------

interface MockSmtpMessage {
  from: string;
  to: string;
  data: string;
}

class MockSmtpServer {
  readonly messages: MockSmtpMessage[] = [];
  readonly authAttempts: string[] = [];
  rejectRcpt = false;
  private server: net.Server;

  constructor() {
    this.server = net.createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write('220 mock-smtp DairyOS test server ready\r\n');
      let buffer = '';
      let inData = false;
      let from = '';
      let to = '';
      const dataLines: string[] = [];

      const reply = (line: string) => socket.write(`${line}\r\n`);

      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          if (inData) {
            if (line === '.') {
              inData = false;
              this.messages.push({ from, to, data: dataLines.join('\n') });
              dataLines.length = 0;
              reply('250 OK: message accepted');
            } else {
              dataLines.push(line);
            }
            continue;
          }
          const upper = line.toUpperCase();
          if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
            reply('250 mock-smtp');
          } else if (upper.startsWith('AUTH ')) {
            this.authAttempts.push(line);
            reply('235 2.7.0 Authentication successful');
          } else if (upper.startsWith('MAIL FROM:')) {
            from = /<([^>]*)>/.exec(line)?.[1] ?? '';
            reply('250 OK');
          } else if (upper.startsWith('RCPT TO:')) {
            if (this.rejectRcpt) {
              reply('550 5.1.1 No such user');
            } else {
              to = /<([^>]*)>/.exec(line)?.[1] ?? '';
              reply('250 OK');
            }
          } else if (upper === 'DATA') {
            inData = true;
            reply('354 End data with <CR><LF>.<CR><LF>');
          } else if (upper === 'QUIT') {
            reply('221 Bye');
            socket.end();
          } else {
            reply('502 Command not implemented');
          }
        }
      });
    });
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

// ---------------------------------------------------------------------------
// Mock MSG91 HTTP server. Records every request (headers + parsed body).
// mode 'success' returns a 200 success body with a request_id;
// mode 'error200' returns a 200 body with type "error" (MSG91 reports
// failures inside 200 bodies too); mode 'errorStatus' returns HTTP 401.
// ---------------------------------------------------------------------------

type Msg91Mode = 'success' | 'error200' | 'errorStatus';

interface MockMsg91Request {
  authkey: string | undefined;
  contentType: string | undefined;
  body: any;
}

class MockMsg91Server {
  readonly requests: MockMsg91Request[] = [];
  mode: Msg91Mode = 'success';
  private server: http.Server;

  constructor() {
    this.server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => {
        raw += chunk.toString('utf8');
      });
      req.on('end', () => {
        let parsed: any = null;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
        this.requests.push({
          authkey: req.headers['authkey'] as string | undefined,
          contentType: req.headers['content-type'] as string | undefined,
          body: parsed,
        });
        if (this.mode === 'success') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'success', message: 'mock-accepted', request_id: 'MSG91-MOCK-001' }));
        } else if (this.mode === 'error200') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', message: 'Invalid DLT template' }));
        } else {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', message: 'Unauthorized' }));
        }
      });
    });
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

async function main() {
  assertIsolatedTestDatabase();
  assert.ok(process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32, 'Set an isolated test JWT_SECRET (32+ characters).');
  const suffix = randomUUID();
  const adminEmail = `d2-admin-${suffix}@test.invalid`;
  const adminPassword = `test-${randomUUID()}-${randomUUID()}`;
  let adminUserId: string | undefined;
  const farmerCodes: string[] = [];
  const userIds: string[] = [];
  const requestIds: string[] = [];

  let passed = 0;
  const check = (label: string, cond: boolean) => {
    assert.ok(cond, label);
    passed += 1;
    console.log(`PASS: ${label}`);
  };

  const mockSmtp = new MockSmtpServer();
  const mockMsg91 = new MockMsg91Server();
  let apiServer: ReturnType<ReturnType<typeof express>['listen']> | null = null;

  try {
    // --- 0. Unconfigured channels: skipped, never sent, never throwing ---
    for (const v of ['SMTP_HOST', 'SMTP_FROM', 'SMTP_USER', 'SMTP_PASS', 'SMTP_PORT', 'SMTP_SECURE']) delete process.env[v];
    for (const v of ['SMS_PROVIDER', 'MSG91_AUTH_KEY', 'MSG91_SENDER_ID', 'MSG91_ROUTE', 'MSG91_API_URL']) delete process.env[v];
    check(
      'unconfigured SMTP: sendPasswordResetEmail returns false (skipped)',
      (await sendPasswordResetEmail('nobody@test.invalid', 'http://localhost:3000/reset-password?token=x')) === false,
    );
    check('unconfigured SMS: getSmsProvider() returns null', getSmsProvider() === null);
    check(
      'MSG91 default endpoint unchanged when MSG91_API_URL unset',
      MSG91_API_URL === 'https://control.msg91.com/api/v5/sms' &&
        getMsg91ApiUrl() === 'https://control.msg91.com/api/v5/sms',
    );

    // --- Start the local mocks and point the env at them ---
    const smtpPort = await mockSmtp.listen();
    const msg91Port = await mockMsg91.listen();
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String(smtpPort);
    process.env.SMTP_SECURE = 'false';
    process.env.SMTP_FROM = 'DairyOS Test <no-reply@test.invalid>';
    process.env.SMTP_USER = 'testuser';
    process.env.SMTP_PASS = 'testpass';
    process.env.SMS_PROVIDER = 'msg91';
    process.env.MSG91_AUTH_KEY = 'test-auth-key';
    process.env.MSG91_SENDER_ID = 'DAIRYO';
    process.env.MSG91_ROUTE = '4';
    process.env.MSG91_API_URL = `http://127.0.0.1:${msg91Port}/api/v5/sms`;
    check('MSG91_API_URL override is honoured when set', getMsg91ApiUrl() === process.env.MSG91_API_URL);

    // --- 1. Email success path: all three senders, right subject/recipient ---
    const resetUrl = 'http://localhost:3000/reset-password?token=test-token-d2';
    check(
      'sendPasswordResetEmail returns true against mock SMTP',
      (await sendPasswordResetEmail('farmer@test.invalid', resetUrl)) === true,
    );
    const resetMsg = mockSmtp.messages[mockSmtp.messages.length - 1];
    check(
      'mock SMTP received the reset email (recipient + subject + link)',
      resetMsg.to === 'farmer@test.invalid' &&
        resetMsg.data.includes('Subject: Reset your DairyOS password') &&
        resetMsg.data.includes(resetUrl),
    );
    check(
      'sendFarmerApprovalEmail returns true against mock SMTP',
      (await sendFarmerApprovalEmail('linked@test.invalid', 'FARM-D2-1', 'D2 Farmer')) === true,
    );
    const approvalMsg = mockSmtp.messages[mockSmtp.messages.length - 1];
    check(
      'mock SMTP received the registration-approval email (subject + farmer code)',
      approvalMsg.to === 'linked@test.invalid' &&
        approvalMsg.data.includes('Subject: Your DairyOS farmer registration was approved') &&
        approvalMsg.data.includes('FARM-D2-1'),
    );
    check(
      'sendPortalAccessApprovalEmail returns true against mock SMTP',
      (await sendPortalAccessApprovalEmail('portal@test.invalid', 'FARM-D2-2', 'D2 Farmer')) === true,
    );
    const portalMsg = mockSmtp.messages[mockSmtp.messages.length - 1];
    check(
      'mock SMTP received the portal-approval email (subject + farmer code)',
      portalMsg.to === 'portal@test.invalid' &&
        portalMsg.data.includes('Subject: Your DairyOS farmer portal access was approved') &&
        portalMsg.data.includes('FARM-D2-2'),
    );
    check(
      'mock SMTP saw AUTH PLAIN (credentials presented)',
      mockSmtp.authAttempts.some((a) => a.toUpperCase().startsWith('AUTH PLAIN')),
    );
    check('mock SMTP received exactly 3 messages so far', mockSmtp.messages.length === 3);

    // --- 2. Email failure path: a rejecting server throws, never a silent success ---
    mockSmtp.rejectRcpt = true;
    await assert.rejects(
      sendPasswordResetEmail('x@test.invalid', resetUrl),
      /550/,
      'rejecting SMTP must throw for password reset',
    );
    check('rejecting SMTP (550 RCPT): sendPasswordResetEmail throws', true);
    await assert.rejects(
      sendFarmerApprovalEmail('x@test.invalid', 'FARM-D2-1', 'D2 Farmer'),
      /550/,
      'rejecting SMTP must throw for farmer approval',
    );
    check('rejecting SMTP (550 RCPT): sendFarmerApprovalEmail throws', true);
    await assert.rejects(
      sendPortalAccessApprovalEmail('x@test.invalid', 'FARM-D2-2', 'D2 Farmer'),
      /550/,
      'rejecting SMTP must throw for portal approval',
    );
    check('rejecting SMTP (550 RCPT): sendPortalAccessApprovalEmail throws', true);
    mockSmtp.rejectRcpt = false;

    // --- 3. SMS success path against the mock MSG91 server ---
    mockMsg91.mode = 'success';
    const provider = getSmsProvider();
    check('configured SMS: getSmsProvider() returns the msg91 provider', provider !== null && provider.name === 'msg91');
    const smsResult = await provider!.sendSms('9000000011', buildFarmerApprovalSms('FARM-D2-1'));
    check('MSG91 success: sendSms returns the provider reference', smsResult.providerRef === 'MSG91-MOCK-001');
    const smsReq = mockMsg91.requests[mockMsg91.requests.length - 1];
    check(
      'mock MSG91 received the right request (authkey, sender, route, 91-number, farmer code)',
      smsReq.authkey === 'test-auth-key' &&
        smsReq.body.sender === 'DAIRYO' &&
        smsReq.body.route === '4' &&
        smsReq.body.country === '91' &&
        Array.isArray(smsReq.body.sms) &&
        smsReq.body.sms[0].to[0] === '919000000011' &&
        smsReq.body.sms[0].message.includes('FARM-D2-1'),
    );
    const portalSms = await provider!.sendSms('9000000022', buildPortalAccessApprovalSms('FARM-D2-2'));
    check(
      'MSG91 success: portal-approval SMS accepted with a provider reference',
      portalSms.providerRef === 'MSG91-MOCK-001' &&
        mockMsg91.requests[mockMsg91.requests.length - 1].body.sms[0].message.includes('FARM-D2-2'),
    );

    // --- 4. SMS failure path: 200-with-type-error and non-2xx both throw ---
    mockMsg91.mode = 'error200';
    await assert.rejects(
      provider!.sendSms('9000000011', buildFarmerApprovalSms('FARM-D2-1')),
      /Invalid DLT template/,
      '200 body with type=error must throw',
    );
    check('MSG91 200 body with type "error" throws (never a silent success)', true);
    mockMsg91.mode = 'errorStatus';
    await assert.rejects(
      provider!.sendSms('9000000011', buildFarmerApprovalSms('FARM-D2-1')),
      /401/,
      'non-2xx must throw',
    );
    check('MSG91 non-2xx (401) throws', true);
    mockMsg91.mode = 'success';

    // --- 5. Approve-flow integration: portal-access approve via the real route ---
    // Flush any linked users left by an earlier (crashed) run of this
    // script: the approve route 409s when portal access already exists
    // for a farmerCode, and this script reuses FARM-D21/2/3 each run.
    await prisma.user.deleteMany({ where: { farmerCode: { startsWith: 'FARM-D2' } } });
    const app = express();
    app.use(express.json());
    // Tenant-aware (Phase 3): resolveTenant must run before any route, as
    // in server/src/index.ts — login and the scoped client require
    // req.tenant. No tenant is named here, so this resolves to the default
    // tenant and the seeded rows below belong to it.
    app.use(resolveTenant);
    app.use('/api/v1/auth', authRouter);
    app.use('/api/v1/farmer', farmerPortalAccessRouter);
    apiServer = app.listen(0);
    await new Promise<void>((resolve) => apiServer!.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}/api/v1`;

    const postJson = async (url: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => null)) as any;
      return { status: res.status, json };
    };

    const admin = await prisma.user.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        email: adminEmail,
        name: 'Isolated D2 Notification Tester',
        role: 'Operations Manager',
        passwordHash: await bcrypt.hash(adminPassword, 4),
      },
    });
    adminUserId = admin.id;

    const adminLoginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    });
    assert.equal(adminLoginRes.status, 200, 'isolated admin login must work');
    const adminHeaders = { Cookie: (adminLoginRes.headers.get('set-cookie') || '').split(';')[0] };

    const mkRequest = async (n: number, phone: string) => {
      const code = `FARM-D2${n}`;
      const farmer = await prisma.farmer.create({
        data: { tenantId: DEFAULT_TENANT_ID, farmerCode: code, name: `D2 Farmer ${n}`, village: 'Sikhar', contactNumber: phone, cattleCount: 2, status: 'Active' },
      });
      farmerCodes.push(farmer.farmerCode);
      const req = await prisma.portalAccessRequest.create({
        data: {
          tenantId: DEFAULT_TENANT_ID,
          farmerCode: farmer.farmerCode,
          farmerName: farmer.name,
          phone,
          email: `d2.portal.${n}.${suffix}@example.invalid`,
          consentText: PORTAL_CONSENT_TEXT,
          consentVersion: PORTAL_CONSENT_VERSION,
          consentedAt: new Date(),
          status: 'Pending',
        },
      });
      requestIds.push(req.id);
      return { farmer, req };
    };

    // 5a. Happy path: both mocks healthy -> notification sent/sent.
    const a = await mkRequest(1, '9000000011');
    const smtpBefore = mockSmtp.messages.length;
    const smsBefore = mockMsg91.requests.length;
    const approveA = await postJson(`${baseUrl}/farmer/portal-access-requests/${a.req.id}/approve`, {}, adminHeaders);
    assert.equal(approveA.status, 200, `approve A must be 200 (got ${approveA.status}: ${approveA.json.message || ''})`);
    userIds.push(approveA.json.data.linkedUser.id as string);
    check(
      'portal-access approve with mocks healthy: notification email=sent, sms=sent',
      approveA.json.notification?.email === 'sent' && approveA.json.notification?.sms === 'sent',
    );
    check(
      'approve A: mock SMTP received the portal-approval email for the farmer',
      mockSmtp.messages.slice(smtpBefore).some(
        (m) => m.to === a.req.email && m.data.includes('Your DairyOS farmer portal access was approved') && m.data.includes(a.farmer.farmerCode),
      ),
    );
    check(
      'approve A: mock MSG91 received the portal SMS for the farmer phone',
      mockMsg91.requests.slice(smsBefore).some(
        (r) => r.body.sms?.[0]?.to?.[0] === '919000000011' && r.body.sms[0].message.includes(a.farmer.farmerCode),
      ),
    );

    // 5b. SMTP rejecting -> approval still succeeds (200) but email=failed, sms=sent.
    const b = await mkRequest(2, '9000000022');
    mockSmtp.rejectRcpt = true;
    const approveB = await postJson(`${baseUrl}/farmer/portal-access-requests/${b.req.id}/approve`, {}, adminHeaders);
    mockSmtp.rejectRcpt = false;
    assert.equal(approveB.status, 200, `approve B must be 200 even when email fails (got ${approveB.status})`);
    userIds.push(approveB.json.data.linkedUser.id as string);
    check(
      'portal-access approve with SMTP rejecting: notification email=failed, sms=sent',
      approveB.json.notification?.email === 'failed' && approveB.json.notification?.sms === 'sent',
    );
    check(
      'approve B: approval still committed despite the email failure',
      (await prisma.portalAccessRequest.findUnique({ where: { id: b.req.id } }))?.status === 'Approved',
    );

    // 5c. MSG91 error body -> approval still succeeds (200) but sms=failed, email=sent.
    const c = await mkRequest(3, '9000000033');
    mockMsg91.mode = 'error200';
    const approveC = await postJson(`${baseUrl}/farmer/portal-access-requests/${c.req.id}/approve`, {}, adminHeaders);
    mockMsg91.mode = 'success';
    assert.equal(approveC.status, 200, `approve C must be 200 even when SMS fails (got ${approveC.status})`);
    userIds.push(approveC.json.data.linkedUser.id as string);
    check(
      'portal-access approve with MSG91 rejecting: notification email=sent, sms=failed',
      approveC.json.notification?.email === 'sent' && approveC.json.notification?.sms === 'failed',
    );
    check(
      'approve C: approval still committed despite the SMS failure',
      (await prisma.portalAccessRequest.findUnique({ where: { id: c.req.id } }))?.status === 'Approved',
    );

    console.log(`\nD2 NOTIFICATIONS: ${passed} passed, 0 failed`);
  } finally {
    if (apiServer) apiServer.close();
    await mockSmtp.close().catch(() => undefined);
    await mockMsg91.close().catch(() => undefined);
    // Best-effort cleanup of the synthetic rows (the whole DB file is
    // throwaway and removed after verification anyway).
    if (requestIds.length) {
      await prisma.portalAccessRequest.deleteMany({ where: { id: { in: requestIds } } }).catch(() => undefined);
    }
    if (farmerCodes.length) {
      await prisma.farmer.deleteMany({ where: { farmerCode: { in: farmerCodes } } }).catch(() => undefined);
    }
    if (userIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => undefined);
    }
    if (farmerCodes.length) {
      // Belt-and-braces: remove any user linked to this run's farmer codes
      // (covers linked users a crashed run left behind).
      await prisma.user.deleteMany({ where: { farmerCode: { in: farmerCodes } } }).catch(() => undefined);
    }
    if (adminUserId) {
      await prisma.user.delete({ where: { id: adminUserId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
