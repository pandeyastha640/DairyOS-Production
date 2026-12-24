# Farmer portal-access requests (D6)

An **existing** farmer requests a portal login from a public form; an
administrator reviews each request before any login is created. This is
**not** a second farmer registry: no Farmer row is created here — the
farmer must already exist. Farmer enrolment is the R2 self-registration
flow (`docs/FARMER_REGISTRATION.md`).

## Endpoints

Router: `server/src/routes/farmerPortalAccess.ts` (exports
`farmerPortalAccessRouter`).

> **Mounted in `server/src/index.ts`** (before the global `/api/v1`
> auth gate — see below). The global `/api/v1` middleware
> authenticates everything under `/api/v1`, and the `/farmer`
> API_ACCESS policy allows only the Farmer role — so this router
> **is mounted BEFORE that gate**:
>
> ```ts
> import { farmerPortalAccessRouter } from './routes/farmerPortalAccess';
> app.use('/api/v1/farmer', farmerPortalAccessRouter); // before app.use('/api/v1', authenticate...)
> ```
>
> The public routes skip authentication by design; the admin routes
> enforce `authenticate` + `farmers:write` themselves, so mounting
> before the gate does not open them. Requests that match no route here
> fall through to the farmer portal router (`/farmer/me`, …).

| Method & path | Auth | Description |
| --- | --- | --- |
| `GET /api/v1/farmer/portal-access/consent` | Public | Current consent `{ version, text }`. The form fetches this; the server is the single source of truth for the wording. |
| `POST /api/v1/farmer/portal-access/request` | Public, 10/hour per IP | Submit a portal-access request. Returns 201 with the stored request. |
| `GET /api/v1/farmer/portal-access-requests?status=Pending\|Approved\|Rejected\|All` | Admin (`farmers:write`) | List requests, newest first (max 100). Defaults to `Pending`. |
| `GET /api/v1/farmer/portal-access-requests/:id` | Admin | One request. |
| `POST /api/v1/farmer/portal-access-requests/:id/approve` | Admin | Approve: creates (or links) the Farmer-role portal User. See below. |
| `POST /api/v1/farmer/portal-access-requests/:id/reject` | Admin | Reject. Body `{ reason }` (required, max 500 chars). |

Admin roles: any role with `farmers:write` — CEO, COO, Admin,
Operations Manager, Procurement Manager.

## What is collected, and why

`PortalAccessRequest` model (`prisma/schema.prisma`, migration
`0004_portal_access_requests`):

| Field | Why it is collected |
| --- | --- |
| `farmerCode` | Identifies the existing farmer. Trimmed + upper-cased for lookup; the canonical code from the Farmer record is stored. |
| `farmerName` | Snapshot of the farmer's name at request time, for the review queue. |
| `phone` | Proves identity: must match the `contactNumber` on the farmer record. Both `phone` and `contactNumber` spellings are accepted (D3 aliasing); validated as an Indian mobile (10 digits starting 6–9; `+91`/`91`/`0` prefixes accepted and stripped) and stored normalised to 10 digits. |
| `email` | The email the portal login will use. Validated, lower-cased. |
| `consentText`, `consentVersion`, `consentedAt` | Proof of what the farmer agreed to, and when. See consent below. |
| `status` (`Pending` / `Approved` / `Rejected`), `reviewedBy`, `reviewedAt`, `rejectionReason`, `linkedUserId` | Review outcome + audit trail. |

## Identity check — no leaking which half failed

A request is accepted only when the farmerCode exists **and** the phone
matches the `contactNumber` on that farmer's record. An unknown code and
a wrong phone return the **same** generic 404 ("No farmer matches the
farmer code and phone number provided."), so the response never says
which half failed. A non-text `phone`/`contactNumber` is a 400 ("Phone
number must be text."), exactly as `POST /farmers` treats it.

## Duplicates

- A farmer who already has a linked portal user (any User with that
  `farmerCode`) gets a 409 — the message points them at the
  password-reset link instead of creating a second login.
- A second Pending request for the same farmer gets a 409. This is
  enforced by the app check **and** by a partial unique index in
  migration 0004 (`farmerCode` WHERE `status = 'Pending'`), so a race
  cannot create two.
- After a **rejection** the farmer may request again (unlike R2
  registration, whose `phone` is `@unique` across all statuses).

## Approval — what it creates, and what it does not

Approval (one transaction) does the following, and nothing else:

1. The request must be Pending; the farmer record must still exist.
2. If a User already exists with the requested email **and is not
   linked to any farmer**, that user is linked to the farmerCode and
   given the Farmer role (so the `/farmer` API_ACCESS policy,
   `farmer:self`, admits the login). If a User exists with the email and
   is already linked to a **different** farmer, approval is a 409 —
   approval never re-links an account away from its farmer.
3. Otherwise a new User is created: `{ email, name: farmer.name,
   role: 'Farmer', farmerCode }`.
4. The request is marked Approved with reviewer + timestamp +
   `linkedUserId`, and an audit entry (`PORTAL_ACCESS_APPROVED`) is
   written.

**No password is created.** The new User has an empty password hash and
cannot log in until a password is set through the existing
password-reset flow: `POST /api/v1/auth/request-password-reset` with the
portal email, then the reset link (emailed when SMTP is configured;
dev-only console log otherwise — exactly as the existing flow). No
auto-generated password is ever communicated, and the approve response
carries no `passwordHash` (the linked user is returned as id / email /
name / role / farmerCode only).

**First-login dependency (honest limit):** in production, the reset
link only reaches the farmer by email when SMTP is configured (gate G2,
still open). Until then the admin must deliver the reset link (or the
farmer's first password step) out of band and tell the farmer to use the
password-reset link on the sign-in page. Approval itself does not
depend on G2 — only the first login does.

## Notifications

Approval notifications reuse the R3 hook (best-effort, after the
transaction — a notification failure never rolls the approval back):

- Email (`sendPortalAccessApprovalEmail`): to the portal email address
  — it is always known here, so the channel is never
  `skipped-no-email`. Tells the farmer the login was created and to use
  the password-reset link to set a password. No password, token or
  credential is in the message.
- SMS (`buildPortalAccessApprovalSms`): to the farmer's phone when an
  SMS provider is configured. Short text, no link, no code beyond the
  farmer code.

Reported outcomes mirror R3: `sent` / `skipped-smtp-not-configured` /
`failed` (email), `sent` / `skipped-not-configured` / `failed` (SMS).
With no SMTP/MSG91 configured (current state), approval reports
`skipped-smtp-not-configured` + `skipped-not-configured` and logs that
the admin contacts the farmer by phone.

## Consent (v1)

> I consent to the dairy cooperative creating a farmer portal login for
> me using the email address I provide, so I can view my own milk
> collections and payments. I understand an administrator will review my
> request before any login is created, that no password is set for me — I
> will set my own password through the password-reset link sent to that
> email address — and that my portal account will show only my own
> records. I can ask for my portal access to be removed by contacting the
> cooperative.

The public page (`#/farmer-portal-access`) fetches this text and submits
it back verbatim; the server refuses a submission whose version/text
differs, exactly as the R2 registration flow does. Bump
`PORTAL_CONSENT_VERSION` whenever the text changes.

## UI

- Public form: `src/pages/FarmerPortalAccessPage.tsx`, route
  `#/farmer-portal-access` (renders before the sign-in gate, like
  `#/farmer-register`). Linked from the sign-in screen and from the
  admin queue's Copy Link button.
- Admin queue: "Portal Access Requests" section in
  `src/pages/FarmerManagementPage.tsx`, mirroring the Self-Registration
  Requests queue — Pending/Approved/Rejected tabs, approve/reject with
  the same confirm panel pattern. The approve panel states plainly that
  no password is set and the farmer uses the password-reset link.

## Farmer scope after login

The provisioned user is an ordinary Farmer-role user: the portal
(`server/src/routes/farmerPortal.ts`) scopes every query to that
account's `farmerCode` (`/me`, `/collections`, `/payments`), and the
Farmer role has only `farmer:self` — the business APIs return 403.
Verified by `scripts/test_portal_access.ts` (30/30) and the live smoke
script (`scripts/live_smoke_check.sh`, D6 section).

## Tests

- `npm run test:portal-access` — `scripts/test_portal_access.ts`,
  isolated DB. 30 checks: consent, generic 404s, `contactNumber`
  aliasing, duplicate 409, consent/email/phone validation, admin queue
  auth, approve (new user + link-existing-user + 409 for another
  farmer's email), no-password login 401, password set via reset flow,
  portal login, farmer-scoped `/me` / `/collections`, business API 403,
  re-approve 409, reject + re-request after rejection.
- `scripts/qa_portal_access_ui.mjs` — Playwright, headless Chromium.
  Public form (wrong phone, valid submit, duplicate), admin queue
  approve in the browser, sign-in screen link. 12/12; screenshots in
  `qa_evidence/portal-access-ui-2026-12-21/`.
