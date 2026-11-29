-- doublePoints is retired (#15, decided on frontend#34, J2): sponsored points are a flat bonus,
-- once per player per sponsored bottle, never a multiplier. The flag scored nothing (no points
-- code read it), so dropping it changes no one's score.
ALTER TABLE "sponsored_tastings" DROP COLUMN "doublePoints";
