import net from 'node:net';
import { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import { Request, Response, NextFunction } from 'express';
import {
  authRateLimiter,
  createRateLimiter,
  webhookRateLimiter,
} from '../server/src/middleware/rateLimit';

// D5: Redis-backed rate limiter option — verified WITHOUT a real Redis
// server (none is installed on this VM). Three parts:
//   (a) in-memory default behaviour unchanged (burst over max → 429 with
//       Retry-After + RateLimit headers),
//   (b) the Redis path against a small mock Redis TCP server written
//       below (RESP INCR/EXPIRE/TTL/PTTL in-memory in the mock),
//       including two limiter instances sharing one store counting
//       together,
//   (c) Redis-unreachable → in-memory fallback serves requests and logs
//       the fallback (once, not per-request spam).
// No database is touched. Run: npx tsx scripts/test_rate_limit_redis.ts

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL: ${name}`);
    console.log(`      ${err instanceof Error ? err.message : String(err)}`);
  }
}

function fail(message: string): never {
  throw new Error(message);
}

// ---------------------------------------------------------------------------
// Fake Express req/res
// ---------------------------------------------------------------------------

function fakeReq(ip: string): Request {
  return {
    headers: {},
    ip,
    socket: { remoteAddress: ip },
  } as unknown as Request;
}

interface FakeResState {
  headers: Map<string, string>;
  statusCode: number | null;
  body: unknown;
}

function fakeRes(): { res: Response; state: FakeResState } {
  const state: FakeResState = { headers: new Map(), statusCode: null, body: undefined };
  const res = {
    setHeader(name: string, value: string) {
      state.headers.set(name.toLowerCase(), value);
    },
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(body: unknown) {
      state.body = body;
      return res;
    },
  } as unknown as Response;
  return { res, state };
}

type Middleware = (req: Request, res: Response, next: NextFunction) => unknown;

/** Drive one request through a limiter; returns whether next() was called. */
async function drive(
  limiter: Middleware,
  ip: string,
): Promise<{ nextCalled: boolean; state: FakeResState }> {
  const { res, state } = fakeRes();
  let nextCalled = false;
  const next: NextFunction = () => {
    nextCalled = true;
  };
  await limiter(fakeReq(ip), res, next);
  return { nextCalled, state };
}

// ---------------------------------------------------------------------------
// Mock Redis TCP server (RESP, in-memory). Independent implementation of the
// server side of the protocol: it parses RESP arrays and answers PING,
// AUTH, SELECT, INCR, EXPIRE, TTL, PTTL, QUIT. The mock's own store is
// exposed so the test can assert on keys/expiries the limiter created.
// ---------------------------------------------------------------------------

interface MockEntry {
  value: number;
  expiresAt: number | null; // epoch ms, null = no expiry
}

interface MockRedis {
  url: string;
  entries: Map<string, MockEntry>;
  commands: string[];
  sawAuth: boolean;
  sawSelectDb: number | null;
  close(): Promise<void>;
}

function encodeSimple(text: string): Buffer {
  return Buffer.from(`+${text}\r\n`);
}

function encodeInt(n: number): Buffer {
  return Buffer.from(`:${n}\r\n`);
}

function encodeError(text: string): Buffer {
  return Buffer.from(`-${text}\r\n`);
}

/** Parse one RESP array of bulk strings from the head of `buf`, or null. */
function parseRespArray(buf: Buffer): { args: string[]; next: number } | null {
  if (buf.length === 0 || buf[0] !== 0x2a) return null; // '*'
  const lineEnd = buf.indexOf('\r\n');
  if (lineEnd === -1) return null;
  const count = Number(buf.toString('utf8', 1, lineEnd));
  if (!Number.isInteger(count) || count < 0) return null;
  const args: string[] = [];
  let pos = lineEnd + 2;
  for (let i = 0; i < count; i++) {
    if (buf[pos] !== 0x24) return null; // '$'
    const lenEnd = buf.indexOf('\r\n', pos);
    if (lenEnd === -1) return null;
    const len = Number(buf.toString('utf8', pos + 1, lenEnd));
    if (!Number.isInteger(len) || len < 0) return null;
    if (buf.length < lenEnd + 2 + len + 2) return null;
    args.push(buf.toString('utf8', lenEnd + 2, lenEnd + 2 + len));
    pos = lenEnd + 2 + len + 2;
  }
  return { args, next: pos };
}

async function startMockRedis(): Promise<MockRedis> {
  const entries = new Map<string, MockEntry>();
  const commands: string[] = [];
  let sawAuth = false;
  let sawSelectDb: number | null = null;
  const sockets = new Set<net.Socket>();

  function getEntry(key: string): MockEntry | undefined {
    const entry = entries.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let incoming = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      incoming = Buffer.concat([incoming, chunk]);
      for (;;) {
        let parsed: { args: string[]; next: number } | null;
        try {
          parsed = parseRespArray(incoming);
        } catch {
          socket.write(encodeError('ERR bad request'));
          return;
        }
        if (parsed === null) return; // incomplete command — wait for more
        incoming = incoming.subarray(parsed.next);
        const [rawCmd, ...args] = parsed.args;
        const cmd = (rawCmd ?? '').toUpperCase();
        commands.push(cmd);
        switch (cmd) {
          case 'PING':
            socket.write(encodeSimple('PONG'));
            break;
          case 'AUTH':
            sawAuth = true;
            socket.write(encodeSimple('OK'));
            break;
          case 'SELECT': {
            const db = Number(args[0]);
            sawSelectDb = Number.isInteger(db) ? db : null;
            socket.write(encodeSimple('OK'));
            break;
          }
          case 'INCR': {
            const key = args[0] ?? '';
            const entry = getEntry(key) ?? { value: 0, expiresAt: null };
            entry.value += 1;
            entries.set(key, entry);
            socket.write(encodeInt(entry.value));
            break;
          }
          case 'EXPIRE': {
            const key = args[0] ?? '';
            const seconds = Number(args[1]);
            const entry = getEntry(key);
            if (!entry || !Number.isInteger(seconds) || seconds <= 0) {
              socket.write(encodeInt(0));
            } else {
              entry.expiresAt = Date.now() + seconds * 1000;
              socket.write(encodeInt(1));
            }
            break;
          }
          case 'TTL': {
            const entry = getEntry(args[0] ?? '');
            if (!entry) socket.write(encodeInt(-2));
            else if (entry.expiresAt === null) socket.write(encodeInt(-1));
            else socket.write(encodeInt(Math.ceil((entry.expiresAt - Date.now()) / 1000)));
            break;
          }
          case 'PTTL': {
            const entry = getEntry(args[0] ?? '');
            if (!entry) socket.write(encodeInt(-2));
            else if (entry.expiresAt === null) socket.write(encodeInt(-1));
            else socket.write(encodeInt(Math.max(0, entry.expiresAt - Date.now())));
            break;
          }
          case 'QUIT':
            socket.write(encodeSimple('OK'));
            socket.end();
            break;
          default:
            socket.write(encodeError(`ERR unknown command '${cmd}'`));
            break;
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    // Password + non-zero db exercise the client's AUTH/SELECT handshake.
    url: `redis://:testpass@127.0.0.1:${port}/2`,
    entries,
    commands,
    get sawAuth() {
      return sawAuth;
    },
    get sawSelectDb() {
      return sawSelectDb;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A port nothing is listening on (bind, read the port, close it again). */
async function closedPort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // The env gate is resolved lazily per limiter, so save/restore env
  // around the parts that need a clean slate.
  const savedBackend = process.env.RATE_LIMIT_BACKEND;
  const savedRedisUrl = process.env.REDIS_URL;
  const restoreEnv = () => {
    if (savedBackend === undefined) delete process.env.RATE_LIMIT_BACKEND;
    else process.env.RATE_LIMIT_BACKEND = savedBackend;
    if (savedRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = savedRedisUrl;
  };

  // -- (a) in-memory default: behaviour unchanged ---------------------------
  delete process.env.RATE_LIMIT_BACKEND;
  delete process.env.REDIS_URL;

  await check('(a) module limiters still export as middleware functions', () => {
    assert.equal(typeof authRateLimiter, 'function');
    assert.equal(typeof webhookRateLimiter, 'function');
  });

  const memoryLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 3,
    message: 'Too many requests (test).',
  });

  await check('(a) burst under max passes with descending RateLimit-Remaining', async () => {
    const r1 = await drive(memoryLimiter, '10.0.0.1');
    const r2 = await drive(memoryLimiter, '10.0.0.1');
    const r3 = await drive(memoryLimiter, '10.0.0.1');
    assert.equal(r1.nextCalled, true);
    assert.equal(r2.nextCalled, true);
    assert.equal(r3.nextCalled, true);
    assert.equal(r1.state.headers.get('ratelimit-limit'), '3');
    assert.equal(r1.state.headers.get('ratelimit-remaining'), '2');
    assert.equal(r2.state.headers.get('ratelimit-remaining'), '1');
    assert.equal(r3.state.headers.get('ratelimit-remaining'), '0');
    assert.match(r1.state.headers.get('ratelimit-reset') ?? '', /^\d+$/);
    assert.equal(r1.state.statusCode, null);
  });

  await check('(a) request over max → 429 with Retry-After + RateLimit headers + 429 body', async () => {
    const r = await drive(memoryLimiter, '10.0.0.1');
    assert.equal(r.nextCalled, false);
    assert.equal(r.state.statusCode, 429);
    assert.equal(r.state.headers.get('ratelimit-limit'), '3');
    assert.equal(r.state.headers.get('ratelimit-remaining'), '0');
    const retryAfter = r.state.headers.get('retry-after');
    assert.ok(retryAfter !== undefined && Number(retryAfter) >= 1, 'Retry-After >= 1');
    assert.match(r.state.headers.get('ratelimit-reset') ?? '', /^\d+$/);
    const body = r.state.body as { success: boolean; message: string; retryAfterSeconds: number };
    assert.equal(body.success, false);
    assert.equal(body.message, 'Too many requests (test).');
    assert.equal(body.retryAfterSeconds, Number(retryAfter));
  });

  await check('(a) a different IP gets its own window', async () => {
    const r = await drive(memoryLimiter, '10.0.0.2');
    assert.equal(r.nextCalled, true);
    assert.equal(r.state.headers.get('ratelimit-remaining'), '2');
  });

  await check('(a) exported authRateLimiter serves one request (memory default)', async () => {
    const r = await drive(authRateLimiter, '10.0.0.9');
    assert.equal(r.nextCalled, true);
    assert.equal(r.state.headers.get('ratelimit-limit'), '100');
  });

  // -- (b) Redis path against the mock server -------------------------------
  const mock = await startMockRedis();
  try {
    const redisOpts = {
      windowMs: 60 * 1000,
      max: 3,
      message: 'Too many requests (redis test).',
      keyPrefix: 'test',
    };
    const limiterA = createRateLimiter(redisOpts, {
      backend: 'redis',
      redisUrl: mock.url,
    });
    const limiterB = createRateLimiter(redisOpts, {
      backend: 'redis',
      redisUrl: mock.url,
    });

    await check('(b) Redis path: first request allowed, counter + expiry created in Redis', async () => {
      const r = await drive(limiterA, '10.1.0.1');
      assert.equal(r.nextCalled, true);
      assert.equal(r.state.headers.get('ratelimit-limit'), '3');
      assert.equal(r.state.headers.get('ratelimit-remaining'), '2');
      assert.ok(mock.commands.includes('INCR'), 'mock saw INCR');
      assert.ok(mock.commands.includes('EXPIRE'), 'mock saw EXPIRE');
      const entry = mock.entries.get('ratelimit:test:10.1.0.1');
      assert.ok(entry, 'ratelimit:test:10.1.0.1 exists in mock Redis');
      assert.equal(entry?.value, 1);
      assert.ok(
        (entry?.expiresAt ?? 0) > Date.now(),
        'key has a future expiry (fixed window)',
      );
    });

    await check('(b) two limiter instances sharing one store count together → 4th request 429s', async () => {
      const r2 = await drive(limiterA, '10.1.0.1'); // count 2
      const r3 = await drive(limiterB, '10.1.0.1'); // count 3 (shared)
      const r4 = await drive(limiterB, '10.1.0.1'); // count 4 → over max
      assert.equal(r2.nextCalled, true);
      assert.equal(r2.state.headers.get('ratelimit-remaining'), '1');
      assert.equal(r3.nextCalled, true);
      assert.equal(r3.state.headers.get('ratelimit-remaining'), '0');
      assert.equal(r4.nextCalled, false);
      assert.equal(r4.state.statusCode, 429);
      assert.equal(r4.state.headers.get('ratelimit-remaining'), '0');
      const retryAfter = r4.state.headers.get('retry-after');
      assert.ok(retryAfter !== undefined && Number(retryAfter) >= 1, 'Retry-After >= 1');
      const body = r4.state.body as { success: boolean; retryAfterSeconds: number };
      assert.equal(body.success, false);
      assert.equal(body.retryAfterSeconds, Number(retryAfter));
      const entry = mock.entries.get('ratelimit:test:10.1.0.1');
      assert.equal(entry?.value, 4, 'shared counter reached 4 across both instances');
    });

    await check('(b) client performed AUTH + SELECT(2) handshake against mock Redis', () => {
      assert.ok(mock.commands.includes('AUTH'), 'mock saw AUTH');
      assert.ok(mock.commands.includes('SELECT'), 'mock saw SELECT');
      assert.equal(mock.sawSelectDb, 2);
    });

    await check('(b) a different IP is a separate Redis counter', async () => {
      const r = await drive(limiterA, '10.1.0.2');
      assert.equal(r.nextCalled, true);
      assert.equal(r.state.headers.get('ratelimit-remaining'), '2');
      assert.equal(mock.entries.get('ratelimit:test:10.1.0.2')?.value, 1);
    });
  } finally {
    await mock.close();
  }

  // -- (c) Redis unreachable → in-memory fallback, loudly logged ------------
  const deadPort = await closedPort();
  const fallbackLimiter = createRateLimiter(
    { windowMs: 60 * 1000, max: 2, message: 'Too many requests (fallback test).' },
    { backend: 'redis', redisUrl: `redis://127.0.0.1:${deadPort}` },
  );

  const warnings: string[] = [];
  const originalWarn = console.warn;
  const originalInfo = console.info;
  // Silence the expected info line; capture warnings for assertion.
  console.info = () => {};
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    await check('(c) Redis unreachable: requests still served via fallback', async () => {
      const r1 = await drive(fallbackLimiter, '10.2.0.1');
      const r2 = await drive(fallbackLimiter, '10.2.0.1');
      assert.equal(r1.nextCalled, true);
      assert.equal(r2.nextCalled, true);
      assert.equal(r1.state.headers.get('ratelimit-limit'), '2');
      assert.equal(r1.state.headers.get('ratelimit-remaining'), '1');
    });

    await check('(c) fallback still enforces the limit (3rd request → 429)', async () => {
      const r = await drive(fallbackLimiter, '10.2.0.1');
      assert.equal(r.nextCalled, false);
      assert.equal(r.state.statusCode, 429);
      assert.ok(r.state.headers.get('retry-after') !== undefined, 'Retry-After present');
      const body = r.state.body as { success: boolean; message: string };
      assert.equal(body.success, false);
      assert.equal(body.message, 'Too many requests (fallback test).');
    });

    await check('(c) fallback was logged loudly, exactly once for the burst (not per-request spam)', () => {
      const fallbackWarnings = warnings.filter((w) => w.includes('[redis-fallback]'));
      assert.equal(
        fallbackWarnings.length,
        1,
        `expected exactly 1 fallback warning, got ${fallbackWarnings.length}: ${fallbackWarnings.join(' | ')}`,
      );
      assert.match(fallbackWarnings[0] ?? '', /IN-MEMORY/);
      assert.match(fallbackWarnings[0] ?? '', /falling back/i);
    });
  } finally {
    console.warn = originalWarn;
    console.info = originalInfo;
  }

  restoreEnv();

  console.log(`\nRATE_LIMIT_REDIS TESTS: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    fail(`${failed} rate-limit Redis test(s) failed`);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
