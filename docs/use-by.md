# Use-by dates and frozen items: design

Status: **built** (December 2026). After each delivery the agent records the use-by date of every item we bought. Recipes
then mark their ingredients as frozen, use soon or past their date, and a new page (first a tab on the shopping page) lets an
editor freeze, unfreeze or change a date. The agent can do the same through the MCP server.

The screens were settled on a design canvas (https://claude.ai/artifact/Knm3rTCd14nikbqTDcAXcH): rows 4 to 6 are the
chosen design, rows 1 to 3 the options turned down.

## Where it sits in the week

It is a separate stage, after the stocktake and the shop:

1. Plan next week and build the shopping list (`plan-recipes`).
2. Stocktake: cross out what's already at home (the At home tab, `/stocktake`).
3. The agent shops at Ocado and the order arrives.
4. **New:** the agent reads each item's use-by date off the Ocado order and saves them in one write.
5. While cooking, recipes show which ingredients are frozen, need using soon or are past their date.

The dates belong to items, not to a week, so it doesn't matter whether the week switch happens before or after the
delivery. `start_next_week` is not touched.

## Storage: `use-by.json`

A new repo file at the root, next to `shopping-list.json`. It is a snapshot of the last delivery, not a record of what's
in the fridge.

```json
{
  "delivered": "2026-12-05",
  "items": {
    "chicken-thighs": { "use_by": "2026-12-09", "frozen": true },
    "coriander":      { "use_by": "2026-12-05" },
    "creme-fraiche":  { "use_by": "2026-12-14" }
  }
}
```

| Rule | Decision |
| --- | --- |
| Key | The catalogue item id (`data/ingredients.json`), the same id recipes use in `item` |
| One entry per item | `use_by` (a plain local date, `YYYY-MM-DD`) and `frozen: true` or nothing |
| Frozen | Yes or no only; no freezing date. The stored `use_by` is kept but stops counting |
| Lifetime | The next delivery replaces the whole file. No pruning, no "used up", no amounts, no several packs |
| Expired items | Kept until the next delivery, so recipes can mark them past their date |
| Which items | Only things that go off: catalogue `staple` and `skip` items are refused |
| Dates | Read exactly from the Ocado order: no estimates, no default shelf life |
| Format | Keys sorted, so a commit's diff shows only what changed |

It is not part of `shopping-list.json` because that file is replaced every time we plan, and the dates must outlive it.
The stocktake stays where it is (`.claude/rules/shopping-list.md`).

### Why a file and not the database

Both the stocktake and the dates stay as repo files.

- **Files give** a complete page on first paint that works when the backend is down, git history for free, and one way
  of doing things for all site data (`CLAUDE.md`: the site is static, the backend is the only writer).
- **Files cost** a commit and a site deploy per save, about a minute before other devices see it. That is fine for one
  delivery, a few freezes and one stocktake a week; the device that saved shows its change at once (`localStorage`).
- **A database (Supabase) would give** instant writes with no deploy, but the browser may only call our backend, so
  every page would fetch at runtime through a new public endpoint, show a loading state and lose the data when the
  backend is down. The build couldn't read it without a second secret outside the backend, and the stocktake would
  need its own link to the list it belongs to.
- **Revisit** if writes become frequent or two people regularly edit the same thing at once. To keep that move cheap,
  all reads go through one loader per data set (`loadUseBy`, `loadShoppingList`).

## Shared code: `shared/use-by.ts`

- The zod schema for `use-by.json`: the source of truth for the file, used by the build and the server.
- `recipeUseBy(ingredients, useBy)`: for one recipe, which lines are frozen and which are dated (optional lines left out).
  It doesn't know what day it is: "use soon" and "past its date" are decided in the browser.

## Backend (`mcp-server/`)

The server stays the only writer. The agent and a signed-in editor both reach `use-by.json` through the same code,
`mcp-server/lib/use-by.ts` (read, validate, merge or replace, serialise, through a `ChangeSet` like every other write).

```
Agent ── set_use_by (MCP) ──┐                              ┌── recipe pages: icons on the lines
                            ├─ lib/use-by.ts ─ use-by.json ─┤   (commit → Pages build)
Editor ── use-by page ──────┘   (checks, merges)            └── use-by page: dates and frozen
          → /use-by
```

### MCP tools

| Tool | What it does |
| --- | --- |
| `set_use_by({ delivered, items, replace: true })` | Saves a new delivery and drops the previous one |
| `set_use_by({ items })` | Patches entries: freeze, unfreeze, or a new date (a new bag from the local shop) |
| `get_use_by` | Lists every item with its date, frozen or not, and the this-week and next-week recipes that use it |

`set_use_by` is also a `batch_changes` action and a tray operation. One call is one commit.

- `item` takes a catalogue id or a name, resolved the same way recipe ingredients are.
- A new `use_by` clears `frozen` unless `frozen: true` comes with it: a new bag is a fresh one.
- `frozen: false` unfreezes and keeps the stored date; the tool warns when that date has passed, so the agent asks for
  a new one.
- **Refused**, with the fix in the message: an unknown item, a `staple` or `skip` item, a malformed date, an entry with
  neither a date nor `frozen`.
- **Warned, not refused:** a date already in the past.

### The `/use-by` endpoint

`mcp-server/api/use-by.ts`, modelled on `api/stocktake.ts`:

- The same CORS check and the same `verifyEditor` (Supabase token, email in `EDITORS`).
- Body: `{ items: [{ item, frozen?, use_by?, base }] }`. Editors can freeze, unfreeze and change dates.
- `base` is the `use_by` the page was built with. If the stored one has changed since (the agent refreshed it), that
  item is refused with 409, so an old page can't overwrite a newer date. Per item, simpler than the stocktake's
  whole-list check.
- The site derives the URL from the backend URL it already has (`STOCKTAKE_API_URL`): no new Actions variable.

### Other backend changes

- Add `^use-by\.json$` to `ALLOWED_PATHS` in `lib/github.ts`.
- A workflow guide, `workflows/use-by.md`, also served as an MCP prompt and by `get_workflow_guide`: open the delivered
  Ocado order, read each product's use-by, match products to catalogue items using the shopping list's names, make one
  `set_use_by` with `replace: true`, then report back, including anything that didn't match. It is separate from
  `ocado-shop` because it happens days later; rules both share go in `workflows/shared/`.

## Site: the recipe page

Each dated ingredient gets one icon in a narrow column on the left of its line, so the icons line up down the list. No
words and no dates on the lines (canvas row 5).

- **Which recipes:** only those in this week or next week (`current` or `next`). A book recipe that uses chicken doesn't
  show this delivery's date.
- **Which lines:** lines whose `item` is in `use-by.json`, optional lines left out.
- **The column** appears only on recipes with at least one dated ingredient, so most of the book looks as it does today.
- **One icon per line:** frozen beats the date; otherwise past its date if the use-by is before today, use soon if it is
  today or tomorrow, nothing if later.
- **The date** is only in the icon's accessible label and tooltip ("Past its use-by (Sat 5 Dec)").

How the page gets the data:

1. `src/lib/site-data.ts` loads `use-by.json` with the shared schema. A missing file means no dates; an invalid one is
   warned about and ignored, like `shopping-list.json`, so a bad file never blocks recipe deploys.
2. `src/components/IngredientList.astro` writes `data-use-by="2026-12-09"` on each dated line, plus `data-frozen` when
   frozen. The snowflake is drawn at build time.
3. A small script compares `data-use-by` with today's date in the reader's browser and draws the clock or the
   past-its-date icon. The page only rebuilds on a commit, so the browser decides what "today" is.
4. A commit to `use-by.json` redeploys the site with no workflow change: `deploy.yml` only ignores `mcp-server/`.

## Site: the first use-by, on tiles and beside the calories

Added after the first version (canvas: https://claude.ai/artifact/4i1UYdfztpBpujngwsEEEj, rows "A, quieter" and "E, minimal"). Each recipe
in this week or next week also shows one date: its **first use-by**, the soonest date among its lines from the delivery. Frozen and
optional lines don't count; when no line counts, nothing is shown.

- **On the tile** (home page, Next week page): a small square tab on the photo's bottom-left corner, in the page's background colour, with
  an icon and the short date ("Mon 7"). Not on the chat's recipe cards.
- **On the recipe page,** beside the calories, on the same line: "35 min · 545 kcal each · [clock] **tomorrow** · 7 Dec". The icon stands
  for "use by", so the words leave it out (the label and tooltip say it: "Use by tomorrow (Mon 7 Dec)"). Past: the dot and "**past** · 5 Dec";
  later: the calendar and "**Wed 9 Dec**".
- **Colour only in the icon:** the clock (`--accent`) for today and tomorrow, the solid dot (`--accent-ink`) once past, else the calendar in
  muted ink. The words keep the meta line's inks.
- **Who decides what:** the build writes `data-first-use-by` with the calendar and the date (right on any day, and without JS); the browser
  swaps the icon and, beside the calories, writes the words against today (`markFirstUseBy` in `src/lib/use-by-marks.ts`).

## Made already

An editor taps **We've made this** after the last step of a recipe of this week (`src/islands/Made.tsx`, `POST /made`; one tap is one save, with Undo in the
same place): `made: true` in the recipe's frontmatter, so the whole family sees it. Ticks under the tiles were tried first: too much clutter on the home page. Leaving this week, or the week switch, drops it.

- **A made recipe** is paler on the home page (photo faded, words in muted ink, no extra mark; a screen reader hears "made this week"), has no first use-by (tile and calories line) and goes after everything still to cook. Its ingredient lines keep their marks: they are
  about the food, not the recipe.
- **An item** leaves "Use first" (home line, use-by page) once every recipe of this week that uses it is made (`madeItems` in `shared/use-by-state.ts`);
  the use-by page lists it under "In recipes you've made". An item no recipe uses stays: nothing says it is gone. Optional lines don't count.
- **Next week's recipes** keep an item only when the delivery was for their list; before that, theirs is still to be bought.
- Still no "used up": it is about a recipe, and says nothing about leftovers.

## Site: changing the dates

The shopping page's Use by tab is gone (`guided-week.md`): dates and the freezer are not a step of the shopping. An editor changes them on `use-by.html`
(`src/islands/UseBy.tsx`: use first, later, in the freezer; a freeze button on every row), reached from the home page's "Use first" line, or from a recipe
(`RecipeDates.tsx`: a button with the day on each dated ingredient). Both open the same sheet (`DateSheet.tsx`) and save through `POST /use-by`, each item with
its `base` date (a stored date that moved since is a 409, nothing saved). Unsaved changes stay in the browser per build. "Add dates yourself" sends a
whole delivery's dates (`{ delivery: true, items }`).

## Icons

Three icons mark an ingredient's state and two serve the tab: stroke SVGs on the 24px grid with a 2px round stroke, in
`src/lib/icons.ts` and the icon table in `design.md`.

| Icon | Meaning | Where | Colour |
| --- | --- | --- | --- |
| Snowflake, "Branched": six arms, a fork two-thirds out on each | Frozen | Recipe lines; the tab's button (filled when frozen) | `--text-muted` |
| Clock outline | Use soon: today or tomorrow | Recipe lines, tab rows | `--accent` |
| Solid dot with "!" | Past its date | Recipe lines, tab rows | `--accent-ink`, white mark |
| Calendar | Opens the date picker | Inside the date button | The button's text colour |

The colours follow `design.md`: colour means something (orange this week, plum drafts, teal next week) and there is no
blue, red or green for state. So the snowflake is muted ink rather than icy blue, and both time icons use the accent.
The past-its-date dot is solid so it is the loudest mark on the list.

## Not in this version

- Tracking what's in the kitchen: "used up", amounts, several packs of one item.
- A freezing date, or estimated shelf lives.
- Use-by on book recipes outside this week and next week, or in the chat's "what can I make" ranking.
- Moving the stocktake or the dates to the database.

## Build checklist

- [x] `shared/use-by.ts`: schema and `recipeUseBy`, with Vitest tests.
- [x] `mcp-server/lib/use-by.ts` and the `ALLOWED_PATHS` entry.
- [x] `set_use_by` and `get_use_by`, the `batch_changes` action and tray operation, with `node --test` tests for the
      refusals and warnings.
- [x] `mcp-server/api/use-by.ts`: auth, CORS, the per-item 409, tested like `stocktake.ts`.
- [x] `workflows/use-by.md`, served as a prompt and by `get_workflow_guide`.
- [x] The `site-data.ts` loader, the `IngredientList.astro` column and the browser script for today's date.
- [x] The Use by tab in `src/islands/Shopping.tsx`: date picker, snowflake toggle, Save.
- [x] Icons in `src/lib/icons.ts`, the `design.md` icon table, styles in `styles/style.css`.
- [x] An e2e test against the fakes in `mcp-server/scripts/fakes.ts`.
- [x] Docs: `.claude/rules/use-by.md`, the layout and docs list in `CLAUDE.md`, the endpoint in `mcp-server/README.md`.
