// ---------------------------------------------------------------------------
// Minimal dependency-free Redis client over node:net, speaking RESP.
//
// Only the commands the rate limiter needs are implemented: PING, INCR,
// EXPIRE, TTL, PTTL (plus AUTH / SELECT during the connect handshake).
// No `redis` / `ioredis` dependency is installed in this repo, so this file
// exists instead of adding one. RESP wire format, per the Redis protocol
// (https://redis.io/docs/reference/protocol/):
//   - Commands are arrays of bulk strings:
//     *<argc>\r\n$<len>\r\n<arg>\r\n...
//   - Replies are: + simple string, - error, : integer, $ bulk string
//     ($-1 = null), * array (*-1 = null).
//   - INCR / EXPIRE / TTL / PTTL all return integer replies.
//   - PING returns the simple string PONG; AUTH / SELECT return +OK.
//
// FAILURE MODEL (read before relying on this):
// - Commands are sent strictly one at a time over a single connection and
//   replies are matched FIFO. A command that times out destroys the socket
//   (a late reply must never be matched to the wrong command) and the
//   caller gets a rejected promise.
// - Connection failures are NOT retried in a loop here: a failed connect
//   is remembered for a short cooldown (default 250 ms) so a burst of
//   requests against a dead Redis does not open a socket storm, and the
//   next command after the cooldown tries again. Callers (the rate
//   limiter) treat every rejection as "Redis unavailable" and fall back.
// - This client does NOT support TLS (rediss://) or Redis Cluster. A
//   rediss:// URL throws at construction; the caller falls back.
// ---------------------------------------------------------------------------

import net from 'node:net';

export interface RedisConnectionOptions {
  host: string;
  port: number;
  password?: string;
  username?: string;
  db: number;
}

export class RedisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedisError';
  }
}

/**
 * Parse a redis:// URL into connection options.
 * Accepts: redis://host:port, redis://:password@host:port/db,
 * redis://user:password@host:port/db. Throws on anything else,
 * including rediss:// (TLS is not implemented).
 */
export function parseRedisUrl(url: string): RedisConnectionOptions {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RedisError(`Invalid REDIS_URL: ${url}`);
  }
  if (parsed.protocol !== 'redis:') {
    throw new RedisError(
      `Unsupported REDIS_URL protocol "${parsed.protocol}" — only redis:// is supported (no TLS).`,
    );
  }
  const host = parsed.hostname || '127.0.0.1';
  const port = parsed.port ? Number(parsed.port) : 6379;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RedisError(`Invalid REDIS_URL port in: ${url}`);
  }
  let db = 0;
  if (parsed.pathname && parsed.pathname !== '/') {
    const raw = parsed.pathname.replace(/^\//, '');
    db = Number(raw);
    if (!Number.isInteger(db) || db < 0) {
      throw new RedisError(`Invalid REDIS_URL database index in: ${url}`);
    }
  }
  const options: RedisConnectionOptions = { host, port, db };
  if (parsed.password) options.password = decodeURIComponent(parsed.password);
  if (parsed.username) options.username = decodeURIComponent(parsed.username);
  return options;
}

// ---------------------------------------------------------------------------
// RESP encoding / decoding
// ---------------------------------------------------------------------------

type RespValue = string | number | null | RespValue[];

/** Encode a command as a RESP array of bulk strings. */
export function encodeCommand(args: Array<string | number | Buffer>): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
  for (const arg of args) {
    const bytes = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg));
    parts.push(Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}

interface ParsedValue {
  value: RespValue;
  /** Offset just past the end of this value in the buffer. */
  next: number;
}

/**
 * Parse one RESP value starting at `offset`. Returns null when the buffer
 * does not yet hold a complete value. Throws RedisError on an error reply.
 */
export function parseRespValue(buffer: Buffer, offset = 0): ParsedValue | null {
  if (offset >= buffer.length) return null;
  const type = String.fromCharCode(buffer[offset]);
  const lineEnd = buffer.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;
  const line = buffer.toString('utf8', offset + 1, lineEnd);

  switch (type) {
    case '+':
      return { value: line, next: lineEnd + 2 };
    case '-':
      throw new RedisError(`Redis error reply: ${line}`);
    case ':': {
      const n = Number(line);
      if (!Number.isInteger(n)) throw new RedisError(`Bad integer reply: ${line}`);
      return { value: n, next: lineEnd + 2 };
    }
    case '$': {
      const len = Number(line);
      if (!Number.isInteger(len)) throw new RedisError(`Bad bulk length: ${line}`);
      if (len === -1) return { value: null, next: lineEnd + 2 };
      if (buffer.length < lineEnd + 2 + len + 2) return null;
      return {
        value: buffer.toString('utf8', lineEnd + 2, lineEnd + 2 + len),
        next: lineEnd + 2 + len + 2,
      };
    }
    case '*': {
      const count = Number(line);
      if (!Number.isInteger(count)) throw new RedisError(`Bad array length: ${line}`);
      if (count === -1) return { value: null, next: lineEnd + 2 };
      const items: RespValue[] = [];
      let pos = lineEnd + 2;
      for (let i = 0; i < count; i++) {
        const parsed = parseRespValue(buffer, pos);
        if (parsed === null) return null;
        items.push(parsed.value);
        pos = parsed.next;
      }
      return { value: items, next: pos };
    }
    default:
      throw new RedisError(`Unknown RESP reply type byte: ${JSON.stringify(type)}`);
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

interface PendingCommand {
  resolve: (value: RespValue) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface RespRedisClientOptions {
  /** Milliseconds to wait for the TCP connect + AUTH/SELECT handshake. */
  connectTimeoutMs?: number;
  /** Milliseconds to wait for a single command reply. */
  commandTimeoutMs?: number;
  /** Milliseconds after a failed connect during which new commands fail fast. */
  reconnectCooldownMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 1000;
const DEFAULT_COMMAND_TIMEOUT_MS = 2000;
const DEFAULT_RECONNECT_COOLDOWN_MS = 250;

/**
 * Single-connection RESP client. Lazily connects on the first command and
 * reconnects on demand after a failure. Every method rejects (never hangs)
 * when Redis is unreachable, slow, or returns an error — callers must
 * handle rejection as "Redis unavailable".
 */
export class RespRedisClient {
  private readonly config: RedisConnectionOptions;
  private readonly connectTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly reconnectCooldownMs: number;

  private socket: net.Socket | null = null;
  private connecting: Promise<void> | null = null;
  private incoming = Buffer.alloc(0);
  private pending: PendingCommand[] = [];
  private lastConnectFailureAt = 0;
  private closed = false;

  constructor(url: string, options: RespRedisClientOptions = {}) {
    this.config = parseRedisUrl(url);
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.reconnectCooldownMs =
      options.reconnectCooldownMs ?? DEFAULT_RECONNECT_COOLDOWN_MS;
  }

  get host(): string {
    return this.config.host;
  }

  get port(): number {
    return this.config.port;
  }

  isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  /** PING → 'PONG'. */
  async ping(): Promise<string> {
    const reply = await this.command('PING');
    if (typeof reply !== 'string') throw new RedisError(`Unexpected PING reply: ${String(reply)}`);
    return reply;
  }

  /** INCR key → the counter value after incrementing. */
  async incr(key: string): Promise<number> {
    const reply = await this.command('INCR', key);
    if (typeof reply !== 'number') throw new RedisError(`Unexpected INCR reply: ${String(reply)}`);
    return reply;
  }

  /** EXPIRE key seconds → 1 if the timeout was set, 0 if the key is missing. */
  async expire(key: string, seconds: number): Promise<number> {
    const reply = await this.command('EXPIRE', key, seconds);
    if (typeof reply !== 'number') throw new RedisError(`Unexpected EXPIRE reply: ${String(reply)}`);
    return reply;
  }

  /** TTL key → seconds to live, -1 = no expiry, -2 = key missing. */
  async ttl(key: string): Promise<number> {
    const reply = await this.command('TTL', key);
    if (typeof reply !== 'number') throw new RedisError(`Unexpected TTL reply: ${String(reply)}`);
    return reply;
  }

  /** PTTL key → milliseconds to live, -1 = no expiry, -2 = key missing. */
  async pttl(key: string): Promise<number> {
    const reply = await this.command('PTTL', key);
    if (typeof reply !== 'number') throw new RedisError(`Unexpected PTTL reply: ${String(reply)}`);
    return reply;
  }

  /** Close the connection and fail any in-flight commands. Safe to call twice. */
  close(): void {
    this.closed = true;
    this.failAllPending(new RedisError('Redis client closed'));
    this.destroySocket();
  }

  // -- internals -----------------------------------------------------------

  private async command(...args: Array<string | number>): Promise<RespValue> {
    if (this.closed) throw new RedisError('Redis client is closed');
    await this.ensureConnected();
    if (!this.socket || this.socket.destroyed) {
      throw new RedisError('Redis connection lost before command was sent');
    }
    return this.sendRaw(...args);
  }

  /**
   * Send a command on the already-connected socket and await its reply.
   * Used by command() and by the connect handshake (which cannot call
   * command(), because ensureConnected() would await the handshake itself).
   */
  private sendRaw(...args: Array<string | number>): Promise<RespValue> {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      return Promise.reject(new RedisError('Redis connection lost before command was sent'));
    }
    return new Promise<RespValue>((resolve, reject) => {
      const entry: PendingCommand = { resolve, reject, timer: undefined as unknown as NodeJS.Timeout };
      entry.timer = setTimeout(() => {
        // Remove this entry from the queue first: a late reply must never
        // be matched to a later command. Then drop the socket so every
        // other in-flight command fails together instead of hanging.
        this.pending = this.pending.filter((p) => p !== entry);
        const err = new RedisError('Redis command timed out');
        this.destroySocket(err);
        reject(err);
      }, this.commandTimeoutMs);
      // Do not let the timeout alone keep the process alive.
      if (typeof entry.timer.unref === 'function') entry.timer.unref();
      this.pending.push(entry);
      socket.write(encodeCommand(args));
    });
  }

  private async ensureConnected(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;
    const sinceFailure = Date.now() - this.lastConnectFailureAt;
    if (this.lastConnectFailureAt !== 0 && sinceFailure < this.reconnectCooldownMs) {
      throw new RedisError(
        `Redis at ${this.config.host}:${this.config.port} is unreachable (retrying shortly)`,
      );
    }
    this.connecting = this.connect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connect(): Promise<void> {
    const { host, port, password, username, db } = this.config;
    const socket = net.createConnection({ host, port });
    // The Redis socket must not keep the process alive on its own.
    socket.unref();
    this.socket = socket;
    this.incoming = Buffer.alloc(0);

    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (err: Error) => this.onSocketFailure(err));
    socket.on('close', () => this.onSocketFailure(new RedisError('Redis connection closed')));

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new RedisError(`Timed out connecting to Redis at ${host}:${port}`));
        }, this.connectTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        socket.once('connect', () => {
          clearTimeout(timer);
          resolve();
        });
        socket.once('error', (err: Error) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      // Handshake, in order, before any user command is sent. sendRaw is
      // used (not command()) because command() would await this connect.
      if (password !== undefined) {
        const authArgs =
          username !== undefined ? ['AUTH', username, password] : ['AUTH', password];
        const reply = await this.sendRaw(...authArgs);
        if (reply !== 'OK') throw new RedisError(`Unexpected AUTH reply: ${String(reply)}`);
      }
      if (db !== 0) {
        const reply = await this.sendRaw('SELECT', db);
        if (reply !== 'OK') throw new RedisError(`Unexpected SELECT reply: ${String(reply)}`);
      }
    } catch (err) {
      this.lastConnectFailureAt = Date.now();
      this.destroySocket();
      throw err instanceof Error ? err : new RedisError(String(err));
    }
  }

  private onData(chunk: Buffer): void {
    this.incoming = Buffer.concat([this.incoming, chunk]);
    for (;;) {
      let parsed: ParsedValue | null;
      try {
        parsed = parseRespValue(this.incoming, 0);
      } catch (err) {
        // A malformed reply means the stream is untrustworthy: fail
        // everything in flight and drop the connection.
        this.destroySocket(err instanceof Error ? err : new RedisError(String(err)));
        return;
      }
      if (parsed === null) return; // incomplete reply — wait for more data
      this.incoming = this.incoming.subarray(parsed.next);
      const next = this.pending.shift();
      if (!next) {
        // Unsolicited reply (e.g. a push message). Nothing to match it
        // to; drop the connection rather than risk misalignment.
        this.destroySocket(new RedisError('Unexpected unsolicited reply from Redis'));
        return;
      }
      clearTimeout(next.timer);
      next.resolve(parsed.value);
    }
  }

  private onSocketFailure(err: Error): void {
    this.lastConnectFailureAt = Date.now();
    this.destroySocket();
    this.failAllPending(err);
  }

  private destroySocket(cause?: Error): void {
    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed) {
      socket.removeAllListeners();
      socket.destroy(cause);
    }
    // A destroyed socket can never answer in-flight commands; fail them
    // now instead of leaving them to hang until their own timeouts.
    this.failAllPending(cause ?? new RedisError('Redis connection lost'));
  }

  private failAllPending(err: Error): void {
    const pending = this.pending;
    this.pending = [];
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }
}
