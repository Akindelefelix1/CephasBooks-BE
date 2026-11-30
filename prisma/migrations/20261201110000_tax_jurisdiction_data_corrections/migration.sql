UPDATE "TaxRate"
SET "effectiveFrom" = CURRENT_DATE
WHERE "effectiveFrom" = DATE '1900-01-01';

UPDATE "TaxRate" t
SET "isDefault" = false
FROM "Organization" o
WHERE o."id" = t."organizationId"
  AND o."countryCode" = 'NG'
  AND t."countryCode" = 'NG'
  AND t."jurisdiction" IS NULL
  AND t."name" = 'Standard VAT'
  AND t."rate" = 7.5
  AND t."description" = 'Nigeria standard VAT treatment.'
  AND t."isActive" = true
  AND t."isDefault" = true
  AND (
    upper(COALESCE(o."onboardingData"->'tax'->>'vatRegistered', 'YES')) = 'NO'
    OR COALESCE(o."onboardingData"->'tax'->>'salesVatRate', '7.5%') <> '7.5%'
  );

UPDATE "TaxRate" t
SET "isDefault" = true
FROM "Organization" o
WHERE o."id" = t."organizationId"
  AND o."countryCode" = 'NG'
  AND t."countryCode" = 'NG'
  AND t."jurisdiction" IS NULL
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
      AND t2."countryCode" = 'NG'
      AND t2."isDefault" = true
      AND t2."isActive" = true
      AND t2."jurisdiction" IS NULL
      AND t2."id" <> t."id"
  );
