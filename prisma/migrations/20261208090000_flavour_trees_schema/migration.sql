-- Priority 10: one flavour tree per drink. Sake joins the drinks; each node gets its level in its
-- drink's tree (origin group, cluster or descriptor) and the lowest taste level that shows it; each
-- game gets the taste level it is played at.
--
-- The new value SAKE is first used by the next migration (the trees): a value added to an enum
-- can't be used until the migration that adds it has committed.
ALTER TYPE "DrinkCategory" ADD VALUE 'SAKE';

CREATE TYPE "FlavourLevel" AS ENUM ('ORIGIN', 'CLUSTER', 'DESCRIPTOR');

CREATE TYPE "TasteMode" AS ENUM ('CASUAL', 'ENTHUSIAST', 'EXPERT');

-- The old single tree, which had no levels, goes: the next migration loads the per-drink trees.
-- Nothing else points at a flavour node yet (guesses and notes do from Priority 11).
DELETE FROM "flavour_nodes";

ALTER TABLE "flavour_nodes" ADD COLUMN "level" "FlavourLevel" NOT NULL,
ADD COLUMN "minMode" "TasteMode" NOT NULL DEFAULT 'CASUAL';

ALTER TABLE "games" ADD COLUMN "tasteMode" "TasteMode" NOT NULL DEFAULT 'CASUAL';
