# Our Favourite Recipes

The family's cooking app: the recipe book, this week's and next week's plans, and the shopping list. It has three parts:

1. **The site** (GitHub Pages): generated at build time from `recipes/*.md` and `shopping-list.json` by Astro
   (`astro build`: `src/pages`, `src/components`; TypeScript throughout, Node 24) and deployed as static files to GitHub Pages. **The one hard requirement is that it builds in the
   Pages workflow (GitHub Actions) and is served as static files from GitHub Pages**: no server-side rendering or hosting
   of the site anywhere else.
2. **Client-side JS**: Preact islands in `src/islands/` (search, servings, wake-lock, cook with Claude, the shopping list, sign-in, and the chat in `src/islands/chat/` with its logic in `src/lib/chat/`). Every page is still written to HTML
   by the build; JS may add features that only exist with JS. Dynamic JS is allowed
   (frameworks, a bundler or npm packages too, as long as the build runs in the Pages workflow and the output is static files).
   Links swap pages in place (Astro's ClientRouter fetches the next page's static HTML), keeping the chat alive across pages; scripts run once
   per tab, so per-page code listens to `astro:page-load` (`.claude/rules/site.md`).
   Network calls from the browser go only to **our own backend** (part 3), Supabase Auth and the site's own static files, never
   to third-party APIs directly, and no secrets in the browser: anything that needs a key goes through the backend. **The one exception is
   PostHog** (analytics and session replay, `src/lib/analytics.ts`): the browser talks to PostHog's EU cloud directly, with the project's
   public token, only on builds with the `POSTHOG_KEY` Actions variable. No other third-party calls.
3. **The backend** (`mcp-server/` on Vercel, **not part of the site**; see `mcp-server/CLAUDE.md` and `mcp-server/README.md`):
   the only place with secrets and the only writer to the repo. It serves the MCP tools for agents (`/mcp`), `/stocktake`, `/servings`, `/made`, `/use-by` and
   `/chat` for the site, and holds the validation rules. It never ships anything into `dist/`. Every write is a commit to `main`
   and every commit is a site deploy, so writes are batched.

More context loads when you work in an area: `mcp-server/CLAUDE.md` for the backend, and `.claude/rules/` for the site's
pages and islands (`site.md`), the chat (`chat.md`), the shopping list (`shopping-list.md`) and use-by dates (`use-by.md`).
For the reasoning behind them: `design.md` (UI: read it before changing any page's look or behaviour), `docs/chatbot-design.md`
(the chat), `docs/structured-ingredients.md` (ingredients as data), `docs/parallel-photo-reading.md` (photo reading), `docs/use-by.md` (use-by dates and the freezer), `docs/guided-week.md` (the kitchen check, the order Muse places and the dates, as one home card).

## How new recipes get added

New recipes are added by asking Claude Code, in chat, to add one. **Always use the `add-recipe` skill** (`.claude/skills/add-recipe/SKILL.md`) for this — it has the exact Markdown formatting rules, the ingredient-bolding rule, and the image rules. Don't freehand a recipe file without it.

The other flow is the agent working through the recipes MCP server: **use the `plan-recipes` workflow** when the user hands over screenshots, links and/or names of recipes we already have. They are always for **next week**. If next week already has recipes, it first switches weeks (`start_next_week`), asking via `AskUserQuestion` about each of this week's drafts: liked → promoted, not liked → removed (unless it's planned for next week: kept, with a warning), not tried yet → stays in this week. Then it adds the new ones to next week as drafts (photos come from the source link, else the MCP server generates them with OpenRouter; upload links are only a fallback), adds existing ones to next week, always builds next week's shopping list and finishes with a summary. It uses the MCP tools only, never local files, and sends all its writes in one `batch_changes` call: every commit to `main` is a site deploy, so a call per change floods the Pages workflow. The workflow itself ships with the server: its source is `mcp-server/workflows/plan-recipes.md`, served as the `plan-recipes` MCP prompt and by the `get_workflow_guide` tool (the server's instructions tell agents to call it first). `.claude/skills/plan-recipes/SKILL.md` only points there, so change the flow in the server's file; a server deploy updates it for every client.

**Starting next week** ("start next week", "promote next week", "make next week current", "next week has started") is the **week switch**, never `promote_recipe` on next week's recipes. Agents follow the `start-next-week` workflow (`mcp-server/workflows/start-next-week.md`; its steps live in `workflows/shared/week-switch.md` and are included in plan-recipes too): `preview_next_week`, then a question per draft of this week (Liked / Not for us / Not tried yet, none preselected), then ONE `start_next_week({ drafts })`. The server refuses a switch while any draft of this week has no answer, and every refusal has a code and its fix (the guide's table). In the chat it is the **week switch card**: an editor's empty chat on the home or next-week page opens with "Start next week (n)", the card shows what moves up, what goes back to the book and every draft with the three answers, and "Start the week" stays off until each draft has one.

Shopping at Ocado or Sainsbury's works the same way: the `ocado-shop` and `sainsburys-shop` skills point to the server's guides
(`mcp-server/workflows/ocado-shop.md`, `sainsburys-shop.md`), which shop from `get_shopping_list`. Rules both shops share live once
in `mcp-server/workflows/shared/` and are included into each guide.

**Who shops.** Muse, another agent with our MCP server, does the shopping: the user tells it when the kitchen is checked (the home card's message), it follows the `order` workflow (`mcp-server/workflows/order.md`), fills the basket and stops; the user checks and pays; Muse calls `mark_ordered` once it reads the confirmation email, and records the use-by dates from the delivery emails the day after the delivery. Claude is the backup (the shop skills above). The site's states and rules: `docs/guided-week.md`.

**Use-by dates.** After a delivery, agents follow the `use-by` workflow (the `use-by` skill points to `mcp-server/workflows/use-by.md`): read the use-by dates from the delivery emails and record them in ONE `set_use_by` with `replace: true`. Later changes ("I froze the chicken") are `set_use_by` (agents), `stage_use_by` (chat) or the site (`use-by.html`, or an ingredient on a recipe). Recipes in this week or next week show a clock (use soon), a red dot (past its use-by) or a snowflake (frozen) next to those ingredients, and their first use-by (the soonest of those dates) as a tab on their tile's photo and beside their calories.

## Debugging production

For "why are we getting errors", "what happened in my last chat" and similar, **use the `debug` skill**
(`.claude/skills/debug/`): it reads the chat traces in Langfuse and the Vercel runtime logs
(kept only about an hour on the Hobby plan), and the stored chats and tray in Supabase only when Langfuse isn't enough (Supabase
calls need the user's approval), through the connected MCP servers, read-only, with the project ids and the common
symptoms mapped to their causes (`references/symptoms.md`). Add a symptom there when a new kind of failure turns up.

## Directory layout

```
recipes/            source of truth: one .md file per recipe (frontmatter + body)
images/recipes/     source of truth: one hero image per recipe
images/ingredients/ one icon per catalogue item (<id>.webp, 192px, transparent), for the kitchen check and the list; the MCP server makes a new item's in the commit that adds it
data/ingredients.json the ingredient catalogue: one entry per thing we buy (list name, aisle, shopping unit, conversions, aliases); written by the MCP server
use-by.json         the last delivery's use-by dates and what's frozen, per catalogue item; written by the MCP server (.claude/rules/use-by.md)
data/at-home.json   the last kitchen check's answer per catalogue item, for the next one's guess; written by the MCP server (docs/guided-week.md)
shopping-list.json  the shopping list for next week's recipes, written via the MCP server (.claude/rules/shopping-list.md)
astro.config.ts     Astro: static output, base `/favourite-recipes`, `build.format: "file"`
src/pages/          one page per URL: index, next-week, shopping-list, use-by, recipes/[slug] -> dist/ (index.html, next-week.html, use-by.html, recipes/<slug>.html, shopping-list.html)
src/components/     the page pieces as `.astro` (layout, site bar, tile, ingredient list, week heading)
src/islands/        the interactive parts as Preact `.tsx` islands (.claude/rules/site.md); the chat is `src/islands/chat/` (.claude/rules/chat.md)
src/lib/            site-only helpers (week rules, status, shopping page numbers, the sign-in store, build env) and the chat's logic (`src/lib/chat/`); Vitest tests sit next to the code (`*.test.ts(x)`); `src/content.config.ts` is the recipes collection (frontmatter validated by the zod schema in shared/recipe.ts, every ingredient `item` checked against data/ingredients.json)
styles/style.css    the one stylesheet, imported by the layout (Astro bundles it with a hashed name)
design.md           UI principles: palette tokens, type, the house icon language, shared components
dist/               build output — gitignored, never hand-edit, regenerated every build
shared/             what the site and the backend share: the zod schemas (recipe, catalogue, shopping list, page context, chat events: the source of truth for every data shape) and the logic (ingredient line, quantity formatting, shopping-list reading and amounts); .ts, own package.json, imported by both (docs/typescript-migration.md 4.3, 4.4)
mcp-server/         separate backend on Vercel, TypeScript run by Node 24: /mcp, /stocktake, /servings, /made, /use-by, /chat (not part of the site; mcp-server/CLAUDE.md)
.nvmrc, tsconfig.json, vitest.config.ts   Node 24 (`.nvmrc`, `engines`); strict TypeScript for the site and shared/; Vitest for the site's and shared/'s tests
supabase/           `supabase init` layout: migrations/ (rate limits, chats, the tray, photo buckets, photo_reads), config.toml for `supabase start`
docs/               design docs (chatbot-design.md, structured-ingredients.md, parallel-photo-reading.md, typescript-migration.md: why the site is Astro + TypeScript and how it was built)
.github/workflows/deploy.yml   GitHub Actions: builds and deploys dist/ to GitHub Pages on push to main (ignores mcp-server/ changes)
```

## Build / preview locally

Needs Node 24 (`.nvmrc`; `nvm use`).

```
npm install
npm run dev          # astro dev: live reload; http://localhost:4321/favourite-recipes/
npm run build        # tsc on shared/, astro check, vitest, astro build -> dist/
npx astro preview    # serves the built dist/ under /favourite-recipes/
```

Pages link their files under `/favourite-recipes/`, so `npx serve dist` and opening `dist/index.html` directly don't work (no styles, broken links): use `dev` or `preview`.
`npm test` runs only Vitest (the site's and `shared/`'s tests, next to the code); the backend has its own (`cd mcp-server && npm test`: `tsc -p .` first, then `node --test`).
After an edit (`.claude/settings.json`, PostToolUse hooks), `.claude/hooks/run-site-tests.sh` runs the Vitest tests that cover the edited `src/`, `shared/` or `styles/` file (`vitest related`; all of them for `astro.config.ts`, `vitest.config.ts` or the catalogue) and `.claude/hooks/run-mcp-tests.sh` runs the backend's tests after an edit to `mcp-server/` or to what it uses (`shared/`, `src/lib/chat/clean.ts`, the catalogue); both are silent unless something fails.
The chat, sign-in, stocktake and analytics exist only on a build with the
public variables set (`CHAT_API_URL`, `SUPABASE_URL` + `SUPABASE_ANON_KEY`, `STOCKTAKE_API_URL`, `POSTHOG_KEY`); `cd mcp-server && npm run dev` builds the site with them against fake services.

Run `npm run build` after adding or editing any recipe and sanity-check the new page before committing (`npm run build` fails on a recipe that breaks the schema, naming the file and field).

## Recipe frontmatter schema

(Enforced by the zod schemas in `shared/recipe.ts` (frontmatter, ingredients) and `shared/catalogue.ts`, which the site's build and the backend both use: **they are the source of truth**. The block below is a summary; the `add-recipe` skill's prose follows them too. Change the schema first, then this and the skill.)

```yaml
---
title: Ultimate Chicken Salad
slug: ultimate-chicken-salad       # kebab-case of title
image: /images/recipes/ultimate-chicken-salad.jpg
course: [Lunch]                    # any of: Breakfast, Lunch, Dinner, Snack, Drink
tags: [High Protein]               # optional, free text list
total_mins: 15                     # positive whole number
serves: 2                          # number of people the recipe serves, required (positive whole number)
calories: 195                      # kcal per serving, required (positive whole number) (source's figure, else estimated from ingredients)
scalable: false                    # optional: hides the servings selector (only when the ingredient list already gives per-person amounts)
current: true                      # optional: in THIS week (being cooked now). Top of the home page, under a "This week" heading, sorted by first use-by then meal, kicker = the meal in accent ink.
made: true                         # optional: cooked already this week (an editor's "Done" after its last step, `POST /made`). Only with `current`; leaving the week or the switch drops it. Its tile is paler, its first use-by is hidden, it goes last in this week, and what only made recipes use leaves "Use first".
next: true                         # optional: in NEXT week (being planned). Listed on next-week.html (linked from the home page); the shopping list is built from these.
draft: true                        # optional: not tried yet. Marked only by a line on its recipe page (tiles show the week). Says nothing about the week. Promoting just drops this line.
ingredients:                       # required, always last: the only place a recipe's ingredients live ([] when not recorded yet)
  - { amount: 200, unit: g, name: jasmine rice, item: jasmine-rice }
  - { amount: [2, 3], unit: tbsp, name: red curry paste, item: curry-paste }
  - { name: sesame seeds, note: to serve, optional: true, item: sesame-seeds }
  - { amount: 2, unit: tbsp, name: soy sauce, section: Sauce, item: soy-sauce }
---
```

**Ingredients are data** (`docs/structured-ingredients.md`): `amount` (a number or a range `[min, max]`; none only for "to taste" / "to serve"
in the `note`), `unit` (one of `g, kg, ml, l, tsp, tbsp, cup, clove, can, slice, bunch, sprig, piece, sheet, stick, head, pinch, handful, juice, zest`; none = a count),
`name`, `note`, `optional`, `section` (the part of the dish, e.g. "Sauce": a small heading on the page over that part's lines; a section's lines sit
together, lines without one first; the shopping list ignores it), and `item`: the id of what it's bought as in the **ingredient catalogue**, `data/ingredients.json` (shopping-list name,
aisle, shopping unit, conversions `per`, `aliases`, `staple` / `skip`). The page's ingredient list, the servings selector (`data-qty` written by
`shared/ingredient-line.ts`), "Cook with Claude", `scale_recipe` and the shopping list are all generated from it; nothing parses ingredient text.
The MCP server fills `item` from the name, checks every amount converts, and refuses a write with the
exact fix (set `item`, or send a `catalogue` change with the recipe: `{ add }`, `{ alias }`, `{ set }`; `mcp-server/lib/catalogue.ts`); the build fails on
an unknown `item` or unit. Only the server (or the `add-recipe` skill) writes the catalogue.

New recipes start as drafts (`draft: true`); once the family has cooked one and wants to keep it, it's promoted to a regular recipe (the MCP server's `promote_recipe` tool drops `draft: true`; its weeks don't change). A draft the family didn't like is deleted with the MCP server's `remove_draft` tool (recipe file + photo); it refuses anything that isn't a draft, so regular recipes can't be removed through the server, and it refuses a draft planned for next week (the family keeps those).

**This week and next week.** Two independent flags, neither implied by `draft`: `current: true` is this week (what's being cooked now), `next: true` is next week (what's being planned and shopped for). A recipe can be in this week, next week, both, or neither. The index shows this week at the top (soonest first use-by first, those without one after, then by meal, drafts first in a tie; made recipes last), then "The rest of the book" (alphabetical); the filters are courses only. A heading above the grid says "This week" with a teal "Next week · n →" link to `next-week.html` (or "Next week: not planned"). Next week's recipes are unmarked in the book and listed together only on `next-week.html` (`src/pages/next-week.astro`); a draft that's only in next week isn't on the home page at all (search included) until the switch. The MCP's `list_recipes` orders this week, next week, the rest. `set_week_recipes` adds/removes recipes from a week; `start_next_week` is the switch (next week becomes this week, next week is emptied; every draft of this week needs an answer in `drafts`: liked → promoted, remove → deleted, keep → stays in this week; regular recipes go back to the book unless in `carry_over`); both are agent-driven.

Followed by a Markdown body with `## Instructions` (numbered; the ingredient list is rendered from the frontmatter) and an optional `## Notes`. See the `add-recipe` skill for the exact rules.

The shopping list (`shopping-list.html`) covers next week's recipes only and is built by the MCP server, never by hand: see
`.claude/rules/shopping-list.md`.

## Deployment

GitHub Actions deploys `dist/` to Pages on every push to `main` (`.github/workflows/deploy.yml`). Pull requests run the tests that
cover what they change: `test-site.yml` (tsc on shared/, astro check, Vitest) and `test-backend.yml` (`mcp-server`'s `npm test`), each
with path filters; on `main` the deploy's build runs the site's checks. One-time manual step: in the repo's Settings → Pages, set the source to "GitHub Actions".
