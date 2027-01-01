---
paths:
  - "src/islands/chat/**"
  - "src/lib/chat/**"
  - "src/lib/auth.ts"
  - "src/islands/SignIn.tsx"
  - "mcp-server/**"
  - "supabase/**"
  - "docs/chatbot-design.md"
  - "docs/parallel-photo-reading.md"
---

# The chat

A recipe chat assistant: a bubble on every page, read-only for visitors, the full MCP toolset through a plan tray for signed-in
editors. `docs/chatbot-design.md` is its design and the source of truth: read it before working on any of it, and update it in the
same change when the design moves (this file too, when a rule or a file's job below changes).

**The rules it must keep:** the chat is an island on top of pages the build already wrote in full (if it fails to load or `/chat` is down, the page is unaffected); it talks only to `/chat` (and Supabase Auth through the shared
sign-in store, `src/lib/auth.ts`); model and user text become DOM nodes, never markup (`RichText.tsx`; no `dangerouslySetInnerHTML`, `innerHTML` or the like
anywhere in the chat, a test scans for it); auth is enforced on the server by the dispatcher (`mcp-server/lib/tools.ts`), never by the prompt; a role is never read
from the request body; in chat an editor's writes never commit until Save.

## Anonymous chat (read-only)

`POST /chat` (`mcp-server/api/chat.ts`, agent loop in `lib/chat.ts`, prompt in `lib/chat-prompt.ts`) streams Server-Sent Events from
an OpenRouter model (`OPENROUTER_CHAT_PUBLIC_KEY`, `CHAT_PUBLIC_MODEL`) that may only call read tools (`search_recipes` and the
catalogue helper `catalogue()` in `lib/recipes.ts` among them) plus the UI tool `suggest_replies`. A visitor's caller is a frozen
`{ role: "public", ip }`; client history is reduced to plain user/assistant text, the page is re-resolved server-side (the browser
sends it from the `#page-context` JSON every page has), and per-IP rate limits (hashed IP, counters in Supabase:
`supabase/migrations/`, needs `SUPABASE_SERVICE_ROLE_KEY`) and optional Langfuse tracing apply (`lib/langfuse.ts`, Langfuse JS SDK v6
over OpenTelemetry: one `agent` trace per turn with a generation per model call and a `retriever` / `tool` observation per tool
call; see design 8.1; change tracing with the `langfuse` skill, which comes from the Langfuse plugin (github.com/langfuse/skills),
not from this repo). The widget is one Preact island, `src/islands/chat/Chat.tsx` (`client:idle`, `transition:persist="chat"`, written by `Layout.astro` with the build's
`CHAT_API_URL`, `CHAT_PUBLIC` and `SUPABASE_URL` as props), with its state and logic in `src/lib/chat/` (below). Links swap pages in place
(Astro's `ClientRouter`, `.claude/rules/site.md`) and keep the island: the panel, a reply still streaming and the cards stay; on `astro:after-swap`
it reads the new page's context and redraws only what belongs to the page (`pageSwapped()` in `app.ts`, wired in `start.ts`). What is kept in storage
below is for real page loads. History is in `localStorage`; a new visit, i.e. a tab
without the `recipes-chat-visit` sessionStorage marker or a reload of the tab (`isReload`; not a sign-in from the chat coming back), starts a new chat for
everyone, the tray stays (design 7.3); an editor's new visit reopens the last chat only when its newest reply is newer than `recipes-chat-seen`, which
moves to the newest reply the panel has heard of (`noteReply`) whenever the panel is open or opened; every key the chat keeps is listed in
`src/lib/chat/storage.ts` and must not be renamed (chats in progress would be lost on deploy). It only exists on builds that set the build env var `CHAT_API_URL`
(a repo Actions variable, like `STOCKTAKE_API_URL`), otherwise no bubble and no script.

**The code** (`src/lib/chat/` is the logic, plain functions over one `ChatApp`; `src/islands/chat/` draws it; Vitest tests next to them):
- `app.ts`: the state, the conversation log as an ordered list of entries (messages, status line, questions, cards, chips, errors), what is kept between
  pages, the bubble, header and panel. Components draw only what it holds; `redraw()` / `after()` are how a change reaches the DOM.
- `turn.ts`: a message and its streamed answer, a dropped editor turn picked up from the server (`resumeTurn`), the page sent with it; `stream.ts` reads
  the event stream, typed by `shared/chat-events.ts` (`import type` only: a browser module must not import zod).
- `session.ts`: requests with the token, `/chat/me` (only its answer makes it an editor's chat; when it can't be reached the chat is the visitor's
  with a line saying so, and it is asked again until it answers; the tray loads only after it says editor, and its `tray: { count }`, read for editors only, is the strip's loading state until then), the editor's chats and the chats list, thumbs up / down, sign-in from the chat (the sheet's wording).
- `tray.ts` (and `tray-data.ts`, the tray's values and words): the plan tray (a failed load is tried again), Finalise list, Save, Save now, clashes, "Publishing…".
- `photos.ts` (and `photo-files.ts`): photos picked, uploaded and sent, the reading of sent photos, a photo enlarged.
- `photo-groups.ts`: the photo groups card's answers and preview, and its enlarged view (the group viewer, the "Belongs to" sheet).
- `start.ts`: start-up, the phone's keyboard, the bubble lifted above the save bar, "Ask the chat" from an empty search. Back closes what is on top (`useChatLayer` in `Panel.tsx`, `Review.tsx`): an enlarged photo, its "Belongs to" sheet, and on a phone the panel. `clean.ts`: what is kept of anything received; `render.ts`: the safe
  renderer's parser; `labels.ts`: small words. Components: `Panel.tsx` (panel, bubble, the log), `Message.tsx`, `Chips.tsx`, `Review.tsx`, `Feedback.tsx`,
  `PhotoGroups.tsx`, `Tray.tsx`, `ChatsList.tsx`, `Composer.tsx`, `RichText.tsx`, `icons.tsx`.

## Sign-in and per-user chats

The sign-in is one store, `src/lib/auth.ts` (`@preact/signals`: the session in `localStorage` under the key the site has always used,
token refresh, what the sheet shows), with the sheet and the account button in `src/islands/SignIn.tsx`, for the shopping page and the chat. It is
started on every page (a module script in the head, `src/lib/auth-boot.ts`, plus the public values in `#auth-config`) only when the build has
`SUPABASE_URL` + `SUPABASE_ANON_KEY`; the chat calls `startAuth` itself too, because its `client:idle` island can wake before that script has loaded (it would
then never hear of a sign-in). Requests to Supabase and `/chat/me` have a timeout. The magic link returns to the page it was sent from. The chat imports the store and `AccountButton` directly
(`src/lib/chat/session.ts`, `Panel.tsx`) and gets the Supabase URL (for photo links) as a prop. `/chat` decides the caller from a verified token: none = `public`; valid and in `EDITORS`
= `editor` (editor key `OPENROUTER_CHAT_EDITOR_KEY`, model `CHAT_EDITOR_MODEL`, 200/hour per user id); valid but not an editor =
`public` (the panel says the account can't edit); bad or expired = 401. Editors' chats are server-owned (`conversations` /
`messages` tables, service-role key only, RLS with no policies; `lib/chat-store.ts`): the client sends
`{ conversation_id?, message, page }`, never history; another user's conversation is a 404; chats are deleted 2 weeks after the last
message (`purge_old_chats()`, run when the chats list is opened, plus pg_cron where available). Editor-only routes under `/chat`:
`GET /chat/me`, `GET /chat/conversations`, `GET|DELETE /chat/conversations/:id`, `POST /chat/feedback` (thumbs up / down become the
Langfuse score `user-feedback`). Model changes are checked with the eval set first (`mcp-server/evals/README.md`: `npm run eval`, results as Langfuse experiments on the dataset `chat-editor-turns`).

## Editor writes: the household plan tray

`offeredTools` gives editors the `stage_*` tools (registry entries with `access: "stage"`, not registered on `/mcp`, which keeps its
committing write tools unchanged), `get_tray`, `drop_tray_item`, `resolve_clash` and the UI tool `ask_user`; the write tools never go
into chat. Staging validates by a dry run of the real write logic (`lib/operations.ts` `runOperation`, shared with `batch_changes`)
over a throwaway `ChangeSet` of the repo plus the tray's earlier items (`lib/tray.ts` `replay`), so problems show on the card at
once; it never commits. Dry runs (staging, the tray view, `get_tray`) read the branch through a head-SHA snapshot (`branchSnapshot()`
in `lib/github.ts`: the whole book in one GraphQL request per head commit, else file by file); Save reads fresh. The worked-out tray is kept on its row
(`trays.view`) and used while the tray's version, the head commit and the release match (`trayView` in `lib/tray.ts`; design 7.1 "The saved tray"). The tray is ONE row in Supabase `trays` (items jsonb, 7-day expiry, optimistic `version`) with
staged photos in the private `tray-photos` bucket (`lib/tray-store.ts`), RLS on with no policies. A new recipe's photo is made in the
background (`lib/tray-photos.ts`: the source page's og:image / JSON-LD image, fetched with an SSRF guard, else generated). The tray
reports `balance` (recipes, dinners, average kcal, total minutes of next week after Save, `weekBalance`).

**The list in the tray** is the server's: whenever the tray changes next week a List card is added and rebuilt with every tray write
(`withList` / `checkItems` / `listState` in `lib/tray.ts`), so it is never out of date. Planned servings can be staged at any time. A recipe put in next week whose
`serves` differs from its plan says so on its card and in the bot's line ("recipe serves 1, scaled to 4"; `servingsWords` in `lib/tray.ts`).

**Finalise list** (`POST /chat { action: "finalise" }`) is a review: the promote question only if next week on the site has recipes and the tray adds more to it (`plansNextWeek`; a fix to a planned recipe goes straight to the review);
the model only when the server flags something (`reviewFlags`), answering with ONE `stage_shopping_list_edits` (patches, stored on the
List card and re-applied by item id; `remember: true` on a merge / move / rename stages an `update_catalogue` change on one Catalogue
card); then the **optional items card** (`lib/optional-review.ts`, `POST /chat { action: "review_optional", answers: { item: "keep" | "drop" } }`,
once only, no model call; the model's UI tool `review_optional` shows it again; drops are this week's patches only; the panel draws it
in `src/islands/chat/Review.tsx`, `OptionalView`, `.chat-optional`); then Save. A later change keeps Save unless it brings a new
flag or optional item. The optional answers are saved with the list (`optional` in `shopping-list.json`), so another change to the same week asks only about
items a new recipe needs; the week switch clears them. Main ingredients without amounts are named by the site at the end of the review (`unmeasuredMains`), no model call. "No, just add these" to the promote question (next week keeps its recipes, the tray's join it, on to the review) and a typed
"not yet" (nothing changes, Finalise stops) are answered by the server without a model call (`lib/shortcuts.ts`, which also fixes the question's two options), and so
is "Start next week" (or "Promote it") as the answer to that question: the server shows the **week switch card** (`lib/draft-review.ts`,
`.chat-switch` in `src/islands/chat/Review.tsx`) and stages NOTHING yet. Asking to start next week any other way ("promote next week",
"make next week current", "switch weeks", the starter chip "Start next week (n)" that an editor's empty chat opens with on the home and
next-week pages when next week has recipes, from the page context's `next_count`) is the model's to route: the prompt's week words send it
to its `review_drafts` UI tool, which shows the same card (the `week-switch` evals check it); the server matches no phrases. The card shows what moves up from next week, the regular recipes going
back to the book, and every draft of this week with Liked / Not for us / Not tried yet, **none picked**; "Start the week" stays disabled until
every draft has an answer, and the server refuses (400) answers that leave one out. Then (`POST /chat { action: "review_drafts", answers }`, once
only, while the card is the open question) it stages ONE switch with the answers on it (`start_next_week` with `drafts`: the switch promotes,
removes and keeps the drafts itself, so there are no separate Promote / Remove cards for them), then the site carries on with the list's review
(or Save is offered: a switch alone needs no list). The switch operation itself (`startNextWeek` in `lib/recipes.ts`) refuses to run while a
draft of this week has no answer, so neither `stage_start_next_week` nor Save can skip the question. The model's own `review_drafts` UI tool
shows the same card; drafts are never asked about one by one. The picks made so far on the card (and the optional card's untickings) are kept for the tab
(`keepCardAnswers` in `app.ts`, `recipes-chat-card`), so even a real page load doesn't reset them.

**Save is `POST /chat/plan/apply`, never a model tool**: fresh token + `EDITORS`, re-validation, clash detection, ONE commit
(`lib/plan-apply.ts`) with the photos, then the tray is emptied and a summary is posted into the chat (written by `chatLine` in
`lib/plan-apply.ts`: titles, plain words; `/mcp`'s batch_changes text is separate; new recipes "Publishing…" until `GET /chat/status`
sees their page). "Save now" (`{ item_id }`) is for quick fixes only (`saveNowRule`). Action chips that commit have fixed labels;
plain "Save to site" / "Finalise list" reply chips, and links with those labels, become the real action chips when the tray allows them (`trayAction`), and answers
of earlier questions are never suggestions. Other routes: `GET /chat/plan`, `DELETE /chat/plan/items/:id`,
`POST /chat/plan/items/:id/photo`.

## The plan-recipes flow in chat

The editor system prompt loads the chat-relevant parts of `workflows/plan-recipes.md` (`chatGuide()` in `lib/workflows.ts`), whose
"In chat" section is the full flow. The editor model has the editor-only read tool `fetch_url` (`lib/page-reader.ts`: JSON-LD Recipe +
og:image + readable text, fenced as untrusted; `editorOnly` in the registry, enforced by `offeredTools`, `dispatch` and the handler,
not on `/mcp`) on the SSRF-guarded fetcher in `lib/tray-photos.ts` (connection pinned to the checked address). Chat-only read tools
(not on `/mcp`): `scale_recipe` (the recipe's structured amounts with the recipe page's rounding, `scaledMarkdown` / `formatQuantity` from `shared/`) and
`recipes_from_home` (`lib/at-home.ts`: ranks recipes by the shopping list's stocktake). The stage tool `stage_stocktake` records
what's at home as one "At home" tray card (`update_stocktake` operation, same validation as `/stocktake` via `applyStocktake`, a list
that changed since staging refuses Save with a 409, Save now eligible; with a list in the tray it is checked against the rebuilt list
by item name). `stage_use_by` records use-by changes ("I froze the avocados", a new date) as one "Use by" card (`set_use_by` operation, `lib/use-by.ts`; later stages merge into it by item; Save now eligible); `get_use_by` is the read tool. Voice input, diff view and revert are deferred.

## Photos

Editors attach up to 8 photos per message, each uploaded on pick (`POST /chat/uploads`; `src/lib/chat/photo-files.ts` downscales to 1600px
JPEG; `lib/chat-uploads.ts` validates and re-encodes with sharp and stores them in the private `chat-uploads` bucket; public requests
with `images` get a 403) and numbered on through the chat (badges in the panel; `photoList()` in `lib/chat-store.ts`). The main chat
model never sees photos (`docs/parallel-photo-reading.md`). It calls the editor-only read tool `read_recipe_photos`, which queues them
in Supabase `photo_reads` and returns at once; drainers (`lib/photo-queue.ts`, under `background()`) first group each lot of photos with a decision model
(`CHAT_GROUPING_MODEL`, Jev 1.14 through OpenRouter's decisions API: one call asking about every pair, so interleaved recipes group too;
joins at p ≥ 0.85, asks the user from 0.3; `lib/photo-grouper.ts`; no fallback, a failure fails the photos), then read each recipe once,
in parallel, with a separate vision model (`CHAT_VISION_MODEL`, required, no fallback; its own prompt in `lib/photo-reader-prompt.ts` with
the recipe rules cut from `workflows/plan-recipes.md`, no tools, nothing from the chat; it flags `mixed_recipes`), check each recipe (dry run, duplicates in the household tray and the
book) and store a report as an `event` message (a note from the site). A follow-up turn (`lib/follow-up.ts`, run through
`POST /chat/internal/continue` with `CHAT_INTERNAL_SECRET`) hands it to the model, which stages with
`stage_create_recipe({ from_photo: "photo-3+4" })`; whoever claims the note first (the follow-up or the user's next turn) hands it
over, exactly once. The pairs the grouping model wasn't sure about are not asked by the model: when there are any (only then), the turn ends with the **photo groups card**
(`lib/photo-groups.ts` builds it from `photo_reads`; `src/islands/chat/PhotoGroups.tsx` and `src/lib/chat/photo-groups.ts` draw it; logic shared
in `shared/photo-groups.ts`; docs/parallel-photo-reading.md 2.8): each recipe's photos outlined in a group hue (also the sent photos), the
pairs one at a time side by side, a live preview, any photo enlarged with a quiet "Wrong recipe?" sheet, and one Done
(`POST /chat { action: "photo_groups", answers: { pairs, moves } }`, once only, no model call). When the user says a grouping is wrong, the
model's UI tool `fix_photo_groups` shows the same card as the correction view (`fix: true`, every recipe, fixing mode, `correctionCard`); exact
typed corrections go through `read_recipe_photos` (`join`, `split`, `skip`). `stage_create_recipe` /
`stage_update_recipe` take `photo_from_attachment` to use the editor's own photo, honoured only when the user's message asks to use
their photo as the recipe's photo (`asksToUsePhoto`). The panel polls the conversation while photos are read, shows "Reading photos…
4 of 6" and the note as a status line, and the tray shows "Reading 3 photos · Sam" for the household. Try it with `npm run dev` (the
fake reader reads every photo as one of a few recipes).

## Turns, limits and failures

Every turn holds the conversation's turn lock (409 `{ busy }` otherwise). The chat loop caps tool calls (4 per reply, 8 when all are `stage_create_recipe({ from_photo })`, 10 per turn,
80k result characters) and sets `max_tokens`; read tools are served from the cached recipe index (`listRecipes()` / `getRecipe()` /
`getShoppingList()` without a ChangeSet are reads; with one they read fresh), and the rate limit falls back to an in-memory limiter
instead of failing open. A turn over `CHAT_TURN_BUDGET_MS` (200s) stops with a clear line, and a model call still running at
`CHAT_TURN_DEADLINE_MS` (250s) is aborted the same way so Vercel's 300s limit never kills a turn mid-stream (a "finalising" tray flag
older than 6 minutes counts as collecting again). An editor's turn isn't tied to the connection (a phone switching apps drops the
stream): it runs to the end on the server under `waitUntil`, is stored (a failed one as a marker row), `GET /chat/conversations/:id`
reports `ended_turns`, and the panel waits for that turn and shows the stored answer; with the panel closed the bubble shows a turning
ring while an answer or a Save is on its way and an unread dot when it arrives, kept for the tab across pages (an editor's turn left
mid-answer is picked up on the next page). A model call cut off before it finished (`finish_reason: length`, or a stream that ends
with no finish reason, e.g. a provider timeout: a half-written tool call is then usually dropped, so it looks empty) is logged with
its finish reason, time and tokens, and an empty turn says so instead of the generic "try again" line (`cutOffLine` in `lib/chat.ts`).
An answer without chips gets one cheap `suggest_replies`-only follow-up (else safe page chips).
Every model call is sent once more if it has no first token after `CHAT_FIRST_TOKEN_TIMEOUT_MS` (10s; `streamCompletion` in `lib/chat.ts`;
nothing has reached the user by then). The editor's calls carry `CHAT_EDITOR_PROVIDER` (OpenRouter provider routing) when set, and every
generation records the `provider` and `servedModel` OpenRouter reports. `show_recipes` (and navigation targets) match a slug the model
rebuilt from the title to the real recipe (`resolveSlug` in `lib/chat-ui.ts`; unique matches only) and tell the model the right slug.

## Off switches

Three (`mcp-server/README.md`): `CHAT_ENABLED=false` (Vercel; every `/chat` route answers 503 `{ disabled: true }`, read per request,
needs a redeploy to change), `CHAT_PUBLIC_ENABLED=false` (editors only; 403 `{ signin: true }` for everyone else; `/chat/me` reports
`public_enabled`) with the site build variable `CHAT_PUBLIC=false` (the `publicOff` prop of the island: bubble only for signed-in
visitors), and no `CHAT_API_URL` at build time (no chat at all). The panel shows a calm locked state (switched off / editors only /
this account can't use it) with no input, and remembers "switched off" in `sessionStorage` so later pages in the tab have no bubble. A signed-out
visitor asks `GET /chat/me` without a token on load (`visitorCheck` in `session.ts`): editors only opens the panel on the sign-in screen before
anything can be typed (kept for the tab as `recipes-chat-public`), never a box that is refused after sending.
Try it all locally with `cd mcp-server && npm run dev`.
