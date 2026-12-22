# GST — CA Verification Checklist (before any live invoice is issued)

> **This ERP's GST output is UNVERIFIED. Do not issue a live invoice from
> it until a Chartered Accountant has signed off every item below.**
> The API returns `gstUnverified: true` on every invoice response and the
> PDF carries the same warning. Nothing in this repo claims GST compliance.

## What the system does today (so the CA knows what to check)

- Seller details and GST rates come from `SystemSetting` keys only — never
  from code. Seeded values are **SAMPLE / UNVERIFIED placeholders**
  (`seller.legalName`, `seller.gstin`, `seller.address`, `seller.contact`,
  `gst.rate.ghee=0.12`, `gst.rate.milk=0.05`, `gst.rate.paneer=0.05`,
  `gst.rate.default=0.05`).
- `GET /api/v1/sales/orders/:id/invoice` treats `order.totalAmount` as the
  **GST-inclusive gross** for a single line: taxable value =
  total ÷ (1 + rate); tax = total − taxable value.
- HSN is derived from the product name: ghee/butter → `0405`, paneer/cheese
  → `0406`, milk powder → `0402`, anything else (milk) → `0401`.
- Intra-state: tax split equally CGST + SGST. Inter-state: full rate as
  IGST. Inter-state applies **only** when both `seller.stateCode`
  (SystemSetting) and the buyer state code (query param `buyerStateCode`)
  are known and differ; otherwise the invoice is treated as intra-state
  and a warning is returned.
- The invoice PDF (`src/services/pdfGenerator.ts`) uses the same
  product-name defaults unless the caller passes the server-computed
  `{ hsnCode, gstRate }`. If a rate is changed in settings, the server
  invoice updates but the PDF fallback does not — reconcile the two.
- The client invoice modal (`GSTInvoiceModal.tsx`) renders the server's
  CGST/SGST or IGST columns and round-off fields from the invoice
  payload (fixed in R2), and shows an e-way bill number only when one
  has been recorded from the GST portal (D7, 2026-12-21) — it never
  invents one. Do not rely on the modal's display for tax figures; rely
  on the API response and the PDF. GST treatment is still UNVERIFIED
  until this checklist is signed.

## Checklist

### 1. GSTIN validity
- [ ] `seller.gstin` in SystemSetting is the business's real, active GSTIN
      (verify on the GST portal: status Active, legal name matches
      `seller.legalName`, state matches the place of business).
- [ ] `seller.legalName`, `seller.address`, `seller.contact` are the
      registered legal details, not the seeded SAMPLE placeholders.
- [ ] `seller.fssaiLicense` is the current FSSAI licence number.
- [ ] `seller.stateCode` / `seller.state` are set (2-digit GST state code
      of the place of supply — required for CGST/SGST vs IGST).
- [ ] Buyer GSTIN, where the buyer is registered: capture it per order
      (`buyerGstin` query param) and confirm the B2B vs B2C treatment.

### 2. HSN codes
- [ ] Confirm each product's HSN: ghee `0405`, paneer `0406`, milk powder
      `0402`, liquid milk `0401` — and confirm the product-name matching
      (`ghee`/`butter`/`paneer`/`cheese`/`powder`) cannot misclassify a
      product (e.g. flavoured milk, curd, butter, cream, skimmed milk
      powder each have their own HSN / rate).
- [ ] Confirm whether 4-digit HSN is sufficient for the business's
      turnover, or whether 6/8-digit HSN is required on the invoice.

### 3. Rate applicability — ghee / milk / paneer
- [ ] Confirm the rate for **ghee** (currently 12% from `gst.rate.ghee`)
      against the current GST rate schedule, including any recent
      notifications.
- [ ] Confirm the rate for **liquid milk** (currently 5% from
      `gst.rate.milk`) — note that fresh (unprocessed, unpackaged) milk is
      exempt in some cases; confirm which milk products are taxable at 5%
      and which are exempt, and whether the ERP must support a 0% / exempt
      line.
- [ ] Confirm the rate for **paneer** (currently 5% from
      `gst.rate.paneer`) — pre-packaged/labelled paneer vs loose paneer
      may differ.
- [ ] Confirm the rate for every other product sold (curd, butter, cream,
      milk powder, vermicompost/biochar if ever invoiced through sales)
      and add/adjust the `gst.rate.*` keys accordingly.
- [ ] Confirm the GST-inclusive pricing assumption: `totalAmount` is
      treated as inclusive of GST. If prices are exclusive, the taxable /
      tax computation must change before invoicing.

### 4. Place of supply — CGST/SGST vs IGST
- [ ] Confirm the seller's state code and that `seller.stateCode` is set.
- [ ] Confirm buyer state is captured on every order (state + state code);
      today it is an optional query param and defaults to intra-state.
- [ ] Confirm the inter-state rule (different state codes → IGST at the
      full rate; same state → CGST + SGST split equally) matches the
      business's actual supplies, including supplies to unregistered
      buyers and exports (if any).
- [ ] Confirm the place-of-supply shown on the invoice and in the PDF
      (the PDF currently says "NOT SPECIFIED — treated as intra-state"
      unless the caller supplies it).

### 5. E-invoicing / e-way bill thresholds
- [ ] Confirm whether the business's aggregate turnover requires
      **e-invoicing** (IRN + QR code) and, if so, that no invoice is
      issued from this ERP until e-invoicing is integrated — the ERP
      generates no IRN and no QR code.
- [ ] Confirm the **e-way bill** threshold (₹50,000 consignment value)
      and process: the ERP generates **no** e-way bill number (the old
      fabricated number was removed) — the number must come from the GST
      portal before dispatch.
- [ ] **Recording portal-issued numbers (D7, record-only):** once a number
      has been obtained from the GST portal, an authorised user (Finance
      Manager, CEO or Admin) may record it on the order via
      `PATCH /api/v1/sales/orders/:id/portal-numbers` (fields
      `ewayBillNo`, `ewayBillDate`, `einvoiceIrn`, `einvoiceAckNo`,
      `einvoiceAckDate`; all optional, nullable). The server stores the
      value verbatim, validates only that it is a non-empty string within
      a max length, and audit-logs the change (`PORTAL_NUMBERS_RECORDED`).
      It **never generates** a number — a value appears on the invoice or
      PDF only because a person typed in the portal-issued one. The
      invoice payload returns the stored values as `portalNumbers`, the
      invoice modal shows them under "Portal-issued numbers (from the GST
      portal — the ERP generates none)" (or "NOT GENERATED — obtain from
      the GST portal" when absent), and the PDF prints a recorded e-way
      bill no. / IRN + ack when present, otherwise the NOT GENERATED line.
      Confirm this record-only flow is acceptable, and that no invoice
      leaves the business with a number that was not actually issued by
      the portal.
- [ ] Confirm invoice numbering: the ERP numbers invoices as
      `INV-<digits of order number>`. Confirm this series is unique,
      sequential, and compliant (no gaps/duplicates, correct financial-year
      handling), and that no two orders can produce the same invoice number.

### 6. Round-off
- [ ] Confirm the rounding treatment: the ERP computes CGST as
      `round(tax/2, 2)` and SGST as `tax − CGST` (so the split sums exactly
      to the tax), and reports `roundOff` as the residual between the
      rounded components and the gross (normally ₹0.00). Whole-rupee
      rounding of the grand total is **not** applied.
- [ ] Confirm whether the grand total should be rounded to the nearest
      rupee under Rule 46 / standard practice, and if so, have the
      rounding rule implemented and re-verified before invoicing.

### 7. Invoice contents (Rule 46, CGST Rules)
- [ ] Confirm the invoice carries every mandatory field: supplier name,
      address, GSTIN; recipient name, address, GSTIN (if registered);
      invoice number and date; HSN; description, quantity, unit price,
      taxable value; rate and amount of CGST/SGST/IGST; total value;
      place of supply; whether tax is payable on reverse charge; signature.
- [ ] Confirm the "Original for Recipient / Duplicate for Transporter /
      Triplicate for Supplier" copy handling matches the business's process.

### 8. Records and filing
- [ ] Confirm how invoices issued from the ERP are recorded for GSTR-1 /
      GSTR-3B (the ERP files nothing — returns must be prepared from the
      invoice records, and the figures reconciled).
- [ ] Confirm the retention / audit trail for issued invoices (the ERP
      stores orders and audit entries; confirm that is sufficient).

## Sign-off

| Item | CA name | Date | Signature / note |
| --- | --- | --- | --- |
| GSTIN + seller details (§1) | | | |
| HSN + rates (§2–3) | | | |
| Place of supply (§4) | | | |
| E-invoicing / e-way bill (§5) | | | |
| Round-off + invoice contents (§6–7) | | | |

**Until this sign-off exists, every invoice from this system is a draft
for internal review — `gstUnverified: true` — and must not be issued to a
customer as a tax invoice.**
