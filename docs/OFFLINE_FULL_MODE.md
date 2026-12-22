# Offline Full Mode (D4)

**Status:** built and verified 2026-12-21. Queue-based sync (R1) is unchanged
and still underneath everything here; this adds the cache, the UI, and the
reconciliation on top of it.

## What works offline

- **Record milk collections** for farmers already in the cache (Milk
  Collection page → New Collection, and Touch Field Mode as before). The
  entry is queued on the device and the row is flagged **"Queued — not on
  server"** with the rate marked **"(cached)"**. It is not a saved record
  until the server acks it.
- **Farmer lookup** from the cache (farmer select, farmer list).
- **Sign up a new farmer** offline — queued, no farmer code until it syncs.
  Collections cannot be recorded for that farmer until the sync confirms
  them; the app refuses with a plain message.
- **View cached recent collections** (up to 200) and the cached farmer list.
- **Sync when back online**, manually (Sync now) or automatically on
  reconnect. Entries leave the queue ONLY on a server Ack.

## What does NOT work offline

- **Live pricing.** Estimates use the cached pricing settings (or the
  built-in defaults if nothing was ever cached). The server re-prices with
  its current settings on sync and the server value wins; any difference is
  shown as a "Re-priced on sync" notice, never silently overwritten.
- **Settlement and payments** — nothing is paid or settled offline.
- **Admin approvals, portal access, and every module except collection /
  farmer lookup.** Other pages keep showing their last server data and
  their saves fail with the server error as before.
- **Collections for a farmer added offline** until that farmer has synced.

## The cache

- **Store:** IndexedDB (`dairyos_offline_v1`, store `kv`) first, localStorage
  (`dairyos_offline_cache_v1:`) fallback, in-memory last resort.
  `src/services/offlineCache.ts` (`OfflineCache`, `offlineCache` singleton).
- **Contents:** farmers (id, name, village, phone, cattle count), pricing
  settings (`GET /api/v1/settings/pricing` — params, version, fetched time,
  source), recent collections (max 200). Saved after every successful server
  sync; read back when the server cannot be reached at boot.
- **Age is always shown:** the status bar ("77 farmers cached just now ·
  pricing v1") and the offline panel ("Farmers cached", "Pricing settings
  cached", "Recent collections cached", last synced).
- **Encrypted at rest (AES-GCM, WebCrypto, no dependency).** Every cached
  value is encrypted with a fresh random 96-bit IV under a single
  non-extractable 256-bit device key, generated once and stored in
  IndexedDB (store `keys` in the same `dairyos_offline_v1` database) —
  never in localStorage, never in code, never sent to the server. The
  panel and status-bar tooltip report the real state (`meta.encrypted`).
  Honest limit: the key lives on the same device as the ciphertext, so
  this stops casual inspection and a copied browser profile being read
  elsewhere — it does NOT protect against someone with full access to
  the logged-in device/browser. There is no per-user encryption and no
  remote wipe. When WebCrypto or IndexedDB is unavailable (insecure
  origin, old browser), the cache falls back to plain storage and says
  so (`encrypted: false`). Values written plain by an older version read
  back as absent; the next successful sync re-saves them encrypted.
  Bank-account numbers, passwords and tokens are never put in the cache.

## Sync, idempotency, conflicts

- Queue: `src/services/offlineQueue.ts` (unchanged semantics). Every op
  carries a client `operationId`; the server's `SyncOperation` row replays
  an already-acked op (`replayed: true`) instead of applying it twice.
  Collections also carry `requestId`, stored server-side as
  `idempotencyKey` (`CC-01-<requestId>`).
- `syncNow` now returns `ackedOps` (operationId + serverRecordId +
  replayed) so the client can reconcile each acked collection against its
  cached-pricing estimate (`reconcileEstimate` in `offlineCache.ts`).
- **Server wins on conflict.** A Conflict entry stays in the queue with the
  server value attached until the user discards it; a Failed entry stays
  with the error and its attempt count. Nothing is silently dropped.
- The server re-prices every synced collection with its current settings
  (`server/src/routes/sync.ts` `applyCollection`) and notes in the audit
  log when the device had priced from cached settings.

## Where it lives

- `src/services/offlineCache.ts` — cache + pending-record builders +
  `reconcileEstimate` + `isNetworkError` (only a failed fetch means
  "offline"; a server refusal is final and surfaces as an error).
- `src/services/connectivity.ts` — `probeServerReachable` (browser online
  AND `/healthz` answers).
- `src/services/offlineQueue.ts` — `SyncResult.ackedOps`, `SyncAck.replayed`.
- `src/context/DairyERPContext.tsx` — connectivity state, snapshot
  save/load, `recordMilkCollection` / `addFarmer` offline paths,
  `syncOfflineQueue` (ack → refresh → reconcile), auto-sync on reconnect,
  `farmersList` / `collectionsList` exposed to pages include pending rows
  (flagged `syncStatus: 'Queued'`).
- `src/components/common/OfflineStatusBar.tsx` — always-visible indicator
  under the top bar (live mode only; hidden in the static demo).
- `src/components/common/OfflinePanel.tsx` — banner, cache card, queued
  entries, reconcile notices (Milk Collection page).
- `src/components/operations/QuickCollectionModal.tsx` — preview uses the
  cached pricing offline and says so.
- `src/pages/MilkCollectionPage.tsx` — panel + Queued badge + "(cached)"
  rate marker.

## Verification (2026-12-21)

- `npx tsc --noEmit` clean; `npm run build` passes.
- `npm run test:phases` **39/39** (isolated seeded `ci-phases.db`, live API).
- `npm run test:offline-full-mode` **42/42** (new;
  `scripts/test_offline_full_mode.ts` — cache round-trip, estimates,
  reconcile rules, pending rebuilds, network-error detection).
- Live smoke `scripts/live_smoke_check.sh` **89/89** (was 82/82; +7 D4
  checks: pricing endpoint, queue ack, replay, exactly-once, farmer op,
  unsupported entity → Conflict).
- Browser QA `scripts/qa_offline_full_mode.mjs` **20/20** (headless
  Chromium, CEO login): cache saved (77 farmers, pricing v1) → offline →
  collection queued (estimate ₹36.55/L from cached settings, server had
  nothing) → server pricing changed to baseRate 40.0 while offline →
  back online → synced, exactly one collection, server rate ₹42.05/L,
  payable ₹1,787, re-price notice shown. Screenshots:
  `qa_evidence/offline-full-mode-2026-12-21/` (`01-online.png`,
  `02-offline-banner.png`, `03-queued-offline.png`,
  `04-synced-repriced.png` — all visually checked).

## Known limits (honest)

- The cache is encrypted under a device key (see above) — but the key
  lives on the same device, so this is protection against casual
  inspection, not against full access to the logged-in browser. There is
  no per-user encryption and no remote wipe; on a shared device the cache
  should be cleared on sign-out (no sign-out wipe is built yet).
- The offline queue (`dairyos_sync_queue_v2` in localStorage) is still
  stored in plain text — only the snapshot cache is encrypted. Queued
  entries hold the same farmer/collection details until they sync.
- Offline covers the collection flow only. Inventory, feed, processing,
  sales, payments and settings still need the server.
- A queued collection's farmer totals on the page include the estimate
  until sync; the row flag is the only marker.
- If pricing settings change while offline, every queued estimate is
  re-priced on sync — the notice names the difference, but there is no
  per-entry approve/reject step (server wins by design).
- The static browser demo has no server and no offline mode; the status
  bar and panel are hidden there.
