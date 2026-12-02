-- A game two overlapping syncs made twice (before this index) keeps its localId on one copy: the
-- completed one, else the first made
UPDATE "games" SET "offlineLocalId" = NULL WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", ROW_NUMBER() OVER (
      PARTITION BY "hostId", "offlineLocalId"
      ORDER BY ("status" = 'COMPLETED') DESC, "createdAt", "id"
    ) AS "copy"
    FROM "games" WHERE "offlineLocalId" IS NOT NULL
  ) AS "copies" WHERE "copy" > 1
);

-- CreateIndex
CREATE UNIQUE INDEX "games_hostId_offlineLocalId_key" ON "games"("hostId", "offlineLocalId");
