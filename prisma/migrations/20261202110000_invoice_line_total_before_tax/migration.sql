UPDATE "InvoiceItem"
SET "lineTotal" = ROUND("quantity" * "unitPrice", 4);
