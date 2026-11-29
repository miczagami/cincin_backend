-- doublePoints is retired (#15, decided on frontend#34, J2): sponsored points are a flat bonus,
-- once per player per sponsored bottle, never a multiplier. The flag scored nothing (no points
-- code read it), so retiring it changes no one's score.
--
-- The column stays for one release: migrations run before the new release serves, while the
-- previous one still reads doublePoints, and that release serves again after a rollback. Every
-- tasting reads false, so the previous release shows no double points either. A later release,
-- once this one is live, drops the column.
UPDATE "sponsored_tastings" SET "doublePoints" = false;
ALTER TABLE "sponsored_tastings" ALTER COLUMN "doublePoints" SET DEFAULT false;
