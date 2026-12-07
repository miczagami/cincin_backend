# CinCin Backend — Priority 11: Notes, Guesses and Palate Stats on the Flavour Trees

The full changelog (manifest, integration steps, test checklist, exit criteria) is
`documentation/PRIORITY11-CHANGELOG.md` in `cincin_frontend`. Backend summary:

- **Aliases** (`prisma/taxonomy/trees.js`): 242 other words for 165 nodes, e.g. "passion fruit" for
  passionfruit and "oaky" for Oak. Each is unique among its drink's names and aliases (`build.js`
  checks), and never sent with the wheel. A plural needs no alias: "cherries" finds cherry. Spirits
  gains two descriptors, white pepper and dried apricot (379 nodes in all).
- **Migrations**:
  - `20261209090000_flavour_node_links`: `flavour_nodes.aliases`; `flavourNodeId` on `tasting_notes`, `guesses` and `guest_guesses`; `palate_categories.nodeId`. Each is a foreign key with `ON DELETE SET NULL`.
  - `20261209090100_flavour_tree_aliases`: generated from `trees.js`; the trees with their aliases.
  - `20261209090200_flavour_node_backfill`: links existing notes, guesses and drink palate rows by name, in the bottle's own drink's tree. It is re-runnable.
- **`taxonomyService`**:
  - `taxonomyIndex(drink)` reads a tree once, indexed by id, name and alias.
  - `nameKeys` handles plurals.
  - `nodeForNote` finds the node a note is.
  - Autocomplete also matches aliases.
  - The schema detection is gone.
- **Guesses** store their node, right or wrong:
  - a pick stores the node picked;
  - a typed guess stores the node its words name, or else the node of the note it found.
  - Synonyms and plurals score as their node, with no AI call.
- **Notes** store their node when written (`upsertNotes`). The AI is asked for each note's generic
  name from the drink's tree. The offline bottle cache carries each note's node.
- **Palate**:
  - Each guess counts in a node: a right one in its note's node, a wrong one in its own node.
  - Drink rows keep the node.
  - `GET /api/palate/profile` adds `nodeAccuracy` (`[{ drinkType, nodeId, category, accuracy, … }]`), which the profile wheel uses.

Take a manual database backup first: the backfill writes to existing rows.

```bash
npx prisma migrate deploy
```

```bash
npx prisma generate
```

```bash
npm test
```

```bash
npm run test:integration
```

Tests:

- `tests/wheelGuess.test.js`
- `tests/taxonomyTrees.test.js`
- `tests/taxonomyWheel.test.js`
- `tests/palate.test.js`
- `tests/sourceTastingNotes.test.js`
- `tests/integration/flavourTrees.test.js`
