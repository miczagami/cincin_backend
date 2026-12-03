-- Consent records (backend#40). Existing players get marketing off and no accepted Terms or
-- Privacy Policy version, so they are asked once the documents are published.

-- CreateEnum
CREATE TYPE "ConsentType" AS ENUM ('terms', 'privacy_policy', 'marketing_email', 'marketing_push', 'biometric_id_check');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "notifMarketingEmail" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "notifMarketingPush" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "privacyVersion" TEXT,
ADD COLUMN     "termsVersion" TEXT;

-- CreateTable
CREATE TABLE "consent_records" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" "ConsentType" NOT NULL,
    "version" TEXT NOT NULL,
    "granted" BOOLEAN NOT NULL,
    "source" TEXT NOT NULL,
    "wording" TEXT,
    "provider" TEXT,
    "region" TEXT,
    "ip" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consent_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "consent_records_userId_type_createdAt_idx" ON "consent_records"("userId", "type", "createdAt");

-- AddForeignKey
ALTER TABLE "consent_records" ADD CONSTRAINT "consent_records_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
