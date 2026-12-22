-- DairyOS migration 0005_gst_portal_numbers — SQLite (local/dev provider).
-- Adds record-only fields for GST portal-issued numbers on SalesOrder
-- (D7, see docs/GST_CA_CHECKLIST.md §5). The ERP generates no e-way bill
-- number and no e-invoice IRN / acknowledgement number: a Finance
-- Manager / CEO / Admin records the number the GST portal issued, and
-- the ERP stores it verbatim so the invoice payload and the PDF can show
-- it. All five columns are nullable, so existing orders are unaffected.
-- Hand-written from prisma/schema.prisma; it must stay in sync with the
-- schema.
-- For PostgreSQL production, apply the same columns through the provider
-- switch described in docs/DATABASE.md.

PRAGMA foreign_keys = OFF;

-- AlterTable: SalesOrder — portal-issued GST numbers (record-only).
ALTER TABLE "SalesOrder" ADD COLUMN "ewayBillNo" TEXT;
ALTER TABLE "SalesOrder" ADD COLUMN "ewayBillDate" TEXT;
ALTER TABLE "SalesOrder" ADD COLUMN "einvoiceIrn" TEXT;
ALTER TABLE "SalesOrder" ADD COLUMN "einvoiceAckNo" TEXT;
ALTER TABLE "SalesOrder" ADD COLUMN "einvoiceAckDate" TEXT;

PRAGMA foreign_keys = ON;
