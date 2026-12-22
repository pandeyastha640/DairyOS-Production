import crypto from 'crypto';

// Payment provider interface (R1 Money contracts).
//
// Real providers are implemented in ./razorpayx.ts (RazorpayX Payouts) and
// ./cashfree.ts (Cashfree Payouts). Both are credential-gated and fail
// closed: a settlement is never recorded unless the provider confirms it,
// and a missing credential is never silently replaced by the stub.
//
// STATUS — NEEDS CREDENTIALS, NOT ACTIVATED: no live provider keys are
// configured in this repo. Until PAYMENT_PROVIDER is set to razorpayx or
// cashfree AND the matching credentials are present in the environment,
// getPaymentProvider() throws and /:id/settle returns 502. See
// docs/PAYMENTS.md for the exact keys and where to obtain them.
//
// BLOCKER (beneficiary mapping) — CLOSED 2026-12-20: the ERP now has a
// farmer bank-account registry (BankAccount model, server/src/routes/
// bankAccounts.ts, docs/PAYMENTS.md §5). The settle route resolves the
// farmer's verified active account and passes its id as
// opts.beneficiaryId. The live providers still require a PROVIDER-side
// beneficiary id (RazorpayX fund_account_id / Cashfree beneId) — that
// mapping from a verified registry row to the provider's beneficiary id
// is created in the provider dashboard/API and is NOT stored in the ERP
// yet. Do not work around this by hard-coding a beneficiary id.

export interface SettleResult {
  providerRef: string;
  utr: string;
  /** 'settled' on success. Live providers may return their own status
   *  ('queued' / 'processing') when the payout is accepted but not yet
   *  processed — completion then arrives via the verified webhook. */
  status: string;
}

export interface SettleOptions {
  /**
   * Provider-side beneficiary id for this payment:
   * RazorpayX fund_account_id, or Cashfree beneId.
   * REQUIRED for live payouts. There is no default: paying the wrong
   * beneficiary must be impossible by construction.
   */
  beneficiaryId?: string;
  /** Transfer mode, e.g. 'IMPS' (default), 'NEFT', 'UPI'. */
  mode?: string;
}

export interface PaymentProvider {
  readonly name: string;
  settle(ref: string, amount: number, opts?: SettleOptions): Promise<SettleResult>;
  /**
   * Verify a webhook callback against the raw request body.
   * Returns false when the secret or signature is missing or does not
   * match. Implementations must use a timing-safe comparison and must
   * never throw on malformed input — a verification failure is `false`.
   */
  verifyWebhook(rawBody: Buffer, signature: string | undefined, secret: string | undefined): boolean;
}

export { RazorpayXProvider } from './razorpayx';
export { CashfreeProvider } from './cashfree';
import { RazorpayXProvider } from './razorpayx';
import { CashfreeProvider } from './cashfree';

/**
 * Clearly-marked STUB provider. Returns a simulated providerRef/UTR for
 * local/dev settlement flows only. It is selected ONLY when
 * PAYMENT_PROVIDER=stub; anything else throws 'no payment provider configured'.
 * No real money ever moves through this class.
 *
 * STUB_ASYNC=1 (dev smoke-test aid, never in production): settle() returns
 * status 'queued' instead of 'settled', so the route's Processing state and
 * the webhook-completion path can be exercised without a live provider.
 * See docs/PAYMENTS.md §7.
 */
export class StubProvider implements PaymentProvider {
  readonly name = 'stub';

  async settle(ref: string, amount: number): Promise<SettleResult> {
    if (!ref || !Number.isFinite(amount) || amount <= 0) {
      throw new Error('StubProvider requires a payment reference and a positive amount.');
    }
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.toUpperCase();
    if (process.env.STUB_ASYNC === '1') {
      return {
        providerRef: `STUB-${suffix}`,
        utr: '',
        status: 'queued',
      };
    }
    return {
      providerRef: `STUB-${suffix}`,
      utr: `STUBUTR${suffix}`,
      status: 'settled',
    };
  }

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

export function getPaymentProvider(): PaymentProvider {
  const configured = (process.env.PAYMENT_PROVIDER || '').trim().toLowerCase();
  if (configured === 'stub') {
    return new StubProvider();
  }
  if (configured === 'razorpayx') {
    return new RazorpayXProvider();
  }
  if (configured === 'cashfree') {
    return new CashfreeProvider();
  }
  if (configured === '') {
    // Fail closed: never silently pretend a settlement happened, and never
    // fall back to the stub for a real settlement.
    throw new Error(
      'no payment provider configured: set PAYMENT_PROVIDER=stub (local/dev only), razorpayx or cashfree (see docs/PAYMENTS.md).',
    );
  }
  throw new Error(
    `unknown payment provider "${configured}": expected stub, razorpayx or cashfree (see docs/PAYMENTS.md).`,
  );
}
