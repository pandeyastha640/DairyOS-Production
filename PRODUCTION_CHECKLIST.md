# DairyOS ERP — Production Checklist (full audit, 2026-12-24)

**Repo:** `pandeyastha640/DairyOS-Production` (Public, `main`, HEAD `9df6d32` at audit time)
**Local copy audited:** `~/workspace/erp-dairy-production/` — read-only audit, no code changed.
**Audit date:** 2026-12-24. Verification run the same day: `tsc` clean, `npm run build` pass (4.97s), live smoke **89/89**.
**Update 2026-12-24 (Phase 4):** tenant isolation (§C / §D item 1) is DONE in code and verified — push to GitHub PENDING (contents-API approval cards timed out 2026-12-24, nothing pushed yet; HEAD to be filled when the push lands). Gates G1–G6 are still OPEN, and §D items 2–20 (except 19) are still pending, so the overall verdict below is unchanged: not yet ready to hand to companies.

---

## (A) Verdict — kya sab kuch ho gaya? NAHI.

Code poora hai aur chalta hai — **lekin live use / companies ko dene ke liye taiyaar NAHI hai.**

| Cheez | Done | Pending |
|---|---|---|
| API routes (141 total) | 93 LIVE | 40 PARTIAL (gaps), 8 STUB/SIMULATED, 2 MISSING |
| UI pages (26 total) | 14 LIVE | 12 PARTIAL (hardcoded/demo bits inside), 0 broken, 0 placeholder |
| Sidebar (22 items) | 22/22 land on real pages | — |
| Dashboard links | Sab real jagah jaate hain | 1 dead state: KPI tab `quality` ka button hi nahi hai |
| External gates G1–G6 | 0 closed | **6/6 OPEN** |
| Tenant isolation (multi-company) | **DONE 2026-12-24** — migration 0006, 55/55 isolation tests, browser QA 18/18 (see §D item 1) | Postgres-specific behaviour unverified (SQLite-only VM); no MFA UI for real admins yet |
| Route optimization / travel plans | — | **PARKED** — Tecky ne kaha skip karo for now (§F) |

**Matlab:** demo / supervised pilot ke liye haan. Kisi company ko "ye lo, apne company mein chalao" kehne ke liye **nahi** — tenant isolation ho gaya hai, par usse pehle gates (G1–G6) + neeche §D ke pending items chahiye.

---

## (B) Full route inventory — har path, har page

### B1. API routes — 141 total (138 router + 3 index-level)

State ka matlab: **LIVE** = asli logic + real DB. **PARTIAL** = chalta hai par gaps hain (detail table mein). **STUB** = nakli/simulated jawab. **DEAD** = mounted par kabhi use nahi hota. **MISSING** = kahin refer hai par handler hai hi nahi.

**Counts: LIVE 93 · PARTIAL 40 · STUB/SIMULATED 8 · DEAD 0 · MISSING 2**

#### Index / health (public)

| Method | Path | State | Note |
|---|---|---|---|
| GET | `/` | LIVE | Service JSON, par endpoint list stale/incomplete hai |
| GET | `/healthz` | LIVE | Liveness probe |
| GET | `/ready` | LIVE | Readiness probe (real DB `SELECT 1`) |
| GET | `/api/v1/health` | LIVE | Detailed health, DB probe + latency |

#### Auth — `/api/v1/auth` (public mount, per-route auth)

| Method | Path | State | Note |
|---|---|---|---|
| POST | `/api/v1/auth/login` | LIVE | bcrypt, lockout 5 fails/15 min, MFA gate, JWT + rotating refresh token |
| POST | `/api/v1/auth/request-password-reset` | LIVE | 1h hashed token; mail na ho to dev mein token console-log hota hai |
| POST | `/api/v1/auth/reset-password` | LIVE | Token consume, refresh tokens revoke |
| POST | `/api/v1/auth/mfa/setup` | LIVE | TOTP secret AES-256-GCM encrypted (UI se call nahi hota — dekho §B3) |
| POST | `/api/v1/auth/mfa/verify` | LIVE | (UI se call nahi hota) |
| POST | `/api/v1/auth/refresh` | LIVE | Refresh rotation; reuse ho to saare tokens revoke |
| POST | `/api/v1/auth/logout` | LIVE | Idempotent, JTI + refresh revoke |
| GET | `/api/v1/auth/me` | LIVE | Signed-out par 200 `{user:null}` |

#### Farmers + bank accounts

| Method | Path | State | Note |
|---|---|---|---|
| GET | `/api/v1/farmers` | PARTIAL | No pagination — unbounded list |
| GET | `/api/v1/farmers/:code` | LIVE | Farmer + latest 10 collections |
| POST | `/api/v1/farmers` | PARTIAL | `bankAccount`/`ifscCode` free text, no format check |
| GET | `/api/v1/farmers/:farmerCode/bank-accounts` | LIVE | Numbers masked `****1234` |
| POST | `/api/v1/farmers/:farmerCode/bank-accounts` | LIVE | 9–18 digit + IFSC regex check |
| POST | `/api/v1/farmers/:farmerCode/bank-accounts/:id/verify` | LIVE | Verify karte hi baaki accounts deactivate (ek transaction) |
| POST | `/api/v1/farmers/:farmerCode/bank-accounts/:id/deactivate` | LIVE | Record rehta hai, delete endpoint nahi hai |

#### Cattle

| Method | Path | State | Note |
|---|---|---|---|
| GET | `/api/v1/cattle` | PARTIAL | No pagination |
| POST | `/api/v1/cattle` | PARTIAL | Koi validation nahi; hardcoded defaults (Gir, age 4, yield 12.5, feed 190, Shed A-Row 1); tag `count()+1` se — race-prone |
| GET | `/api/v1/cattle/reproduction` | PARTIAL | No pagination (UI se call nahi hota) |
| POST | `/api/v1/cattle/reproduction` | PARTIAL | Hardcoded defaults (semen GIR-BULL-904, Dr. R. K. Sharma); `cattleTag` verify nahi hota; Insemination status forcefully `Milking` |
| GET | `/api/v1/cattle/vaccinations` | PARTIAL | No pagination (UI se call nahi hota) |
| POST | `/api/v1/cattle/vaccinations` | PARTIAL | Hardcoded defaults (FMD, Dr. K. V. Patel, VAC-FMD-2026); `cattleTag` verify nahi hota |

#### Collections / chilling / processing

| Method | Path | State | Note |
|---|---|---|---|
| GET | `/api/v1/collections` | LIVE | Capped 100, litres/payable summary |
| POST | `/api/v1/collections` | LIVE | Server-side pricing, idempotency `requestId`, ek transaction mein Pending payment + tank + audit |
| GET | `/api/v1/chilling/tanks` | PARTIAL | No pagination |
| POST | `/api/v1/chilling/tanks/:id/transfer` | LIVE | Transactional, volume + headroom check |
| GET | `/api/v1/chilling/reconciliation` | PARTIAL | Hamesha `ESTIMATE` label — measured opening/inflow/outflow kahin save nahi hota, isliye kabhi `RECONCILED` nahi ho sakta |
| GET | `/api/v1/processing/batches` | PARTIAL | No pagination |
| POST | `/api/v1/processing/batches` | PARTIAL | Hardcoded defaults (line, yield 98.2, wastage 18.0, cost 5850, operator Rakesh Parmar); packaging deduction silently skip agar item code na mile; numbers bina finite-check ke |

#### Sales

| Method | Path | State | Note |
|---|---|---|---|
| GET | `/api/v1/sales/orders` | PARTIAL | No pagination |
| POST | `/api/v1/sales/orders` | LIVE | Enums/dates validated; total hamesha server-computed, client total ignore |
| GET | `/api/v1/sales/orders/:id/invoice` | PARTIAL | GST **UNVERIFIED** (`gstUnverified: true`); fallback rates hardcoded (ghee 12%, paneer/milk 5%); inter-state sirf tab jab dono state codes pata hon |
| PATCH | `/api/v1/sales/orders/:id/portal-numbers` | LIVE | E-way bill / IRN record-only — ERP kabhi generate nahi karta |
| PATCH | `/api/v1/sales/orders/:id/dispatch` | LIVE | Stock transactionally kam hota hai, kam stock par 409 |

#### Payments (webhook = sirf ek webhook hai pure ERP mein)

| Method | Path | State | Note |
|---|---|---|---|
| GET | `/api/v1/payments` | PARTIAL | No pagination, no filters |
| POST | `/api/v1/payments` | LIVE | Sirf Pending payment banta hai |
| GET | `/api/v1/payments/pending-summary` | LIVE | Per-farmer/per-period pending (UI se call nahi hota) |
| POST | `/api/v1/payments/disburse-all-pending` | **STUB** | `Simulated` rows + zero-amount allocations; **koi bank transfer nahi, koi UTR nahi**, pending balance badalta hi nahi (`simulationOnly: true`) |
| POST | `/api/v1/payments/:id/settle` | PARTIAL | Default `PAYMENT_PROVIDER=stub` par `StubProvider` **nakli** `providerRef`/UTR (`STUB-…`) banakar payment Completed mark kar deta hai — **paisa move nahi hota**. Provider na ho to 502. Live sirf RazorpayX/Cashfree credentials se. Beneficiary id mapping (fund_account_id/beneId) abhi store nahi hota |
| POST | `/api/v1/payments/webhook` | LIVE | HMAC verify pehle, replay guard `eventId`; public (session nahi, HMAC hai) |
| GET | `/api/v1/payments/webhook-logs` | LIVE | Last 20 rows (UI se call nahi hota) |

#### Quality / metrics

| Method | Path | State | Note |
|---|---|---|---|
| GET | `/api/v1/quality/tests` | PARTIAL | No pagination |
| POST | `/api/v1/quality/tests` | PARTIAL | `result` free text (koi enum nahi); numbers bina finite-check ke |
| GET | `/api/v1/quality/tests/:id/certificate` | PARTIAL | **Unknown id par 404 nahi — fabricated record deta hai** (`QC-BORSAD-02`, 12500 L, tanker `GJ-07-TY-4421`); 6 adulteration results hamesha hardcoded `Negative`; SCC/lab licence/signature hash hardcoded; QR fictional domain par |
| POST | `/api/v1/quality/tests/:id/certify` | PARTIAL | Test na bhi ho to succeed; sirf audit log likhta hai, test record badalta nahi |
| GET | `/api/v1/metrics/summary` | PARTIAL | `avgRatePerL` fallback hardcoded `38.25` jab litres zero hon (UI se call nahi hota) |

#### IoT

| Method | Path | State | Note |
|---|---|---|---|
| GET | `/api/v1/iot/stream` | LIVE | SSE live telemetry; note: `Access-Control-Allow-Origin: *` hardcoded hai |
| GET | `/api/v1/iot/devices` | **STUB (mixed)** | 4 hardcoded demo devices (`IOT-LACTO-01` etc.) ONLINE dikhate hain, `demoOnly: true`; asli DB devices real hain |
| POST | `/api/v1/iot/register-device` | PARTIAL | Hardcoded defaults (IP 192.168.1.100, society SOC-ANAND-01) |
| POST | `/api/v1/iot/telemetry` | PARTIAL | Tank na ho to bhi success (no 404); numbers unvalidated (`NaN` → `Optimal`) |
| POST | `/api/v1/iot/scale-reading` | PARTIAL | **DB mein save hi nahi hota** (sirf SSE broadcast); `weightKg` missing → `NaN` |
| POST | `/api/v1/iot/lactoscan` | PARTIAL | Unknown farmer ho to doodh **chupchaap DB ke pehle farmer ke naam** daal deta hai; DB khaali ho to **farmer fabricate** karta hai (`Rameshwar Patel`, phone/bank/IFSC hardcoded); pricing constants hardcoded (UI se kabhi call nahi hota) |
| POST | `/api/v1/iot/silo-telemetry` | LIVE | `tankCode` validate, missing par 404 |

#### AI (Gemini bina configure kiye sab canned hai)

| Method | Path | State | Note |
|---|---|---|---|
| POST | `/api/v1/ai/forecast-procurement` | **STUB (bina `GEMINI_API_KEY`)** | Fat/SNF/confidence hardcoded (4.35/8.65/94.2%…), recommendations canned text, `avgDailyL` fallback 494. Live sirf Gemini configure ho to |
| POST | `/api/v1/ai/optimize-feed` | **STUB (bina key)** | Poora response hardcoded (₹218.40→₹194.20, ₹24.20/cow/day, ₹4,41,650/year); **DB read hi nahi karta** |
| POST | `/api/v1/ai/analyze-anomalies` | **STUB (bina key)** | Poora anomaly list hardcoded (FARM-012 Mukeshbhai Rabari, CLR 22.0/SNF 7.2%; Silo B 8.4 °C; integrity 98.4%); **DB read hi nahi karta** |

#### Notifications / federation

| Method | Path | State | Note |
|---|---|---|---|
| POST | `/api/v1/notifications/receipt-sms` | **STUB (dispatch)** | Message content real DB se banta hai, par bheja **nahi** jata — default `Simulated Local Telecom Bridge`, `deliveryStatus: 'SIMULATED'`. Live Twilio/WhatsApp sirf production + credentials se |
| GET | `/api/v1/notifications/collections/:id/slip` | PARTIAL | `baseRatePerL` hardcoded 34.50, deductions hamesha 0.0, society name hardcoded `DairyOS Cooperative Demo` |
| GET | `/api/v1/federation/societies` | **STUB** | 5 poori tarah hardcoded invented societies/figures, `demoOnly: true` (UI se call nahi hota) |
| GET | `/api/v1/federation/union-summary` | **STUB** | Aggregates hardcoded (6310.0 L/day, ₹261042/day…), `demoOnly: true`; DB counts ko 18/12 se multiply karke dikhata hai (UI se call nahi hota) |

#### Inventory / feed / products / distribution / packaging — sab LIVE

| Method | Path | State |
|---|---|---|
| GET `/api/v1/inventory`, GET `/api/v1/inventory/:sku/movements`, GET `/api/v1/inventory/:id`, POST `/api/v1/inventory`, PUT `/api/v1/inventory/:id`, POST `/api/v1/inventory/:id/adjust` | LIVE | Stock ledger real hai; 409 on insufficient/negative stock |
| GET `/api/v1/feed`, GET `/api/v1/feed/:id`, POST `/api/v1/feed`, PUT `/api/v1/feed/:id`, POST `/api/v1/feed/:id/purchase`, POST `/api/v1/feed/:id/consume` | LIVE | Closing stock server-computed; consume par 409 agar negative |
| GET `/api/v1/products`, GET `/api/v1/products/:id`, POST `/api/v1/products`, PUT `/api/v1/products/:id` | LIVE | Prices/stock validated |
| GET `/api/v1/distribution`, GET `/api/v1/distribution/:id`, POST `/api/v1/distribution`, PUT `/api/v1/distribution/:id` | LIVE | delivered+returned ≤ dispatched enforce hota hai |
| GET `/api/v1/packaging`, GET `/api/v1/packaging/:id`, POST `/api/v1/packaging`, PUT `/api/v1/packaging/:id`, POST `/api/v1/packaging/:id/restock` | LIVE | Closing/status server-derived |

#### Settings

| Method | Path | State | Note |
|---|---|---|---|
| GET | `/api/v1/settings` | PARTIAL | Saari settings ek saath, no pagination (chhoti table, low risk) |
| GET | `/api/v1/settings/pricing` | LIVE | Effective pricing params + version |
| PUT | `/api/v1/settings` | PARTIAL | **Koi bhi unknown key accept kar leta hai** — sirf `pricing.*`, `gst.rate.*`, `chilling.*`, `seller.gstin` validate hote hain, baaki verbatim store |

#### SVKK modules (soil / SHG / Bilona / WhatsApp / Gau Seva)

| Method | Path | State | Note |
|---|---|---|---|
| GET `/api/v1/soil`, GET `/api/v1/soil/sales`, GET `/api/v1/soil/:id`, POST `/api/v1/soil`, PUT `/api/v1/soil/:id`, DELETE `/api/v1/soil/:id`, POST `/api/v1/soil/sales` | LIVE (list wale PARTIAL — no pagination) | Sale par stock transactionally kam, 409 on insufficient; delete blocked jab sales hon |
| GET `/api/v1/shg/groups`, POST `/api/v1/shg/groups`, GET `/api/v1/shg/groups/:id`, PUT `/api/v1/shg/groups/:id`, DELETE `/api/v1/shg/groups/:id`, GET `/api/v1/shg/groups/:id/members`, POST `/api/v1/shg/groups/:id/members`, GET `/api/v1/shg/members`, DELETE `/api/v1/shg/members/:id` | LIVE (list wale PARTIAL — no pagination) | memberCount server-derived; delete blocked jab members hon |
| GET `/api/v1/bilona/batches`, POST `/api/v1/bilona/batches`, GET `/api/v1/bilona/batches/:batchCode`, PUT `/api/v1/bilona/batches/:batchCode`, POST `/api/v1/bilona/batches/:batchCode/events`, GET `/api/v1/bilona/:batchCode/trace` | LIVE (list + create/update PARTIAL) | Hash-chain traceability real hai; `status` free text (koi enum nahi), `date` unvalidated |
| GET `/api/v1/whatsapp/orders`, POST `/api/v1/whatsapp/orders`, GET `/api/v1/whatsapp/orders/:id`, PUT `/api/v1/whatsapp/orders/:id`, POST `/api/v1/whatsapp/orders/:id/convert`, DELETE `/api/v1/whatsapp/orders/:id` | LIVE (list PARTIAL — no pagination) | Status sirf forward badhta hai; convert karke asli SalesOrder banta hai |
| GET `/api/v1/gauseva`, POST `/api/v1/gauseva`, GET `/api/v1/gauseva/:id`, PUT `/api/v1/gauseva/:id`, DELETE `/api/v1/gauseva/:id` | LIVE (list PARTIAL; PUT/DELETE PARTIAL) | **PUT/DELETE bug:** Retirement event change/delete karne par herd record ka `Retired` status wapas nahi badalta — record aur herd disagree kar sakte hain |

#### Sync / farmer portal / farmer self-registration / portal access

| Method | Path | State | Note |
|---|---|---|---|
| POST | `/api/v1/sync/queue` | LIVE | 100 offline ops tak, idempotency `operationId`; sirf `collection`/`farmer` supported; note: `pricingVersion: 1` hardcoded hai shared constant ki jagah |
| GET | `/api/v1/sync/status` | LIVE | Queued/acked/conflict/failed counts |
| GET | `/api/v1/farmer/me` | LIVE | Sirf caller ka apna record (farmerCode-scoped — poore backend mein **eklauti** data scoping) |
| GET | `/api/v1/farmer/collections` | LIVE | Sirf caller ki collections |
| GET | `/api/v1/farmer/payments` | LIVE | Sirf caller ki payments |
| GET | `/api/v1/farmer/register/consent` | LIVE | Public — consent text + version |
| POST | `/api/v1/farmer/register` | LIVE | Public, 10/hour per IP; sirf Pending request banta hai |
| GET | `/api/v1/farmer/registrations` | LIVE | Admin list (capped 100) |
| GET | `/api/v1/farmer/registrations/:id` | LIVE | Admin (UI se call nahi hota) |
| POST | `/api/v1/farmer/registrations/:id/approve` | LIVE | Farmer banta hai (next `FARM-NNN`); best-effort email/SMS |
| POST | `/api/v1/farmer/registrations/:id/reject` | LIVE | Reason mandatory |
| GET | `/api/v1/farmer/portal-access/consent` | LIVE | Public |
| POST | `/api/v1/farmer/portal-access/request` | LIVE | Public, farmerCode + phone se identity, 10/hour per IP |
| GET | `/api/v1/farmer/portal-access-requests` | LIVE | Admin list (capped 100) |
| GET | `/api/v1/farmer/portal-access-requests/:id` | LIVE | Admin (UI se call nahi hota) |
| POST | `/api/v1/farmer/portal-access-requests/:id/approve` | LIVE | Farmer-role User banta hai (password reset flow se set hota hai); best-effort email/SMS |
| POST | `/api/v1/farmer/portal-access-requests/:id/reject` | LIVE | Reason mandatory |

#### MISSING (2) — refer hai, handler nahi hai

| Path | Kahan refer hai | Asar |
|---|---|---|
| `GET /api/v1/audit/logs` | `docs/DairyOS_Enterprise_ERP_Specification_and_Roadmap.md:325` | Audit rows har route likhta hai, par **padhne ka koi API nahi** — UI audit log sirf local state se dikhata hai |
| User management (`/users` — read/write) | `permissions.ts` mein `users:read`/`users:write` permissions hain | Koi `/users` route hai hi nahi; admin user-provisioning ka koi HTTP endpoint nahi (sirf CLI script `provision_first_admin.ts`) |

#### Background work / cron / queue

- **Webhooks: sirf 1** — `POST /api/v1/payments/webhook` (HMAC verify, replay guard `eventId`).
- **Cron / scheduler / queue worker: KOI NAHI.** Sirf housekeeping `setInterval` (rate-limit sweep, SSE heartbeat 25s). Offline sync queue request ke andar synchronously apply hota hai — koi worker nahi hai.
- **Auth:** global gate (`authenticate` + role policy) sab `/api/v1/*` par; public sirf health/auth/farmer-register/portal-access-request/webhook (HMAC). Farmer role ke paas sirf `farmer:self` hai. `payments:settle` sirf CEO + Finance Manager.

### B2. UI pages — 26 total (22 sidebar modules + login + 3 public routes)

**Counts: LIVE 14 · PARTIAL 12 · STATIC-DEMO-ONLY 0 · PLACEHOLDER 0 · BROKEN 0**

Important: yahan **koi URL router nahi hai** — navigation state-based hai (`currentModule` in `App.tsx`). Sirf 3 cheezein URL se khulti hain: `#/farmer-register`, `#/farmer-portal-access`, `/reset-password`.

| # | Sidebar | Page | State | Kya gadbad hai (agar PARTIAL ho) |
|---|---|---|---|---|
| 01 | Dashboard | DashboardPage | PARTIAL | Trend charts hardcoded history (30 Sep–05 Oct, sirf "Today" live); fallback fat 4.45 / SNF 8.72 literals; change-% hardcoded. Page khud likhta hai: "Historical trend points include illustrative demo data." |
| 19 | Control Tower | ControlTowerPage | PARTIAL | 4 risk cards **poore hardcoded narrative** hain (packaging 1.9 days / Supreme Flexipack 15,660 pouches; Borsad −280 L; Route 03 18.2% vs 31.4%; Amul feed +₹1.20/kg; "2 Sign-Offs Pending"). Sirf header numbers live hain. Buttons real modules par jaate hain. |
| 17 | Reports | ReportsPage | PARTIAL | "Excel Export" Excel nahi hai — hamesha `.csv` download hota hai; export date hardcoded `2026-10-06`; date-range selector kuch filter nahi karta (sirf dikhawa). |
| 18 | AI Intelligence | AIIntelligencePage | PARTIAL | Insight list client-side heuristics hai, **Gemini nahi** — "Gemini 2.5 Flash" badge ke bawjood; "Confidence: 94%" static label hai. 3 AI buttons real `/ai/*` endpoints call karte hain (bina key ke canned jawab aata hai). |
| 02 | Milk Operations | MilkOperationsPage | PARTIAL | 13-row hardcoded daily timeline; own-milk split assumed 52/48; sold-equivalent multipliers hardcoded; **parlour milking sirf local state mein save hota hai — server tak kabhi nahi pahunchta**, own-herd milking ka koi record nahi banta. |
| 03 | Milk Collection | MilkCollectionPage | PARTIAL | List + create live hain; **Lactoscan bridge simulation-only** hai aur `POST /iot/lactoscan` ko UI kabhi call hi nahi karta. Receipt/SMS live hain. |
| 08 | Farmers & Procurement | FarmerManagementPage | PARTIAL (minor) | List/add/bank accounts/review queues sab live; gaps chhote hain: live sync hamesha `paymentHistory: []` aur `demoPerformanceScore: 0` deta hai; demo mode mein passbook PDF disabled. |
| 07 | Cattle Herd | CattleManagementPage | PARTIAL | Herd list + add live; **breeding/AI records hardcoded local seed data** (`AI-2026-101/102`) — server ke reproduction/vaccination endpoints kabhi call nahi hote; milking local-only. |
| 09 | Feed Management | FeedManagementPage | LIVE | Purchase/consume live. Note: formula list static reference data hai (`mockDairyData.ts` se). |
| 04 | Quality Testing | QualityManagementPage | LIVE | List/create/certificate live. Caveat: API fail ho to modal offline fallback mein certificate number fabricate karta hai. |
| 05 | Chilling & Milk Pool | ChillingMilkPoolPage | LIVE | Tanks/transfer/reconciliation/IoT live. "Simulate Heat Spike" jaan-boojhkar fake 5.8 °C reading bhejta hai — labelled simulation, by design. |
| 06 | Dairy Processing | ProcessingPage | LIVE | Batches + Bilona tab live. Demo mode mein Bilona create unavailable (explicit). |
| 10 | Products | ProductManagementPage | LIVE | |
| 11 | Packaging | PackagingManagementPage | LIVE | |
| 12 | Inventory | InventoryPage | LIVE | |
| 13 | Distribution & Fleet | DistributionPage | LIVE | |
| 14 | Sales & Orders | SalesPage | PARTIAL | Orders/create/invoice/dispatch/portal-numbers live; **"Estimated Monthly Run ₹42.8 Lakhs" hardcoded literal** hai, live aur demo dono mode mein. |
| 15 | Payments | PaymentsPage | PARTIAL | Ledger + record live; **form khud likhta hai "This form does not send money"**; "Disburse all pending" sirf simulation hai; Settings mein likha hai payment integration unavailable hai jab tak configure na ho. |
| 16 | Finance & Profitability | FinanceProfitabilityPage | PARTIAL | Figures live lists se compute hote hain; **route economics mein ₹24/dispatch unit hardcoded** hai, koi source nahi. |
| 20 | Settings | SettingsPage | PARTIAL | Org/Pricing/Quality tabs live; **Facilities tab 4 hardcoded static cards** hai (Anand plant etc., no API, no edit); Integrations tab sirf status labels hai, configure karne ka koi tareeka nahi. |
| 21 | SVKK — Gaon Se | SvkkPage | LIVE | Soil, SHG, Bilona, WhatsApp, Gau Seva — sab live. Note: kuch endpoints ka UI button hi nahi hai (soil create/update/remove, SHG add/remove member, Gau Seva remove, Bilona update/add-event) — API hai, UI nahi. |
| 22 | Farmer Portal | FarmerPortalPage | LIVE | Farmer role only; apni profile/collections/payments. Demo mode mein explicit "no farmer session" notice. |
| — | (login) | LoginScreen | LIVE | Email/password live login; demo mode mein role picker (no server). |
| — | (public `#/farmer-register`) | FarmerRegistrationPage | LIVE | Consent → submit, live endpoints. |
| — | (public `#/farmer-portal-access`) | FarmerPortalAccessPage | LIVE | Consent → submit, live endpoints. |
| — | (public `/reset-password`) | ResetPasswordPage | LIVE | Token se new password; empty token par bhi render hota hai. |

**Sidebar check (re-verified, bharose par nahi):** `NAV_GROUPS` mein **22 items hain (21 nahi)** — sab 22 real pages par land karte hain, koi kahin nahi jaata. Farmer role ko sirf Farmer Portal dikhta hai; baaki roles ko 21. Galat role par RBAC notice + "Return to Permitted View" button milta hai, crash nahi. Mobile bottom nav bhi real targets par hai.

**Dashboard links (re-verified):** saare 8 MetricCards, reconciliation tiles, profitability tiles, AI insight cards aur alert cards real modules par navigate karte hain — **koi dashboard link kahin nahi jaata.** 1 dead state: KPI tab type mein `'quality'` hai par Quality tab ka button hi nahi hai.

**Global search (Ctrl/Cmd+K):** loaded lists (cattle/farmers/products/batches/routes/orders) mein client-side search karta hai aur result par click karne se us module mein record select ho jaata hai. Koi dead end nahi.

**UI se missing endpoint calls: ZERO.** UI jitne endpoints call karta hai, sab exist karte hain.

### B3. API hai par UI se koi call nahi karta (dead client surface)

Ye endpoints reachable hain par UI mein inka button/call hi nahi hai — company ko dogi to ye features "hai par dikhte nahi":

- `GET /api/v1/metrics/summary`, `GET /federation/*` (dono), `POST /iot/lactoscan`, `GET /api/v1/payments/pending-summary`
- `POST /api/v1/auth/mfa/setup`, `mfa/verify`, `refresh`, `request-password-reset` (reset-password page se call hota hai — baaki nahi)
- `POST /api/v1/iot/register-device`, `telemetry`, `scale-reading`
- feed/inventory/products/distribution/packaging ke `getOne`/`update`/`create` (kuch)
- `GET /api/v1/soil/:id`, `GET /api/v1/shg/groups/:id`, `GET /api/v1/shg/members`, `GET+DELETE /api/v1/whatsapp/orders/:id`, `GET /api/v1/gauseva/:id`, `GET /api/v1/farmer/registrations/:id`, `GET /api/v1/farmer/portal-access-requests/:id`
- Cattle reproduction + vaccinations (4 routes) — UI inke bajay hardcoded local data dikhata hai
- `GET /api/v1/payments/webhook-logs`

### B4. Sabse bade imandari wale gaps (ek jagah)

1. **Paisa abhi bhi simulated hai** — settle stub par nakli UTR banata hai, disburse-all sirf preview hai, receipt SMS simulated hai. (G1 par hold hai — isliye ye expected hai, par company ko dene se pehle saaf batana hoga.)
2. **AI bina Gemini key ke canned hai** — forecast/feed/anomaly teeno hardcoded jawab dete hain, DB read tak nahi karte.
3. **Federation + IoT devices + QC certificate fallback mein fabricated data hai** — galat id par bhi certificate mil jaata hai; lactoscan galat farmer par doodh daal deta hai.
4. **12 pages ke andar hardcoded/demo bits hain** — Dashboard trends, Control Tower ke 4 risk cards, Milk Ops timeline, Cattle breeding data, Reports export, Finance ₹24/unit, Settings Facilities tab.
5. **20+ list endpoints mein pagination nahi hai** — chhote data par theek, bade data par slow/crash hoga.
6. **Audit log padhne ka API nahi hai; user management ka API nahi hai** — admin users ko manage karne ka koi UI/API nahi (sirf CLI script).

---

## (C) Tenant isolation — ek company ka data doosri company se alag kaise?

**✅ DONE 2026-12-24 (Phases 1–4; GitHub push PENDING — see §D item 1)** — see §D item 1 for the verification evidence. Everything below in §C is the pre-work audit snapshot, kept for reference; it describes the state BEFORE the work, not the current code.**

### C1. Aaj ki halat: SINGLE-TENANT. Koi tenant concept hai hi nahi.

Evidence (file:line ke saath):
- `prisma/schema.prisma` (39 models, poora padha) — **zero** `Tenant`/`Organisation`/`Company` model, **zero** `tenantId`/`orgId`/`companyId` field kisi bhi model par.
- `tenant|organisation|company` grep poore `server/src`, `src/`, `prisma/` mein — sirf 2 hits, dono cosmetic UI text (ek error message, ek Settings tab label).
- `server/src/middleware/auth.ts` — session mein sirf `{id, email, name, role, farmerCode?}` hai; koi tenant field nahi. Access sirf **role-based** hai.
- Poore backend mein **eklauti** data scoping farmer portal hai (`server/src/routes/farmerPortal.ts:7-10` — har query `farmerCode` se scoped). Staff ke saare endpoints poori table return karte hain — ~81 unscoped Prisma calls.
- **Iska matlab seedha hai:** agar do companies ek deployment use karein to Company B ka CEO Company A ke farmers, collections, payments, bank accounts, audit log — **sab dekh aur edit kar sakta hai.**

Aaj globally shared hai (leak hoga):
- **Settings/pricing/GST — ek global copy.** `SystemSetting` ek global key→value table hai (`key` hi PK hai). Ek company ki pricing/GSTIN doosri ki overwrite kar degi. Seed mein `seller.*` SAMPLE/UNVERIFIED placeholders hain — ye har tenant ke invoice par leak honge agar wipe na kiye.
- **Codes globally unique hain** — `FARM-001`, SKU, order number, batch code — lagbhag 30 `@unique` fields. Doosri company `FARM-001` bana hi nahi sakti (unique-constraint error), ya data mix ho jayega. Farmer code global `count()+1` se banta hai.
- **Roles global hain** — ek hi 10 roles ki list; per-tenant role assignment nahi hai. `User.email` globally unique hai — ek hi insaan do companies mein alag admin nahi ban sakta.
- **Seed data ek company ka hai** — Anand-flavoured demo users (`@dairyos.enterprise`), Anand societies/plant defaults, sample seller details.

### C2. Plan — RECOMMENDED: (a) Shared DB + har model par `tenantId` + middleware scoping

**Ek approach chuni gayi hai:** shared database, har tenant-owned model par `tenantId` column, middleware se scoping, per-tenant settings/pricing/roles. **Separate DB per tenant (b) nahi** — is codebase mein ek Prisma client, ek `DATABASE_URL`, SQLite dev / Postgres prod, chhoti team: per-tenant DB ka matlab per-tenant migrations, connection routing, backups — pehle customer se pehle hi platform project ban jayega. (a) mein ek deployment, ek migration pipeline rehti hai, aur farmer-portal wala scoping pattern pehle se proven hai. `tenantId` baad mein routing key bhi ban sakta hai agar kabhi physical separation chahiye ho. Sabse bada risk — koi filter bhool jana — iska ilaaj step 2 mein hai (wrapper + CI gate + tests).

**Steps, order mein (size ke saath):**

| # | Step | Size | Detail |
|---|---|---|---|
| 1 | `Tenant` model + har tenant-owned model par `tenantId`; global uniques → `@@unique([tenantId, code])` | Large | `Tenant` (id, slug unique, legalName, GSTIN, status). ~35 models par `tenantId` + index. Har globally-`@unique` code composite bane (farmerCode, SKU, orderNumber, batchCode…). `User.email` → `@@unique([tenantId, email])`. Ek Prisma migration; SQLite **aur** Postgres dono par verify karna. |
| 2 | Tenant-resolution middleware + tenant-scoped Prisma client | Large | Subdomain pehle (`<slug>.erp.example.com`), path fallback (`/t/<slug>/`). JWT mein `tenantId`; DB se re-check — Tenant A ka token Tenant B par reject. **Sabse critical:** Prisma wrapper hi eklauta tareeka ho query karne ka — wrapper har query mein `where: {tenantId}` inject kare; `create` mein `tenantId` auto-fill, client-supplied `tenantId` reject; direct `prisma.<model>.` calls par CI grep gate fail kare. |
| 3 | Tenant-aware onboarding + pehla admin per tenant | Medium | Tenant banao → pehla Admin user → password-setup link (existing reset flow reuse). Transactional hona chahiye (tenant + admin + default settings, ya kuch nahi). Farmer registration / portal-access request tenant stamp kare. Tenant sirf platform admin bana sakta hai. |
| 4 | Per-tenant settings / pricing / GST / roles | Medium | `SystemSetting` PK `[tenantId, key]` bane; `PricingVersion` per tenant; code generators tenant ke andar count karein (`FARM-001` har tenant mein restart). Invoice hamesha **us tenant ke** `seller.*` settings se bane. Roles ke naam global rahen, assignment per tenant. Custom roles v1 mein mat banao. |
| 5 | Existing demo data ka migration | Medium | Default tenant banao, saari existing rows usko assign karo, **phir demo users (`@dairyos.enterprise`) aur SAMPLE seller details delete/mark karo**. Seed tenant-aware banao (`--tenant <slug>`), bina flag ke chalne se mana kare agar tenants hain. Pehle prod ki copy par chalakar row counts verify karo. |
| 6 | Tests per tenant | Medium | Do tenants seed karke assert karo: A ka user B ki ek bhi row na dekh paye (read), B ke farmer/order par GET/PUT/DELETE → **404** (403 nahi — existence leak nahi hona chahiye), forged `tenantId` body mein ignore ho, A ka JWT B par fail, same email dono tenants mein alag admin, pricing/GSTIN change A mein B ko na chhede, dono tenants mein `FARM-001` + same SKU allowed. |
| 7 | Never-shared list — likho + enforce karo | Small | `docs/TENANCY.md` mein: farmer PII + bank/IFSC, collections/payments/settlements, pricing, GSTIN/FSSAI/seller details + invoice sequences, sales/WhatsApp orders, inventory/SKU/stock, cattle/feed/vet records, audit logs, IoT keys/readings, SHG membership, traceability chains, auth/reset tokens, **koi bhi** `SystemSetting` key. Shared sirf: `Tenant` registry + platform-admin accounts. |
| 8 | Per-tenant backups | Medium | Ek physical DB hai to backup **logical** hoga: per-model `where: {tenantId}` export, file `<slug>-<timestamp>`. Restore sirf same/new tenant mein — kabhi A ka dump B mein nahi. Quarterly test karo. |
| 9 | Tenant resolution: subdomain vs path | Small (decision) + Medium (implement) | Prod mein subdomain (`*.erp.example.com` wildcard DNS + wildcard TLS); dev / bina-DNS customers ke liye `/t/<slug>/` path fallback. Login page tenant-aware ho (tenant ka naam/logo dikhe, galat tenant ka user reject ho). |
| 10 | Existing deployment = tenant #1 | Small | Migration default tenant banakar backfill kare — **koi breaking change nahi**, purani URL transition period tak default tenant ki tarah chalti rahe. JWT 8h mein expire hokar `tenantId` ke saath re-issue honge. Rollback = pre-migration DB backup restore. |

**Jo v1 mein NAHI karna:** custom per-tenant roles; Postgres Row-Level Security as primary mechanism (SQLite dev par kaam nahi karta — baad mein second layer ke tor par sochna); separate DB per tenant (sirf tab jab koi bada customer physical separation maange).

---

## (D) Production-readiness checklist — DONE vs PENDING (companies ko dene ke liye)

### DONE ✅ (verify kiya gaya, 2026-12-24)

| Item | Evidence |
|---|---|
| Full production build (R1+R2+R3, D1–D7) | Code-complete; `tsc` clean, build pass, smoke 89/89 (aaj phir run kiya — same result) |
| P0 security fixes | Demo-switch endpoint **deleted** (grep se confirm); CI se plaintext secrets hataye; sales/payment validation hardened — sab abhi bhi in place hain |
| GitHub push 100% + Pages demo live | HEAD `9df6d32` (final cursor PNG verify karke match kiya); demo site live hai |
| Font + glass UI pass | Ek font har jagah, grey text khatam, glass cards + hover pop — pushed HEAD `189f9e15` |
| Offline mode + encrypted cache, portal self-registration, bank-account registry, GST portal numbers (record-only) | D1–D7 verified |
| Payment webhook HMAC + replay guard, JWT rotation/revocation, MFA, lockout, rate limiters | Code mein hain, tests pass |
| **Tenant isolation (§C) — DONE 2026-12-24 (GitHub push PENDING)** | `Tenant` model + `tenantId` on all 39 models (migration 0006, applied to live local DB; 1,264 rows backfilled to default tenant `00000000-0000-0000-0000-000000000001`); tenant-scoped Prisma client + `resolveTenant` middleware (subdomain, then `/t/<slug>/`, else default) + CI scoping gate (`scripts/check_tenant_scoping.sh` pass); platform-admin-only onboarding (`POST /api/v1/tenants`, transactional) + tenant-aware login + MFA first-enrollment (10-min setup token). **Verified Phase 4:** `tsc` clean, build pass, `test:tenant-isolation` **55/55**, live smoke **89/89**, headless browser QA **18/18** (`scripts/qa_tenant_isolation.mjs`, evidence `qa_evidence/tenant-isolation-2026-12-24/`): default-tenant CEO flow (dashboard, 125 farmers, collection 42.5L → ₹1,553, stub settle → Completed), second tenant `qa-globex2` created via onboarding API, its admin set password via the real reset flow, its farmers list EMPTY (0), cross-tenant farmer GET → 404, second-tenant admin cannot create tenants → 403. **Honest caveats (still open, not blockers for the code itself):** (a) Postgres-specific behaviour unverified — this VM is SQLite-only, migration 0006 was written portable (standard DDL, no SQLite-only statements) but never applied to Postgres; G4 rehearsal still open. (b) **No MFA UI**: the login page has no enrolment/TOTP flow, so a real (non-demo) admin cannot sign in through the UI alone — enrolment + TOTP sign-in work via the API only (verified in the browser session). (c) `vite dev` proxy did not forward `/t/<slug>/api/...` — fixed in Phase 4 (`vite.config.ts`); production serves the API directly so it was unaffected. (d) The dashboard shows illustrative demo figures (e.g. Processing 6,010 L) even for a brand-new empty tenant — pre-existing hardcoded demo bits, §D item 15, not a data leak (Farmer Intake correctly 0 L). (e) No `GET /api/v1/sales/orders/:id` route exists, so the cross-tenant order "404" is Express's no-such-route 404, not a scoped-row 404 — the farmer 404 is the genuine scoped proof. |

### PENDING ⏳ — ye sab band kiye bina company ko mat do

**Item 1 (tenant isolation) moved to DONE above, 2026-12-24.** The numbering below is unchanged.

| # | Item | Owner | Status / detail |
|---|---|---|---|
| 2 | **G1 — Payment credentials** | Tecky (decision) | **ON HOLD** — uska faisla (2026-12-21): "Payment abhi hold karo". RazorpayX/Cashfree keys **mat mango** jab tak wo na kahe. Adapters dormant, fail-closed. |
| 3 | **G2 — SMTP + MSG91 credentials** | Tecky | OPEN. Sirf mock se verify hai (28/28). Real mailbox/handset delivery unverified. Side effect: farmer ki pehli portal login ka reset link tab tak admin ko out-of-band dena hoga. |
| 4 | **G3 — CA GST sign-off** | CA (Tecky hire karegi) | OPEN. `docs/GST_CA_CHECKLIST.md` blank hai, sab unchecked; har invoice `gstUnverified: true`. Seller details SAMPLE placeholders hain. |
| 5 | **G4 — Postgres backup/restore rehearsal** | Developer (+ Docker machine) | OPEN — **kabhi run hi nahi hua.** Is VM par Docker/Postgres hai hi nahi; scripts sirf `bash -n` syntax-check hain. Docker machine chahiye. |
| 6 | **G5 — Independent security review** | External reviewer | OPEN. Kisi bahari reviewer ne code nahi dekha. Live se pehle skip mat karo. |
| 7 | **G6 — First-admin provisioning RUN karna** | Developer (first boot par) | OPEN — tool ready aur verified hai, par kisi production DB par run nahi hua (production DB hai hi nahi abhi). |
| 8 | **Hosting / domain / TLS** | Tecky + Developer | OPEN, undecided. Stack plain HTTP :80 serve karta hai; internet ke saamne TLS terminator chahiye. Koi host/domain nahi chuna (`erp.yourdomain.example` placeholder hai). Repo "not deployed anywhere". |
| 9 | **Company onboarding flow** | Developer (+ Tecky decisions) | **PARTLY DONE 2026-12-24.** Tenant onboarding API now exists (platform admin creates tenant + first admin transactionally; admin sets password via the existing reset flow; `docs/TENANCY.md` documents it) and first-admin provisioning is a verified tool. Still OPEN: no public signup / self-service flow, and no standalone task for real seller details (legal name, GSTIN, FSSAI, address, state code) per tenant. |
| 10 | **Real data import** | Developer | OPEN — koi raasta hi nahi hai. Pehla deployment khaali DB banata hai. Real farmers/collections/balances kaise aayenge — manual entry, script, ya spreadsheet import (jo hai hi nahi) — decide karna hoga. |
| 11 | **Scheduled backups (off-host copy)** | Developer | PARTLY OPEN. Scripts hain, par koi cron/systemd timer nahi, off-host copy configure nahi. Abhi backup "koi yaad rakhe" par depend hai. |
| 12 | **Monitoring / alerting** | Developer | OPEN — kuch nahi hai. No uptime check, no log aggregation, no error tracker. Sirf `docker compose logs` documented hai. |
| 13 | **Admin / user guides** | Developer (+ Tecky review) | OPEN — koi end-user ya admin guide nahi hai. Legacy handover manuals history-only hain, bina re-verify kiye follow mat karo. |
| 14 | **PARTIAL API gaps (40)** | Developer | Pagination nahi (20+ list endpoints), hardcoded defaults (cattle/processing/lactoscan), QC certificate fabricated fallback, lactoscan galat-farmer attribution, Gau Seva PUT/DELETE side-effect bug, settings mein unknown keys accept. Company data badhne se pehle fix karo — chhote-medium kaam, ek saath ek pass mein. |
| 15 | **PARTIAL UI gaps (12 pages)** | Developer | Dashboard trends, Control Tower risk cards, Milk Ops timeline + local-only milking, Cattle breeding local data, Reports CSV/date-range, Finance ₹24/unit, Settings Facilities/Integrations tab, Sales ₹42.8L literal — hardcoded/demo bits ko live data se badlo ya saaf "demo" label do. |
| 16 | **AI live karna (optional)** | Tecky (key) + Developer | Bina `GEMINI_API_KEY` ke AI canned hai. Key daalo to live hoga — par key ka kharcha + data-sharing decision Tecky ka hai. |
| 17 | **MISSING endpoints (2)** | Developer | `GET /api/v1/audit/logs` (audit padhne ka API) + user management (`/users`) — dono banao, warna admin users manage hi nahi kar sakta. |
| 18 | **Dead client surface** | Developer | ~20 endpoints ka UI button hi nahi hai (metrics, federation, MFA setup, cattle reproduction/vaccinations, soil/SHG/Bilona mutations…). Ya UI mein lao, ya handover doc mein saaf likho ki ye API-only hain. |
| 19 | **Doc/code mismatch (chhota)** | Developer | **DONE 2026-12-24** — `docs/PAYMENTS.md` §7 gap 2 fixed in the doc: the settle route ignores client-supplied provider fields for live providers (code was already fixed; only the doc was stale). |
| 20 | **Play Store / APK** | Tecky (decision) + Developer | NOT STARTED. PWA hai; Capacitor APK sirf legacy roadmap mein future track hai. Web ERP ke liye blocker nahi hai, par "Play Store par hai" mat kaho. |

**Sequence (kis order mein karo):** Tenant isolation (§C) + G4 rehearsal + hosting/TLS → G2 (SMTP/MSG91) → G3 (CA) → data import + onboarding → G5 security review → G6 first-admin at boot → G1 payment (sirf jab Tecky kahe) → docs/guides + PARTIAL gaps. **G1 payment hold par hai — uske liye keys mat mango.**

---

## (E) Tecky se kya chahiye — decisions / cheezein sirf tum de sakti ho

1. **Tenant model:** ek company = ek tenant (shared DB, §C) — theek hai? Ya koi customer physical separate DB maang raha hai?
2. **Pehla customer kaun?** Handover kis company ko — naam, contact, technical level, GitHub username (repo access ke liye).
3. **Payment:** hold jaari rakho ya RazorpayX/Cashfree chalu karo? (Hold hai to companies ko pehle din se pata hona chahiye ki payout manual/simulated hai.)
4. **Email/SMS provider:** SMTP credentials + MSG91 sender ID + DLT template (G2).
5. **CA kaun?** + real seller details: legal name, GSTIN, FSSAI, address, state code + real GST rates (seed mein SAMPLE placeholders hain).
6. **Hosting:** VPS provider kaunsa, domain kaunsa, domain/DNS kiske paas hai? Wildcard subdomain (`*.erp.example.com`) chahiye hoga tenant ke liye.
7. **Docker machine** G4 rehearsal ke liye (kis machine par Postgres backup/restore rehearsal hogi?).
8. **Security reviewer (G5)** kaun hoga?
9. **First boot par `provision:admin` kaun chalaye** aur kis admin email se? (G6)
10. **Real vs demo data:** seed wale farmers/collections demo data hain — wipe karein ya kisi tenant ko assign karein? Real farmer list kahan se aayegi (self-registration, admin import, ya migration)?
11. **Play Store:** real goal hai ya "someday"? Agar real hai to Play Console account ($25, tumhare naam par), keystore **tum khud** banaogi (agent kabhi nahi banayega), privacy policy kaun likhega?
12. **AI (Gemini) key:** daalni hai ya canned AI hi theek hai? (Key ka kharcha + data Gemini ko jaane ka decision.)
13. **Onboarding:** nayi company khud signup karegi ya tum/platform admin uska tenant banayega?
14. **Pricing/business model:** companies ko ERP kaise dogi — free, subscription, one-time? (Isse hosting + support story decide hogi.)

---

## (F) Parked — abhi NAHI karna

- **Route optimization + travel plans** — Tecky ne 2026-12-24 ko kaha "skip this part for now". Is checklist mein iska koi kaam nahi hai. Jab wo kahegi tab alag se shuru hoga.

---

## Verification (aaj ka run, 2026-12-24)

| Check | Result |
|---|---|
| `npx tsc --noEmit` | PASS, exit 0 |
| `npm run build` | PASS, 4.97s (ek pre-existing >800 kB chunk warning) |
| `bash scripts/live_smoke_check.sh` | PASS — **89 passed / 0 failed** |
| Servers afterwards | Stopped; ports 5000/3000 free |

## Kya verify NAHI ho paya

- G4 (is VM par Docker/Postgres nahi), G2 real delivery (credentials nahi), G3/G5 (bahari CA/reviewer chahiye), G6 (real production DB chahiye), Play Store (kuch hai hi nahi check karne ko).
- Runtime behaviour — audit code padhkar hua hai, live server par har route chalakar nahi (smoke 89/89 alag se hai).
- Prod DB engine/hosting — repo mein `schema.prisma` `sqlite` kehta hai, prod Postgres bataya gaya hai; prod connection string / wildcard-subdomain availability check nahi hui.
- Current deployment ka data live SVKK data hai ya demo — `.db` files kholi nahi gayin; wipe-vs-assign decision Tecky ko confirm karni hai (§E.10).
