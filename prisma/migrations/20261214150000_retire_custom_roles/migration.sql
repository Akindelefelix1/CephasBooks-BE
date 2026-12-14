-- Fold organization-specific access profiles into the existing system-role model.
-- Revoke affected sessions so their next login receives permissions for the mapped role.
UPDATE "Session"
SET "revokedAt" = CURRENT_TIMESTAMP
WHERE "revokedAt" IS NULL
  AND "userId" IN (
    SELECT DISTINCT "userId"
    FROM "Membership"
    WHERE "customRoleId" IS NOT NULL
  );

UPDATE "Membership" AS membership
SET "role" = custom_role."baseRole",
    "customRoleId" = NULL
FROM "CustomRole" AS custom_role
WHERE membership."customRoleId" = custom_role."id";

UPDATE "Membership"
SET "customRoleId" = NULL
WHERE "customRoleId" IS NOT NULL;

DELETE FROM "CustomRole";

ALTER TABLE "Membership" DROP CONSTRAINT "Membership_customRoleId_fkey";
DROP INDEX "Membership_customRoleId_idx";
ALTER TABLE "Membership" DROP COLUMN "customRoleId";
DROP TABLE "CustomRole";
