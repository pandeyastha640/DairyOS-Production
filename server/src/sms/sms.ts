/**
 * SMS notifications for DairyOS — farmer registration approval.
 *
 * Configuration is env-only (see docs/FARMER_REGISTRATION.md); no
 * credential is ever stored in code or logged. The only provider
 * implemented is MSG91 (see Msg91Provider below); other providers can
 * be added by implementing SmsProvider and registering them in
 * getSmsProvider().
 *
 * Contract:
 *  - getSmsProvider() returns null when SMS is not configured
 *    (SMS_PROVIDER unset, or the selected provider's keys missing).
 *    It THROWS a clear error for an unknown SMS_PROVIDER value — a
 *    typo in configuration must fail loudly, not silently disable SMS.
 *  - A provider's sendSms() THROWS on any failure (network, auth,
 *    provider rejection). It must NEVER silently claim the SMS was
 *    sent. On success it returns the provider's own reference
 *    (providerRef) — acceptance by the provider, NOT proof of
 *    delivery to the handset.
 *  - Callers wrap sendSms in try/catch and treat a throw as a failed
 *    notification; the underlying operation (e.g. the approval) must
 *    never be rolled back by a notification failure.
 */

export interface SmsSendResult {
  /** The provider's own reference for the accepted message (not proof of delivery). */
  providerRef: string;
}

export interface SmsProvider {
  readonly name: string;
  sendSms(to: string, message: string): Promise<SmsSendResult>;
}

const SMS_TIMEOUT_MS = 15_000;

/**
 * Normalise a recipient number to MSG91's expected format: country code
 * + 10 digits, no '+' and no leading zero (e.g. '919876543210').
 * Accepts the stored 10-digit form, or a number already carrying 91/+91.
 */
export function toInternationalMobile(raw: string): string {
  const digits = raw.replace(/[\s\-()]/g, '');
  if (/^\+91[6-9]\d{9}$/.test(digits)) return digits.slice(1);
  if (/^91[6-9]\d{9}$/.test(digits)) return digits;
  if (/^[6-9]\d{9}$/.test(digits)) return `91${digits}`;
  throw new Error(`Invalid Indian mobile number for SMS: "${raw}". Expected 10 digits starting 6–9.`);
}

// ---------------------------------------------------------------------------
// MSG91 — https://control.msg91.com/api/v5/sms
//
// Request shape (MSG91 v5 send-SMS API, JSON body + authkey header):
//   POST https://control.msg91.com/api/v5/sms
//   Headers: authkey: <MSG91_AUTH_KEY>, Content-Type: application/json
//   Body: {
//     "sender": "<MSG91_SENDER_ID>",        // DLT-registered 6-char sender ID
//     "route": "<MSG91_ROUTE>",             // "4" = transactional, "1" = promotional
//     "country": "91",
//     "sms": [{ "message": "<text>", "to": ["91XXXXXXXXXX"] }]
//   }
//
// Env: MSG91_AUTH_KEY (secret — env only), MSG91_SENDER_ID,
// MSG91_ROUTE (default "4" — transactional). MSG91_API_URL overrides
// the endpoint ONLY for tests (local mock server); unset in production.
//
// IMPORTANT — confirm in the MSG91 dashboard at activation: the exact
// template/flow (DLT template ID / flow) required for this account, the
// approved sender ID, and which route the account is enabled for.
// Indian DLT rules mean a plain-text send may be rejected until the
// message template is registered and approved — that rejection surfaces
// here as a thrown error with the provider's message, never as a
// silent success. This code returns the provider's response reference
// only; it never claims the SMS was delivered to the handset.
// ---------------------------------------------------------------------------

export const MSG91_API_URL = 'https://control.msg91.com/api/v5/sms';

/**
 * Resolve the MSG91 endpoint. MSG91_API_URL overrides it ONLY for
 * tests (point it at a local mock server); when unset the production
 * endpoint above is used. The override is read at call time so a test
 * harness can point it at a mock after importing this module.
 */
export function getMsg91ApiUrl(): string {
  return (process.env.MSG91_API_URL || '').trim() || MSG91_API_URL;
}

export interface Msg91Config {
  authKey: string;
  senderId: string;
  route: string;
}

export function getMsg91Config(): Msg91Config | null {
  const authKey = (process.env.MSG91_AUTH_KEY || '').trim();
  const senderId = (process.env.MSG91_SENDER_ID || '').trim();
  if (!authKey || !senderId) return null;
  const route = (process.env.MSG91_ROUTE || '4').trim() || '4';
  return { authKey, senderId, route };
}

export class Msg91Provider implements SmsProvider {
  readonly name = 'msg91';
  private readonly config: Msg91Config;

  constructor(config: Msg91Config) {
    this.config = config;
  }

  async sendSms(to: string, message: string): Promise<SmsSendResult> {
    const mobile = toInternationalMobile(to);
    if (!message.trim()) throw new Error('MSG91: refusing to send an empty SMS.');

    const body = {
      sender: this.config.senderId,
      route: this.config.route,
      country: '91',
      sms: [{ message, to: [mobile] }],
    };

    let response: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SMS_TIMEOUT_MS);
      try {
        response = await fetch(getMsg91ApiUrl(), {
          method: 'POST',
          headers: {
            authkey: this.config.authKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new Error(`MSG91: request timed out after ${SMS_TIMEOUT_MS / 1000}s.`);
      }
      throw new Error(`MSG91: could not reach the SMS provider: ${err?.message || err}`);
    }

    const rawBody = await response.text();
    let parsed: any = null;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      // Non-JSON reply — keep the raw text for the error / reference below.
    }

    if (!response.ok) {
      const detail = parsed?.message || parsed?.type || rawBody.slice(0, 200);
      throw new Error(`MSG91: provider rejected the SMS (HTTP ${response.status}): ${detail}`);
    }
    // MSG91 reports failures inside a 200 body too (type "error").
    if (parsed && typeof parsed.type === 'string' && parsed.type.toLowerCase() !== 'success') {
      throw new Error(`MSG91: provider rejected the SMS: ${parsed.message || parsed.type}`);
    }

    const providerRef =
      (parsed && (parsed.request_id || parsed.requestId || parsed.message)) ||
      rawBody.slice(0, 200) ||
      'accepted';
    return { providerRef: String(providerRef) };
  }
}

/**
 * Resolve the configured SMS provider, or null when SMS is not
 * configured. Throws for an unknown SMS_PROVIDER value.
 *
 * Not configured = SMS_PROVIDER unset/empty, OR the selected provider's
 * required keys are missing (MSG91: MSG91_AUTH_KEY / MSG91_SENDER_ID).
 */
export function getSmsProvider(): SmsProvider | null {
  const providerName = (process.env.SMS_PROVIDER || '').trim().toLowerCase();
  if (!providerName || providerName === 'none') return null;
  if (providerName === 'msg91') {
    const config = getMsg91Config();
    if (!config) return null; // Keys missing → SMS not configured.
    return new Msg91Provider(config);
  }
  throw new Error(
    `Unknown SMS_PROVIDER "${process.env.SMS_PROVIDER}". Supported values: msg91. Unset SMS_PROVIDER to disable SMS.`,
  );
}

/** True when an SMS provider is configured (and recognised). */
export function isSmsConfigured(): boolean {
  try {
    return getSmsProvider() !== null;
  } catch {
    return false;
  }
}

/** The approval SMS text. Plain ASCII, kept short; no link, no code beyond the farmer code. */
export function buildFarmerApprovalSms(farmerCode: string): string {
  return (
    `Your DairyOS farmer registration has been approved. ` +
    `Farmer code: ${farmerCode}. ` +
    `Portal access will be set up separately by the cooperative.`
  );
}

/**
 * The portal-access approval SMS text (D6). Plain ASCII, kept short; no
 * link, no code beyond the farmer code. It tells the farmer their portal
 * login is ready and to use the password-reset link to set a password —
 * no password is ever sent by SMS.
 */
export function buildPortalAccessApprovalSms(farmerCode: string): string {
  return (
    `Your DairyOS farmer portal access is approved. ` +
    `Farmer code: ${farmerCode}. ` +
    `Sign in with your email; use Forgot Password on the sign-in page to set your password.`
  );
}
