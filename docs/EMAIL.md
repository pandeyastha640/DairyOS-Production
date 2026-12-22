# Email — password-reset delivery (SMTP)

Password-reset emails are sent with a minimal SMTP client built on Node
built-ins only (`node:net` / `node:tls`) — no new npm dependency.
Implementation: `server/src/email/smtp.ts` (transport) and
`server/src/email/mailer.ts` (configuration + templates). Wired into
`POST /api/v1/auth/request-password-reset` in `server/src/routes/auth.ts`.

The same transport and configuration also carry the farmer
registration-approval email — see "Registration-approval email" below.

## Registration-approval email

Wired into `POST /api/v1/farmer/registrations/:id/approve` in
`server/src/routes/farmerRegistration.ts`. Template:
`buildFarmerApprovalEmail` / `sendFarmerApprovalEmail` in
`server/src/email/mailer.ts` (plain text + HTML, same patterns as the
reset email).

Template content:

- Subject: `Your DairyOS farmer registration was approved`
- Body: greets the farmer, states the registration was approved, gives
  the farmer code (`Your farmer code is: FARM-NNN`), asks them to keep
  the code safe for collection/payment queries, and says portal access
  is set up separately by the cooperative administrator.
- The body contains **no password, token or credential** — only the
  farmer code.

Behaviour:

- Registrations carry no email address, so the email goes to the
  **linked user's email only**, when approve was called with
  `userEmail` and a user was linked.
- When SMTP is not configured, nothing is sent and the approve
  response reports `notification.email: 'skipped-smtp-not-configured'`.
- When no user was linked, the response reports
  `notification.email: 'skipped-no-email'`.
- When SMTP is configured but the send fails, the approval still
  succeeds; the failure is logged server-side only and the response
  reports `notification.email: 'failed'`.
- A notification failure never rolls the approval back — the email is
  attempted only after the approval transaction commits.

The four notification cases (email × SMS) are documented in
docs/FARMER_REGISTRATION.md ("Approval notifications").

## How the reset flow works

1. `POST /api/v1/auth/request-password-reset` always returns 200 (no
   account enumeration), stores only the SHA-256 hash of the token, 1h
   expiry, rate-limited to 5 requests/hour per email+IP.
2. When SMTP is configured, the reset link is emailed to the account
   address. When SMTP is **not** configured, the existing behaviour
   remains: the raw token is console-logged in non-production only.
3. If SMTP is configured but the send fails, the endpoint still returns
   200; the failure is logged server-side only (`Password-reset email
   failed: ...`). The token stays valid for 1h and can be re-requested.
4. The token is **never** in the API response, in any environment.

The reset link points at `${APP_URL}/reset-password?token=<rawToken>`.
The frontend reset page at `/reset-password` does not exist yet — it is
still to be built (it must call `POST /api/v1/auth/reset-password` with
`{ token, newPassword }`, min. 8 characters). Until it exists, emailed
links will land on a missing page; SMTP can still be configured and
tested now, and the link will work once the page is built.

## Configuration (env only — never in code)

| Key | Purpose | Default |
| --- | --- | --- |
| `SMTP_HOST` | SMTP server hostname (e.g. `smtp.gmail.com`). Mail is disabled unless this and `SMTP_FROM` are set. | — (mail off) |
| `SMTP_PORT` | SMTP port. | `587` (or `465` when `SMTP_SECURE=true`) |
| `SMTP_SECURE` | `true` = implicit TLS from connect (SMTPS, port 465). `false` = plain connect + STARTTLS when the server offers it (port 587). | `false` |
| `SMTP_USER` | SMTP login username (optional — no AUTH is attempted when unset). | — |
| `SMTP_PASS` | SMTP login password. Required when `SMTP_USER` is set. **Secret — env only.** | — |
| `SMTP_FROM` | Envelope + header sender, e.g. `DairyOS <no-reply@example.com>`. Mail is disabled unless this and `SMTP_HOST` are set. | — |
| `APP_URL` | Public base URL of the web app, used to build the reset link (no trailing slash needed). | `http://localhost:3000` |

These keys are **not** yet in `.env.example` — the coordinator adds them
at the end of the R2 merge. Until real credentials are supplied, email
stays off and the dev-only console log is the only delivery path.

## What the SMTP client supports

- Implicit TLS (SMTPS) and STARTTLS upgrade.
- `AUTH PLAIN`, with fallback to `AUTH LOGIN` on a 504/535 reply.
- Multi-line server replies, per-command timeouts (15s default) and a
  connect timeout, so a hung mail server cannot hang an API request.
- Dot-stuffed `multipart/alternative` body (plain text + simple HTML).
  The body contains only the reset link — no token, password or other
  credential appears anywhere else in the message.

## What the user must supply (production)

1. An SMTP account the ERP may send from (any provider: Gmail app
   password, SES, SendGrid, the cooperative's own mail server, …).
2. Values for `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`,
   `SMTP_PASS`, `SMTP_FROM`, and `APP_URL` (the public app URL).
3. The `/reset-password` frontend page (see above) before emailed links
   are useful to recipients.

## Troubleshooting

- `Password-reset email failed: ...` in the server log names the cause
  (connection refused, TLS failure, auth rejected, recipient rejected).
  The endpoint still returns 200 by design.
- Gmail: use an app password, not the account password, and
  `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_SECURE=false`.
- If no mail is configured at all, `isMailConfigured()` is false and the
  dev-only console log is used — check the server log for
  `[DEV ONLY] Password-reset token for ...` in non-production.
