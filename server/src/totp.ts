// TOTP (RFC 6238) with HMAC-SHA1, 30-second steps, +/-1 step window.
// Implemented with Node crypto only — no new dependency.

import crypto from 'crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateTotpSecret(byteLength = 20): string {
  const bytes = crypto.randomBytes(byteLength);
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Buffer {
  const clean = input.replace(/=+$/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error('Invalid base32 secret.');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function hotp(secret: Buffer, counter: number): string {
  const counterBuffer = Buffer.alloc(8);
  // 64-bit big-endian counter; counter fits in the low 32 bits for our use.
  counterBuffer.writeUInt32BE(0, 0);
  counterBuffer.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', secret).update(counterBuffer).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

/** Current 6-digit code for a base32 secret (30s step). */
export function generateTotpCode(secret: string, atMs: number = Date.now()): string {
  const key = base32Decode(secret);
  const counter = Math.floor(atMs / 1000 / 30);
  return hotp(key, counter);
}

/**
 * Verify a 6-digit TOTP code, accepting +/-1 step of clock skew.
 * Uses constant-time comparison per candidate step.
 */
export function verifyTotpCode(secret: string, code: string, atMs: number = Date.now()): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  let key: Buffer;
  try {
    key = base32Decode(secret);
  } catch {
    return false;
  }
  const counter = Math.floor(atMs / 1000 / 30);
  for (const step of [-1, 0, 1]) {
    const expected = hotp(key, counter + step);
    const expectedBuf = Buffer.from(expected, 'utf8');
    const providedBuf = Buffer.from(code, 'utf8');
    if (expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      return true;
    }
  }
  return false;
}

export function buildOtpAuthUrl(secret: string, accountName: string, issuer = 'DairyOS'): string {
  const label = `${issuer}:${accountName}`;
  return `otpauth://totp/${encodeURIComponent(label)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

// ---------------------------------------------------------------------------
// TOTP secrets at rest: AES-256-GCM encryption.
// The key is derived from JWT_SECRET with scrypt and a fixed salt string.
// Demo-grade by design: the salt is stored in code and the key lives in
// the same environment as the database, so this protects against a bare
// database dump / log leak, NOT against a full host compromise. A
// production deployment should use a dedicated KMS/HSM-backed key.
// Stored format: "enc1:" + base64(iv[12] || authTag[16] || ciphertext).
// decryptTotpSecret() is backwards-compatible: values that are not in the
// encrypted format, or that fail to decrypt, are returned unchanged so
// legacy plaintext secrets keep working.
// ---------------------------------------------------------------------------
const MFA_ENCRYPTION_PREFIX = 'enc1:';
const MFA_ENCRYPTION_SALT = 'dairyos-mfa-secret-salt-v1';

function deriveMfaKey(): Buffer | null {
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  return crypto.scryptSync(secret, MFA_ENCRYPTION_SALT, 32);
}

/** Encrypt a plaintext TOTP secret for storage in User.mfaSecret. */
export function encryptTotpSecret(secret: string): string {
  const key = deriveMfaKey();
  if (!key) return secret; // No JWT_SECRET configured: store as-is (server refuses to start without one in practice).
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return MFA_ENCRYPTION_PREFIX + Buffer.concat([iv, authTag, ciphertext]).toString('base64');
}

/**
 * Decrypt a stored TOTP secret. Legacy plaintext secrets (no "enc1:"
 * prefix) and values that fail to decrypt are returned unchanged, so
 * existing users keep working after this change.
 */
export function decryptTotpSecret(stored: string): string {
  if (!stored || !stored.startsWith(MFA_ENCRYPTION_PREFIX)) return stored;
  try {
    const key = deriveMfaKey();
    if (!key) return stored;
    const payload = Buffer.from(stored.slice(MFA_ENCRYPTION_PREFIX.length), 'base64');
    if (payload.length < 12 + 16) return stored;
    const iv = payload.subarray(0, 12);
    const authTag = payload.subarray(12, 28);
    const ciphertext = payload.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return stored;
  }
}
