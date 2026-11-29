-- The flat sponsored bonus (#15, decided on frontend#34, J2) is paid once per player per sponsored
-- bottle. One row per (player, bottle) records it, and the unique index stops a second payment,
-- even when two games with the bottle end at the same moment.
-- CreateTable
CREATE TABLE "sponsored_bonuses" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "bottleId" TEXT NOT NULL,
    "gameId" TEXT NOT NULL,
    "sponsoredTastingId" TEXT,
    "points" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sponsored_bonuses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sponsored_bonuses_gameId_idx" ON "sponsored_bonuses"("gameId");

-- CreateIndex
CREATE INDEX "sponsored_bonuses_sponsoredTastingId_idx" ON "sponsored_bonuses"("sponsoredTastingId");

-- CreateIndex
CREATE UNIQUE INDEX "sponsored_bonuses_userId_bottleId_key" ON "sponsored_bonuses"("userId", "bottleId");

-- AddForeignKey
ALTER TABLE "sponsored_bonuses" ADD CONSTRAINT "sponsored_bonuses_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sponsored_bonuses" ADD CONSTRAINT "sponsored_bonuses_bottleId_fkey" FOREIGN KEY ("bottleId") REFERENCES "bottles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sponsored_bonuses" ADD CONSTRAINT "sponsored_bonuses_gameId_fkey" FOREIGN KEY ("gameId") REFERENCES "games"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sponsored_bonuses" ADD CONSTRAINT "sponsored_bonuses_sponsoredTastingId_fkey" FOREIGN KEY ("sponsoredTastingId") REFERENCES "sponsored_tastings"("id") ON DELETE SET NULL ON UPDATE CASCADE;
