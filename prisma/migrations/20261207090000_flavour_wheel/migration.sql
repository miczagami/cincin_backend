-- Priority 14: the flavour wheel. A cluster's colour (null: the app's starter or fallback colour),
-- the order of siblings on the wheel (0 for every node so far: they keep sorting by name), and when
-- a node last changed, which the wheel's ETag is made from.
ALTER TABLE "flavour_nodes" ADD COLUMN "colour" TEXT;
ALTER TABLE "flavour_nodes" ADD COLUMN "sortOrder" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "flavour_nodes" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
