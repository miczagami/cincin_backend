-- CreateEnum
CREATE TYPE "AgeVerifyMethod" AS ENUM ('SELF_DECLARED', 'DOCUMENT_CHECK', 'STAFF');

-- CreateEnum
CREATE TYPE "AgeProofReason" AS ENUM ('DECLARED_UNDER_AGE', 'REPORTED');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "ageProofRequired" "AgeProofReason",
ADD COLUMN     "ageVerifyMethod" "AgeVerifyMethod";

-- Players verified before self-declared ages (ADR 0001): staff marked some verified, and the age
-- check passed for the rest
UPDATE "users" SET "ageVerifyMethod" = 'STAFF'
WHERE "ageVerified" AND "id" IN (
  SELECT "targetId" FROM "staff_actions" WHERE "action" = 'user.mark_age_verified' AND "targetType" = 'user'
);
UPDATE "users" SET "ageVerifyMethod" = 'DOCUMENT_CHECK' WHERE "ageVerified" AND "ageVerifyMethod" IS NULL;
