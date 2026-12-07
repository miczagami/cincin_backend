-- Priority 11: what points at the flavour trees. A tasting note, a guess (a player's or a guest's)
-- and a palate category (on a drink's row) can each name a node of the bottle's drink's tree; a node
-- can have aliases, other words for it. A node that goes leaves them pointing at nothing.
ALTER TABLE "flavour_nodes" ADD COLUMN     "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "guesses" ADD COLUMN     "flavourNodeId" TEXT;

ALTER TABLE "guest_guesses" ADD COLUMN     "flavourNodeId" TEXT;

ALTER TABLE "palate_categories" ADD COLUMN     "nodeId" TEXT;

ALTER TABLE "tasting_notes" ADD COLUMN     "flavourNodeId" TEXT;

CREATE INDEX "guesses_flavourNodeId_idx" ON "guesses"("flavourNodeId");

CREATE INDEX "guest_guesses_flavourNodeId_idx" ON "guest_guesses"("flavourNodeId");

CREATE INDEX "tasting_notes_flavourNodeId_idx" ON "tasting_notes"("flavourNodeId");

ALTER TABLE "tasting_notes" ADD CONSTRAINT "tasting_notes_flavourNodeId_fkey" FOREIGN KEY ("flavourNodeId") REFERENCES "flavour_nodes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "guesses" ADD CONSTRAINT "guesses_flavourNodeId_fkey" FOREIGN KEY ("flavourNodeId") REFERENCES "flavour_nodes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "guest_guesses" ADD CONSTRAINT "guest_guesses_flavourNodeId_fkey" FOREIGN KEY ("flavourNodeId") REFERENCES "flavour_nodes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "palate_categories" ADD CONSTRAINT "palate_categories_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "flavour_nodes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
