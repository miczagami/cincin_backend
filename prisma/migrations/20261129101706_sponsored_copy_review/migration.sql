-- Sponsor copy review (#15, decided on frontend#34, J8): a sponsored tasting's copy starts as a
-- DRAFT and reaches the discovery feed only once a person APPROVES it. Approval must record the
-- ABAC pre-vetting reference, so the database refuses an APPROVED row without one.
CREATE TYPE "SponsoredReviewStatus" AS ENUM ('DRAFT', 'APPROVED');

ALTER TABLE "sponsored_tastings" ADD COLUMN     "abacReference" TEXT,
ADD COLUMN     "reviewStatus" "SponsoredReviewStatus" NOT NULL DEFAULT 'DRAFT';

ALTER TABLE "sponsored_tastings" ADD CONSTRAINT "sponsored_tastings_approved_needs_abac_reference"
  CHECK ("reviewStatus" <> 'APPROVED' OR btrim(coalesce("abacReference", '')) <> '');

-- New sponsored tastings start inactive, so nothing goes live by default.
ALTER TABLE "sponsored_tastings" ALTER COLUMN "isActive" SET DEFAULT false;

-- Existing rows are reviewed, not grandfathered: their copy went live with no review, and their
-- doublePoints flag defaulted to on, so any of them may carry a points or time-limited offer.
-- They all become DRAFT and inactive, and a person approves each one (recording its ABAC
-- reference) and switches it back on. Until then the feed shows no sponsored tastings.
UPDATE "sponsored_tastings" SET "reviewStatus" = 'DRAFT', "isActive" = false;
