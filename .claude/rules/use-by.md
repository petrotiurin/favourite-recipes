---
paths:
  - "use-by.json"
  - "docs/use-by.md"
  - "shared/use-by.ts"
  - "shared/use-by-state.ts"
  - "src/lib/use-by-*.ts"
  - "src/lib/made.ts"
  - "src/lib/site-data.ts"
  - "src/islands/UseBy.tsx"
  - "src/islands/RecipeDates.tsx"
  - "src/islands/DateSheet.tsx"
  - "src/islands/WeekCard.tsx"
  - "src/islands/Made.tsx"
  - "src/components/FirstUseBy.astro"
  - "src/components/IngredientList.astro"
  - "src/pages/use-by.astro"
  - "mcp-server/lib/use-by.ts"
  - "mcp-server/api/use-by.ts"
  - "mcp-server/api/made.ts"
  - "mcp-server/workflows/use-by.md"
---

# Use-by dates and frozen items

The design and its reasons are `docs/use-by.md`; read it before changing any of this.

- **The file.** `use-by.json` at the repo root: `{ "delivered": "YYYY-MM-DD", "items": { "<catalogue id>": { "use_by": "YYYY-MM-DD", "frozen": true? } } }`,
  keys sorted. Only the MCP server writes it (`mcp-server/lib/use-by.ts`, `ALLOWED_PATHS`); never hand-edit it. The schema is `shared/use-by.ts` (zod);
  the browser imports only `shared/use-by-state.ts` (no zod): the state of a date (frozen, then expired before today, then soon today or tomorrow) and its words.
- **Writers.** `set_use_by` (agents, `batch_changes`): after a delivery `replace: true` with `delivered` and a date for every item (the file is replaced);
  later, single items. A new `use_by` clears `frozen` unless `frozen: true` comes with it; `frozen: false` keeps the stored date and warns if it has
  passed. Staple and skip catalogue items are refused. `stage_use_by` is the chat's version (a "Use by" tray card, Save now eligible). The site saves
  through `POST /use-by` with each item's `base`; a stored date that moved is a 409 and nothing is saved. With `delivery: true` it takes a whole order's dates
  typed in by hand (`saveDatesByHand`): the first save is a new delivery, today's. An agent's `replace: true` for that same delivery replaces the dates and
  keeps what is frozen (`sameDelivery`).
- **Today** is the browser's own date on the site (`localToday()`; the marks are redrawn on `visibilitychange` and `pageshow`) and Europe/London on
  the server (`homeToday()`). The build never decides "soon" or "expired": it writes `data-use-by` / `data-frozen` and the snowflake only.
- **Where it shows.** Recipe pages in this week or next week (`IngredientList.astro` with `useBy`, `src/lib/use-by-marks.ts`); for a signed-in editor
  `use-by.html` (`src/islands/UseBy.tsx`), the date buttons on a recipe (`RecipeDates.tsx`, on the lines' `data-item`) and the home page's "Use first" line
  (`WeekCard.tsx`), all on `src/lib/use-by-tab.ts` (edits kept per build in `localStorage` under `use-by-saved:<v>` / `use-by-draft:<v>`). Freezing is never a
  step: it works all week. A recipe's **first use-by** (`recipeFirstUseBy` in `src/lib/site-data.ts`, `firstUseBy` in
  `shared/use-by-state.ts`: the soonest date of its lines, frozen and optional ones left out; same week scope) is drawn by `FirstUseBy.astro`
  as a tab on its tile's photo (home, Next week) and beside its calories; the build writes the date and the calendar, the browser the clock,
  dot and words (`markFirstUseBy`). Not on book recipes, the chat's cards or the chat's "what can I make".
- **Made recipes** (`made: true`, "Done" after the steps: `Made.tsx`, `src/lib/made.ts`, `POST /made`) are paler on the home page, have no first use-by, and what only they use leaves
  "Use first" (`madeItems` in `shared/use-by-state.ts`; `recipeUses` in `shared/use-by.ts` is its data, passed to the islands as `uses`).
- **A bad file** only warns: the build carries on without marks (`getUseBy()` in `src/lib/site-data.ts`).
- Try it with `cd mcp-server && npm run dev` after putting a `use-by.json` in the repo (the fakes seed one for the backend).
