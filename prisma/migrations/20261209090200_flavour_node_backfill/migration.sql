-- Priority 11: link what was played before the flavour trees to their nodes, by name, as the app
-- now links new notes and guesses (taxonomyService.nodeNamed):
--   - a word is matched lowercased and single-spaced, as a node's name or one of its aliases, then
--     with a plural ending taken off ("cherries" → cherry, "peaches" → peach);
--   - only clusters and descriptors of the bottle's own drink's tree, never an origin group;
--   - a tasting note by its own name first, then by its generic name;
--   - a guess by its words, else by the note it found;
--   - a palate category on a drink's row by its name.
-- Rows already linked are left alone, so this can run again. Names and aliases are unique within a
-- drink's tree, so a word names at most one node.

CREATE TEMPORARY TABLE "flavour_words" AS
  SELECT fn."id" AS node_id, d::TEXT AS drink, lower(fn."name") AS word
  FROM "flavour_nodes" fn, unnest(fn."drinkTypes") AS d
  WHERE fn."approved" AND fn."level" IN ('CLUSTER', 'DESCRIPTOR')
  UNION
  SELECT fn."id", d::TEXT, a
  FROM "flavour_nodes" fn, unnest(fn."drinkTypes") AS d, unnest(fn."aliases") AS a
  WHERE fn."approved" AND fn."level" IN ('CLUSTER', 'DESCRIPTOR');

CREATE INDEX ON "flavour_words" (drink, word);

-- Tasting notes: by the note's name (ranks 0-1), then its generic name (ranks 2-3)
WITH texts AS (
  SELECT tn."id", b."category"::TEXT AS drink, 0 AS base, lower(regexp_replace(btrim(tn."note"), '\s+', ' ', 'g')) AS word
  FROM "tasting_notes" tn JOIN "bottles" b ON b."id" = tn."bottleId"
  WHERE tn."flavourNodeId" IS NULL
  UNION ALL
  SELECT tn."id", b."category"::TEXT, 2, lower(regexp_replace(btrim(tn."genericNote"), '\s+', ' ', 'g'))
  FROM "tasting_notes" tn JOIN "bottles" b ON b."id" = tn."bottleId"
  WHERE tn."flavourNodeId" IS NULL AND tn."genericNote" IS NOT NULL
),
keyed AS (
  SELECT "id", drink, base AS rank, word FROM texts
  UNION ALL SELECT "id", drink, base + 1, regexp_replace(word, 'ies$', 'y') FROM texts WHERE word ~ 'ies$'
  UNION ALL SELECT "id", drink, base + 1, regexp_replace(word, 'es$', '') FROM texts WHERE word ~ 'es$'
  UNION ALL SELECT "id", drink, base + 1, regexp_replace(word, 's$', '') FROM texts WHERE word ~ '[^s]s$'
),
best AS (
  SELECT DISTINCT ON (k."id") k."id", w.node_id
  FROM keyed k JOIN "flavour_words" w ON w.drink = k.drink AND w.word = k.word
  ORDER BY k."id", k.rank
)
UPDATE "tasting_notes" tn SET "flavourNodeId" = best.node_id FROM best WHERE tn."id" = best."id";

-- Players' guesses: by their words, then by the note they found
WITH texts AS (
  SELECT g."id", b."category"::TEXT AS drink, lower(regexp_replace(btrim(g."guessText"), '\s+', ' ', 'g')) AS word
  FROM "guesses" g
  JOIN "rounds" r ON r."id" = g."roundId"
  JOIN "games" ga ON ga."id" = r."gameId"
  JOIN "bottles" b ON b."id" = ga."bottleId"
  WHERE g."flavourNodeId" IS NULL AND g."guessText" <> '[auto-skip]'
),
keyed AS (
  SELECT "id", drink, 0 AS rank, word FROM texts
  UNION ALL SELECT "id", drink, 1, regexp_replace(word, 'ies$', 'y') FROM texts WHERE word ~ 'ies$'
  UNION ALL SELECT "id", drink, 1, regexp_replace(word, 'es$', '') FROM texts WHERE word ~ 'es$'
  UNION ALL SELECT "id", drink, 1, regexp_replace(word, 's$', '') FROM texts WHERE word ~ '[^s]s$'
),
best AS (
  SELECT DISTINCT ON (k."id") k."id", w.node_id
  FROM keyed k JOIN "flavour_words" w ON w.drink = k.drink AND w.word = k.word
  ORDER BY k."id", k.rank
)
UPDATE "guesses" g SET "flavourNodeId" = best.node_id FROM best WHERE g."id" = best."id";

UPDATE "guesses" g SET "flavourNodeId" = tn."flavourNodeId"
FROM "tasting_notes" tn
WHERE g."flavourNodeId" IS NULL AND g."tastingNoteId" = tn."id" AND tn."flavourNodeId" IS NOT NULL;

-- Guests' guesses: the same
WITH texts AS (
  SELECT g."id", b."category"::TEXT AS drink, lower(regexp_replace(btrim(g."guessText"), '\s+', ' ', 'g')) AS word
  FROM "guest_guesses" g
  JOIN "rounds" r ON r."id" = g."roundId"
  JOIN "games" ga ON ga."id" = r."gameId"
  JOIN "bottles" b ON b."id" = ga."bottleId"
  WHERE g."flavourNodeId" IS NULL AND g."guessText" <> '[auto-skip]'
),
keyed AS (
  SELECT "id", drink, 0 AS rank, word FROM texts
  UNION ALL SELECT "id", drink, 1, regexp_replace(word, 'ies$', 'y') FROM texts WHERE word ~ 'ies$'
  UNION ALL SELECT "id", drink, 1, regexp_replace(word, 'es$', '') FROM texts WHERE word ~ 'es$'
  UNION ALL SELECT "id", drink, 1, regexp_replace(word, 's$', '') FROM texts WHERE word ~ '[^s]s$'
),
best AS (
  SELECT DISTINCT ON (k."id") k."id", w.node_id
  FROM keyed k JOIN "flavour_words" w ON w.drink = k.drink AND w.word = k.word
  ORDER BY k."id", k.rank
)
UPDATE "guest_guesses" g SET "flavourNodeId" = best.node_id FROM best WHERE g."id" = best."id";

UPDATE "guest_guesses" g SET "flavourNodeId" = tn."flavourNodeId"
FROM "tasting_notes" tn
WHERE g."flavourNodeId" IS NULL AND g."tastingNoteId" = tn."id" AND tn."flavourNodeId" IS NOT NULL;

-- Palate categories, on a drink's rows: by the category's name
WITH texts AS (
  SELECT pc."id", pc."drinkType" AS drink, lower(regexp_replace(btrim(pc."category"), '\s+', ' ', 'g')) AS word
  FROM "palate_categories" pc
  WHERE pc."nodeId" IS NULL AND pc."drinkType" IS NOT NULL
),
keyed AS (
  SELECT "id", drink, 0 AS rank, word FROM texts
  UNION ALL SELECT "id", drink, 1, regexp_replace(word, 'ies$', 'y') FROM texts WHERE word ~ 'ies$'
  UNION ALL SELECT "id", drink, 1, regexp_replace(word, 'es$', '') FROM texts WHERE word ~ 'es$'
  UNION ALL SELECT "id", drink, 1, regexp_replace(word, 's$', '') FROM texts WHERE word ~ '[^s]s$'
),
best AS (
  SELECT DISTINCT ON (k."id") k."id", w.node_id
  FROM keyed k JOIN "flavour_words" w ON w.drink = k.drink AND w.word = k.word
  ORDER BY k."id", k.rank
)
UPDATE "palate_categories" pc SET "nodeId" = best.node_id FROM best WHERE pc."id" = best."id";

DROP TABLE "flavour_words";
