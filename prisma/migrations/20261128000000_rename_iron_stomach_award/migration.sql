-- The Iron Stomach award became Steady Palate (#14): seasons that ended before then keep their
-- winner under the new key, so the old name doesn't show in the app or in data exports. Its value
-- counted games, which isn't what a Steady Palate value means, so it is dropped. Only an award
-- object is renamed, as the API does when it reads a season
UPDATE "seasons"
SET "awards" = ("awards" - 'ironStomach') || jsonb_build_object('steadyPalate', ("awards" -> 'ironStomach') - 'value')
WHERE jsonb_typeof("awards" -> 'ironStomach') = 'object';
