# R1 Rectification — Schema & Shared Contracts (2026-12-20)

Local-only R1 work on HEAD 1a32d39. Do NOT push, deploy, or touch production DB.
Database decision (Blocker 1): **SQLite is the local/dev provider** (schema.prisma,
DATABASE_URL=file:./local.db). **PostgreSQL is the production provider**, reached
only by switching `provider` to `postgresql`, running the Postgres migration in
`prisma/migrations/0001_init/migration.sql` (see `docs/DATABASE.md`), and using
`docker-compose.postgres.yml`. Default `docker-compose.yml` no longer pretends
Postgres is the live DB. `prisma/dev.db` is tracked SAMPLE data only.

## Pricing (Blocker 4) — single versioned formula
`server/src/pricing.ts` AND `src/services/pricing.ts` MUST export the same
pure function and defaults; neither may contain its own literals:
- `PRICING_VERSION = 1`, defaults: baseRate 34.5, fatBase 4.0, fatCoeff 4.5,
  snfBase 8.5, snfCoeff 2.5, failFat 3.2, failSnf 7.8, failTempC 24, warnTempC 20, warnFat 3.8
- `calculateMilkRate({fat, snf, temperatureC}, params)` -> {ratePerLitre, quality}
  rate = max(0, round2(base + (fat-fatBase)*fatCoeff + (snf-snfBase)*snfCoeff)),
  rate 0 when quality FAIL. payable = round(quantityLitres * rate).
- Settings keys (SystemSetting, `pricing.*`) override defaults; Settings page
  edits them and the API re-reads them per request (cached ≤60s).
- `server/src/routes/collections.ts`, `src/pages/MilkCollectionPage.tsx`,
  `src/components/operations/MobileFieldView.tsx`, Lactoscan/iot route, and
  `src/services/dairyEngine.ts` MUST import the shared module — no local copies.

## Schema additions (apply to prisma/schema.prisma; migration 0001_init)
- Farmer: `contactNumber String @unique` (duplicate phones -> 409; seed dedupes
  by keeping first farmer per phone, suffixing later ones only in seed data,
  never silently in API). Add `shgId String?`, `gausevaStatus String @default("Under Care")`,
  `nutritionPlan String @default("")`, `traceabilityId String? @unique`.
- Cattle: add `gausevaStatus String @default("Under Care")`,
  `lifelongCareNotes String @default("")`, `traceabilityId String? @unique`.
- MilkCollectionRecord: add `idempotencyKey String? @unique`,
  `period String` (YYYY-MM, derived from date), `pricingVersion Int @default(1)`.
  Existing `collectionCode` stays unique; server must set idempotencyKey from
  requestId when present, else `collectionCode`.
- PaymentTransaction: add `farmerId String?`, `collectionId String?`,
  `period String?`, `settlementStatus String @default("Pending")`,
  `provider String @default("")`, `providerRef String?`, `utr String?`,
  `reconciledAt DateTime?`. Status values: Pending | Simulated | Completed |
  Failed. Only webhook/settlement with provider proof may set Completed.
- User: add `mfaEnabled Boolean @default(false)`, `mfaSecret String @default("")`,
  `farmerCode String?` (Farmer-portal users only), `failedLoginCount Int @default(0)`,
  `lockedUntil DateTime?`.
- New models (all with id uuid, createdAt; see schema file for fields):
  PricingVersion, RefreshToken (tokenHash @unique, userId, expiresAt, revokedAt),
  RevokedToken (jti @unique, userId, expiresAt),
  PasswordResetToken (tokenHash @unique, userId, expiresAt, usedAt),
  PaymentAllocation (paymentId, farmerId, period, amount, collectionId?),
  PaymentSettlement (settlementRef @unique, paymentId @unique, provider,
    providerRef, utr, amount, status, settledAt),
  InventoryMovement (sku, type In|Out|Adjustment, quantity, reason, refId, userName),
  SoilInput (code @unique, kind Vermicompost|Biochar|VChar, name, stockKg,
    unitCostPerKg, source, batchNo), SoilInputSale (soilInputId, quantityKg, rate, buyer, channel),
  ShgGroup (code @unique, name, village, leaderName, memberCount),
  ShgMember (shgId, farmerId?, name, phone, role),
  BilonaBatch (batchCode @unique, date, milkLitres, gheeKg, method Bilona,
    status, processingBatchId?), TraceabilityEvent (batchCode, stage, actor,
    details, prevHash, hash, recordedAt) — hash = sha256(prevHash+batchCode+stage+details+recordedAt),
  WhatsappOrder (orderRef @unique, customerName, phone, product, quantity,
    channel WhatsApp, status, salesOrderId?),
  GausevaRecord (cattleTag, eventType, eventDate, notes, veterinarian),
  SyncOperation (operationId @unique, userId, entity, payloadJson, status
    Queued|Acked|Conflict|Failed, serverRecordId?, error?),
  SellerSettings are SystemSetting keys, NOT a model: seller.legalName,
  seller.gstin, seller.fssaiLicense, seller.address, seller.contact,
  gst.rate.ghee 0.12, gst.rate.milk 0.05, gst.rate.paneer 0.05, gst.rate.default 0.05,
  chilling.openingBaselineLitres, chilling.cipLossLitres, chilling.herdFallbackLitresPerDay.
- Chilling reconciliation (Blocker 4): NEVER hard-code 9000 / 14.5 / 550.
  Read them from SystemSetting keys above; if a key is absent the API returns
  400 `chilling baseline not configured` and the UI shows ESTIMATE, never
  `RECONCILED`/`verified mass balance`, unless measured opening/inflow/outflow
  are all present for the window.

## Money (Blocker 2) — contracts
- POST /payments: only Pending (or Simulated preview via the batch endpoint).
- POST /payments/disburse-all-pending: preview ONLY, creates Simulated rows +
  PaymentAllocation rows with amount 0 settled; it must NOT reduce pending.
- POST /payments/:id/settle: body {provider, providerRef, utr, amount} — only
  via provider interface `server/src/payments/provider.ts`
  (`StubProvider` today; interface: settle(ref,amount)->{providerRef,utr,status}).
  On success, in ONE transaction: PaymentSettlement row, payment status
  Completed + settlementStatus Settled + utr, PaymentAllocation rows per
  farmer/period from the payment's collections, audit entry. Pending summary
  MUST be computed per farmer/period: sum(collections.payable where period)
  minus sum(allocations where period & payment Completed).
- GET /payments/pending-summary: return global totals AND perFarmer[] AND
  perPeriod[] allocations. Never subtract all Completed payments globally.
- Webhook: verify HMAC fail-closed (existing), upsert webhook log by eventId
  (replay -> 200 replayed, no double-settle), only mark Completed when the
  matching PaymentTransaction exists AND event says processed, and create the
  settlement + allocation in the same transaction.
- Sales invoice GET /orders/:id/invoice: 404 if order missing (NO fabricated
  order). Seller/GST from SystemSetting; response includes
  `gstUnverified: true` and `sellerConfigured: boolean`. Dispatch PATCH:
  404 if order missing (NO fabricated order); must decrement InventoryItem
  stock transactionally when the product matches an inventory sku, else 409
  `insufficient stock`.

## Server-authoritative saves (Blocker 3)
- New routers (files): server/src/routes/inventory.ts, feed.ts, products.ts,
  distribution.ts, settings.ts, packaging.ts, soil.ts, shg.ts, bilona.ts,
  whatsapp.ts, gauseva.ts, sync.ts, farmerPortal.ts — all behind auth +
  permissions catalogue. Each CRUD: validate input, server computes derived
  fields (closing stock, totals), writes in a transaction with audit entry,
  returns the saved row. Inventory movements go through InventoryMovement
  ledger; closingBalance is never trusted from the client.
- UI: pages Feed/Product/Inventory/Distribution/Settings/Packaging must call
  these APIs (src/services/api.ts), show loading, and show success ONLY after
  2xx; on failure show the server message and keep the old value. No local
  audit event before the API call. DairyERPContext mutations for these
  modules must await the API first, then update local state from the response.

## Auth (Blocker 5) — server/src/permissions.ts is the ONE catalogue
- Roles: CEO, COO, Admin, Operations Manager, Plant Manager, Procurement
  Manager, Finance Manager, Field Staff, Collection Operator, Farmer.
  permissions.ts exports PERMISSIONS (role -> permission strings) and
  API_ACCESS derived from it; middleware/auth.ts MUST import it (no second
  copy). UI (src/App.tsx, Sidebar) MUST use the same role list.
- Add: POST /auth/request-password-reset (rate-limited, returns 200 always,
  stores hashed token, 1h expiry; in dev the token is logged, never in prod
  response), POST /auth/reset-password, POST /auth/mfa/setup (TOTP secret,
  verify code), POST /auth/mfa/verify, POST /auth/refresh (rotates RefreshToken,
  revokes old), POST /auth/logout (revokes access jti + refresh token).
  authenticate() MUST reject revoked jtis (RevokedToken table) and check
  user.lockedUntil. Login rate limit: 5 failed attempts / 15 min per
  email+IP -> lock 15 min, increment failedLoginCount.
- Helmet CSP: enable a strict CSP in server/src/index.ts (self + unsafe-inline
  only where Vite needs it in dev; document the exact directives).
- Farmer portal: GET /api/v1/farmer/me, /farmer/collections, /farmer/payments
  — only when req.user.farmerCode is set; scope every query to that farmer.
  Farmer role is denied all other business routes.

## Offline sync (Blocker 6)
- src/services/offlineQueue.ts: durable queue (localStorage, versioned key
  `dairyos_sync_queue_v2`), each op has operationId (uuid). Sync runs when
  online (navigator.onLine AND /healthz ok): POST /api/v1/sync/queue, server
  acks per op (SyncOperation Acked + serverRecordId) or Conflict (with server
  value). Queue entries are removed ONLY on Ack; Conflicts stay visible for
  the user to resolve. Remove the "simulated offline" toggle and any code
  that empties the queue on a timeout. MobileFieldView shows real status:
  Online / Offline — N queued / Last synced at ….
- Service worker: keep network-first for API (no API caching); document that
  durable offline sync is queue-based, not full offline mode.

## Docs (after code)
- README.md, docs/DATABASE.md (new), FINAL_ERP_CHECK_REPORT.md (replace the
  false "100% Production Ready" claim with the R1 verified state), ROADMAP.md.
- Every fix must be listed as VERIFIED (with command/status) or REMAINING.
