-- DairyOS migration 0004_portal_access_requests — SQLite (local/dev provider).
-- Adds the PortalAccessRequest table for farmer portal-access requests
-- (D6, see docs/PORTAL_ACCESS.md). An existing farmer requests a portal
-- login; approval creates (or links) a Farmer-role User — no Farmer row
-- is created here and no password is stored. Hand-written from
-- prisma/schema.prisma; it must stay in sync with the schema.
-- For PostgreSQL production, apply the same table through the provider
-- switch described in docs/DATABASE.md.

PRAGMA foreign_keys = OFF;

-- CreateTable: PortalAccessRequest
CREATE TABLE "PortalAccessRequest" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "farmerCode" TEXT NOT NULL,
    "farmerName" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "consentText" TEXT NOT NULL,
    "consentVersion" TEXT NOT NULL,
    "consentedAt" DATETIME NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Pending',
    "reviewedBy" TEXT,
    "reviewedAt" DATETIME,
    "rejectionReason" TEXT,
    "linkedUserId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE INDEX "PortalAccessRequest_status_idx" ON "PortalAccessRequest"("status");
CREATE INDEX "PortalAccessRequest_farmerCode_idx" ON "PortalAccessRequest"("farmerCode");
-- At most one Pending request per farmer. A rejected farmer may request
-- again; a duplicate Pending request is refused by the app (409) and by
-- this partial unique index.
CREATE UNIQUE INDEX "PortalAccessRequest_farmerCode_pending_key" ON "PortalAccessRequest"("farmerCode") WHERE "status" = 'Pending';

PRAGMA foreign_keys = ON;
