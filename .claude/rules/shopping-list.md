---
paths:
  - "shopping-list.json"
  - "data/ingredients.json"
  - "data/at-home.json"
  - "src/islands/Shopping.tsx"
  - "src/islands/KitchenCheck.tsx"
  - "src/islands/WeekCard.tsx"
  - "src/islands/NextServings.tsx"
  - "src/lib/week-local.ts"
  - "src/lib/shopping-state.ts"
  - "src/lib/auth.ts"
  - "shared/shopping-quantity.ts"
  - "shared/week-state.ts"
  - "shared/at-home.ts"
  - "src/pages/shopping-list.astro"
  - "src/lib/shopping.ts"
  - "mcp-server/lib/shopping-list.ts"
  - "mcp-server/lib/catalogue.ts"
  - "mcp-server/api/stocktake.ts"
  - "mcp-server/api/servings.ts"
  - "mcp-server/workflows/**"
---

# The shopping list

`shopping-list.html` is its own page. An editor reaches it from the home page's card (`docs/guided-week.md`); there is no link in the header, and the chat and the server's messages link to its URL, so it must stay. It covers **next week's recipes** (`next: true`) only, and is **not computed by the site** but by the MCP server: `update_shopping_list` with `build: true` (`buildShoppingList` in `mcp-server/lib/shopping-list.ts`) adds up next week's recipes from their structured ingredients and the catalogue (each amount converted to the item's shopping unit, scaled to 2 servings, totalled per item with each recipe's share) and commits `shopping-list.json`. The agent only reviews it, with patches on the same call (`edits`: `round_up`, `merge`, `note`, `move`, `rename`, `drop`, `scale`, by catalogue item id), after the server flags what needs judgement; items only optional ingredients need are marked `note: "optional"` and the user is asked once which to leave off. (`sections`, a list the agent combined itself, is also accepted.)

```json
{ "updated": "2026-10-03", "recipes": ["slug-a", "slug-b"], "servings": { "slug-a": 4, "slug-b": 1 },
  "sections": [{ "name": "Fresh produce", "items": [{ "name": "Red onions", "quantity": "3", "note": "optional", "recipes": ["slug-a", "slug-b"], "amounts": { "slug-a": 2, "slug-b": 1 } }] }] }
```

The list is always written for **2 servings of every recipe** (each scaled by 2 / `serves`), so `note` must never contain amounts. An item for several recipes also carries `amounts`: each recipe's share of that 2-serving `quantity` (same unit, adding up to it; the server refuses a multi-recipe item without it). Items for several recipes carry `amounts` for every recipe that measures them (one that only seasons it "to taste" has none). `servings` is the **plan**: how many people each recipe is cooked for this round, set by the agent (`update_shopping_list`'s `servings`, or `set_shopping_servings` to change only the plan, which keeps the items and the stocktake). A recipe the agent doesn't name keeps the previous list's plan, else 4. The page shows the list at the plan, each recipe's share scaled by its servings / 2; an editor changes the plan with the steppers on the Next week page (`src/islands/NextServings.tsx`, one `POST /servings`), until the order is placed. Lists without `servings`/`amounts` count as 4 and scale multi-recipe items by their recipes' average. The page as the build writes it and `get_shopping_list`'s "To buy" are at the planned servings. **The 2-serving base is internal and never shown to agents.** `get_shopping_list`, called with no arguments, returns every amount already scaled to the plan saved on the site (and "To buy" minus the stocktake), headed as final; it never returns the stored file. `override_servings` (one number for every recipe, or `{ slug: n }`) recomputes the answer for other servings, only when the user explicitly asks; nothing is saved. The chat's item table and `get_tray`'s list are at the planned servings too. Agents once doubled a basket by reading the stored 2-serving JSON next to `servings: 4`: keep agent-facing text free of the base. The list is one homogenised list: no per-recipe notes, and each `quantity` is a single number in one metric unit (g, ml or a count; tbsp/tsp are converted and added up, and the server rejects kitchen measures). Recipes keep their own units. The top-level `recipes` is filled in by the server with the slugs the list was built from; the page checks it against next week's recipes to say when it is out of date. Each item's `recipes` is written by the agent: the slugs of the next-week recipes that item is for (the server rejects a slug that isn't in next week, and a next-week recipe no item is for). The page doesn't show them (the list is kept plain); the chat's item table does. The page keeps showing the saved list as-is until the agent saves a new one: changing the weeks, the switch included, never alters or deletes it, so after the switch it still shows the list made for what is now this week. It is blank only when there's no `shopping-list.json`. Never hand-edit `shopping-list.json`; go through the tool.
A share is `null` for a recipe that gives no amount. `optional` (item id -> `keep` / `drop`) holds the answers of the chat's optional items card for this week, so they aren't asked again; the week switch removes it.

## The week (docs/guided-week.md)

- **States** (`shared/week-state.ts`, the same on the site and in `get_shopping_list`'s first line): planned, checked (`stocktake`), ordered (`ordered`), dates in (the delivery day in `use-by.json`). The dates end the order whichever mark is missing or late. No basket or arrival states: the family asked for few.
- **Muse** does the shopping and is told by the user. `mark_ordered` (agents only) once the confirmation email is there; it refuses a day before the list was made. A new list starts without either mark; changing servings keeps both.
- **The home card** (`WeekCard.tsx`) shows only the next job, to a signed-in editor. "Use first" is its own line, whenever there are dates.

## The kitchen check (what's already at home)

`Shopping.tsx` is the check (`KitchenCheck.tsx`) for a signed-in editor while the state is planned, or after "Change what's at home" (`#check`); otherwise a read-only list with what's at home taken off, and, once checked, the message for Muse with Claude as the backup. Keep it plain, as in the prototype: a count as the heading, one line, one button, hairline rows by place (Fridge & fresh, Cupboard, Freezer) and aisle with the ingredient's icon (`FoodIcon.tsx`, `images/ingredients/`), no boxes, ticks, tabs or servings.

It opens from a **guess** (`guessHave` in `shared/at-home.ts`, worked out by the build): shelf aisles as they were last time, or at home if never asked; the rest needs buying, unless answered earlier in the same week. The memory is `data/at-home.json` (catalogue id -> `{ have, on }`), written in the commit that saves the answers. The guess is **never used** until Done: until then agents are told the kitchen isn't checked. Unsaved answers stay in the browser (`shopping-check:<version>`).

Done POSTs every item to `/stocktake` (`mcp-server/api/stocktake.ts`), which checks the Supabase token and `EDITORS`, then commits:

```json
{ "stocktake": "2026-10-18T10:00:00.000Z",
  "sections": [{ "name": "Fresh produce", "items": [{ "name": "Lemons", "quantity": "4", "have": 2 }, { "name": "Parsley", "have": true }] }] }
```

`have: true` means enough at home; a number is the amount at home in the item's own unit. It is absolute, so it isn't rescaled when the plan changes. Items (name + quantity) that don't match the stored list are a 409, so an old page can't write onto a new list. Items mentioned in the chat (`stage_stocktake`) set `have` without `stocktake`: that isn't a check.

**Saved but not deployed:** what this browser saved (the check, servings, typed-in dates) shows at once on every page through `src/lib/week-local.ts`, for at most half an hour or until the build has it. Sign-in is the store in `src/lib/auth.ts` (Supabase Auth: email + password, or an email code; the button is in the header of the home and Next week pages, and on this one). Setting it up is in `mcp-server/README.md` → "Setup".
