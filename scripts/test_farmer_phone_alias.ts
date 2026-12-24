import 'dotenv/config';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import express from 'express';
import { authRouter } from '../server/src/routes/auth';
import { farmersRouter } from '../server/src/routes/farmers';
import { syncRouter } from '../server/src/routes/sync';
import { prisma } from '../server/src/prisma';
import { AuthenticatedRequest, authenticate, authorizeApiRequest } from '../server/src/middleware/auth';
import { resolveTenant } from '../server/src/middleware/tenant';
import { DEFAULT_TENANT_ID } from '../server/src/tenant';
import { assertIsolatedTestDatabase } from './assertIsolatedTestDatabase';

// D3: POST /farmers read only `contactNumber`, so a client sending `phone`
// had its number silently dropped to ''. The route must now accept both
// spellings — `contactNumber` wins when both are given — with the existing
// "must be text" validation unchanged. The offline-sync farmer op has the
// same aliasing and is covered too. Run against an isolated test DB:
//   NODE_ENV=test DATABASE_URL=file:./ci-d3-phone.db npx prisma migrate deploy
//   NODE_ENV=test DATABASE_URL=file:./ci-d3-phone.db npx tsx scripts/test_farmer_phone_alias.ts

async function main() {
  assertIsolatedTestDatabase();
  assert.ok(process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32, 'Set an isolated test JWT_SECRET (32+ characters).');
  const suffix = randomUUID();
  const email = `d3-phone-${suffix}@test.invalid`;
  const password = `test-${randomUUID()}-${randomUUID()}`;
  let testUserId: string | undefined;
  const farmerCodes: string[] = [];

  const app = express();
  app.use(express.json());
  // Tenant-aware (Phase 3): resolveTenant must run before any route, as
  // in server/src/index.ts — login and the scoped client require
  // req.tenant. No tenant is named here, so this resolves to the default
  // tenant and the seeded user below belongs to it.
  app.use(resolveTenant);
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1', (req, res, next) =>
    authenticate(req as AuthenticatedRequest, res, () =>
      authorizeApiRequest(req as AuthenticatedRequest, res, next)
    )
  );
  app.use('/api/v1/farmers', farmersRouter);
  app.use('/api/v1/sync', syncRouter);
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;

  let passed = 0;
  const check = (label: string, cond: boolean) => {
    assert.ok(cond, label);
    passed += 1;
    console.log(`PASS: ${label}`);
  };

  try {
    const user = await prisma.user.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        email,
        name: 'Isolated D3 Phone Alias Tester',
        role: 'Operations Manager',
        passwordHash: await bcrypt.hash(password, 4),
      },
    });
    testUserId = user.id;

    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(login.status, 200, 'A valid isolated user can authenticate.');
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };

    const createFarmer = async (body: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/farmers`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as { success: boolean; message?: string; data?: any };
      return { status: res.status, json };
    };

    // 1. phone-only — previously silently dropped to ''.
    const phoneOnly = await createFarmer({ name: 'D3 Phone Only', village: 'Sikhar', phone: '9000000011', cattleCount: 2 });
    assert.equal(phoneOnly.status, 201, `phone-only must be accepted (got ${phoneOnly.status}: ${phoneOnly.json.message || ''})`);
    check('phone-only: stored contactNumber is the sent phone', phoneOnly.json.data.contactNumber === '9000000011');
    farmerCodes.push(phoneOnly.json.data.farmerCode);

    // 2. contactNumber-only — the original spelling still works.
    const contactOnly = await createFarmer({ name: 'D3 Contact Only', village: 'Sikhar', contactNumber: '9000000022', cattleCount: 1 });
    assert.equal(contactOnly.status, 201, 'contactNumber-only must be accepted');
    check('contactNumber-only: stored contactNumber is unchanged', contactOnly.json.data.contactNumber === '9000000022');
    farmerCodes.push(contactOnly.json.data.farmerCode);

    // 3. both — contactNumber wins.
    const both = await createFarmer({ name: 'D3 Both Fields', village: 'Sikhar', contactNumber: '9000000033', phone: '9000000044', cattleCount: 1 });
    assert.equal(both.status, 201, 'both fields must be accepted');
    check('both: contactNumber wins over phone', both.json.data.contactNumber === '9000000033');
    farmerCodes.push(both.json.data.farmerCode);

    // 4. neither — still accepted, stored as '' exactly as before.
    const neither = await createFarmer({ name: 'D3 No Phone', village: 'Sikhar', cattleCount: 0 });
    assert.equal(neither.status, 201, 'neither field must still be accepted');
    check('neither: stored contactNumber is empty string', neither.json.data.contactNumber === '');
    farmerCodes.push(neither.json.data.farmerCode);

    // 5. Validation unchanged: a non-text phone is still a 400.
    const badPhone = await createFarmer({ name: 'D3 Bad Phone', village: 'Sikhar', phone: 9000000055, cattleCount: 1 });
    assert.equal(badPhone.status, 400, `non-text phone must be rejected (got ${badPhone.status})`);
    check('validation: non-text phone -> 400 "Phone number must be text."', badPhone.json.message === 'Phone number must be text.');
    const badContact = await createFarmer({ name: 'D3 Bad Contact', village: 'Sikhar', contactNumber: 9000000066, cattleCount: 1 });
    assert.equal(badContact.status, 400, `non-text contactNumber must be rejected (got ${badContact.status})`);
    check('validation: non-text contactNumber -> 400', badContact.json.message === 'Phone number must be text.');

    // 6. Offline-sync farmer op: same aliasing — phone-only must land.
    const opId = randomUUID();
    const syncRes = await fetch(`${baseUrl}/sync/queue`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operations: [
          {
            operationId: opId,
            entity: 'farmer',
            payload: { name: 'D3 Sync Phone Only', village: 'Sikhar', phone: '9000000077', cattleCount: 1 },
          },
        ],
      }),
    });
    assert.equal(syncRes.status, 200, 'sync queue must accept the farmer op');
    const syncJson = (await syncRes.json()) as { results: Array<{ status: string; serverRecordId?: string }> };
    assert.equal(syncJson.results[0].status, 'Acked', `sync farmer op must Ack (got ${JSON.stringify(syncJson.results[0])})`);
    const synced = await prisma.farmer.findUnique({ where: { id: syncJson.results[0].serverRecordId } });
    check('sync: phone-only op stores the phone as contactNumber', synced?.contactNumber === '9000000077');
    if (synced) farmerCodes.push(synced.farmerCode);

    console.log(`\nD3 PHONE ALIAS: ${passed} passed, 0 failed`);
  } finally {
    server.close();
    // Best-effort cleanup of the synthetic rows (the whole DB file is
    // throwaway and removed after verification anyway).
    if (farmerCodes.length) {
      await prisma.farmer.deleteMany({ where: { farmerCode: { in: farmerCodes } } }).catch(() => undefined);
    }
    if (testUserId) {
      await prisma.user.delete({ where: { id: testUserId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
