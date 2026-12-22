// RazorpayX Payouts provider.
//
// Docs: https://razorpay.com/docs/payments/payouts/
// Payout creation: POST https://api.razorpay.com/v1/payouts
//   Basic auth: key_id:key_secret
//   Body: { account_number, fund_account_id, amount (paise), currency: 'INR',
//           mode: 'IMPS' | 'NEFT' | 'RTGS' | 'UPI', purpose: 'payout',
//           queue_if_low: false, reference_id, narration }
// Webhook verification: header `x-razorpay-signature`, HMAC-SHA256 (hex) of
//   the raw request body with the webhook secret.
//
// STATUS — NEEDS CREDENTIALS, NOT ACTIVATED. Requires env:
//   RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET, RAZORPAYX_ACCOUNT_NUMBER,
//   RAZORPAYX_WEBHOOK_SECRET (webhooks only).
// See docs/PAYMENTS.md for where to obtain each value.
//
// ASYNC SETTLEMENT: creating a payout normally returns status 'queued' —
// the money has NOT settled yet. settle() returns that provider status
// (mapped to 'settled' only when the payout reports 'processed'), with the
// payout id as providerRef and the UTR when present. Completion arrives via
// the verified webhook (payout.processed), which is what marks a payment
// Completed. The /:id/settle route records a queued payout as Processing
// (202) instead of erroring — see docs/PAYMENTS.md §7 — so do NOT retry
// settle blindly after a 202; check the RazorpayX dashboard / webhook log
// first, because the payout already exists.
//
// BENEFICIARY: RazorpayX pays a pre-registered fund account
// (fund_account_id). settle() requires opts.beneficiaryId and fails closed
// without it. The ERP resolves the farmer's verified bank account in the
// registry (BankAccount model, docs/PAYMENTS.md §5) and passes its id;
// the provider-side fund_account_id for that account is created in
// RazorpayX and is not yet stored in the ERP.

import crypto from 'crypto';
import type { PaymentProvider, SettleOptions, SettleResult } from './provider';

const RAZORPAYX_API_BASE = 'https://api.razorpay.com/v1';

function missingCredentialError(missing: string[]): Error {
  return new Error(
    `RazorpayX credentials missing (${missing.join(', ')}). Set them in the environment — see docs/PAYMENTS.md. No settlement was attempted and no fallback provider was used.`,
  );
}

export class RazorpayXProvider implements PaymentProvider {
  readonly name = 'razorpayx';

  async settle(ref: string, amount: number, opts?: SettleOptions): Promise<SettleResult> {
    if (!ref || !Number.isFinite(amount) || amount <= 0) {
      throw new Error('RazorpayXProvider requires a payment reference and a positive amount.');
    }

    const keyId = (process.env.RAZORPAYX_KEY_ID || '').trim();
    const keySecret = (process.env.RAZORPAYX_KEY_SECRET || '').trim();
    const accountNumber = (process.env.RAZORPAYX_ACCOUNT_NUMBER || '').trim();
    const missing: string[] = [];
    if (!keyId) missing.push('RAZORPAYX_KEY_ID');
    if (!keySecret) missing.push('RAZORPAYX_KEY_SECRET');
    if (!accountNumber) missing.push('RAZORPAYX_ACCOUNT_NUMBER');
    if (missing.length > 0) throw missingCredentialError(missing);

    const fundAccountId = (opts?.beneficiaryId || '').trim();
    if (!fundAccountId) {
      throw new Error(
        'RazorpayX payout requires a fund_account_id for the beneficiary (opts.beneficiaryId). ' +
          'The ERP passes the id of the farmer\'s verified bank account (BankAccount registry, docs/PAYMENTS.md §5); ' +
          'the provider-side fund_account_id for that account must be created in RazorpayX. No money moved.',
      );
    }

    const mode = (opts?.mode || 'IMPS').trim().toUpperCase();
    if (!['IMPS', 'NEFT', 'RTGS', 'UPI'].includes(mode)) {
      throw new Error(`Unsupported RazorpayX payout mode "${mode}": expected IMPS, NEFT, RTGS or UPI.`);
    }

    const amountPaise = Math.round(amount * 100);
    if (amountPaise <= 0) {
      throw new Error('RazorpayX payout amount is too small to express in paise.');
    }

    const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    let response: Response;
    try {
      response = await fetch(`${RAZORPAYX_API_BASE}/payouts`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          account_number: accountNumber,
          fund_account_id: fundAccountId,
          amount: amountPaise,
          currency: 'INR',
          mode,
          purpose: 'payout',
          queue_if_low: false,
          reference_id: ref,
          narration: `DairyOS settlement ${ref}`,
        }),
      });
    } catch (err: any) {
      throw new Error(`RazorpayX payout request failed before reaching the provider: ${err?.message || err}. No settlement was recorded.`);
    }

    let data: any = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (!response.ok) {
      const detail = data?.error?.description || data?.error?.code || data?.message || `HTTP ${response.status}`;
      throw new Error(`RazorpayX payout failed (${response.status}): ${detail}. No settlement was recorded.`);
    }

    const providerRef = typeof data?.id === 'string' && data.id ? data.id : '';
    if (!providerRef) {
      throw new Error('RazorpayX payout response had no payout id; settlement not recorded.');
    }
    const providerStatus = typeof data?.status === 'string' ? data.status.toLowerCase() : '';
    return {
      providerRef,
      utr: typeof data?.utr === 'string' ? data.utr : '',
      // 'processed' is the only creation-time status that means settled;
      // 'queued'/'processing' mean the payout exists but has not settled —
      // the webhook completes it. Never report 'settled' for a queued payout.
      status: providerStatus === 'processed' ? 'settled' : providerStatus || 'queued',
    };
  }

  /**
   * RazorpayX webhook verification: HMAC-SHA256 (hex) of the raw body,
   * header `x-razorpay-signature`, key = RAZORPAYX_WEBHOOK_SECRET.
   * Fail-closed: any missing/malformed input returns false, never throws.
   */
  verifyWebhook(rawBody: Buffer, signature: string | undefined, secret: string | undefined): boolean {
    if (!secret || !signature || !/^[a-f0-9]{64}$/i.test(signature)) return false;
    try {
      const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
      const provided = Buffer.from(signature, 'hex');
      return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
    } catch {
      return false;
    }
  }
}
