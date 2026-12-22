/**
 * Minimal SMTP client built on Node built-ins only (node:net / node:tls).
 *
 * No npm dependency is used on purpose: the ERP must stay dependency-light
 * for its one transactional-mail need (password reset). Supports:
 *  - implicit TLS (SMTPS, typically port 465) when SMTP_SECURE=true
 *  - STARTTLS upgrade (typically port 587) when the server advertises it
 *  - AUTH PLAIN and AUTH LOGIN
 *
 * Behaviour notes:
 *  - Every command waits for the server's reply (multi-line replies are
 *    reassembled) and throws on any non-2xx/3xx code, with the server's
 *    message attached. Nothing is silently swallowed.
 *  - Connect and per-command timeouts are enforced so a hung mail server
 *    can never hang an API request.
 *  - The message body is dot-stuffed and terminated with CRLF.CRLF per
 *    RFC 5321. No credential or token is ever written to a log here.
 */

import net from 'node:net';
import tls from 'node:tls';

export interface SmtpConfig {
  host: string;
  port: number;
  /** true = implicit TLS from connect (SMTPS); false = plain + STARTTLS if offered. */
  secure: boolean;
  user?: string;
  pass?: string;
  /** Envelope sender, e.g. "DairyOS <no-reply@example.com>". */
  from: string;
  /** Per-command timeout in ms. Defaults to 15_000. */
  timeoutMs?: number;
}

export class SmtpError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.name = 'SmtpError';
    this.code = code;
  }
}

const CRLF = '\r\n';

function parseReplyCode(line: string): { code: number; more: boolean } | null {
  const match = /^(\d{3})([ -])/.exec(line);
  if (!match) return null;
  return { code: Number(match[1]), more: match[2] === '-' };
}

class SmtpConnection {
  private socket: net.Socket | tls.TLSSocket | null = null;
  private buffer = '';
  private lineWaiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];
  private readonly timeoutMs: number;

  constructor(
    private readonly host: string,
    private readonly port: number,
    timeoutMs?: number,
  ) {
    this.timeoutMs = timeoutMs && timeoutMs > 0 ? timeoutMs : 15_000;
  }

  /** Open the TCP (or implicit-TLS) socket and read the server greeting. */
  async connect(secure: boolean): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(new SmtpError(`Could not connect to the mail server: ${err.message}`));
      const socket: net.Socket | tls.TLSSocket = secure
        ? tls.connect({ host: this.host, port: this.port, servername: this.host }, () => resolve())
        : net.connect({ host: this.host, port: this.port }, () => resolve());
      socket.once('error', onError);
      socket.setTimeout(this.timeoutMs, () => {
        socket.destroy(new SmtpError('Timed out connecting to the mail server.'));
      });
      this.attach(socket);
      this.socket = socket;
    });
    const greeting = await this.readReply();
    if (greeting.code < 200 || greeting.code >= 300) {
      throw new SmtpError(`Mail server greeting rejected the connection: ${greeting.text}`, greeting.code);
    }
  }

  private attach(socket: net.Socket | tls.TLSSocket): void {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '');
        this.buffer = this.buffer.slice(idx + 1);
        const waiter = this.lineWaiters.shift();
        if (waiter) waiter.resolve(line);
      }
    });
    socket.on('error', (err: Error) => {
      const waiter = this.lineWaiters.shift();
      if (waiter) waiter.reject(new SmtpError(`Mail server connection failed: ${err.message}`));
    });
  }

  private readLine(): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.lineWaiters.findIndex((w) => w.resolve === resolve);
        if (i >= 0) this.lineWaiters.splice(i, 1);
        reject(new SmtpError('Timed out waiting for the mail server reply.'));
      }, this.timeoutMs);
      this.lineWaiters.push({
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  }

  /** Read one full reply, following multi-line (code-dash) continuations. */
  async readReply(): Promise<{ code: number; text: string }> {
    const first = await this.readLine();
    const parsed = parseReplyCode(first);
    if (!parsed) throw new SmtpError(`Unrecognised reply from the mail server: ${first}`);
    const lines = [first];
    while (parsed.more) {
      const next = await this.readLine();
      lines.push(next);
      const nextParsed = parseReplyCode(next);
      if (!nextParsed || nextParsed.code !== parsed.code || nextParsed.more === false) break;
    }
    return { code: parsed.code, text: lines.join('\n') };
  }

  /** Send one command and require a 2xx/3xx reply. Returns the full reply text. */
  async command(cmd: string, expectCodes?: number[]): Promise<string> {
    if (!this.socket || this.socket.destroyed) throw new SmtpError('Not connected to the mail server.');
    await new Promise<void>((resolve, reject) => {
      this.socket!.write(cmd + CRLF, (err?: Error | null) => (err ? reject(err) : resolve()));
    });
    const reply = await this.readReply();
    const ok = expectCodes
      ? expectCodes.includes(reply.code)
      : reply.code >= 200 && reply.code < 400;
    if (!ok) throw new SmtpError(`Mail server rejected "${cmd.split(' ')[0]}": ${reply.text}`, reply.code);
    return reply.text;
  }

  /** Upgrade a plain connection to TLS (STARTTLS). */
  async startTls(): Promise<void> {
    if (!this.socket || this.socket.destroyed) throw new SmtpError('Not connected to the mail server.');
    const plain = this.socket as net.Socket;
    await new Promise<void>((resolve, reject) => {
      const secureSocket = tls.connect(
        { socket: plain, host: this.host, servername: this.host },
        () => resolve(),
      );
      secureSocket.once('error', (err: Error) =>
        reject(new SmtpError(`STARTTLS upgrade failed: ${err.message}`)),
      );
      this.attach(secureSocket);
      this.socket = secureSocket;
    });
  }

  /** Send a raw payload (the DATA body) and read the server's reply. */
  async sendData(payload: string): Promise<{ code: number; text: string }> {
    if (!this.socket || this.socket.destroyed) throw new SmtpError('Not connected to the mail server.');
    await new Promise<void>((resolve, reject) => {
      this.socket!.write(payload, (err?: Error | null) => (err ? reject(err) : resolve()));
    });
    return this.readReply();
  }

  close(): void {
    try {
      this.socket?.end();
    } catch {
      // Socket already gone; nothing to close.
    } finally {
      this.socket = null;
    }
  }
}

function base64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

/** Dot-stuff lines that start with a dot, per RFC 5321 §4.5.2. */
function dotStuff(body: string): string {
  return body
    .split(/\r?\n/)
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join(CRLF);
}

export interface SendMailOptions {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/**
 * Send one message through the configured SMTP server.
 * Throws SmtpError on any transport, TLS, auth or delivery failure.
 * The caller decides what a failure means (the password-reset endpoint
 * logs it and still returns 200 — it never leaks the failure to the
 * requester, to avoid account enumeration).
 */
export async function sendMailViaSmtp(config: SmtpConfig, mail: SendMailOptions): Promise<void> {
  const conn = new SmtpConnection(config.host, config.port, config.timeoutMs);
  try {
    await conn.connect(config.secure);

    const ehlo = await conn.command(`EHLO ${config.host}`, [250]);
    const supportsStartTls = !config.secure && /(^|\n)250[ -]STARTTLS/i.test(ehlo);
    if (supportsStartTls) {
      await conn.command('STARTTLS', [220]);
      await conn.startTls();
      await conn.command(`EHLO ${config.host}`, [250]);
    }

    if (config.user) {
      if (!config.pass) throw new SmtpError('SMTP_USER is set but SMTP_PASS is missing.');
      // Try AUTH PLAIN first; fall back to AUTH LOGIN on a 504/535.
      const plain = base64(`\0${config.user}\0${config.pass}`);
      try {
        await conn.command(`AUTH PLAIN ${plain}`, [235]);
      } catch (plainErr) {
        if (plainErr instanceof SmtpError && (plainErr.code === 504 || plainErr.code === 535)) {
          await conn.command('AUTH LOGIN', [334]);
          await conn.command(base64(config.user), [334]);
          await conn.command(base64(config.pass), [235]);
        } else {
          throw plainErr;
        }
      }
    }

    const fromAddress = extractAddress(config.from);
    await conn.command(`MAIL FROM:<${fromAddress}>`, [250]);
    await conn.command(`RCPT TO:<${mail.to.trim()}>`, [250, 251]);
    await conn.command('DATA', [354]);

    const headers = [
      `From: ${config.from}`,
      `To: ${mail.to.trim()}`,
      `Subject: ${mail.subject}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="dairyos-mail-boundary"`,
      '',
      '--dairyos-mail-boundary',
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: 8bit',
      '',
      mail.text,
      '--dairyos-mail-boundary',
      'Content-Type: text/html; charset="UTF-8"',
      'Content-Transfer-Encoding: 8bit',
      '',
      mail.html,
      '--dairyos-mail-boundary--',
      '',
    ].join(CRLF);
    // DATA is ended by CRLF.CRLF; the payload itself is sent raw (no
    // command/reply framing) and then the terminator is written.
    const accepted = await conn.sendData(dotStuff(headers) + CRLF + '.' + CRLF);
    if (accepted.code < 200 || accepted.code >= 300) {
      throw new SmtpError(`Mail server rejected the message: ${accepted.text}`, accepted.code);
    }

    try {
      await conn.command('QUIT', [221]);
    } catch {
      // QUIT is best-effort once the message was accepted.
    }
  } finally {
    conn.close();
  }
}

/** Pull the bare address out of "Name <addr>" or a bare address. */
export function extractAddress(from: string): string {
  const angled = /<([^<>]+)>/.exec(from);
  const address = (angled ? angled[1] : from).trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
    throw new SmtpError('SMTP_FROM must contain a valid email address.');
  }
  return address;
}
