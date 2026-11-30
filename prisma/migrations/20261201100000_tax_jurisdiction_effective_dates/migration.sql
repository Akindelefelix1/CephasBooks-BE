ALTER TABLE "Organization"
ADD COLUMN "taxJurisdiction" VARCHAR(120);

ALTER TABLE "TaxRate"
ADD COLUMN "countryCode" CHAR(2) NOT NULL DEFAULT 'NG',
ADD COLUMN "jurisdiction" VARCHAR(120),
ADD COLUMN "isDefault" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "effectiveFrom" DATE NOT NULL DEFAULT DATE '1900-01-01',
ADD COLUMN "effectiveTo" DATE;

UPDATE "TaxRate" t
SET "countryCode" = o."countryCode"
FROM "Organization" o
WHERE o."id" = t."organizationId";

ALTER TABLE "TaxRateRevision"
ADD COLUMN "countryCode" CHAR(2) NOT NULL DEFAULT 'NG',
ADD COLUMN "jurisdiction" VARCHAR(120),
ADD COLUMN "description" VARCHAR(500),
ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "isDefault" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "effectiveFrom" DATE NOT NULL DEFAULT DATE '1900-01-01',
ADD COLUMN "effectiveTo" DATE NOT NULL DEFAULT DATE '1900-01-01';

UPDATE "TaxRateRevision" r
SET "countryCode" = t."countryCode",
    "jurisdiction" = t."jurisdiction",
    "description" = t."description"
FROM "TaxRate" t
WHERE t."id" = r."taxRateId";

CREATE INDEX "TaxRate_scope_effective_idx"
ON "TaxRate"("organizationId", "countryCode", "jurisdiction", "effectiveFrom");

CREATE UNIQUE INDEX "TaxRate_one_active_default_per_jurisdiction"
ON "TaxRate"("organizationId", "countryCode", lower(COALESCE("jurisdiction", '')))
WHERE "isDefault" = true AND "isActive" = true;

INSERT INTO "TaxRate"
  ("id", "organizationId", "countryCode", "name", "rate", "description", "isActive", "isDefault", "version", "effectiveFrom", "createdAt", "updatedAt")
SELECT gen_random_uuid(), o."id", 'NG', 'Standard VAT', 7.5,
       'Nigeria standard VAT treatment.', true, false, 1, CURRENT_DATE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Organization" o
WHERE o."countryCode" = 'NG'
  AND NOT EXISTS (
    SELECT 1 FROM "TaxRate" t
    WHERE t."organizationId" = o."id" AND t."name" = 'Standard VAT'
  );

INSERT INTO "TaxRate"
  ("id", "organizationId", "countryCode", "name", "rate", "description", "isActive", "isDefault", "version", "effectiveFrom", "createdAt", "updatedAt")
SELECT gen_random_uuid(), o."id", 'NG', 'Zero-Rated', 0,
       'Nigeria zero-rated VAT treatment.', true, false, 1, CURRENT_DATE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Organization" o
WHERE o."countryCode" = 'NG'
  AND NOT EXISTS (
    SELECT 1 FROM "TaxRate" t
    WHERE t."organizationId" = o."id" AND t."name" = 'Zero-Rated'
  );

INSERT INTO "TaxRate"
  ("id", "organizationId", "countryCode", "name", "rate", "description", "isActive", "isDefault", "version", "effectiveFrom", "createdAt", "updatedAt")
SELECT gen_random_uuid(), o."id", 'NG', 'Tax Exempt', 0,
       'Nigeria VAT-exempt treatment.', true, false, 1, CURRENT_DATE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Organization" o
WHERE o."countryCode" = 'NG'
  AND NOT EXISTS (
    SELECT 1 FROM "TaxRate" t
    WHERE t."organizationId" = o."id" AND t."name" = 'Tax Exempt'
  );

UPDATE "TaxRate"
SET "isDefault" = true
WHERE "countryCode" = 'NG' AND "name" = 'Standard VAT' AND "rate" = 7.5
  AND "isActive" = true
  AND NOT EXISTS (
    SELECT 1 FROM "TaxRate" t2
    WHERE t2."organizationId" = "TaxRate"."organizationId"
      AND t2."countryCode" = 'NG' AND t2."isDefault" = true AND t2."isActive" = true
      AND t2."jurisdiction" IS NULL
      AND t2."id" <> "TaxRate"."id"
  );

ALTER TABLE "TaxRate"
ALTER COLUMN "effectiveFrom" DROP DEFAULT;

ALTER TABLE "TaxRateRevision"
ALTER COLUMN "effectiveFrom" DROP DEFAULT,
ALTER COLUMN "effectiveTo" DROP DEFAULT;
