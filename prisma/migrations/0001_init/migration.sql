-- DairyOS R1 migration 0001_init — SQLite (local/dev provider).
-- Covers the FULL current schema: all 36 models in prisma/schema.prisma
-- (20 original + 16 R1 additions). Hand-written from schema.prisma; it must
-- stay in sync with the schema — regenerate/review it whenever the schema
-- changes. For PostgreSQL production, use docs/DATABASE.md (same tables,
-- provider switched to postgresql; see the notes at the end of that doc).
-- SQLite stores DateTime as DATETIME text and Boolean as 0/1, matching
-- Prisma's SQLite conventions.

PRAGMA foreign_keys = OFF;

-- CreateTable: User
CREATE TABLE "User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL DEFAULT '',
    "role" TEXT NOT NULL DEFAULT 'Operations Manager',
    "mfaEnabled" BOOLEAN NOT NULL DEFAULT false,
    "mfaSecret" TEXT NOT NULL DEFAULT '',
    "farmerCode" TEXT,
    "failedLoginCount" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateTable: Farmer
CREATE TABLE "Farmer" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "farmerCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "village" TEXT NOT NULL,
    "contactNumber" TEXT NOT NULL,
    "cattleCount" INTEGER NOT NULL DEFAULT 0,
    "shgId" TEXT,
    "gausevaStatus" TEXT NOT NULL DEFAULT 'Under Care',
    "nutritionPlan" TEXT NOT NULL DEFAULT '',
    "traceabilityId" TEXT,
    "bankAccount" TEXT NOT NULL DEFAULT '',
    "ifscCode" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'Active',
    "societyId" TEXT DEFAULT 'SOC-ANAND-01',
    "societyName" TEXT DEFAULT 'Anand Primary Milk Society',
    "bmcId" TEXT DEFAULT 'BMC-ANAND-NORTH',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "Farmer_farmerCode_key" ON "Farmer"("farmerCode");
CREATE UNIQUE INDEX "Farmer_contactNumber_key" ON "Farmer"("contactNumber");
CREATE UNIQUE INDEX "Farmer_traceabilityId_key" ON "Farmer"("traceabilityId");

-- CreateTable: Cattle
CREATE TABLE "Cattle" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tagNumber" TEXT NOT NULL,
    "breed" TEXT NOT NULL,
    "ageYears" INTEGER NOT NULL,
    "lactation" INTEGER NOT NULL DEFAULT 1,
    "lactationStage" TEXT NOT NULL DEFAULT 'Mid',
    "milkYieldLPerDay" REAL NOT NULL,
    "feedCostPerDay" REAL NOT NULL,
    "health" TEXT NOT NULL DEFAULT 'Healthy',
    "status" TEXT NOT NULL DEFAULT 'Milking',
    "shedLocation" TEXT NOT NULL,
    "dailyFeedKg" REAL NOT NULL DEFAULT 28.0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "Cattle_tagNumber_key" ON "Cattle"("tagNumber");

-- CreateTable: FeedItem
CREATE TABLE "FeedItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "feedCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "openingStockKg" REAL NOT NULL,
    "purchasedKg" REAL NOT NULL DEFAULT 0,
    "consumedKg" REAL NOT NULL DEFAULT 0,
    "closingStockKg" REAL NOT NULL,
    "unitCostPerKg" REAL NOT NULL,
    "daysRemaining" REAL NOT NULL,
    "reorderLevelKg" REAL NOT NULL,
    "supplier" TEXT NOT NULL DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "FeedItem_feedCode_key" ON "FeedItem"("feedCode");

-- CreateTable: MilkCollectionRecord
CREATE TABLE "MilkCollectionRecord" (
    "id" TEXT NOT NULL PRIMARY KEY,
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
    FOREIGN KEY ("farmerId") REFERENCES "Farmer" ("farmerCode") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "MilkCollectionRecord_collectionCode_key" ON "MilkCollectionRecord"("collectionCode");
CREATE UNIQUE INDEX "MilkCollectionRecord_idempotencyKey_key" ON "MilkCollectionRecord"("idempotencyKey");

-- CreateTable: QualityTestRecord
CREATE TABLE "QualityTestRecord" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "batchNumber" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL,
    "sourceName" TEXT NOT NULL,
    "quantityLitres" REAL NOT NULL,
    "fat" REAL NOT NULL,
    "snf" REAL NOT NULL,
    "clr" REAL NOT NULL,
    "temperatureC" REAL NOT NULL,
    "adulterationTest" TEXT NOT NULL DEFAULT 'Negative',
    "acidityPct" REAL NOT NULL,
    "mbrtHours" REAL NOT NULL,
    "result" TEXT NOT NULL DEFAULT 'PASS',
    "tester" TEXT NOT NULL,
    "testTime" TEXT NOT NULL,
    "rejectionReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "QualityTestRecord_batchNumber_key" ON "QualityTestRecord"("batchNumber");

-- CreateTable: ChillingTank
CREATE TABLE "ChillingTank" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tankCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "capacityLitres" REAL NOT NULL,
    "currentVolumeLitres" REAL NOT NULL,
    "temperatureC" REAL NOT NULL,
    "agitatorStatus" TEXT NOT NULL DEFAULT 'Running',
    "lastCleaned" TEXT NOT NULL DEFAULT '',
    "sensorHealth" TEXT NOT NULL DEFAULT 'Optimal',
    "societyId" TEXT DEFAULT 'SOC-ANAND-01',
    "plantId" TEXT DEFAULT 'PLANT-ANAND-CENTRAL',
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "ChillingTank_tankCode_key" ON "ChillingTank"("tankCode");

-- CreateTable: ProcessingBatch
CREATE TABLE "ProcessingBatch" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "batchId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "pasteurizerLine" TEXT NOT NULL,
    "inputMilkLitres" REAL NOT NULL,
    "inputFatPct" REAL NOT NULL,
    "inputSnfPct" REAL NOT NULL,
    "yieldPercentage" REAL NOT NULL,
    "wastageLitres" REAL NOT NULL,
    "processingCostTotal" REAL NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'In Progress',
    "startTime" TEXT NOT NULL,
    "completionTime" TEXT NOT NULL,
    "operator" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ProcessingBatch_batchId_key" ON "ProcessingBatch"("batchId");

-- CreateTable: ProductMaster
CREATE TABLE "ProductMaster" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sku" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "packSize" TEXT NOT NULL,
    "mrp" REAL NOT NULL,
    "sellingPrice" REAL NOT NULL,
    "productionCost" REAL NOT NULL,
    "currentStockUnits" INTEGER NOT NULL DEFAULT 0,
    "expiryDays" INTEGER NOT NULL DEFAULT 3,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "ProductMaster_sku_key" ON "ProductMaster"("sku");

-- CreateTable: PackagingItem
CREATE TABLE "PackagingItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "itemCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "materialType" TEXT NOT NULL,
    "size" TEXT NOT NULL,
    "openingStock" INTEGER NOT NULL,
    "purchased" INTEGER NOT NULL DEFAULT 0,
    "consumed" INTEGER NOT NULL DEFAULT 0,
    "damaged" INTEGER NOT NULL DEFAULT 0,
    "closingStock" INTEGER NOT NULL,
    "unitCost" REAL NOT NULL,
    "reorderLevel" INTEGER NOT NULL,
    "daysRemaining" REAL NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Sufficient',
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "PackagingItem_itemCode_key" ON "PackagingItem"("itemCode");

-- CreateTable: InventoryItem
CREATE TABLE "InventoryItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sku" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "openingBalance" INTEGER NOT NULL,
    "inward" INTEGER NOT NULL DEFAULT 0,
    "outward" INTEGER NOT NULL DEFAULT 0,
    "closingBalance" INTEGER NOT NULL,
    "unitValue" REAL NOT NULL,
    "totalValue" REAL NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Sufficient',
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "InventoryItem_sku_key" ON "InventoryItem"("sku");

-- CreateTable: DistributionRoute
CREATE TABLE "DistributionRoute" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "routeCode" TEXT NOT NULL,
    "routeName" TEXT NOT NULL,
    "shift" TEXT NOT NULL DEFAULT 'Morning',
    "vehicleNumber" TEXT NOT NULL,
    "driverName" TEXT NOT NULL,
    "distributorName" TEXT NOT NULL,
    "totalDispatchUnits" INTEGER NOT NULL,
    "deliveredUnits" INTEGER NOT NULL DEFAULT 0,
    "returnUnits" INTEGER NOT NULL DEFAULT 0,
    "logisticsCost" REAL NOT NULL,
    "revenueGenerated" REAL NOT NULL,
    "departureTime" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Preparing',
    "stopsCount" INTEGER NOT NULL DEFAULT 5,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "DistributionRoute_routeCode_key" ON "DistributionRoute"("routeCode");

-- CreateTable: SalesOrder
CREATE TABLE "SalesOrder" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderNumber" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "product" TEXT NOT NULL,
    "quantityUnits" INTEGER NOT NULL,
    "unitRate" REAL NOT NULL,
    "totalAmount" REAL NOT NULL,
    "paymentStatus" TEXT NOT NULL DEFAULT 'Pending',
    "fulfillmentStatus" TEXT NOT NULL DEFAULT 'Pending Dispatch',
    "societyId" TEXT DEFAULT 'SOC-ANAND-01',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "SalesOrder_orderNumber_key" ON "SalesOrder"("orderNumber");

-- CreateTable: PaymentTransaction
CREATE TABLE "PaymentTransaction" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "transactionRef" TEXT NOT NULL,
    "recipientName" TEXT NOT NULL,
    "partyType" TEXT NOT NULL,
    "milkLitres" REAL,
    "amount" REAL NOT NULL,
    "paymentDate" TEXT NOT NULL,
    "paymentMethod" TEXT NOT NULL DEFAULT 'Direct Bank IMPS',
    "status" TEXT NOT NULL DEFAULT 'Pending',
    "notes" TEXT NOT NULL DEFAULT '',
    "farmerId" TEXT,
    "collectionId" TEXT,
    "period" TEXT,
    "settlementStatus" TEXT NOT NULL DEFAULT 'Pending',
    "provider" TEXT NOT NULL DEFAULT '',
    "providerRef" TEXT,
    "utr" TEXT,
    "reconciledAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "PaymentTransaction_transactionRef_key" ON "PaymentTransaction"("transactionRef");

-- CreateTable: AuditLogEntry
CREATE TABLE "AuditLogEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "timestamp" TEXT NOT NULL,
    "userName" TEXT NOT NULL,
    "userRole" TEXT NOT NULL,
    "module" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "recordId" TEXT,
    "description" TEXT NOT NULL,
    "financialImpact" TEXT,
    "milkImpactLitres" REAL,
    "severity" TEXT NOT NULL DEFAULT 'info',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable: SystemSetting
CREATE TABLE "SystemSetting" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "value" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable: CattleReproductionRecord
CREATE TABLE "CattleReproductionRecord" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "cattleTag" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "eventDate" TEXT NOT NULL,
    "semenStrawCode" TEXT DEFAULT '',
    "bullBreed" TEXT DEFAULT '',
    "pdStatus" TEXT DEFAULT 'Pending',
    "expectedCalvingDate" TEXT DEFAULT '',
    "inseminatorName" TEXT DEFAULT '',
    "notes" TEXT DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable: VaccinationRecord
CREATE TABLE "VaccinationRecord" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "cattleTag" TEXT NOT NULL,
    "diseaseName" TEXT NOT NULL,
    "vaccinationDate" TEXT NOT NULL,
    "boosterDueDate" TEXT NOT NULL,
    "veterinarianName" TEXT NOT NULL DEFAULT 'Dr. K. V. Patel, BVSc',
    "batchNumber" TEXT NOT NULL DEFAULT 'VAC-2026-904',
    "status" TEXT NOT NULL DEFAULT 'Administered',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable: IoTDevice
CREATE TABLE "IoTDevice" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceCode" TEXT NOT NULL,
    "deviceName" TEXT NOT NULL,
    "societyId" TEXT NOT NULL DEFAULT 'SOC-ANAND-01',
    "deviceType" TEXT NOT NULL,
    "apiKeyHash" TEXT NOT NULL DEFAULT '',
    "ipAddress" TEXT DEFAULT '192.168.1.101',
    "status" TEXT NOT NULL DEFAULT 'Online',
    "lastHeartbeat" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "firmwareVersion" TEXT NOT NULL DEFAULT 'v2.4.1',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "IoTDevice_deviceCode_key" ON "IoTDevice"("deviceCode");

-- CreateTable: PaymentWebhookLog
CREATE TABLE "PaymentWebhookLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "gateway" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payloadJson" TEXT NOT NULL,
    "signatureVerified" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'Processed',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "PaymentWebhookLog_eventId_key" ON "PaymentWebhookLog"("eventId");

-- ---- R1 additions ----

-- CreateTable: PricingVersion
CREATE TABLE "PricingVersion" (
    "version" INTEGER NOT NULL PRIMARY KEY,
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
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable: RefreshToken
CREATE TABLE "RefreshToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tokenHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "RefreshToken_tokenHash_key" ON "RefreshToken"("tokenHash");

-- CreateTable: RevokedToken
CREATE TABLE "RevokedToken" (
    "jti" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable: PasswordResetToken
CREATE TABLE "PasswordResetToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tokenHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "usedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "PasswordResetToken_tokenHash_key" ON "PasswordResetToken"("tokenHash");

-- CreateTable: PaymentAllocation
CREATE TABLE "PaymentAllocation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "paymentId" TEXT NOT NULL,
    "farmerId" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "amount" REAL NOT NULL,
    "collectionId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PaymentAllocation_farmerId_period_idx" ON "PaymentAllocation"("farmerId", "period");
CREATE INDEX "PaymentAllocation_paymentId_idx" ON "PaymentAllocation"("paymentId");

-- CreateTable: PaymentSettlement
CREATE TABLE "PaymentSettlement" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "settlementRef" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "providerRef" TEXT,
    "utr" TEXT,
    "amount" REAL NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Settled',
    "settledAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "PaymentSettlement_settlementRef_key" ON "PaymentSettlement"("settlementRef");
CREATE UNIQUE INDEX "PaymentSettlement_paymentId_key" ON "PaymentSettlement"("paymentId");

-- CreateTable: InventoryMovement
CREATE TABLE "InventoryMovement" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sku" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "reason" TEXT NOT NULL DEFAULT '',
    "refId" TEXT,
    "userName" TEXT NOT NULL DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "InventoryMovement_sku_idx" ON "InventoryMovement"("sku");

-- CreateTable: SoilInput
CREATE TABLE "SoilInput" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "code" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "stockKg" REAL NOT NULL DEFAULT 0,
    "unitCostPerKg" REAL NOT NULL DEFAULT 0,
    "source" TEXT NOT NULL DEFAULT '',
    "batchNo" TEXT NOT NULL DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "SoilInput_code_key" ON "SoilInput"("code");

-- CreateTable: SoilInputSale
CREATE TABLE "SoilInputSale" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "soilInputId" TEXT NOT NULL,
    "quantityKg" REAL NOT NULL,
    "ratePerKg" REAL NOT NULL,
    "totalAmount" REAL NOT NULL,
    "buyer" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'Direct',
    "saleDate" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable: ShgGroup
CREATE TABLE "ShgGroup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "village" TEXT NOT NULL,
    "leaderName" TEXT NOT NULL DEFAULT '',
    "memberCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "ShgGroup_code_key" ON "ShgGroup"("code");

-- CreateTable: ShgMember
CREATE TABLE "ShgMember" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shgId" TEXT NOT NULL,
    "farmerId" TEXT,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL DEFAULT '',
    "role" TEXT NOT NULL DEFAULT 'Member',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "ShgMember_shgId_idx" ON "ShgMember"("shgId");

-- CreateTable: BilonaBatch
CREATE TABLE "BilonaBatch" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "batchCode" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "milkLitres" REAL NOT NULL,
    "gheeKg" REAL NOT NULL DEFAULT 0,
    "method" TEXT NOT NULL DEFAULT 'Bilona',
    "status" TEXT NOT NULL DEFAULT 'In Progress',
    "processingBatchId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "BilonaBatch_batchCode_key" ON "BilonaBatch"("batchCode");

-- CreateTable: TraceabilityEvent
CREATE TABLE "TraceabilityEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "batchCode" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "actor" TEXT NOT NULL DEFAULT '',
    "details" TEXT NOT NULL DEFAULT '',
    "prevHash" TEXT NOT NULL DEFAULT '',
    "hash" TEXT NOT NULL,
    "recordedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "TraceabilityEvent_batchCode_idx" ON "TraceabilityEvent"("batchCode");

-- CreateTable: WhatsappOrder
CREATE TABLE "WhatsappOrder" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderRef" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "product" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'WhatsApp',
    "status" TEXT NOT NULL DEFAULT 'Received',
    "salesOrderId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "WhatsappOrder_orderRef_key" ON "WhatsappOrder"("orderRef");

-- CreateTable: GausevaRecord
CREATE TABLE "GausevaRecord" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "cattleTag" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "eventDate" TEXT NOT NULL,
    "notes" TEXT NOT NULL DEFAULT '',
    "veterinarian" TEXT NOT NULL DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "GausevaRecord_cattleTag_idx" ON "GausevaRecord"("cattleTag");

-- CreateTable: SyncOperation
CREATE TABLE "SyncOperation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "operationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "payloadJson" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Queued',
    "serverRecordId" TEXT,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "SyncOperation_operationId_key" ON "SyncOperation"("operationId");

PRAGMA foreign_keys = ON;
