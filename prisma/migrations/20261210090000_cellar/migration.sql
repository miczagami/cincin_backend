-- The Cellar (cincin_backend#97): a player's rating and note for each bottle, and each retailer link's bid
-- to be the bottle's featured seller. Existing links start with no bid (0). A click outlives its link,
-- now that staff can remove links: it keeps its partner and bottle, for the retailer's bill.

-- DropForeignKey
ALTER TABLE "affiliate_clicks" DROP CONSTRAINT "affiliate_clicks_affiliateLinkId_fkey";

-- AlterTable
ALTER TABLE "affiliate_clicks" ALTER COLUMN "affiliateLinkId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "affiliate_links" ADD COLUMN     "bidCents" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "cellar_entries" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "bottleId" TEXT NOT NULL,
    "rating" INTEGER,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cellar_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "cellar_entries_bottleId_idx" ON "cellar_entries"("bottleId");

-- CreateIndex
CREATE UNIQUE INDEX "cellar_entries_userId_bottleId_key" ON "cellar_entries"("userId", "bottleId");

-- AddForeignKey
ALTER TABLE "cellar_entries" ADD CONSTRAINT "cellar_entries_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cellar_entries" ADD CONSTRAINT "cellar_entries_bottleId_fkey" FOREIGN KEY ("bottleId") REFERENCES "bottles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "affiliate_clicks" ADD CONSTRAINT "affiliate_clicks_affiliateLinkId_fkey" FOREIGN KEY ("affiliateLinkId") REFERENCES "affiliate_links"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- A rating is 1 to 5 glasses, or none
ALTER TABLE "cellar_entries" ADD CONSTRAINT "cellar_entries_rating_check" CHECK ("rating" IS NULL OR ("rating" BETWEEN 1 AND 5));
