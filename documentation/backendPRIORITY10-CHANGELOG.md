# CinCin Backend — Priority 10: One Flavour Tree per Drink

The full changelog (manifest, integration steps, test checklist, exit criteria and the four trees
for review) is `documentation/PRIORITY10-CHANGELOG.md` in `cincin_frontend`. Backend summary:

- **The trees as data** (`prisma/taxonomy/trees.js`): Wine (the poster's fourteen clusters plus
  Faults), Beer, Spirits and Sake. Each tree runs origin group → cluster (1 point) → descriptor
  (2 points), and each node has the lowest taste level that shows it (CASUAL, ENTHUSIAST or EXPERT).
  `prisma/taxonomy/build.js` checks them and writes the migration that upserts them by stable id.
- **Migrations**:
  - `20261208090000_flavour_trees_schema`: `SAKE`; the `FlavourLevel` and `TasteMode` enums; `FlavourNode.level` and `minMode`; `Game.tasteMode`. The old unlevelled nodes are deleted.
  - `20261208090100_flavour_trees`: the 377 nodes, generated from `trees.js`. Re-runnable; deletes nothing.
- **`taxonomyService`**: the P14 adapter and the column detection are gone. Two functions are new:
  - `nodeNamed(text, drink)` finds the node a typed guess names;
  - `searchNodes(query, { drink, mode })` serves autocomplete.
- **Typed guesses** are matched in the bottle's own drink's tree, as the wheel matches them: a cluster name such as "red fruit" finds any note in it for 1 point. **Palate categories** of wrong guesses are the cluster of the node they name.
- **Autocomplete** (`GET /api/scan/taxonomy/search?q=&drinkType=&mode=`) offers clusters and descriptors of the drink's tree at the game's taste level.
- **Sake** is accepted wherever a drink is: one list in `src/utils/drinks.js`, plus the AI prompts.
- **`tasteMode`** works as follows:
  - `POST /api/games` takes it; an unknown value is a 400, and leaving it out means CASUAL.
  - Game state, lobby state and `game:started` carry it.
  - Offline sync keeps the level, and turns an unknown one into CASUAL.
- **Seed**: no taxonomy any more, as the migrations load it everywhere, production included.

```bash
npx prisma migrate deploy && npx prisma generate
npm test && npm run test:integration
```

Tests: `tests/taxonomyTrees.test.js`, `tests/taxonomyWheel.test.js`, `tests/wheelGuess.test.js`,
`tests/integration/flavourTrees.test.js`, `tests/integration/gameSetupLimits.test.js`.
