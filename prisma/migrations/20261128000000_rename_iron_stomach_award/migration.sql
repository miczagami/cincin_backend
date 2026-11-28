-- The Iron Stomach award became Steady Palate (#14): seasons that ended before then keep their
-- winner under the new key, so the old name doesn't show in the app or in data exports
UPDATE "seasons"
SET "awards" = ("awards" - 'ironStomach') || jsonb_build_object('steadyPalate', "awards" -> 'ironStomach')
WHERE "awards" ? 'ironStomach';
