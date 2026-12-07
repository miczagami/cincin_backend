# CinCin Backend — Priority 14: The Interactive Flavour Wheel

The full changelog (manifest, integration steps, test checklist, exit criteria) is
`documentation/PRIORITY14-CHANGELOG.md` in `cincin_frontend`. Backend summary:

- **`GET /api/taxonomy/wheel?drink=&mode=`** (`src/routes/taxonomy.js`, `src/services/taxonomyService.js`):
  the flavour taxonomy as one tree, drink → origin groups → clusters → descriptors, each node
  `{ id, name, level, colour, children }`. Filtered by drink, `approved`, and `minMode` once P10 adds it;
  ordered by `sortOrder`, then name. Taxonomy only, never bottle or tasting-note data.
  `Cache-Control: public, max-age=3600`, a weak ETag, 304 on `If-None-Match`. Signed in and age-verified.
- **Cluster colours** (`src/utils/wheelColours.js`): stored `FlavourNode.colour`, else the starter
  colour for the cluster's name, else a hash of its id into a fallback palette; fault clusters take the
  fault colours. Every colour reads at WCAG AA with a white or dark label.
- **`flavourNodeId` on guesses** (REST, socket `game:guess`, offline sync): a node valid for the
  bottle's drink resolves the guess directly (cluster: 1 pt, generic; descriptor: 2 pts, specific),
  skipping text and AI matching; an invalid id falls back to today's matching. Stored on the guess
  when P11's `Guess.flavourNodeId` column exists. Results carry `flavourNodeId` on revealed notes and guesses.
- **Migration `20261207090000_flavour_wheel`**: `FlavourNode.colour String?`, `sortOrder Int @default(0)`,
  `updatedAt`. Seed sets `sortOrder` and starter colours where `colour` is null.

```bash
npx prisma migrate deploy && npx prisma generate
npm test
```

Tests: `tests/taxonomyWheel.test.js`, `tests/wheelGuess.test.js`.
