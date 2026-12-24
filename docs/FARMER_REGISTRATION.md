# Farmer self-registration + consent

Farmers can register themselves from a public form; an administrator
reviews each request before anyone is enrolled. Nothing in this flow
creates a login account automatically.

## Endpoints

Router: `server/src/routes/farmerRegistration.ts` (exports
`farmerRegistrationRouter`).

> **Mounted in `server/src/index.ts`** (before the global `/api/v1`
> auth gate — see below). The global `/api/v1` middleware
> authenticates everything under `/api/v1`, and the `/farmer`
> API_ACCESS policy allows only the Farmer role — so this router
> **is mounted BEFORE that gate**:
>
> ```ts
> import { farmerRegistrationRouter } from './routes/farmerRegistration';
> app.use('/api/v1/farmer', farmerRegistrationRouter); // before app.use('/api/v1', authenticate...)
> ```
>
> The public routes skip authentication by design; the admin routes
> enforce `authenticate` + `farmers:write` themselves, so mounting
> before the gate does not open them. Requests that match no route here
> fall through to the farmer portal router (`/farmer/me`, …).

| Method & path | Auth | Description |
| --- | --- | --- |
| `GET /api/v1/farmer/register/consent` | Public | Current consent `{ version, text }`. The form fetches this; the server is the single source of truth for the wording. |
| `POST /api/v1/farmer/register` | Public, 10/hour per IP | Submit a registration. Returns 201 with the stored request. |
| `GET /api/v1/farmer/registrations?status=Pending\|Approved\|Rejected\|All` | Admin (`farmers:write`) | List requests, newest first (max 100). Defaults to `Pending`. |
| `GET /api/v1/farmer/registrations/:id` | Admin | One request. |
| `POST /api/v1/farmer/registrations/:id/approve` | Admin | Approve: creates the Farmer, marks the request Approved. Body `{ userEmail? }` (see below). |
| `POST /api/v1/farmer/registrations/:id/reject` | Admin | Reject. Body `{ reason }` (required, max 500 chars). |

Admin roles: any role with `farmers:write` — CEO, COO, Admin,
Operations Manager, Procurement Manager.

## What is collected, and why

`FarmerRegistration` model (`prisma/schema.prisma`, migration
`0002_farmer_registration`):

| Field | Why it is collected |
| --- | --- |
| `name` | Identify the farmer. Required, max 100 chars. |
| `phone` (`@unique`) | Contact the farmer about the review, milk collection and payments. Validated as an Indian mobile (10 digits starting 6–9; `+91`/`91`/`0` prefixes accepted and stripped). Stored normalised to 10 digits. |
| `village` | Collection-centre / village planning. Required, max 100 chars. |
| `cattleCount` | Herd size for supply planning. Whole number 0–500, defaults 0. |
| `consentText`, `consentVersion`, `consentedAt` | Proof of what the farmer agreed to, and when. See consent below. |
| `status` | `Pending` \| `Approved` \| `Rejected`. |
| `reviewedBy`, `reviewedAt`, `rejectionReason` | Audit trail of the admin decision. |
| `farmerCode`, `linkedUserId` | Set on approval: the created Farmer's code and the linked User, if any. |

No bank details, Aadhaar, or other identity documents are collected at
registration. No password is ever collected or created here.

## Consent

The consent statement is defined once, in the router file
(`CONSENT_VERSION = 'v1'`, `CONSENT_TEXT`). The public form fetches it
from `GET /register/consent`, displays it in full, and submits it back
verbatim with `consent: true` and the fetched version. The server
refuses the submission unless:

- `consent === true` (the checkbox was actually ticked), **and**
- `consentVersion` equals the current version, **and**
- `consentText` equals the current text exactly.

So the stored record is proof of the exact wording the farmer agreed
to. Bump `CONSENT_VERSION` whenever the text changes; submissions
carrying an old version are refused with "The consent statement has
changed. Please reload the form…".

Current text (v1):

> I consent to the dairy cooperative collecting and storing my name, phone number, village and cattle count to process my farmer registration, verify my details, and contact me about milk collection and payments. I understand an administrator will review my registration before I am enrolled, and that no login account is created automatically — an administrator will set up my portal access after approval. I can ask for my registration details to be corrected or deleted by contacting the cooperative.

## Approval flow

1. Farmer opens the public form at `<app>/#/farmer-register` (route in
   `src/App.tsx`; page `src/pages/FarmerRegistrationPage.tsx`) and
   submits name, phone, village, cattle count + consent.
2. The request appears in **Farmer Management → Self-Registration
   Requests** (section in `src/pages/FarmerManagementPage.tsx`), pending
   by default, with the public link available to copy.
3. An admin approves or rejects:
   - **Approve** creates a `Farmer` with the next `FARM-NNN` code
     (same allocation as the existing farmer create), status `Active`,
     and marks the request `Approved`. If the admin supplies
     `userEmail`, that **existing** user is linked to the new
     `farmerCode` (404 if the user does not exist, 409 if the user is
     already linked to another farmer). **No login credentials are
     created**: the admin provisions the user's initial password
     through the existing user-provisioning flow. If no email is given,
     only the Farmer is created and the admin provisions portal access
     later. Approval is one transaction (Farmer + request + user link +
     audit entry) and fails with 409 if a Farmer with that phone already
     exists or the request was already decided.
   - **Reject** requires a reason, marks the request `Rejected`, and
     records who rejected it and when.
4. After approval the UI broadcasts a `dairyos:data-changed` event
   (`modules: ['farmers']`) so the context refetches the farmer list
   everywhere; the new farmer appears without a page reload.

## Approval notifications

Approving a registration notifies the farmer **best-effort, after the
approval transaction has committed** — a notification failure never
rolls the approval back. The approve response carries a `notification`
object:

```json
{ "notification": { "email": "sent", "sms": "skipped-not-configured" } }
```

### Email

`server/src/email/mailer.ts` — `buildFarmerApprovalEmail` /
`sendFarmerApprovalEmail` (plain text + HTML, same patterns as the
password-reset email). The message tells the farmer their `farmerCode`,
that the registration was approved, and that portal access is set up
separately by the admin. It contains no password, token or credential.

Registrations carry **no email address** — the ONLY email available is
the linked user's email, when approve is called with `userEmail` and a
user was linked. So the email goes to that address, and only when a
user was linked **and** SMTP is configured (`SMTP_HOST` + `SMTP_FROM`,
see docs/EMAIL.md).

### SMS

`server/src/sms/sms.ts` — provider interface `SmsProvider`
(`sendSms(to, message)` returning the provider's reference), resolved
by `getSmsProvider()`. The only provider is **MSG91**:
`POST https://control.msg91.com/api/v5/sms` with the `authkey` header
and a JSON body `{ sender, route, country: "91", sms: [{ message, to }] }`
(route `"4"` = transactional by default). Env: `SMS_PROVIDER=msg91`,
`MSG91_AUTH_KEY`, `MSG91_SENDER_ID`, `MSG91_ROUTE` (default `"4"`).

- `getSmsProvider()` returns `null` when SMS is not configured
  (`SMS_PROVIDER` unset, or the MSG91 keys missing) and **throws** a
  clear error for an unknown `SMS_PROVIDER` value.
- A provider failure **throws** — it never silently claims the SMS was
  sent. A successful send returns only the provider's own reference
  (`providerRef`); acceptance by MSG91 is **not** proof of delivery to
  the handset.
- **Confirm the exact template/flow in the MSG91 dashboard at
  activation**: the approved sender ID, the route the account is
  enabled for, and the DLT template. Indian DLT rules may reject a
  plain-text send until its template is registered and approved — that
  rejection surfaces as a thrown error, never as a silent success.

### The four cases

| Case | `notification.email` | `notification.sms` | What happens |
| --- | --- | --- | --- |
| Email + SMS configured, user linked | `sent` (or `failed` — logged server-side only) | `sent` (or `failed` — logged server-side only) | Farmer gets both; approval succeeds either way. |
| Email only (SMS not configured) | `sent` / `failed` | `skipped-not-configured` | Email sent; no SMS attempted. |
| SMS only (no linked user, or SMTP not configured) | `skipped-no-email` (no user linked) or `skipped-smtp-not-configured` (SMTP off) | `sent` / `failed` | SMS sent to the registration phone; no email attempted. |
| Neither channel available | `skipped-no-email` or `skipped-smtp-not-configured` | `skipped-not-configured` | **Approval still succeeds.** The server log states plainly that the admin contacts the farmer by phone on the number given — that is the current behaviour until a channel is configured. |

Notification failures are logged server-side only (never in the API
response beyond the `notification` status, and never with credentials).
Rejection sends no notification.

## Limits and known behaviours

- `phone` is `@unique` per registration: a second registration with the
  same phone returns 409 ("A registration with this phone number already
  exists…"). That includes a phone whose earlier request was rejected —
  a rejected applicant must ask an admin to re-open the request before
  re-registering with the same phone. (Deliberate: it prevents duplicate
  review-queue entries for one phone.)
- The public endpoint is rate-limited (10 submissions/hour per IP) to
  keep the open form from being used to spam the review queue.
- Approval does not send any notification to the farmer (no SMS/email
  provider is wired for this yet) — the admin contacts the farmer on the
  phone number given. Approval notifications (email + MSG91 SMS) are
  best-effort and reported in the approve response — see "Approval
  notifications" above.
- The farmer portal (`/api/v1/farmer/*`) still requires a User with
  `farmerCode` set; a farmer whose registration was approved without a
  linked user has no portal access until one is provisioned.
