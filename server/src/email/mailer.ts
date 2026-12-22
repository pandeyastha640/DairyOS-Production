/**
 * Transactional mail for DairyOS — password-reset delivery.
 *
 * Configuration is env-only (see docs/EMAIL.md); no credential or token is
 * ever stored in code, logged, or placed in an email body beyond the reset
 * link itself. When SMTP is not configured, nothing is sent and the caller
 * falls back to the existing dev-only console log — the API response never
 * contains the token either way.
 */

import { sendMailViaSmtp, SmtpConfig, extractAddress } from './smtp';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function envBool(name: string): boolean {
  const raw = (process.env[name] || '').trim().toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes';
}

/**
 * Read the SMTP configuration from the environment.
 * Returns null when mail is not configured (SMTP_HOST or SMTP_FROM missing)
 * — the caller must treat that as "mail unavailable", not as an error.
 * Throws only when the configuration is present but malformed.
 */
export function getSmtpConfig(): SmtpConfig | null {
  const host = (process.env.SMTP_HOST || '').trim();
  const from = (process.env.SMTP_FROM || '').trim();
  if (!host || !from) return null;
  const secure = envBool('SMTP_SECURE');
  const port = envInt('SMTP_PORT', secure ? 465 : 587);
  const user = (process.env.SMTP_USER || '').trim() || undefined;
  const pass = process.env.SMTP_PASS || undefined;
  if (user && !pass) throw new Error('SMTP_USER is set but SMTP_PASS is missing.');
  // Validate the From address eagerly so a typo fails at startup-time
  // behaviour (first send) with a clear message, not mid-conversation.
  extractAddress(from);
  return { host, port, secure, user, pass, from };
}

/** True when SMTP_HOST + SMTP_FROM are set (and well-formed). */
export function isMailConfigured(): boolean {
  try {
    return getSmtpConfig() !== null;
  } catch {
    return false;
  }
}

/**
 * Public base URL of the web app, used to build the reset link.
 * APP_URL must be set in production (e.g. https://erp.example.com); it
 * defaults to the local Vite dev origin.
 */
export function getAppUrl(): string {
  return (process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

/** Build the password-reset link for a raw (unhashed) token. */
export function buildPasswordResetUrl(rawToken: string): string {
  return `${getAppUrl()}/reset-password?token=${encodeURIComponent(rawToken)}`;
}

const RESET_SUBJECT = 'Reset your DairyOS password';

/**
 * Build the password-reset message (plain text + simple HTML).
 * The only secret in the message is the reset link itself; no token,
 * password or credential appears anywhere else in the body.
 */
export function buildPasswordResetEmail(to: string, resetUrl: string): MailMessage {
  const text = [
    'Hello,',
    '',
    'You asked to reset your DairyOS password. Use the link below to choose a new password.',
    '',
    resetUrl,
    '',
    'The link expires in 1 hour and can be used only once. If you did not ask for a password reset, you can ignore this email — your password will not change.',
    '',
    '— DairyOS',
  ].join('\n');

  const html = [
    '<!doctype html><html><body style="font-family: sans-serif; color: #1c1917; line-height: 1.5;">',
    '<p>Hello,</p>',
    '<p>You asked to reset your DairyOS password. Use the link below to choose a new password.</p>',
    `<p><a href="${resetUrl}" style="color: #14532d; font-weight: bold;">Reset your password</a></p>`,
    '<p style="color: #57534e; font-size: 13px;">The link expires in 1 hour and can be used only once. If you did not ask for a password reset, you can ignore this email — your password will not change.</p>',
    '<p>— DairyOS</p>',
    '</body></html>',
  ].join('\n');

  return { to, subject: RESET_SUBJECT, text, html };
}

/**
 * Send a password-reset email. Returns true when the message was accepted
 * by the SMTP server, false when mail is not configured (caller falls back
 * to the dev-only console log). Throws on a configured-but-failing server
 * so the caller can log the failure server-side.
 */
export async function sendPasswordResetEmail(to: string, resetUrl: string): Promise<boolean> {
  const config = getSmtpConfig();
  if (!config) return false;
  await sendMailViaSmtp(config, buildPasswordResetEmail(to, resetUrl));
  return true;
}

/** Generic send used by future transactional mail; throws when unconfigured. */
export async function sendMail(message: MailMessage): Promise<void> {
  const config = getSmtpConfig();
  if (!config) throw new Error('SMTP is not configured. Set SMTP_HOST and SMTP_FROM to enable email delivery.');
  await sendMailViaSmtp(config, message);
}

// ---------------------------------------------------------------------------
// Farmer registration approval (see docs/FARMER_REGISTRATION.md).
//
// Registrations carry no email address — the ONLY email available is the
// linked user's email, passed in by the approve endpoint when a user was
// linked. The email tells the farmer their farmerCode, that the
// registration was approved, and that portal access is set up separately
// by the admin (approval creates no login credentials).
// ---------------------------------------------------------------------------

const APPROVAL_SUBJECT = 'Your DairyOS farmer registration was approved';

/**
 * Build the registration-approval message (plain text + simple HTML).
 * Contains no password, token or credential — only the farmer code.
 */
export function buildFarmerApprovalEmail(to: string, farmerCode: string, farmerName?: string): MailMessage {
  const greeting = farmerName ? `Hello ${farmerName},` : 'Hello,';
  const text = [
    greeting,
    '',
    'Good news — your DairyOS farmer registration has been approved.',
    '',
    `Your farmer code is: ${farmerCode}`,
    '',
    'Please keep this code safe — quote it when you contact the cooperative about milk collection or payments.',
    '',
    'Your portal access is set up separately by the cooperative administrator. ' +
      'If you have not been given login details yet, please contact the cooperative directly.',
    '',
    '— DairyOS',
  ].join('\n');

  const html = [
    '<!doctype html><html><body style="font-family: sans-serif; color: #1c1917; line-height: 1.5;">',
    `<p>${greeting}</p>`,
    '<p>Good news — your DairyOS farmer registration has been approved.</p>',
    `<p>Your farmer code is: <strong>${farmerCode}</strong></p>`,
    '<p>Please keep this code safe — quote it when you contact the cooperative about milk collection or payments.</p>',
    '<p>Your portal access is set up separately by the cooperative administrator. If you have not been given login details yet, please contact the cooperative directly.</p>',
    '<p>— DairyOS</p>',
    '</body></html>',
  ].join('\n');

  return { to, subject: APPROVAL_SUBJECT, text, html };
}

/**
 * Send a registration-approval email to the linked user's email address.
 * Returns true when the message was accepted by the SMTP server, false
 * when mail is not configured (the approve endpoint reports
 * 'skipped-smtp-not-configured'). Throws on a configured-but-failing
 * server so the caller can log the failure server-side.
 */
export async function sendFarmerApprovalEmail(to: string, farmerCode: string, farmerName?: string): Promise<boolean> {
  const config = getSmtpConfig();
  if (!config) return false;
  await sendMailViaSmtp(config, buildFarmerApprovalEmail(to, farmerCode, farmerName));
  return true;
}

// ---------------------------------------------------------------------------
// Farmer portal-access approval (D6, see docs/PORTAL_ACCESS.md).
//
// The portal email is always known — it came with the request. The email
// tells the farmer their portal login was created and that NO password was
// set: they set their own password through the password-reset link (the
// sign-in page's reset flow). It contains no password, token or
// credential — only the farmer code and the instruction.
// ---------------------------------------------------------------------------

const PORTAL_ACCESS_APPROVAL_SUBJECT = 'Your DairyOS farmer portal access was approved';

/**
 * Build the portal-access approval message (plain text + simple HTML).
 * Contains no password, token or credential — only the farmer code and
 * the instruction to use the password-reset link.
 */
export function buildPortalAccessApprovalEmail(to: string, farmerCode: string, farmerName?: string): MailMessage {
  const greeting = farmerName ? `Hello ${farmerName},` : 'Hello,';
  const text = [
    greeting,
    '',
    'Good news — your DairyOS farmer portal access has been approved.',
    '',
    `Your farmer code is: ${farmerCode}`,
    '',
    'Your portal login uses the email address this message was sent to. ' +
      'No password was set for you — to sign in for the first time, use the password-reset link on the DairyOS sign-in page ' +
      'to choose your own password.',
    '',
    'Your portal account shows only your own milk collections and payments. Please keep your farmer code safe — quote it when you contact the cooperative.',
    '',
    '— DairyOS',
  ].join('\n');

  const html = [
    '<!doctype html><html><body style="font-family: sans-serif; color: #1c1917; line-height: 1.5;">',
    `<p>${greeting}</p>`,
    '<p>Good news — your DairyOS farmer portal access has been approved.</p>',
    `<p>Your farmer code is: <strong>${farmerCode}</strong></p>`,
    '<p>Your portal login uses the email address this message was sent to. ' +
      'No password was set for you — to sign in for the first time, use the password-reset link on the DairyOS sign-in page ' +
      'to choose your own password.</p>',
    '<p>Your portal account shows only your own milk collections and payments. Please keep your farmer code safe — quote it when you contact the cooperative.</p>',
    '<p>— DairyOS</p>',
    '</body></html>',
  ].join('\n');

  return { to, subject: PORTAL_ACCESS_APPROVAL_SUBJECT, text, html };
}

/**
 * Send a portal-access approval email to the portal email address.
 * Returns true when the message was accepted by the SMTP server, false
 * when mail is not configured (the approve endpoint reports
 * 'skipped-smtp-not-configured'). Throws on a configured-but-failing
 * server so the caller can log the failure server-side.
 */
export async function sendPortalAccessApprovalEmail(to: string, farmerCode: string, farmerName?: string): Promise<boolean> {
  const config = getSmtpConfig();
  if (!config) return false;
  await sendMailViaSmtp(config, buildPortalAccessApprovalEmail(to, farmerCode, farmerName));
  return true;
}
