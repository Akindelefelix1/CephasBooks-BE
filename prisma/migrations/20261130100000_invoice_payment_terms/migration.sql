ALTER TABLE "Invoice"
  ADD COLUMN "paymentTerms" VARCHAR(120) NOT NULL DEFAULT 'Net 30',
  ADD COLUMN "paymentTermsDays" INTEGER NOT NULL DEFAULT 30;

UPDATE "Invoice"
SET
  "paymentTermsDays" = GREATEST(0, "dueDate" - "issueDate"),
  "paymentTerms" = CASE
    WHEN "dueDate" <= "issueDate" THEN 'Due on Receipt'
    ELSE 'Net ' || ("dueDate" - "issueDate")::TEXT
  END;
