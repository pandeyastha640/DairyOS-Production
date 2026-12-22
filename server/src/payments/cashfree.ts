// Cashfree Payouts provider.
//
// Docs: https://docs.cashfree.com/docs/payouts/
// Transfer creation: POST {base}/v1/requestTransfer
//   Sandbox:    https://sandbox.cashfree.com/payout
//   Production: https://payout-api.cashfree.com/payout
//   Headers: x-client-id, x-client-secret, Content-Type: application/json
//   Body: { beneId, amount, transferId, transferMode: 'imps' | 'neft' |
//           'rtgs' | 'upi', remarks }
// Webhook verification: header `x-cf-signature`, HMAC-SHA256 of the raw
//   request body with the client secret, base64-encoded. (Confirm the exact
//   scheme against the Cashfree dashboard/docs at activation — see
//   docs/PAYMENTS.md — before trusting a live webhook.)
//
// STATUS — NEEDS CREDENTIALS, NOT ACTIVATED. Requires env:
//   CASHFREE_CLIENT_ID, CASHFREE_CLIENT_SECRET,
//   CASHFREE_ENV=sandbox|production (default sandbox).
// See docs/PAYMENTS.md for where to obtain each value.
//
// BENEFICIARY: Cashfree pays a pre-registered beneficiary (beneId).
// settle() requires opts.beneficiaryId and fails closed without it. The
// ERP resolves the farmer's verified bank account in the registry
// (BankAccount model, docs/PAYMENTS.md §5) and passes its id; the
// provider-side beneId for that account is created in Cashfree and is not
// yet stored in the ERP. Cashfree transferIds must be unique per transfer;
// the ERP payment reference is used as-is, so a payment reference must
// never be reused for a second transfer.
//
// ASYNC: requestTransfer returns top-level SUCCESS even when the transfer
// itself is still pending — the transfer's own status decides 'settled'
// vs 'processing' (see settle() below). A non-settled result is recorded
// as Processing by the route and completed by the verified webhook
// (TRANSFER_SUCCESS); see docs/PAYMENTS.md §7.

import crypto from 'crypto';
import type { PaymentProvider, SettleOptions, SettleResult } from './provider';

const CASHFREE_SANDBOX_BASE = 'https://sandbox.cashfree.com/payout';
const CASHFREE_PRODUCTION_BASE = 'https://payout-api.cashfree.com/payout';

function missingCredentialError(missing: string[]): Error {
  return new Error(
    `Cashfree credentials missing (${missing.join(', ')}). Set them in the environment — see docs/PAYMENTS.md. No settlement was attempted and no fallback provider was used.`,
  );
}

export class CashfreeProvider implements PaymentProvider {
  readonly name = 'cashfree';

  private baseUrl(): string {
    const env = (process.env.CASHFREE_ENV || 'sandbox').trim().toLowerCase();
    if (env === 'production' || env === 'prod' || env === 'live') return CASHFREE_PRODUCTION_BASE;
    if (env === 'sandbox' || env === 'test') return CASHFREE_SANDBOX_BASE;
    throw new Error(
      `Invalid CASHFREE_ENV "${process.env.CASHFREE_ENV}": expected sandbox or production. Refusing to guess which Cashfree environment to pay from.`,
    );
  }

  async settle(ref: string, amount: number, opts?: SettleOptions): Promise<SettleResult> {
    if (!ref || !Number.isFinite(amount) || amount <= 0) {
      throw new Error('CashfreeProvider requires a payment reference and a positive amount.');
    }

    const clientId = (process.env.CASHFREE_CLIENT_ID || '').trim();
    const clientSecret = (process.env.CASHFREE_CLIENT_SECRET || '').trim();
    const missing: string[] = [];
    if (!clientId) missing.push('CASHFREE_CLIENT_ID');
    if (!clientSecret) missing.push('CASHFREE_CLIENT_SECRET');
    if (missing.length > 0) throw missingCredentialError(missing);

    const beneId = (opts?.beneficiaryId || '').trim();
    if (!beneId) {
      throw new Error(
        'Cashfree payout requires a beneficiary id (opts.beneficiaryId / beneId). ' +
          'The ERP passes the id of the farmer\'s verified bank account (BankAccount registry, docs/PAYMENTS.md §5); ' +
          'the provider-side beneId for that account must be created in Cashfree. No money moved.',
      );
    }

    const mode = (opts?.mode || 'imps').trim().toLowerCase();
    if (!['imps', 'neft', 'rtgs', 'upi'].includes(mode)) {
      throw new Error(`Unsupported Cashfree transfer mode "${mode}": expected imps, neft, rtgs or upi.`);
    }

    const baseUrl = this.baseUrl();
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/v1/requestTransfer`, {
        method: 'POST',
        headers: {
          'x-client-id': clientId,
          'x-client-secret': clientSecret,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          beneId,
          amount: amount.toFixed(2),
          transferId: ref,
          transferMode: mode,
          remarks: `DairyOS settlement ${ref}`,
        }),
      });
    } catch (err: any) {
      throw new Error(`Cashfree transfer request failed before reaching the provider: ${err?.message || err}. No settlement was recorded.`);
    }

    let data: any = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    const status = typeof data?.status === 'string' ? data.status.toUpperCase() : '';
    if (!response.ok || status !== 'SUCCESS') {
      const detail = data?.message || data?.reason || `HTTP ${response.status}`;
      throw new Error(`Cashfree transfer failed (${response.status}): ${detail}. No settlement was recorded.`);
    }

    const transfer = data?.data && typeof data.data === 'object' ? data.data : {};
    const providerRef =
      (typeof transfer.referenceId === 'string' && transfer.referenceId) ||
      (typeof transfer.transferId === 'string' && transfer.transferId) ||
      ref;
    const transferStatus = typeof transfer.status === 'string' ? transfer.status.toUpperCase() : '';
    return {
      providerRef,
      utr: typeof transfer.utr === 'string' ? transfer.utr : '',
      // Cashfree returns SUCCESS with a UTR when the transfer is processed.
      // Any other transfer status means it is not settled yet — the webhook
      // completes it. Never report 'settled' for a non-success transfer.
      status: transferStatus === 'SUCCESS' ? 'settled' : transferStatus.toLowerCase() || 'processing',
    };
  }

  /**
   * Cashfree webhook verification: HMAC-SHA256 of the raw body with the
   * client secret, base64-encoded, header `x-cf-signature`. A hex-encoded
   * signature is also accepted (defensive; Cashfree documents base64).
   * Fail-closed: any missing/malformed input returns false, never throws.
   */
  verifyWebhook(rawBody: Buffer, signature: string | undefined, secret: string | undefined): boolean {
    if (!secret || !signature) return false;
    try {
      const digest = crypto.createHmac('sha256', secret).update(rawBody).digest();
      const expectedBase64 = digest.toString('base64');
      const providedBase64 = Buffer.from(signature, 'utf8');
      const expectedBase64Buf = Buffer.from(expectedBase64, 'utf8');
      if (providedBase64.length === expectedBase64Buf.length && crypto.timingSafeEqual(providedBase64, expectedBase64Buf)) {
        return true;
      }
      if (/^[a-f0-9]{64}$/i.test(signature)) {
        const providedHex = Buffer.from(signature, 'hex');
        return providedHex.length === digest.length && crypto.timingSafeEqual(providedHex, digest);
      }
      return false;
    } catch {
      return false;
    }
  }
}
