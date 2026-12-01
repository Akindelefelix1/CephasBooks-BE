ALTER TABLE "Expense"
ADD COLUMN "taxRateId" UUID,
ADD COLUMN "taxRateVersion" INTEGER,
ADD COLUMN "taxRate" DECIMAL(7,4) NOT NULL DEFAULT 0,
ADD COLUMN "taxName" VARCHAR(100) NOT NULL DEFAULT 'No tax';

UPDATE "Expense"
SET "taxName" = 'Custom tax'
WHERE "taxAmount" > 0;

CREATE INDEX "Expense_taxRateId_idx" ON "Expense"("taxRateId");

ALTER TABLE "Expense"
ADD CONSTRAINT "Expense_taxRateId_fkey"
FOREIGN KEY ("taxRateId") REFERENCES "TaxRate"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
