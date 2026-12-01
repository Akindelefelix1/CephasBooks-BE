ALTER TABLE "Organization"
ADD COLUMN IF NOT EXISTS "taxJurisdiction" VARCHAR(120);

ALTER TABLE "TaxRate"
ADD COLUMN IF NOT EXISTS "countryCode" CHAR(2) NOT NULL DEFAULT 'NG',
ADD COLUMN IF NOT EXISTS "jurisdiction" VARCHAR(120),
ADD COLUMN IF NOT EXISTS "isDefault" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS "effectiveFrom" DATE NOT NULL DEFAULT DATE '1900-01-01',
ADD COLUMN IF NOT EXISTS "effectiveTo" DATE;

UPDATE "TaxRate" t
SET "countryCode" = o."countryCode"
FROM "Organization" o
WHERE o."id" = t."organizationId";

UPDATE "TaxRate"
SET "effectiveFrom" = CURRENT_DATE
WHERE "effectiveFrom" = DATE '1900-01-01';

ALTER TABLE "TaxRateRevision"
ADD COLUMN IF NOT EXISTS "countryCode" CHAR(2) NOT NULL DEFAULT 'NG',
ADD COLUMN IF NOT EXISTS "jurisdiction" VARCHAR(120),
ADD COLUMN IF NOT EXISTS "description" VARCHAR(500),
ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN IF NOT EXISTS "isDefault" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS "effectiveFrom" DATE NOT NULL DEFAULT DATE '1900-01-01',
ADD COLUMN IF NOT EXISTS "effectiveTo" DATE NOT NULL DEFAULT DATE '1900-01-01';

UPDATE "TaxRateRevision" r
SET "countryCode" = t."countryCode",
    "jurisdiction" = t."jurisdiction",
    "description" = t."description"
FROM "TaxRate" t
WHERE t."id" = r."taxRateId";

CREATE INDEX IF NOT EXISTS "TaxRate_scope_effective_idx"
ON "TaxRate"("organizationId", "countryCode", "jurisdiction", "effectiveFrom");

CREATE UNIQUE INDEX IF NOT EXISTS "TaxRate_one_active_default_per_jurisdiction"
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

UPDATE "TaxRate" t
SET "isDefault" = true
FROM "Organization" o
WHERE o."id" = t."organizationId"
  AND o."countryCode" = 'NG'
  AND t."countryCode" = 'NG'
  AND t."isActive" = true
  AND upper(COALESCE(o."onboardingData"->'tax'->>'vatRegistered', 'YES')) <> 'NO'
  AND t."name" = CASE
    WHEN o."onboardingData"->'tax'->>'salesVatRate' = '0%' THEN 'Zero-Rated'
    WHEN o."onboardingData"->'tax'->>'salesVatRate' = 'Exempt' THEN 'Tax Exempt'
    ELSE 'Standard VAT'
  END
  AND NOT EXISTS (
    SELECT 1 FROM "TaxRate" t2
    WHERE t2."organizationId" = t."organizationId"
      AND t2."countryCode" = 'NG' AND t2."isDefault" = true AND t2."isActive" = true
      AND t2."jurisdiction" IS NULL
      AND t2."id" <> t."id"
  );

ALTER TABLE "TaxRate"
ALTER COLUMN "effectiveFrom" DROP DEFAULT;

ALTER TABLE "TaxRateRevision"
ALTER COLUMN "effectiveFrom" DROP DEFAULT,
ALTER COLUMN "effectiveTo" DROP DEFAULT;
