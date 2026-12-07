-- Who can find a game's lobby in the open-games search. Every game made before stays PRIVATE: found
-- only by its code, as it was.
CREATE TYPE "GameVisibility" AS ENUM ('PRIVATE', 'CLUB', 'PUBLIC');

ALTER TABLE "games" ADD COLUMN "visibility" "GameVisibility" NOT NULL DEFAULT 'PRIVATE';

CREATE INDEX "games_status_visibility_idx" ON "games"("status", "visibility");
