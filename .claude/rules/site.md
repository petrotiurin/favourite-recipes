---
paths:
  - "src/**"
  - "astro.config.ts"
  - "styles/**"
  - "design.md"
---

# The site's pages and islands

`design.md` holds the UI principles: colour tokens (the orange accent for this week, purple only for drafts, teal only for next
week, no other hues such as green), the house icon language and the shared components. Read it before changing any page's look or
behaviour. Update it only when a principle, a token or a shared component changes; page-specific details (copy, sizes, flows,
states) belong in the code, not there.

The site is built by Astro (`astro build`, in the Pages workflow) and every page is written to HTML at build time; JS may add features
that only exist with JS. The build-time parts are `.astro` and `.ts` files in `src/`, with no browser JS; the interactive parts are Preact islands
(`src/islands/`, below):

- `src/pages/`: one file per URL (`index.astro`, `next-week.astro`, `shopping-list.astro`, `use-by.astro`, `recipes/[slug].astro`; the recipe's Markdown
  body is rendered by Astro's Markdown from the `recipes` collection, `src/content.config.ts`).
- **Links swap pages in place.** `Layout.astro` has Astro's `<ClientRouter fallback="swap" />` (no animation: `transition:animate="none"` on `<html>`):
  a same-site link fetches the next page's static HTML and swaps its `<head>` and `<body>` in, with no full page load; without JS, or when the
  swap can't happen, it is an ordinary page load. Kept across swaps (`transition:persist`): the chat island (`"chat"`) and the sign-in sheet's root
  (`#auth-sheet-root`, `"auth-sheet"`). So:
  - a bundled `<script>` (and `auth-boot.ts`, the reload guard) runs **once per tab**, not once per page: anything per page listens to
    `astro:page-load` (fires on the first load too) or `astro:after-swap` (as `use-by-marks.ts` does);
  - module state lives on across pages: a store that belongs to one page is reset on `astro:before-swap` (as `servings.ts` does);
  - the other islands are unmounted on a swap (Astro's `astro:unmount`) and the new page's hydrate: their effects' cleanups must release what they
    hold (as `WakeLock.tsx` does), since there is no page unload any more;
  - `<body>` is replaced: a class a kept part sets on it is set again after the swap (`chat-open`, `sheet-open`).
- `src/components/`: `Layout.astro` (the shell, the `#page-context` JSON, the bundled stylesheet, the reload-once guard and the ClientRouter), `SiteBar`, `Tile`,
  `WeekHead`, `IngredientList` (the ingredient lines from `shared/ingredient-line.ts`, with their `data-qty`; with `useBy`, given only for recipes in this week or next week, each line gets a `.ub-mark`: the snowflake drawn at build time, the clock or the past-its-date dot by `src/lib/use-by-marks.ts` in the browser, which knows today), `FirstUseBy` (a recipe's first use-by: the tab on a tile's photo, the entry beside the calories; redrawn for today by the same script), `Icon`. Their tests
  (`components.test.ts`) use Astro's Container API and run in the node environment.
- `src/lib/`: site-only helpers (`status.ts` for the week and draft rules, `week.ts` for the home page's order (this week by first use-by, then meal), `shopping.ts` for the
  shopping page's numbers and data, `recipe-text.ts` for the "Cook with Claude" text, `env.ts` for the build's public variables,
  `json.ts`, `site-data.ts` for the recipes and the shopping list, and what the islands use: `icons.ts`, `servings.ts` (the store), `rescale.ts`,
  `tile-filter.ts`, `recipe-list.ts` (the home list's search and course, kept in the history entry, never in the address: analytics records addresses), `back.ts`, `use-layer.ts`, `cook-prompt.ts`, `reload-guard.ts`, `shopping-state.ts` (the shopping list's numbers and what the browser keeps for it), `auth.ts`
  (the sign-in store), `hydrated.ts`), most with a Vitest test next to them (`*.test.ts`).
- `src/islands/`: Preact (`.tsx`, strict). The page is written to HTML with the island's markup in it at build time and the island takes it over in the
  browser (`<astro-island>`; data comes in as props). Each has a test in `islands.test.tsx`, `guided-week.test.tsx`, `signin.test.tsx` or `chat/*.test.tsx` (happy-dom). An island that only fills in the page's own
  markup (servings rescales the `.qty` amounts, search hides tiles) does it with the same ids and classes as before, which the chat reads too.
  - `Search.tsx` (`client:load`): the search box over the home page's tiles, by title, else by ingredient (`data-uses`, written by `Tile.astro`). `ListResult.tsx`: the count in the week
    heading's place and the empty list. All on `src/lib/recipe-list.ts`; "Ask the chat" sends the event `recipes:ask-chat`, which `src/lib/chat/start.ts` hears.
  - `Servings.tsx` (`client:visible`): the 1/2/4-servings selector on recipe pages. Written with the recipe's own number pressed; opens at 4 once
    loaded, rescaling the amounts `IngredientList.astro` writes as `data-qty` (`src/lib/rescale.ts`, `formatQuantity` from `shared/quantity.ts`).
    The recipe's "Serves n" chip is only written when there is no selector.
  - `IngredientsButton.tsx` (`client:load`): on a phone, the page's own ingredient list as a panel under the cook bar (`.is-over`), the steps staying where they are.
  - `WakeLock.tsx` (`client:visible`): "Keep screen on" in the cook bar (Screen Wake Lock API; no button without the API).
  - `CookClaude.tsx` (`client:visible`), beside the facts: "Cook with Claude", a plain link to a new claude.ai chat whose prompt carries the whole recipe at the servings picked (`recipePlainText` in
    `src/lib/recipe-text.ts`, passed as props; `cook-prompt.ts`); a link the user taps, not a network call. It follows the picker through the
    store `src/lib/servings.ts` (`@preact/signals`).
  - The week's shopping (`docs/guided-week.md`, `.claude/rules/shopping-list.md`): `WeekCard.tsx` (home), `Shopping.tsx` with `KitchenCheck.tsx`, `UseBy.tsx` (`use-by.html`), `RecipeDates.tsx`
    with the shared `DateSheet.tsx`, `NextServings.tsx`, `Made.tsx` ("Done" after a recipe's last step). All `client:load`; their data is props from `getWeek` (`src/lib/site-data.ts`). What this browser kept or just saved (`shopping-state.ts`, `week-local.ts`,
    `use-by-tab.ts`) and who is signed in are read in a layout effect after the first render, so hydration starts from what the build wrote. Saves go through `src/lib/save.ts`. The quantity maths is
    `shared/shopping-quantity.ts` and `shared/quantity.ts`; they have no zod, which a browser module must not import.
  - `SignIn.tsx`: `AccountButton` (the default export; an island in the header (`SiteBar`), on the shopping and use-by pages, and drawn in the chat's header) and `SignInSheet` (one per page,
    mounted by `src/lib/auth-boot.ts`, a module script in the head that also starts the store; an island that needs it at start-up calls `startAuth` itself, as it can wake first). The store is `src/lib/auth.ts`
    (`@preact/signals`, plain `fetch` to Supabase Auth, the same `localStorage` keys as always, so people stay signed in). Sign-in exists only on builds with
    `SUPABASE_URL` + `SUPABASE_ANON_KEY` (`#auth-config`, JSON, read by the boot script); the week's cards, the kitchen check and the dates need `STOCKTAKE_API_URL` too.
  - `chat/` (`Chat.tsx`, `client:idle`, the last thing in every page's body, only on builds with `CHAT_API_URL`; `.claude/rules/chat.md`): the chat's bubble and
    panel. The build writes nothing for it (the bubble depends on who is signed in); it draws once awake. Its state and logic are `src/lib/chat/`.
  - Anything that opens over the page uses `useLayer` (sheets) or `useChatLayer` (the chat's) from `src/lib/use-layer.ts`, or `openLayer` from `src/lib/back.ts` alone: Back closes it
    (an entry of its own in the history for the same page), focus stays in and goes back. `back.ts` has to hear `popstate` before the ClientRouter, so the Layout's
    script that starts it stands before `<ClientRouter>`: keep that order, or Back reloads the page under the sheet.
  - Shared state between islands goes in a small store in `src/lib/` with `@preact/signals` (as `servings.ts` and `auth.ts`), not in globals or the DOM.
- **Analytics** (`src/lib/analytics.ts`): PostHog page views, autocapture and session replay, on builds with `POSTHOG_KEY` (`posthogConfig` in
  `src/lib/env.ts`; the Layout writes `#posthog-config` and imports the module, which runs once per tab). Page swaps are history changes, recorded
  as page views (`capture_pageview: "history_change"`). Replays mask every input and the visitor's own chat messages (`.chat-msg.is-user`): keep
  that class on them, and mask anything new that shows what someone typed. PostHog is the only third-party host the browser calls (CLAUDE.md).
- **Hashed files and the reload guard.** Astro names the stylesheet (imported by `Layout.astro`) and every island's script after their contents, and each
  page links the files it was built with. A page left open across a deploy asks for an island script that is gone; `src/lib/reload-guard.ts`
  (written into every page's head by the Layout) reloads once on Vite's `vite:preloadError` or Astro's `astro:hydration-error`, at most once a minute
  per page, and not while the chat's message box (`.chat-input`) has unsent text.

The chat reads parts of the page the other components and islands write (`#page-context`, the picker's `.servings-picker [aria-pressed]` and `data-serves`,
`#recipe-search`, `.filter-input:checked` and its label, `.save-bar`, `body.sheet-open`), so change both together.

Every page embeds a page-context literal, `<script type="application/json" id="page-context">` (`{ "page": "recipe", "slug",
"title" }`, `{ "page": "index" }`, `{ "page": "next-week" }`, `{ "page": "shopping" }`, `{ "page": "use-by" }`), written by `src/components/Layout.astro` (every page
gets it; `<` is escaped). The chat (`src/lib/chat/app.ts`) reads it to tell `/chat` which page the user is on.

`styles/style.css` is the one stylesheet, imported by `Layout.astro` so Astro bundles it (minified, hashed name, in the same order). Nothing may link
it by name. The build (`astro build`) runs in GitHub Actions before deploy; whatever it adds must still produce static files for Pages.

**Photos.** Pages never point at `images/recipes/` directly: `Photo.astro` (`src/lib/photos.ts` finds the file from `image:`) makes sized WebP copies with `srcset`
(docs/typescript-migration.md 4.13); a missing photo fails the build. The originals are still published for the chat's cards and outside links.
The CI image cache is `node_modules/.astro/assets` (`ASTRO_CACHE_DIR` moves it; tests that build the site set it).
