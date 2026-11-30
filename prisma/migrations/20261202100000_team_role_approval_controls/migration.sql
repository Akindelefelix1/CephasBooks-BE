ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'FINANCE_MANAGER';
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'SALES_MANAGER';
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'INVENTORY_MANAGER';

ALTER TABLE "ApprovalRequest"
ADD COLUMN "decidedBy" TEXT;

ALTER TABLE "Invoice"
ADD COLUMN "createdById" UUID;

ALTER TABLE "Invoice"
ADD CONSTRAINT "Invoice_createdById_fkey"
FOREIGN KEY ("createdById") REFERENCES "User"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CustomerCreditOverrideApproval"
ADD COLUMN "requestedById" UUID;

ALTER TABLE "CustomerCreditOverrideApproval"
ADD CONSTRAINT "CustomerCreditOverrideApproval_requestedById_fkey"
FOREIGN KEY ("requestedById") REFERENCES "User"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "ApprovalPolicy" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organizationId" UUID NOT NULL,
    "entityType" VARCHAR(24) NOT NULL,
    "allowSelfApproval" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApprovalPolicy_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ApprovalPolicy_organizationId_entityType_key"
ON "ApprovalPolicy"("organizationId", "entityType");

ALTER TABLE "ApprovalPolicy"
ADD CONSTRAINT "ApprovalPolicy_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Bill"
ADD COLUMN "createdBy" TEXT,
ADD COLUMN "approvedBy" TEXT;

ALTER TABLE "Expense"
ADD COLUMN "createdBy" TEXT,
ADD COLUMN "approvedBy" TEXT;

ALTER TABLE "StockAdjustment"
ADD COLUMN "createdBy" TEXT,
ADD COLUMN "approvedBy" TEXT;

ALTER TABLE "PurchaseRequest"
ADD COLUMN "approvedBy" TEXT,
ADD COLUMN "processedBy" TEXT;

ALTER TABLE "SupplierPayment"
ADD COLUMN "processedBy" TEXT;

UPDATE "Bill" b
SET "createdBy" = a."requestedBy"
FROM "ApprovalRequest" a
WHERE a."organizationId" = b."organizationId"
  AND a."entityType" = 'BILL'
  AND a."entityId" = b."id"::TEXT
  AND b."createdBy" IS NULL;

UPDATE "Expense" e
SET "createdBy" = a."requestedBy"
FROM "ApprovalRequest" a
WHERE a."organizationId" = e."organizationId"
  AND a."entityType" = 'EXPENSE'
  AND a."entityId" = e."id"::TEXT
  AND e."createdBy" IS NULL;

UPDATE "Invoice" i
SET "createdById" = u."id"
FROM "ApprovalRequest" a
JOIN "User" u ON lower(u."email") = lower(a."requestedBy")
WHERE a."organizationId" = i."organizationId"
  AND a."entityType" = 'INVOICE'
  AND a."entityId" = i."id"::TEXT
  AND EXISTS (
    SELECT 1 FROM "Membership" m
    WHERE m."userId" = u."id" AND m."organizationId" = i."organizationId"
  )
  AND i."createdById" IS NULL;
