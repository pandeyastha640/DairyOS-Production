-- DairyOS migration 0002_farmer_registration — SQLite (local/dev provider).
-- Adds the FarmerRegistration table for public farmer self-registration
-- with recorded consent (see docs/FARMER_REGISTRATION.md). Hand-written
-- from prisma/schema.prisma; it must stay in sync with the schema.
-- For PostgreSQL production, apply the same table through the provider
-- switch described in docs/DATABASE.md.

PRAGMA foreign_keys = OFF;

-- CreateTable: FarmerRegistration
CREATE TABLE "FarmerRegistration" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "village" TEXT NOT NULL,
    "cattleCount" INTEGER NOT NULL DEFAULT 0,
    "consentText" TEXT NOT NULL,
    "consentVersion" TEXT NOT NULL,
    "consentedAt" DATETIME NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Pending',
    "reviewedBy" TEXT,
    "reviewedAt" DATETIME,
    "rejectionReason" TEXT,
    "farmerCode" TEXT,
    "linkedUserId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "FarmerRegistration_phone_key" ON "FarmerRegistration"("phone");
CREATE INDEX "FarmerRegistration_status_idx" ON "FarmerRegistration"("status");

PRAGMA foreign_keys = ON;
