# Payments — RazorpayX / Cashfree Payouts

> **PAYMENT ON HOLD — owner decision, 2026-12-21.** No payment provider
> is to be activated: no Razorpay, no Cashfree, do not ask for merchant
> keys. `PAYMENT_PROVIDER` stays unset (fail-closed) until the owner
> says otherwise. The adapters, webhook verification, beneficiary
> registry and state machine below are built and documented for the day
> activation is approved — they are not live.
>
> **STATUS: NEEDS CREDENTIALS — NOT ACTIVATED.** No live payment provider
> is configured in this repo. `PAYMENT_PROVIDER` is unset, so
> `getPaymentProvider()` throws and `POST /api/v1/payments/:id/settle`
> returns 502. No real money can move until the credentials below are
> supplied, the provider-side beneficiary ids (see §5) are registered,
> and the provider is switched on in a controlled test. The stub provider
> (`PAYMENT_PROVIDER=stub`) is local/dev only and must never be used for
> a real settlement. The farmer bank-account registry and the async
> Processing state (§5, §7) are built; what is still missing for a live
> payout is the provider-side beneficiary mapping, not the ERP side.

## 1. How settlement works

| Step | What happens |
| --- | --- |
| `POST /api/v1/payments/:id/settle` | Calls `getPaymentProvider().settle(ref, amount, { beneficiaryId })` (server/src/payments/provider.ts). On a `settled` result, one transaction writes the `PaymentSettlement` row (including the `bankAccountId` paid), marks the payment Completed + Settled with provider/providerRef/UTR, creates per-farmer/per-period `PaymentAllocation` rows, and writes the audit entry. On any other non-error provider status (`queued`, `processing`, `pending`, …), the payment is recorded as **Processing** (202, no allocations — pending is unchanged) and completion arrives via the verified webhook (see §7). |
| Provider webhook → `POST /api/v1/payments/webhook` | Signature is verified **before anything is recorded** (see §4). A verified `processed` event for a matching **Pending or Processing** payment settles it in the same transaction. A verified `failed`/`rejected` event for a Processing payment marks the payment and its settlement row **Failed** (never settled, never left stuck in Processing); the payment can then be re-settled via `/:id/settle`. Replays return `200 {replayed: true}` with no double-settle (upsert by `eventId`, plus the payment-status check and the `PaymentSettlement.paymentId` unique constraint). |
| `GET /api/v1/payments/pending-summary` | Pending is computed per farmer / per period: collections payable minus allocations of Completed payments only. Simulated previews never reduce pending. |

Provider code: `server/src/payments/provider.ts` (interface + `getPaymentProvider()`),
`server/src/payments/razorpayx.ts`, `server/src/payments/cashfree.ts`,
`server/src/payments/webhook.ts` (verification only).

## 2. Selecting a provider

`PAYMENT_PROVIDER` (env):

| Value | Meaning |
| --- | --- |
| `stub` | Simulated provider, local/dev only. Returns fake providerRef/UTR. |
| `razorpayx` | RazorpayX Payouts (live API). |
| `cashfree` | Cashfree Payouts (live API). |
| unset / anything else | **Fail closed.** `getPaymentProvider()` throws; settle returns 502. There is no silent fallback to stub. |

## 3. Keys needed

### RazorpayX

| Key | Purpose | Where to get it |
| --- | --- | --- |
| `RAZORPAYX_KEY_ID` | API key id (Basic auth username) | Razorpay Dashboard → Settings → API Keys → generate Key Id / Key Secret. Use the **test** key pair first; live keys only after sandbox testing. |
| `RAZORPAYX_KEY_SECRET` | API key secret (Basic auth password) | Same place. Shown once at generation — store it in the server env, never in code or git. |
| `RAZORPAYX_ACCOUNT_NUMBER` | RazorpayX current-account number payouts are funded from | RazorpayX Dashboard → your RazorpayX account (issued when the RazorpayX account is opened; it is not the same as the API Key Id). |
| `RAZORPAYX_WEBHOOK_SECRET` | HMAC secret for webhook signature verification | RazorpayX Dashboard → Settings → Webhooks → add webhook (URL §4) → the secret shown for that webhook. |

### Cashfree

| Key | Purpose | Where to get it |
| --- | --- | --- |
| `CASHFREE_CLIENT_ID` | API client id (header `x-client-id`) | Cashfree Dashboard (PG & Payouts) → Developers → API Keys. Sandbox keys first; production keys only after sandbox testing. |
| `CASHFREE_CLIENT_SECRET` | API client secret (header `x-client-secret`, and the webhook HMAC key) | Same place. Shown once — store in server env only. |
| `CASHFREE_ENV` | `sandbox` or `production`. Default `sandbox`. Any other value refuses to run. | Set `sandbox` until sandbox transfers are verified end-to-end, then `production`. |

### Shared / legacy

| Key | Purpose |
| --- | --- |
| `PAYMENT_WEBHOOK_SECRET` | HMAC secret for the legacy generic webhook path (used only when `PAYMENT_PROVIDER` is `stub` or unset, e.g. by the security tests). Not used when a live provider is selected. |

**All keys are env-only.** Never put them in code, `.env.example`, git, or chat. Rotate immediately if one is ever exposed.

## 4. Webhook URL and verification

Configure **one** webhook URL at the provider:

```
https://<your-public-host>/api/v1/payments/webhook
```

(For a local test, expose the dev server with a tunnel and use the tunnel URL.)

| Provider | Configure in | Signature header | Verification |
| --- | --- | --- | --- |
| RazorpayX | Dashboard → Settings → Webhooks | `x-razorpay-signature` | HMAC-SHA256 (hex) of the raw request body, key `RAZORPAYX_WEBHOOK_SECRET`, timing-safe compare. Subscribe to payout events (`payout.processed`, `payout.failed`, `payout.reversed`, `payout.rejected`). |
| Cashfree | Dashboard → Developers → Webhooks | `x-cf-signature` | HMAC-SHA256 of the raw request body with `CASHFREE_CLIENT_SECRET`, base64-encoded (hex also accepted). Subscribe to transfer events (`TRANSFER_SUCCESS`, `TRANSFER_FAILED`). **Confirm this exact scheme against the Cashfree dashboard/docs at activation** — if Cashfree's current scheme differs (e.g. a timestamp component), update `CashfreeProvider.verifyWebhook` before going live. |
| Generic / stub | — | `x-webhook-signature` (or `x-razorpay-signature`) | HMAC-SHA256 (hex) of the raw body, key `PAYMENT_WEBHOOK_SECRET`. |

Fail-closed behaviour (all providers): missing secret → **503**; missing or
invalid signature → **401**; nothing is logged or settled. The server
verifies against the exact raw bytes received (`req.rawBody`, captured in
`express.json`'s verify callback) — do not re-serialize the parsed JSON for
verification.

Payload fields the route understands (RazorpayX and Cashfree shapes):
`reference_id` / `data.referenceId` → the ERP payment reference;
payout/transfer id → `providerRef`; `utr` → UTR; event type/status
containing `processed` / `success` / `completed` / `paid` → settle.
Event identity for replay protection: `id`, `eventId`,
`data.transferId`, `transferId`, `data.referenceId` (in that order).

## 5. Beneficiary registry — BUILT (was the blocker, closed 2026-12-20)

Both live providers pay a **pre-registered beneficiary**, not a raw bank
account number:

- RazorpayX needs a `fund_account_id` (a contact + fund account created in
  RazorpayX for that farmer's bank account / UPI id).
- Cashfree needs a `beneId` (a beneficiary created in Cashfree for that
  farmer's bank account).

The ERP now has a farmer bank-account registry to supply that beneficiary:

- **Model:** `BankAccount` (`prisma/schema.prisma`, migration
  `0003_bank_accounts`) — `farmerId` (references `Farmer.farmerCode`,
  same pattern as `MilkCollectionRecord`), `accountHolderName`,
  `accountNumber`, `ifscCode`, `verificationStatus`
  (`Unverified` | `Verified` | `Rejected`, default `Unverified`),
  `isActive` (default true), `verifiedBy`, `verifiedAt`,
  `rejectionReason`, timestamps. The full account number is stored
  server-side and is **never returned or logged** — the API only ever
  exposes the masked form (`****1234`).
- **API:** `server/src/routes/bankAccounts.ts`, mounted at
  `/api/v1/farmers/:farmerCode/bank-accounts` — `POST /` (add;
  holder name non-empty ≤ 100 chars, account number 9–18 digits,
  IFSC `^[A-Z]{4}0[A-Z0-9]{6}$` after upper-casing), `GET /` (list,
  masked), `POST /:id/verify` (marks Verified + active and deactivates
  every other active account for that farmer in the same transaction —
  at most one active verified account per farmer), `POST /:id/deactivate`
  (keeps the record for audit; no delete). All routes 404 when the
  farmer does not exist; writes require `farmers:write`. UI: the bank
  account section in the farmer profile on `FarmerManagementPage`
  (list masked, add form, verify/deactivate for Finance Manager / CEO).
- **Settle route:** `POST /api/v1/payments/:id/settle` resolves the
  farmer from the payment (`farmerId`, else its collection's farmer,
  else the `(FARM-NNN)` suffix in `recipientName`). When a farmer is
  resolvable, a verified active account is **required, fail-closed**:
  an explicit `bankAccountId` in the request body must belong to that
  farmer AND be verified AND active, otherwise the route returns 400
  naming the problem (no verified account / account belongs to another
  farmer / account not verified / account deactivated); with no
  `bankAccountId` given, the farmer's single active verified account is
  used. Payments with no resolvable farmer have no beneficiary
  requirement (a `bankAccountId` passed for one is forwarded as-is).
  The account id is passed to the provider as `opts.beneficiaryId`
  and recorded on the `PaymentSettlement` row (`bankAccountId`) for
  audit. This check applies regardless of provider, so the stub flow
  exercises the same fail-closed path.
- The legacy `Farmer.bankAccount` / `Farmer.ifscCode` string fields are
  untouched — the registry is additive.

**Still open (provider-side mapping):** the ERP passes the registry
account's id as `opts.beneficiaryId`, but the live providers need their
own beneficiary id (`fund_account_id` / `beneId`), which is created in
the provider dashboard/API from a verified registry row and is **not
yet stored in the ERP**. Until that mapping is stored (a
farmer → provider-beneficiary table, or the provider id recorded on the
`BankAccount` row), a live settle fails closed at the provider with a
clear error naming the missing beneficiary id. Do **not** work around
this by hard-coding a beneficiary id, a default fund account, or a
shared beneId — paying the wrong person must be impossible by
construction.

## 6. Test vs live mode

- **RazorpayX:** test API keys + test mode hit the same API host; test
  payouts are simulated and no money moves. Webhooks for test events come
  from the test-mode webhook configuration. Switch to live keys only after
  a test payout + webhook round-trip is verified.
- **Cashfree:** `CASHFREE_ENV=sandbox` uses `https://sandbox.cashfree.com/payout`;
  `production` uses `https://payout-api.cashfree.com/payout`. Sandbox
  transfers are simulated. Verify a sandbox transfer and its webhook
  before setting `production`.
- **Stub:** `PAYMENT_PROVIDER=stub` is for local/dev settlement-flow
  testing only (pending-summary, allocations, ledger). It moves no money
  and must never be selected in any shared/test/production environment
  that handles real payments. `STUB_ASYNC=1` makes the stub return
  `queued` instead of `settled` so the Processing → webhook path can be
  smoke-tested (see §7); dev only, never in production.

## 7. Payout state machine and known gaps

### Payout state machine (closed 2026-12-20 — was gap 1)

```
Pending ── settle ──► Processing ── webhook processed ──► Completed
   │                     │  (settlement row 'Processing',
   │                     │   NO allocations, pending unchanged)
   │                     └─ webhook failed/rejected ──► Failed
   │                                                        │
   └─ (Failed may be re-settled via /:id/settle) ◄─────────┘
```

- `Pending` → `Processing`: the provider accepted the payout but has
  not settled it (status `queued`, `processing`, `pending`, …). The
  settle route creates the `PaymentSettlement` row with status
  `Processing` (providerRef from the provider, UTR may be empty),
  sets the payment status to `Processing` and `settlementStatus` to
  `Processing`, creates **no** allocations (money has not settled, so
  `pending-summary` is unchanged), and returns **202** with a message
  that the payout was accepted and completion arrives via webhook.
  **Do not re-settle a Processing payment** — the route returns 409
  (`settlement already in progress`) and the payout already exists at
  the provider, so a retry would create a duplicate payout.
- `Processing` → `Completed`: a verified webhook `processed`/`success`
  event for the payment completes it exactly like a synchronous
  settle (settlement upsert to `Settled`, payment Completed,
  allocations in the same transaction, replay guard unchanged).
- `Processing` → `Failed`: a verified webhook `failed`/`rejected`/
  `reversed` event marks the payment `Failed`, `settlementStatus`
  `Failed`, and the settlement row `Failed`. A failed payout is never
  settled by a webhook and never left stuck in Processing.
- `Failed` → re-settle: a Failed payment may be settled again via
  `/:id/settle` (it passes the existing guards, which block only
  Completed, Simulated and Processing). Its Failed settlement row is
  replaced, not duplicated (`PaymentSettlement.paymentId` is unique).
- `Completed` and `Simulated` can never be re-settled (409). A
  `processed` webhook for a Completed payment is logged only (no
  double-settle); a `processed` webhook never completes a Failed
  payment — that needs a deliberate re-settle.

### Cashfree async behaviour

Cashfree's `requestTransfer` throws unless the **top-level** response
status is `SUCCESS` — that is the API-call status, not the transfer
status. A top-level `SUCCESS` whose transfer itself is not processed
(`data.status` anything other than `SUCCESS`, e.g. `PENDING`) returns
that transfer status (`pending`, …) from the adapter, and the route
treats it exactly like a queued RazorpayX payout: Processing + 202,
webhook completion on `TRANSFER_SUCCESS`, failure on
`TRANSFER_FAILED`. Cashfree usually returns `SUCCESS` with a UTR
synchronously, so the synchronous Completed path is the common case;
the Processing path exists for the transfers that do not settle
immediately. The adapter never reports `settled` for a non-`SUCCESS`
transfer status.

### Stub async smoke-test aid

`STUB_ASYNC=1` (dev only, default off, **never in production**) makes
the stub provider's `settle()` return status `queued` (with a fake
providerRef, empty UTR) instead of `settled`, so the Processing →
webhook-completion/failure path can be exercised end to end without a
live provider. With it off, the stub settles synchronously as before.

### Remaining gaps

1. ~~Async settlement (RazorpayX).~~ **Closed 2026-12-20** — see the
   state machine above. (Previously: creating a RazorpayX payout
   normally returns `queued`, and the route required `settled` and
   returned 502 — a 502 after a queued payout did not mean "no payout
   exists", and retrying could duplicate the payout.)
2. ~~**Client-supplied provider fields.** `POST /:id/settle` accepts
   `provider` / `providerRef` / `utr` in the request body and prefers them
   over the provider's own result. With a live provider those fields must
   be ignored (or the endpoint restricted), otherwise a caller can record
   a fabricated UTR. Not changed in this pass (out of scope for the
   webhook work); fix before live use.~~ **Closed 2026-12-24** — the
   settle route now ignores client-supplied `provider` / `providerRef` /
   `utr` whenever the configured provider is live (non-stub): the
   provider's own result is authoritative (see the SECURITY comment in
   `server/src/routes/payments.ts`). The stub provider keeps the old
   behaviour (a client-supplied label is allowed) for local dev only —
   no real money moves through the stub.
3. **Transfer-id uniqueness (Cashfree).** The ERP payment reference is
   used as Cashfree `transferId` and must be unique per transfer — never
   reuse a payment reference for a second transfer.
4. **No payout-status polling.** If a webhook is missed, a queued payout
   stays unreconciled in the ERP. Add a reconciliation job (provider
   payout-status lookup vs `PaymentSettlement`) before live use.
5. **Provider-side beneficiary ids are not stored yet.** See §5 —
   the ERP passes the registry account id as `opts.beneficiaryId`,
   but RazorpayX needs a `fund_account_id` and Cashfree a `beneId`
   created in the provider; that mapping is not yet persisted.

## 8. Activation checklist (for the user / coordinator)

- [ ] RazorpayX **or** Cashfree account opened and KYC/bank verification complete.
- [ ] Keys from §3 in the server environment (never in the repo).
- [ ] Webhook URL (§4) configured at the provider with the correct events.
- [ ] `PAYMENT_PROVIDER` set to the chosen provider.
- [ ] Beneficiary registry (§5) in use and at least one farmer's account
      verified; provider-side beneficiary ids (`fund_account_id` /
      `beneId`) created in the provider for those accounts and the
      mapping stored (see §5, gap 5).
- [ ] Sandbox payout + webhook round-trip verified end-to-end (payment
      → Completed, settlement + allocations recorded, replay returns
      `replayed: true` with no double-settle; async payout → Processing
      → webhook Completed, and webhook failure → Failed).
- [ ] Gaps 2–5 in §7 addressed, or explicitly accepted in writing.
- [ ] Only then set live keys / `CASHFREE_ENV=production`.
