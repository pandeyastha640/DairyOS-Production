-- DairyOS migration 0006_tenant_isolation — Phase 1 tenant isolation.
-- Shared-DB multi-tenancy: a Tenant registry + tenantId on every
-- tenant-owned model; global uniques become composite @@unique([tenantId, ...]).
-- Backfill: the default tenant below is inserted FIRST, and every
-- tenantId column carries DEFAULT '<fixed-id>', so every pre-existing row
-- is assigned to the default tenant. Row counts are unchanged; no data is
-- deleted or rewritten.
-- The DEFAULT is a backfill device only: the Prisma schema declares NO
-- default on tenantId and the server-side tenant wrapper always supplies
-- it explicitly on create. It can be dropped on Postgres afterwards with:
--   ALTER TABLE "<table>" ALTER COLUMN "tenantId" DROP DEFAULT;
-- Portable by construction: standard DDL only (ALTER TABLE ADD COLUMN,
-- CREATE/DROP INDEX, and CREATE TABLE / INSERT SELECT / DROP TABLE /
-- RENAME for the four rebuilds). NO SQLite-only statements and NO column
-- is dropped anywhere, and the migration applies with foreign-key
-- enforcement ON — the FK parent (Farmer) is altered in place and never
-- dropped; only pure child tables and the two unreferenced PK-change
-- tables are rebuilt. The DATETIME type names in the four rebuilds are
-- SQLite spellings; the Postgres migration is generated from the schema
-- per docs/DATABASE.md (as 0001 was), not by applying this file verbatim.
-- Default tenant: id 00000000-0000-0000-0000-000000000001, slug 'default',
-- legalName 'Default Tenant'. Phase 5 assigns the demo data to it and then
-- deletes/marks the demo users and SAMPLE seller details.

-- CreateTable: Tenant registry (shared by all tenants).
CREATE TABLE "Tenant" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "slug" TEXT NOT NULL,
    "legalName" TEXT NOT NULL,
    "gstin" TEXT,
    "status" TEXT NOT NULL DEFAULT 'Active',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- Default tenant: every pre-existing row backfills to this tenant.
INSERT INTO "Tenant" ("id", "slug", "legalName", "gstin", "status", "createdAt", "updatedAt")
VALUES ('00000000-0000-0000-0000-000000000001', 'default', 'Default Tenant', NULL, 'Active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

-- Farmer is altered in place (never dropped): it is the FK parent
-- for BankAccount and MilkCollectionRecord, so its composite
-- unique index on (tenantId, farmerCode) must exist before the
-- child rebuilds below.
-- AlterTable: Farmer — add tenantId (backfilled to the default tenant).
ALTER TABLE "Farmer" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "Farmer_tenantId_idx" ON "Farmer"("tenantId");
CREATE UNIQUE INDEX "Farmer_tenantId_farmerCode_key" ON "Farmer"("tenantId", "farmerCode");
DROP INDEX "Farmer_farmerCode_key";
CREATE UNIQUE INDEX "Farmer_tenantId_contactNumber_key" ON "Farmer"("tenantId", "contactNumber");
DROP INDEX "Farmer_contactNumber_key";
CREATE UNIQUE INDEX "Farmer_tenantId_traceabilityId_key" ON "Farmer"("tenantId", "traceabilityId");
DROP INDEX "Farmer_traceabilityId_key";

-- AlterTable: AuditLogEntry — add tenantId (backfilled to the default tenant).
ALTER TABLE "AuditLogEntry" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "AuditLogEntry_tenantId_idx" ON "AuditLogEntry"("tenantId");

-- AlterTable: BilonaBatch — add tenantId (backfilled to the default tenant).
ALTER TABLE "BilonaBatch" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "BilonaBatch_tenantId_idx" ON "BilonaBatch"("tenantId");
CREATE UNIQUE INDEX "BilonaBatch_tenantId_batchCode_key" ON "BilonaBatch"("tenantId", "batchCode");
DROP INDEX "BilonaBatch_batchCode_key";

-- AlterTable: Cattle — add tenantId (backfilled to the default tenant).
ALTER TABLE "Cattle" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "Cattle_tenantId_idx" ON "Cattle"("tenantId");
CREATE UNIQUE INDEX "Cattle_tenantId_tagNumber_key" ON "Cattle"("tenantId", "tagNumber");
DROP INDEX "Cattle_tagNumber_key";

-- AlterTable: CattleReproductionRecord — add tenantId (backfilled to the default tenant).
ALTER TABLE "CattleReproductionRecord" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "CattleReproductionRecord_tenantId_idx" ON "CattleReproductionRecord"("tenantId");

-- AlterTable: ChillingTank — add tenantId (backfilled to the default tenant).
ALTER TABLE "ChillingTank" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "ChillingTank_tenantId_idx" ON "ChillingTank"("tenantId");
CREATE UNIQUE INDEX "ChillingTank_tenantId_tankCode_key" ON "ChillingTank"("tenantId", "tankCode");
DROP INDEX "ChillingTank_tankCode_key";

-- AlterTable: DistributionRoute — add tenantId (backfilled to the default tenant).
ALTER TABLE "DistributionRoute" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "DistributionRoute_tenantId_idx" ON "DistributionRoute"("tenantId");
CREATE UNIQUE INDEX "DistributionRoute_tenantId_routeCode_key" ON "DistributionRoute"("tenantId", "routeCode");
DROP INDEX "DistributionRoute_routeCode_key";

-- AlterTable: FarmerRegistration — add tenantId (backfilled to the default tenant).
ALTER TABLE "FarmerRegistration" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "FarmerRegistration_tenantId_idx" ON "FarmerRegistration"("tenantId");
CREATE UNIQUE INDEX "FarmerRegistration_tenantId_phone_key" ON "FarmerRegistration"("tenantId", "phone");
DROP INDEX "FarmerRegistration_phone_key";

-- AlterTable: FeedItem — add tenantId (backfilled to the default tenant).
ALTER TABLE "FeedItem" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "FeedItem_tenantId_idx" ON "FeedItem"("tenantId");
CREATE UNIQUE INDEX "FeedItem_tenantId_feedCode_key" ON "FeedItem"("tenantId", "feedCode");
DROP INDEX "FeedItem_feedCode_key";

-- AlterTable: GausevaRecord — add tenantId (backfilled to the default tenant).
ALTER TABLE "GausevaRecord" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "GausevaRecord_tenantId_idx" ON "GausevaRecord"("tenantId");

-- AlterTable: InventoryItem — add tenantId (backfilled to the default tenant).
ALTER TABLE "InventoryItem" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "InventoryItem_tenantId_idx" ON "InventoryItem"("tenantId");
CREATE UNIQUE INDEX "InventoryItem_tenantId_sku_key" ON "InventoryItem"("tenantId", "sku");
DROP INDEX "InventoryItem_sku_key";

-- AlterTable: InventoryMovement — add tenantId (backfilled to the default tenant).
ALTER TABLE "InventoryMovement" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "InventoryMovement_tenantId_idx" ON "InventoryMovement"("tenantId");

-- AlterTable: IoTDevice — add tenantId (backfilled to the default tenant).
ALTER TABLE "IoTDevice" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "IoTDevice_tenantId_idx" ON "IoTDevice"("tenantId");
CREATE UNIQUE INDEX "IoTDevice_tenantId_deviceCode_key" ON "IoTDevice"("tenantId", "deviceCode");
DROP INDEX "IoTDevice_deviceCode_key";

-- AlterTable: PackagingItem — add tenantId (backfilled to the default tenant).
ALTER TABLE "PackagingItem" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "PackagingItem_tenantId_idx" ON "PackagingItem"("tenantId");
CREATE UNIQUE INDEX "PackagingItem_tenantId_itemCode_key" ON "PackagingItem"("tenantId", "itemCode");
DROP INDEX "PackagingItem_itemCode_key";

-- AlterTable: PasswordResetToken — add tenantId (backfilled to the default tenant).
ALTER TABLE "PasswordResetToken" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "PasswordResetToken_tenantId_idx" ON "PasswordResetToken"("tenantId");
CREATE UNIQUE INDEX "PasswordResetToken_tenantId_tokenHash_key" ON "PasswordResetToken"("tenantId", "tokenHash");
DROP INDEX "PasswordResetToken_tokenHash_key";

-- AlterTable: PaymentAllocation — add tenantId (backfilled to the default tenant).
ALTER TABLE "PaymentAllocation" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "PaymentAllocation_tenantId_idx" ON "PaymentAllocation"("tenantId");

-- AlterTable: PaymentSettlement — add tenantId (backfilled to the default tenant).
ALTER TABLE "PaymentSettlement" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "PaymentSettlement_tenantId_idx" ON "PaymentSettlement"("tenantId");
CREATE UNIQUE INDEX "PaymentSettlement_tenantId_settlementRef_key" ON "PaymentSettlement"("tenantId", "settlementRef");
DROP INDEX "PaymentSettlement_settlementRef_key";
CREATE UNIQUE INDEX "PaymentSettlement_tenantId_paymentId_key" ON "PaymentSettlement"("tenantId", "paymentId");
DROP INDEX "PaymentSettlement_paymentId_key";

-- AlterTable: PaymentTransaction — add tenantId (backfilled to the default tenant).
ALTER TABLE "PaymentTransaction" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "PaymentTransaction_tenantId_idx" ON "PaymentTransaction"("tenantId");
CREATE UNIQUE INDEX "PaymentTransaction_tenantId_transactionRef_key" ON "PaymentTransaction"("tenantId", "transactionRef");
DROP INDEX "PaymentTransaction_transactionRef_key";

-- AlterTable: PaymentWebhookLog — add tenantId (backfilled to the default tenant).
ALTER TABLE "PaymentWebhookLog" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "PaymentWebhookLog_tenantId_idx" ON "PaymentWebhookLog"("tenantId");
CREATE UNIQUE INDEX "PaymentWebhookLog_tenantId_eventId_key" ON "PaymentWebhookLog"("tenantId", "eventId");
DROP INDEX "PaymentWebhookLog_eventId_key";

-- AlterTable: PortalAccessRequest — add tenantId (backfilled to the default tenant).
ALTER TABLE "PortalAccessRequest" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "PortalAccessRequest_tenantId_idx" ON "PortalAccessRequest"("tenantId");

-- AlterTable: ProcessingBatch — add tenantId (backfilled to the default tenant).
ALTER TABLE "ProcessingBatch" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "ProcessingBatch_tenantId_idx" ON "ProcessingBatch"("tenantId");
CREATE UNIQUE INDEX "ProcessingBatch_tenantId_batchId_key" ON "ProcessingBatch"("tenantId", "batchId");
DROP INDEX "ProcessingBatch_batchId_key";

-- AlterTable: ProductMaster — add tenantId (backfilled to the default tenant).
ALTER TABLE "ProductMaster" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "ProductMaster_tenantId_idx" ON "ProductMaster"("tenantId");
CREATE UNIQUE INDEX "ProductMaster_tenantId_sku_key" ON "ProductMaster"("tenantId", "sku");
DROP INDEX "ProductMaster_sku_key";

-- AlterTable: QualityTestRecord — add tenantId (backfilled to the default tenant).
ALTER TABLE "QualityTestRecord" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "QualityTestRecord_tenantId_idx" ON "QualityTestRecord"("tenantId");
CREATE UNIQUE INDEX "QualityTestRecord_tenantId_batchNumber_key" ON "QualityTestRecord"("tenantId", "batchNumber");
DROP INDEX "QualityTestRecord_batchNumber_key";

-- AlterTable: RefreshToken — add tenantId (backfilled to the default tenant).
ALTER TABLE "RefreshToken" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "RefreshToken_tenantId_idx" ON "RefreshToken"("tenantId");
CREATE UNIQUE INDEX "RefreshToken_tenantId_tokenHash_key" ON "RefreshToken"("tenantId", "tokenHash");
DROP INDEX "RefreshToken_tokenHash_key";

-- AlterTable: RevokedToken — add tenantId (backfilled to the default tenant).
ALTER TABLE "RevokedToken" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "RevokedToken_tenantId_idx" ON "RevokedToken"("tenantId");

-- AlterTable: SalesOrder — add tenantId (backfilled to the default tenant).
ALTER TABLE "SalesOrder" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "SalesOrder_tenantId_idx" ON "SalesOrder"("tenantId");
CREATE UNIQUE INDEX "SalesOrder_tenantId_orderNumber_key" ON "SalesOrder"("tenantId", "orderNumber");
DROP INDEX "SalesOrder_orderNumber_key";

-- AlterTable: ShgGroup — add tenantId (backfilled to the default tenant).
ALTER TABLE "ShgGroup" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "ShgGroup_tenantId_idx" ON "ShgGroup"("tenantId");
CREATE UNIQUE INDEX "ShgGroup_tenantId_code_key" ON "ShgGroup"("tenantId", "code");
DROP INDEX "ShgGroup_code_key";

-- AlterTable: ShgMember — add tenantId (backfilled to the default tenant).
ALTER TABLE "ShgMember" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "ShgMember_tenantId_idx" ON "ShgMember"("tenantId");

-- AlterTable: SoilInput — add tenantId (backfilled to the default tenant).
ALTER TABLE "SoilInput" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "SoilInput_tenantId_idx" ON "SoilInput"("tenantId");
CREATE UNIQUE INDEX "SoilInput_tenantId_code_key" ON "SoilInput"("tenantId", "code");
DROP INDEX "SoilInput_code_key";

-- AlterTable: SoilInputSale — add tenantId (backfilled to the default tenant).
ALTER TABLE "SoilInputSale" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "SoilInputSale_tenantId_idx" ON "SoilInputSale"("tenantId");

-- AlterTable: SyncOperation — add tenantId (backfilled to the default tenant).
ALTER TABLE "SyncOperation" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "SyncOperation_tenantId_idx" ON "SyncOperation"("tenantId");
CREATE UNIQUE INDEX "SyncOperation_tenantId_operationId_key" ON "SyncOperation"("tenantId", "operationId");
DROP INDEX "SyncOperation_operationId_key";

-- AlterTable: TraceabilityEvent — add tenantId (backfilled to the default tenant).
ALTER TABLE "TraceabilityEvent" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "TraceabilityEvent_tenantId_idx" ON "TraceabilityEvent"("tenantId");

-- AlterTable: User — add tenantId (backfilled to the default tenant).
ALTER TABLE "User" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "User_tenantId_idx" ON "User"("tenantId");
CREATE UNIQUE INDEX "User_tenantId_email_key" ON "User"("tenantId", "email");
DROP INDEX "User_email_key";

-- AlterTable: VaccinationRecord — add tenantId (backfilled to the default tenant).
ALTER TABLE "VaccinationRecord" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "VaccinationRecord_tenantId_idx" ON "VaccinationRecord"("tenantId");

-- AlterTable: WhatsappOrder — add tenantId (backfilled to the default tenant).
ALTER TABLE "WhatsappOrder" ADD COLUMN "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001';
CREATE INDEX "WhatsappOrder_tenantId_idx" ON "WhatsappOrder"("tenantId");
CREATE UNIQUE INDEX "WhatsappOrder_tenantId_orderRef_key" ON "WhatsappOrder"("tenantId", "orderRef");
DROP INDEX "WhatsappOrder_orderRef_key";

-- RedefineTable: BankAccount (FK definition / primary key changes).
CREATE TABLE "new_BankAccount" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001',
    "farmerId" TEXT NOT NULL,
    "accountHolderName" TEXT NOT NULL,
    "accountNumber" TEXT NOT NULL,
    "ifscCode" TEXT NOT NULL,
    "verificationStatus" TEXT NOT NULL DEFAULT 'Unverified',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "verifiedBy" TEXT,
    "verifiedAt" DATETIME,
    "rejectionReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "BankAccount_tenantId_farmerId_fkey" FOREIGN KEY ("tenantId", "farmerId") REFERENCES "Farmer" ("tenantId", "farmerCode") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_BankAccount" ("accountHolderName", "accountNumber", "createdAt", "farmerId", "id", "ifscCode", "isActive", "rejectionReason", "updatedAt", "verificationStatus", "verifiedAt", "verifiedBy") SELECT "accountHolderName", "accountNumber", "createdAt", "farmerId", "id", "ifscCode", "isActive", "rejectionReason", "updatedAt", "verificationStatus", "verifiedAt", "verifiedBy" FROM "BankAccount";
DROP TABLE "BankAccount";
ALTER TABLE "new_BankAccount" RENAME TO "BankAccount";
CREATE INDEX "BankAccount_farmerId_idx" ON "BankAccount"("farmerId");
CREATE INDEX "BankAccount_farmerId_verificationStatus_isActive_idx" ON "BankAccount"("farmerId", "verificationStatus", "isActive");
CREATE INDEX "BankAccount_tenantId_idx" ON "BankAccount"("tenantId");

-- RedefineTable: MilkCollectionRecord (FK definition / primary key changes).
CREATE TABLE "new_MilkCollectionRecord" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001',
    "collectionCode" TEXT NOT NULL,
    "farmerId" TEXT NOT NULL,
    "farmerName" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "time" TEXT NOT NULL,
    "shift" TEXT NOT NULL,
    "centre" TEXT NOT NULL,
    "quantityLitres" REAL NOT NULL,
    "fat" REAL NOT NULL,
    "snf" REAL NOT NULL,
    "temperatureC" REAL NOT NULL,
    "quality" TEXT NOT NULL DEFAULT 'PASS',
    "ratePerLitre" REAL NOT NULL,
    "payableAmount" REAL NOT NULL,
    "idempotencyKey" TEXT,
    "period" TEXT NOT NULL DEFAULT '',
    "pricingVersion" INTEGER NOT NULL DEFAULT 1,
    "testedBy" TEXT NOT NULL DEFAULT 'QC Lab Desk',
    "societyId" TEXT DEFAULT 'SOC-ANAND-01',
    "bmcId" TEXT DEFAULT 'BMC-ANAND-NORTH',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MilkCollectionRecord_tenantId_farmerId_fkey" FOREIGN KEY ("tenantId", "farmerId") REFERENCES "Farmer" ("tenantId", "farmerCode") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_MilkCollectionRecord" ("bmcId", "centre", "collectionCode", "createdAt", "date", "farmerId", "farmerName", "fat", "id", "idempotencyKey", "payableAmount", "period", "pricingVersion", "quality", "quantityLitres", "ratePerLitre", "shift", "snf", "societyId", "temperatureC", "testedBy", "time") SELECT "bmcId", "centre", "collectionCode", "createdAt", "date", "farmerId", "farmerName", "fat", "id", "idempotencyKey", "payableAmount", "period", "pricingVersion", "quality", "quantityLitres", "ratePerLitre", "shift", "snf", "societyId", "temperatureC", "testedBy", "time" FROM "MilkCollectionRecord";
DROP TABLE "MilkCollectionRecord";
ALTER TABLE "new_MilkCollectionRecord" RENAME TO "MilkCollectionRecord";
CREATE INDEX "MilkCollectionRecord_tenantId_idx" ON "MilkCollectionRecord"("tenantId");
CREATE UNIQUE INDEX "MilkCollectionRecord_tenantId_collectionCode_key" ON "MilkCollectionRecord"("tenantId", "collectionCode");
CREATE UNIQUE INDEX "MilkCollectionRecord_tenantId_idempotencyKey_key" ON "MilkCollectionRecord"("tenantId", "idempotencyKey");

-- RedefineTable: SystemSetting (FK definition / primary key changes).
CREATE TABLE "new_SystemSetting" (
    "key" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001',
    "value" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL,

    PRIMARY KEY ("tenantId", "key")
);
INSERT INTO "new_SystemSetting" ("key", "updatedAt", "value") SELECT "key", "updatedAt", "value" FROM "SystemSetting";
DROP TABLE "SystemSetting";
ALTER TABLE "new_SystemSetting" RENAME TO "SystemSetting";
CREATE INDEX "SystemSetting_tenantId_idx" ON "SystemSetting"("tenantId");

-- RedefineTable: PricingVersion (FK definition / primary key changes).
CREATE TABLE "new_PricingVersion" (
    "version" INTEGER NOT NULL,
    "tenantId" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001',
    "baseRate" REAL NOT NULL,
    "fatBase" REAL NOT NULL,
    "fatCoeff" REAL NOT NULL,
    "snfBase" REAL NOT NULL,
    "snfCoeff" REAL NOT NULL,
    "failFat" REAL NOT NULL,
    "failSnf" REAL NOT NULL,
    "failTempC" REAL NOT NULL,
    "warnTempC" REAL NOT NULL,
    "warnFat" REAL NOT NULL,
    "effectiveFrom" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("tenantId", "version")
);
INSERT INTO "new_PricingVersion" ("baseRate", "createdAt", "createdBy", "effectiveFrom", "failFat", "failSnf", "failTempC", "fatBase", "fatCoeff", "snfBase", "snfCoeff", "version", "warnFat", "warnTempC") SELECT "baseRate", "createdAt", "createdBy", "effectiveFrom", "failFat", "failSnf", "failTempC", "fatBase", "fatCoeff", "snfBase", "snfCoeff", "version", "warnFat", "warnTempC" FROM "PricingVersion";
DROP TABLE "PricingVersion";
ALTER TABLE "new_PricingVersion" RENAME TO "PricingVersion";
CREATE INDEX "PricingVersion_tenantId_idx" ON "PricingVersion"("tenantId");

-- CreateIndex: Tenant.slug stays globally unique (it is the routing key).
CREATE UNIQUE INDEX "Tenant_slug_key" ON "Tenant"("slug");