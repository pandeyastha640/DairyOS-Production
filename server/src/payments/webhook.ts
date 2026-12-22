// Payment webhook verification (fail-closed).
//
// This module is the ONLY place that decides whether a webhook callback is
// authentic. The payments route must call verifyPaymentWebhook() BEFORE
// recording anything — an unverified callback never reaches the
// upsert-by-eventId log or the settle logic.
//
// Provider selection, in order:
//  1. PAYMENT_PROVIDER=razorpayx -> requires `x-razorpay-signature`,
//     verified with RAZORPAYX_WEBHOOK_SECRET (HMAC-SHA256 hex of raw body).
//  2. PAYMENT_PROVIDER=cashfree -> requires `x-cf-signature`,
//     verified with CASHFREE_CLIENT_SECRET (HMAC-SHA256 base64 of raw body).
//  3. Anything else (stub / unset) -> legacy generic check, preserved for
//     the existing security tests and for providers that sign with the
//     shared PAYMENT_WEBHOOK_SECRET: header `x-webhook-signature` (or
//     `x-razorpay-signature`), HMAC-SHA256 hex of the raw body.
//
// Fail-closed in every branch: missing secret -> 503, missing or invalid
// signature -> 401. A request that carries only another provider's
// signature header is rejected, never verified against the wrong secret.
// The raw body must be the exact bytes received — the server captures it
// in express.json's verify callback (server/src/index.ts, req.rawBody).

import type { Request } from 'express';
import { CashfreeProvider } from './cashfree';
import { RazorpayXProvider } from './razorpayx';
import { StubProvider } from './provider';

export type WebhookVerification =
  | { ok: true; provider: 'razorpayx' | 'cashfree' | 'generic' }
  | { ok: false; status: number; message: string };

function header(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0];
  return typeof value === 'string' ? value : undefined;
}

export function verifyPaymentWebhook(req: Request): WebhookVerification {
  const configured = (process.env.PAYMENT_PROVIDER || '').trim().toLowerCase();
  const rawBody: Buffer =
    (req as any).rawBody instanceof Buffer
      ? (req as any).rawBody
      : Buffer.from(JSON.stringify((req as any).body || {}));

  if (configured === 'razorpayx') {
    const secret = process.env.RAZORPAYX_WEBHOOK_SECRET;
    if (!secret) {
      return { ok: false, status: 503, message: 'RazorpayX webhook verification is not configured (RAZORPAYX_WEBHOOK_SECRET is missing).' };
    }
    const signature = header(req, 'x-razorpay-signature');
    if (!signature) {
      return { ok: false, status: 401, message: 'A valid x-razorpay-signature header is required.' };
    }
    if (!new RazorpayXProvider().verifyWebhook(rawBody, signature, secret)) {
      return { ok: false, status: 401, message: 'RazorpayX webhook signature verification failed.' };
    }
    return { ok: true, provider: 'razorpayx' };
  }

  if (configured === 'cashfree') {
    const secret = process.env.CASHFREE_CLIENT_SECRET;
    if (!secret) {
      return { ok: false, status: 503, message: 'Cashfree webhook verification is not configured (CASHFREE_CLIENT_SECRET is missing).' };
    }
    const signature = header(req, 'x-cf-signature');
    if (!signature) {
      return { ok: false, status: 401, message: 'A valid x-cf-signature header is required.' };
    }
    if (!new CashfreeProvider().verifyWebhook(rawBody, signature, secret)) {
      return { ok: false, status: 401, message: 'Cashfree webhook signature verification failed.' };
    }
    return { ok: true, provider: 'cashfree' };
  }

  // Legacy / generic path (PAYMENT_PROVIDER=stub or unset): shared secret.
  // Preserves the pre-existing behaviour the security tests assert:
  // missing secret -> 503, missing/invalid signature -> 401.
  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    return { ok: false, status: 503, message: 'Payment webhook verification is not configured.' };
  }
  const signature = header(req, 'x-webhook-signature') || header(req, 'x-razorpay-signature');
  if (!signature) {
    return { ok: false, status: 401, message: 'A valid HMAC-SHA256 signature is required.' };
  }
  if (!new StubProvider().verifyWebhook(rawBody, signature, secret)) {
    return { ok: false, status: 401, message: 'Payment webhook signature verification failed.' };
  }
  return { ok: true, provider: 'generic' };
}
