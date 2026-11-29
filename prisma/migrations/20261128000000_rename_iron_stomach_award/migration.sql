-- The Iron Stomach award became Steady Palate (#14): seasons that ended before then keep their
-- winner under the new key, so the old name doesn't show in the app or in data exports. Its value
-- counted games, which isn't what a Steady Palate value means, so it is dropped. A key that holds
-- no award object (only a hand edit makes one) is dropped too. The API reads seasons the same way
UPDATE "seasons"
SET "awards" = CASE
  WHEN jsonb_typeof("awards" -> 'ironStomach') = 'object'
    THEN ("awards" - 'ironStomach') || jsonb_build_object('steadyPalate', ("awards" -> 'ironStomach') - 'value')
  ELSE "awards" - 'ironStomach'
END
WHERE jsonb_typeof("awards") = 'object' AND "awards" ? 'ironStomach';
