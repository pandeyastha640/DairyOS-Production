-- DairyOS migration 0003_bank_accounts — SQLite (local/dev provider).
-- Adds the BankAccount beneficiary registry (see docs/PAYMENTS.md §5) and
-- records which beneficiary a settlement paid via
-- PaymentSettlement.bankAccountId. Hand-written from prisma/schema.prisma;
-- it must stay in sync with the schema.
-- For PostgreSQL production, apply the same tables/columns through the
-- provider switch described in docs/DATABASE.md.

PRAGMA foreign_keys = OFF;

-- CreateTable: BankAccount
CREATE TABLE "BankAccount" (
    "id" TEXT NOT NULL PRIMARY KEY,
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
    CONSTRAINT "BankAccount_farmerId_fkey" FOREIGN KEY ("farmerId") REFERENCES "Farmer" ("farmerCode") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "BankAccount_farmerId_idx" ON "BankAccount"("farmerId");
CREATE INDEX "BankAccount_farmerId_verificationStatus_isActive_idx" ON "BankAccount"("farmerId", "verificationStatus", "isActive");

-- AlterTable: PaymentSettlement — record which beneficiary was paid.
ALTER TABLE "PaymentSettlement" ADD COLUMN "bankAccountId" TEXT;

PRAGMA foreign_keys = ON;
