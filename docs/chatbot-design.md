# Recipe chat assistant: design

Status: **draft, iterating**. Phases 0 (groundwork), 1 (read-only anonymous chat: bubble, `/chat` streaming, rate limits, Langfuse, local dev harness), 2 (cards, navigation, chips), 3 (shared sign-in, editor role, per-user server-owned chats, feedback) 4 (editor writes through the household plan tray: stage tools, `ask_user`, photos on staging, Finalise, Save, Save now, clashes, expiry) 5 (photo attachments, `fetch_url`, photos from links or attachments, the plan-recipes guide in the editor prompt) and 6 (extras: 11.1 cooking help with `scale_recipe`, 11.3 `recipes_from_home`, 11.4 stocktake by chat with `stage_stocktake`, 11.6 week balance on the tray) are built. Voice input (11.7), the diff view (11.8) and revert last save (11.9) are left for later. Phase 7 (structured ingredients and the server-built shopping list, 7.4, `docs/structured-ingredients.md`) is built. Each phase at the end is meant to ship on its own.
Decisions are marked **D1, D2…** with a recommendation; open questions are collected at the end.

Proposed next: reading several recipe photos in parallel (about 6 per message when planning a week), in `docs/parallel-photo-reading.md`.

## 1. Desired outcome

A small chat bubble in the bottom-right corner of every page. Tapped, it expands into a chat panel
where anyone can ask about our recipes ("something with chicken under 300 kcal", "what can I swap
for crème fraîche here?") and get answers grounded in **our** recipe book, with links to the pages.
A signed-in editor can do in chat everything the agent does today through the MCP server: add
recipes (as drafts), edit them, promote/remove drafts, plan next week, switch weeks, and build the
shopping list.

Must-haves from the brief:

1. **Bubble → panel** UI, on every page.
2. **Read tools for everyone**: list, filter, search and recommend recipes.
3. **Authenticated mode**: the MCP write tools, for signed-in editors only.
4. **Persistent chats**: come back to an unfinished conversation, or start a new one.
5. **Recipe cards in chat**, including a running "what we've added so far" view, so the week's
   recipes can be collected over several messages (or days) and saved together.
6. **Page context**: on the Steamed rice page, "add this recipe" means Steamed rice.
7. **Navigation**: the bot names a recipe and offers to take you there; it never jumps on its own.

Non-goals (for now): shopping at Ocado/Sainsbury's from chat (those flows need Claude in Chrome on
the user's machine), voice output, multi-household accounts.

## 2. Reframing CLAUDE.md (lands in phase 0)

CLAUDE.md still describes the original idea, a lightweight Notion replacement ("Originally migrated
from a Notion database", "Hard constraint: static first", exceptions bolted on one by one). The site
has long outgrown that: an MCP server, an agent workflow, sign-in, a stocktake that writes from the
browser, and now a chat. Rather than adding a third exception, **rewrite the framing** so the rules
describe what the project is now. Proposed shape:

> **Our Favourite Recipes** is the family's cooking app: the recipe book, this week's and next week's plans and the
> shopping list. It has three parts:
>
> 1. **The site** (GitHub Pages): static HTML/CSS built from `recipes/*.md` and
>    `shopping-list.json`. Every page is still written to HTML by the build; JS may add features that only exist with JS.
> 2. **Enhancements** (then `templates/*.js`, now Preact islands in `src/islands/`; see `docs/typescript-migration.md`): hand-written vanilla JS, copied verbatim into `dist/`. No
>    frameworks, no bundler, no npm packages in `dist/` (small pinned CDN libraries only if truly
>    needed; this rule was dropped in the migration). They may call **our own backend** and Supabase Auth, never third-party APIs directly.
>    Pages render from data baked in at build time; runtime calls are only for actions (saving a
>    stocktake, chatting, signing in), never to load what the page shows.
> 3. **The backend** (`mcp-server/` on Vercel): the only place with secrets and the only writer to
>    the repo. It serves the MCP tools for agents, `/stocktake` and `/chat` for the site, and holds
>    the validation rules. Every write is a commit to `main`, and every commit is a deploy, so
>    writes are batched.

The current "Hard constraint" section, its list of allowed scripts and the stocktake exception
fold into points 2 and 3. Sections that stay as they are: recipe schema, shopping list format,
stocktake details, deployment. New sections: "Chat" (a short summary pointing to this doc, later
to the code) and the env vars it needs. The directory layout gains the chat's script and sign-in script (now `src/islands/chat/`, `src/lib/chat/` and `src/lib/auth.ts`), `mcp-server/api/chat.ts` and `mcp-server/lib/tools.ts`.

What the chat must still respect under the new rules:

- The chat (since step 8 of `docs/typescript-migration.md` a Preact island, `src/islands/chat/`, with its logic in `src/lib/chat/`; before that
  `templates/chat.js`) talks only to `/chat` (and Supabase Auth via the shared sign-in store, `src/lib/auth.ts`). The page is written without the chat, so
  if its script doesn't load there's no bubble and nothing else changes; if `/chat` is down, the bubble shows an error and the page is unaffected.

## 3. Architecture

```
GitHub Pages (static)                     Vercel (mcp-server/)                    External
┌──────────────────────┐   POST /chat    ┌───────────────────────────────┐
│ every page           │ ─────────────▶  │ api/chat.ts                   │ ───▶ OpenRouter (stream;
│                      │                 │                               │      public or editor key)
│  src/islands/chat/   │ ◀── SSE stream ─│  - verify Supabase token       │
│  + page context JSON │                 │  - load/save conversation      │ ───▶ Supabase Postgres
│  + src/lib/auth.ts   │                 │  - agent loop over tool registry│     (chats, plan tray)
└──────────────────────┘                 │  - same lib/ as the MCP tools  │ ───▶ GitHub (commits)
                                         └───────────────────────────────┘
```

### D1. Where the agent loop runs → **new `/chat` endpoint in `mcp-server/`** (recommended)

It already holds the GitHub token, the Supabase verification (`verifyEditor`), the CORS pattern
(`api/stocktake.ts`) and all the validated write logic (`lib/recipes.ts`, `lib/shopping-list.ts`).

Alternatives considered:
- *Letting a hosted model call our own `/mcp` directly*: least code, but tools are then all-or-
  nothing behind the shared `MCP_AUTH_TOKEN`, the server can't add browser-side tools (show card,
  navigate, suggested replies), and we can't gate tools per user. Rejected.
- *Separate Vercel project*: duplicates config and secrets for no gain.

### D2. One tool registry for MCP and chat (refactor first)

Today the tools are defined inline in `lib/server.ts` (`registerTool` with zod schemas). Pull them
into a registry (`lib/tools.ts`: name, description, zod schema, handler, `access: "read" | "stage" | "write"`, see 4.1)
that both `lib/server.ts` (MCP) and `lib/chat.ts` (the model's tool definitions via zod → JSON Schema, `toolDefinitions`)
consume (done: the registry exists, as built). Without this, the two tool sets will drift, the same way the recipe format's
prose and the add-recipe skill can drift from `shared/recipe.ts` (the schema is the source of truth).

### D3. Models and spend → **OpenRouter, two keys, two models** (decided)

The server already uses OpenRouter for photos (`lib/image-generation.ts`), so the chat goes through
it as well, via its OpenAI-compatible chat completions API with tool calling and streaming.

| | Public (not signed in) | Editors (signed in) |
| --- | --- | --- |
| Key | `OPENROUTER_CHAT_PUBLIC_KEY` | `OPENROUTER_CHAT_EDITOR_KEY` |
| Spend cap | the key's own credit limit on OpenRouter | the key's own credit limit on OpenRouter |
| Model (env var, swappable without a deploy of the site) | `CHAT_PUBLIC_MODEL`: a cheap, fast model good at tool calls | `CHAT_EDITOR_MODEL`: a strong model, since this is the plan-recipes work an agent does today through the MCP (reading screenshots, combining a shopping list) |

The existing `OPENROUTER_API_KEY` stays for photos. Keeping the keys separate means public traffic
can never spend the editors' budget, and the caps are enforced by OpenRouter, not by our code.

Consequences of going through OpenRouter:

- **The cap is a kill switch, not a limit.** When the public key runs dry, chat stops for every
  visitor until it's topped up. We still need per-IP rate limits (§8) so one person can't burn it
  in an afternoon, and `/chat` should turn OpenRouter's "out of credit" error into a friendly
  "the chat is resting, try later" message.
- **Prompt caching** depends on the model and provider. Anthropic models on OpenRouter take
  `cache_control` breakpoints; others cache automatically or not at all. Keep the prompt
  cache-friendly anyway (stable system prompt + tools + catalogue first, volatile page context
  last).
- **No provider-hosted web fetch.** Reading recipe links (editor mode) becomes our own
  `fetch_url` tool on the server: allowlisted to http(s), size and time limits, HTML reduced to
  text plus the page's `og:image` and any JSON-LD `Recipe` block (most recipe sites have one, which
  also gives us the photo URL). Not offered to the public model.
- **Model-agnostic tools.** No reliance on one provider's special tools or response shapes: tool
  schemas are plain JSON Schema, UI tools (§6) are ordinary function calls.
- **Images** (screenshots in editor mode) no longer go to the editor model at all: a separate photo
  reader (`CHAT_VISION_MODEL`) reads them in the background and the editor model only sees a text
  report, so it needs no vision. See `docs/parallel-photo-reading.md` (built).

Streaming is needed for the chat UX anyway.

## 4. Modes and auth

| | Anonymous | Signed-in editor |
| --- | --- | --- |
| Read tools (list, search, get recipe, shopping list) | ✓ | ✓ |
| Navigate / show cards / quick replies | ✓ | ✓ |
| Write tools (create, update, promote, remove draft, set weeks, switch weeks, shopping list) | – | ✓ |
| Image attachments (recipe screenshots) | – | ✓ |
| `fetch_url` of links | – | ✓ |
| Model / OpenRouter key | public | editor |
| Chat history | this browser only | per user, synced across that user's devices |
| Plan tray | – | shared by the household |

Anonymous visitors can chat (decided, Q1): read-only, rate-limited, on the public model.

**Auth reuses the shopping page's Supabase sign-in** (email + password, code fallback; see 4.2). Extract
the sign-in sheet and session handling from `templates/shopping.js` into a shared
sign-in script (`templates/auth.js` then, the store `src/lib/auth.ts` now); both pages keep the session under the same `localStorage` key, so signing in
on one signs you in on the other (same origin). Generalise `SHOPPING_EDITORS` to `EDITORS` (keep
the old name as a fallback).

### 4.1 Auth model: checked in layers, failing closed

Auth is enforced on the server, at several independent layers, so that no single mistake (a tool
list built wrong, a model inventing a tool name, a forged request) can lead to a write. The prompt
is never one of the layers.

**1. Who is calling: decided once per request, from a verified token.**
`/chat` builds a `caller` from the request before anything else runs:

| Caller | How it's established | `role` |
| --- | --- | --- |
| Visitor | no `Authorization` header | `public` |
| Editor | Supabase access token, verified with Supabase (`/auth/v1/user`, as `verifyEditor` does today) **and** the email is in `EDITORS` | `editor` |
| Signed in, not an editor | valid token, email not in `EDITORS` | `public` (the panel explains why) |
| Bad or expired token | verification fails | **request refused (401)**, never downgraded to public, so the client knows to refresh or sign in again |
| MCP agent | the existing `MCP_AUTH_TOKEN` on `/mcp` | `agent` (as today) |

The `caller` is frozen (`Object.freeze`) and passed explicitly to everything below. Nothing reads
roles from the request body, the conversation, page context or model output.

**2. What the model is offered.** A public caller's request goes to the public model with only
read and UI tools in its tool list. The editor model and key are used only for `role: editor`.

**3. Every tool checks the caller itself.** This is the layer you asked for: even if layer 2 were
wrong, a write still can't run.

- Each registry entry declares `access: "read" | "stage" | "write"`. (`stage` = changes the plan
  tray, `write` = commits to the repo.)
- **One dispatcher runs every tool call**, MCP and chat alike: look up the tool by name (an
  unknown name is an error), check `access` against `caller.role`, *then* call the handler. A
  public caller calling a `stage`/`write` tool gets an error result and the attempt is logged.
- **Defence in depth inside the handlers:** the functions that commit (`ChangeSet` commit in
  `lib/github.ts`, `saveStocktake`, tray writes) take the `caller` as a required argument and
  assert `role ∈ {editor, agent}` themselves. A handler that forgets the check, or a future
  code path that skips the dispatcher, still can't commit.
- **Default deny:** a tool with no `access` declared is treated as `write`. A new tool can't be
  public by accident.

**4. Saving re-checks.** "Save to site" is its own request (`POST /chat/plan/apply`), not a model
tool call. It verifies the token afresh and re-checks `EDITORS`, so removing someone from the list
takes effect at once, even mid-session. A token that expired during a long chat means signing in
again before Save, not a silent failure.

**5. Data ownership.**

- A conversation is loaded only if `conversation.user_id === caller.userId` (the Supabase user id, which never changes, unlike an email); otherwise 404 (not
  403, so ids can't be probed). Conversation ids are random UUIDs.
- The tray is household-wide but editor-only: public callers can't read it.
- Supabase tables have Row Level Security on with **no** policies for the `anon` and
  `authenticated` roles, so the browser can't read or write them directly with the public anon
  key. Only `/chat` (service-role key, server-side) touches them.

**6. Transport and browser.**

- Tokens go in the `Authorization` header, never in cookies, so CSRF doesn't apply. CORS on
  `/chat` allows only the site's origin (as `/stocktake` does).
- The session lives in `localStorage` (as on the shopping page), so XSS would leak it: the safe
  renderer (§8) and building cards from server data, not model HTML, are part of the auth story.
- Tokens are short-lived (Supabase default 1 hour) with refresh in the sign-in store (`src/lib/auth.ts`); sign-out clears
  the session and the panel's cached history.

**7. Tested, not assumed.** A test walks the whole tool registry and calls every `stage`/`write`
tool with a public caller, an expired token and a non-editor email, and expects refusal each
time. It runs over the registry, so a newly added tool is covered automatically. Also tested:
loading another user's conversation (404), applying the tray without a token (401), and a forged
`role` in the request body (ignored).

**Logging:** refused tool calls and failed token checks are logged with the caller's email or
IP, but never the token.

### 4.2 Sign-in methods: unchanged

The chat uses the sign-in the shopping page has today: **email + password**, with the 6-digit
email code (and its magic link) as the fallback. No new providers. What the chat does need:

- The sign-in sheet and session code move from `templates/shopping.js` into the shared
  the shared sign-in store (`src/lib/auth.ts` now; no behaviour change), so every page can sign in.
- The chat lets you sign in from any page, and the magic link returns to the page it was sent
  from, so Supabase's Auth → Redirect URLs must allow the whole site
  (`https://petrotiurin.github.io/favourite-recipes/**`), not just the shopping page.
- Signing in restores the open chat, conversation and unsent message (the same `sessionStorage`
  restore as navigation, §7.3).

Considered and deferred: Google sign-in (free; it would match accounts by verified email, and
needs a design.md exception for Google's button style) and Apple sign-in (needs the $99/year Apple
Developer Program and a secret renewed every 6 months). Either can be added later without
server changes: they produce the same Supabase session, and the `EDITORS` check stays the gate.

## 5. Conversations and persistence

### D4. Where chats live → **Supabase Postgres, server-owned** (recommended for editors)

Git is out: every commit is a site deploy. We already have a Supabase project.

- **Editors:** `conversations` (id, Supabase user id, title, created/updated, archived) and `messages`
  (conversation id, role, content JSON incl. tool calls/results, created). Only `/chat` touches
  them, with the service-role key. The client sends `{ conversation_id, message, page }`, never the
  history. **This matters for safety**: if the client sent the history, anyone could fabricate an
  earlier "tool result" or assistant turn and steer a write-capable agent.
- **Anonymous:** transcript in `localStorage` only; the client sends the history and the server
  treats it as untrusted (read tools only, so the worst case is a strange answer). Cap the size
  (last ~20 turns).

UI: the panel header has a "Chats" list (title, last updated) and "New chat". The server titles a
chat after its first exchange. A chat open in the panel stays open across page loads in the same visit; a new visit
(a new tab, or a reload) starts a new chat (see §7.3).

**History is per user** (decided, Q4): each editor sees only their own chats, on any of their
devices. The shared thing between editors is the plan tray (D5), not the conversations, so a tray
item records who added it and shows a one-line reason ("added by Petro: from the chat about quick
dinners") instead of linking into a chat the other person can't open.

**Retention** (decided, Q8): a chat is deleted 2 weeks after its last message, messages and all.
The chats list shows when each one goes ("until Sat"). Visitors' chats in the browser follow the
same 2 weeks. A long chat summarises older turns on the server once it passes a size limit, rather
than dropping them.

## 6. Tools

### Read (everyone)

| Tool | Notes |
| --- | --- |
| `search_recipes` | **New.** Filters: text, ingredients (include/exclude, matched on the ingredient names; bolded in the method when this was written, the frontmatter now), course, tags, max calories, max minutes, status (draft) and week (this week / next week / neither). Returns compact rows. "Chicken under 300 kcal" needs ingredient matching, which `list_recipes` doesn't have. |
| `get_recipe` | Existing. |
| `get_shopping_list` | Existing ("do we need eggs?"). |

### D6. Catalogue in the prompt vs. search tool → **both** (recommended)

58 recipes as a compact catalogue (slug, title, course, tags, mins, kcal, status, key ingredients)
is ~8–10k tokens. Putting it in the cached system prompt lets the model recommend from the whole
book ("something light and warming") without a tool call; `search_recipes` stays for exact filters
and stays correct as the book grows. The catalogue comes from GitHub (like `listRecipes` does)
with a short in-memory cache, so the bot already knows a recipe minutes before the site redeploys
(see §9, "deploy lag").

### Write (editors)

The existing tools, unchanged in behaviour: `create_recipe`, `update_recipe`, `promote_recipe`,
`remove_draft`, `set_week_recipes`, `start_next_week`, `update_shopping_list`, `set_shopping_servings`,
`create_image_upload_link`. In chat they don't commit right away; they **stage** into the plan
tray (§7). One `apply_plan` turns the tray into a single `batch_changes` commit.

### UI tools (the server forwards these to the browser)

| Tool | Renders |
| --- | --- |
| `show_recipes({ slugs, reason? })` | A row of recipe cards (photo, kicker, name, "20 min · 412 kcal"), each linking to its page. Up to 6 for a recommendation; a whole week when showing one (at most 14). |
| `offer_navigation({ slug \| page, label })` | A button "Open Steamed rice". Never navigates by itself. |
| `suggest_replies({ replies[] })` | Tappable suggested replies under the bot's message (see 6.1). |
| `ask_user({ question, options[], multi? })` | A question that needs an answer before going on; the chat version of `AskUserQuestion`, which the plan-recipes guide relies on (unreadable photos, duplicates; photos that may be one recipe are asked on the photo groups card instead, `docs/parallel-photo-reading.md` 2.8). |
| `review_drafts()` (editors) | The week switch card (7.1): what moves up from next week, the regular recipes going back to the book, and one row per draft of this week, built by the server from the book, each with Liked / Not for us / Not tried yet and none picked. **Start the week** is off until every draft has an answer, and is answered by the server, not the model. |

These return immediately with `{ shown: true }`, and the tapped reply arrives as the next user
message, so the loop never waits on the browser in the middle of a turn.

### 6.1 Suggested replies (on most turns)

Tappable answers are the main way to drive the chat on a phone; typing is the fallback, always
available.

- **Almost every bot message ends with 2–4 suggested replies.** The system prompt asks for them
  whenever there's a likely next step, and the server nudges with a reminder on turns that end
  without any. They're skipped only when the reply is a plain fact with no obvious follow-up.
- **Two kinds, drawn differently.** *Suggestions* (`suggest_replies`) are optional next steps,
  shown as outline chips: "Show me more like this", "Under 20 minutes", "Add to next week".
  *Questions* (`ask_user`) need an answer: solid chips, and the input placeholder reads "Or type
  an answer". `multi: true` allows several choices plus "Done" (e.g. picking which of five
  recommendations to add).
- **A reply is short words, never a sentence**: at most ~30 characters, sentence case, no emoji
  (design.md). The tapped text is sent as the user's message, so the transcript reads naturally.
- **Chips that act** can carry a hidden action instead of text, for things the UI does itself:
  `{ label: "Open Steamed rice", action: { navigate: "steamed-rice" } }`, `{ label: "Save to site",
  action: "apply_plan" }`. Save is still a tap by a person (§7.1): the chip just puts the button
  where the thumb is.
- **Only the last message's chips are live.** Older ones fade and stop responding once the chat
  moves on, so an old "Yes, remove it" can't be tapped by mistake.
- **Empty chat:** page-aware starter chips (§11) use the same component.
- **Repeated decisions** (liked / not for us / not tried yet for each of this week's drafts) are one
  card, the week switch card, with a three-way choice per draft and none picked, never an `ask_user`
  per draft or a long typed answer.

## 7. Advanced features

### 7.1 The plan tray ("what we've added so far")

The tray is the chat's basket of changes to the site. While you chat nothing is saved; changes
collect in the tray and go live together with one **Save to site**: one commit, one deploy. Same
idea as `batch_changes` in plan-recipes and the stocktake's "Save (n)" (`design.md`, "Batch
writes").

**Weeks.** Planning always starts in **next week**: everything the chat adds to the plan goes
there. This week is never edited directly: it's next week *promoted* by the week switch
(`start_next_week`), which is its own tray item (Switch) and goes first in a batch. Whether to
promote is asked at Finalise, not while the tray is being built (see below), or whenever the editor asks to
start next week ("Start next week (n)" starter chip, "promote next week", "make next week current"): the
**week switch card** shows what moves up, what goes back to the book and each of this week's drafts with
Liked / Not for us / Not tried yet, none picked; *Start the week* is off until every draft has an answer,
and only then is the Switch staged, with the answers on it (it promotes, removes and keeps the drafts itself).
Each draft's photo (72px, with an enlarge mark) opens it **enlarged**: the whole panel on a phone, a large window over the dimmed
page from 720px, with the draft's name and the three answers under the photo; a swipe, the arrows or the arrow keys go to the next or
previous draft, and an answer there moves on to the next draft without one (back to the card once all have one). The name still links
to the recipe.
A link keeps the card as it is (the panel is kept across page swaps, §7.3); the answers picked so far are also kept for the tab
(`recipes-chat-card` in sessionStorage, for that card's conversation and turn), so even a real page load doesn't reset them; the optional
items card keeps its untickings the same way.

**What's in it.** Staged changes: new recipes (drafts, full structured fields + photo), edits,
promotions, removals, next week / not next week, the week switch, servings, and the shopping list.
Each is a small card with a kicker (New, Edit, Promote, Remove, Next week, Switch, List), "added by" and × to drop it.
Tapping a new recipe's card opens its staged ingredients and steps (it has no page yet).

**Card order** (decided, Q16): grouped, in the order Save applies them: 1. Switch, 2. this week's
drafts (Promote / Remove), 3. New recipes, 4. Added to next week, 5. Edits, 6. Shopping list. Newest
first within a group, each still marked who added it. A newly added card is highlighted and the row
scrolls to it.

**Size on a phone** (decided, Q15): the strip shows the cards in a sideways-scrolling row. While
the on-screen keyboard is open (detected with `visualViewport`), it folds to one line
("Tray · 8 changes"), tappable to open; it unfolds when the keyboard closes or a message is sent.

**D5. One tray per household** (decided, Q3): both editors, any device, any chat, see and add to
the same tray. Stored in Supabase (`trays`: status, items JSON, list version, created at, updated
at/by). Public callers can't see it (4.1). The panel loads the tray from `/chat` when it opens,
like the chat itself, and only once "who am I" (`GET /chat/me`) has said editor; the site's pages
still never load what they show at runtime. Only that answer makes it an editor's chat: until then the browser is a visitor. When "who am I"
can't be reached (a phone offline for a moment, a server error) the chat is the visitor's, a line
under the header says the sign-in couldn't be checked, and it is asked again quietly on a timer,
on opening the panel, on coming back to the page and on coming back online; once the server says
editor, the editor's chat and the tray load. A failed tray load is retried the same way (`src/lib/chat/session.ts`
`refreshMe`, `src/lib/chat/tray.ts` `loadTray`). For an editor, and only an editor (a visitor's check never reads the
database), "who am I" also says how many changes wait in the tray (`tray: { count }`, `trayCount()` in `lib/tray-store.ts`, read fresh), so until
the tray itself has loaded the strip shows that number, placeholder cards and a disabled button; an empty tray shows nothing.

#### The saved tray

Working the tray out (the balance, the list, problems, what Save now may take) is a dry run over the whole book. So `trayView`
(`lib/tray.ts`) keeps its result on the tray's row (`trays.view`: `{ label, view }`), labelled with what it was worked out from: the
tray's version and status, the head commit of `main` and the backend release. While the label matches, opening the tray reads no recipes: one
request for the head commit, plus fresh links for staged photos (links are never kept). Anything else works it out again once and keeps
it. Turns, follow-ups and finished photos do that in the background (`keepTrayView`), so the next open finds it. A view that changes with
time (a photo being made, a running Finalise) is never kept, and **Save never uses it**: it reads and checks everything fresh.
Without the column (the migration not applied) the tray is worked out on every open, as before.

When the book must be read, the branch snapshot (`branchSnapshot()` in `lib/github.ts`) takes every recipe, the list, the catalogue and
the use-by dates in one GraphQL request per head commit; if that fails, file by file. The cached recipe index is built from the same snapshot.

#### Photos are generated when a recipe is staged (decided)

Generating is cheap, and the cards are the point of the tray, so a new recipe gets its photo as
soon as it's staged, not at Save:

- Order as today: the source page's photo (`og:image` / JSON-LD), else generated with OpenRouter.
- The card shows "Making the photo…" until it's ready (generation runs in the background; the
  chat goes on).
- Staged photos live in a private **Supabase Storage** bucket (`tray-photos/<tray>/<slug>.jpg`),
  shown to editors through short-lived signed URLs. Not in git: committing them would deploy
  (the upload page uses `[skip ci]` for this today) and leave orphans when an item is dropped.
- Don't like it? "New photo" on the card regenerates; an upload link stays the fallback. To steer it ("on a wooden board,
  a bit charred"), the model passes `photo_description` to `stage_create_recipe` / `stage_update_recipe`: it leads the image
  prompt over the house style and stays on the card, so "New photo" remakes it the same way.
- At Save the photo bytes go into the same commit as the recipe (`images/recipes/<slug>.jpg`),
  then the staged copy is deleted. Dropping an item or the tray expiring deletes its photo too.

#### Finalise, then Save (decided)

The shopping list is built by the server (phase 7, `docs/structured-ingredients.md` section 6), while Save is a plain
button with no model in it. Finalise list is a short **review** of the built list before Save becomes available:

```
 collecting ──"Finalise list"──▶ (promote question?) ──▶ model review (only if flagged) ──▶ optional items card ──▶ ready ──"Save to site"──▶ saved
     ▲                                                                                                        │
     └──────────── a change that brings a new flag or a new optional item ────────────────────────────────────┘   (other changes keep Save)
```

- **Collecting:** the tray strip's button is **Finalise list**. There's no Save button yet.
- **The List card** appears as soon as the tray changes next week ("86 items for 5 recipes", tap to preview by aisle):
  the server builds it (`buildShoppingList` in `lib/shopping-list.ts`) inside every tray write and keeps it current; it
  is never out of date. Review patches (`stage_shopping_list_edits`) and the optional-item answers are stored on the card
  and re-applied by item id on every rebuild; one whose item is gone shows as a note ("1 edit no longer applies").
- **Finalise list** runs: the promote question (*Start next week* · *No, just add these*; the first opens the week switch card, 7.1, the second adds the tray's recipes to the planned week and carries on; both answered by the server) only if next week on the site has recipes and the tray adds more to it (a fix to a planned recipe skips it); then the model, ONLY if
  the server flags something (a fraction of something bought whole at the planned servings, close names on items bought in
  the same unit, a very large total, a recipe with no ingredients), with one `stage_shopping_list_edits` call; then the
  **optional items card** (`lib/optional-review.ts`, no model). With nothing flagged and nothing optional there is no model
  call and Save is offered at once. "Reviewing the list…" (`finalising`) lasts only while the model runs.
- **Ready:** the button becomes **Save to site (n)**. A later change keeps Save unless it brings a flag or an optional
  item the user hasn't seen; then Finalise list comes back for just that.
  The optional-item answers are also saved with the list (`optional` in `shopping-list.json`, item id -> keep / drop): a later
  change to the same week applies them and asks only about an item a new recipe needs. The week switch clears them. An item left
  off that way is named on the List card, and `review_optional` brings it back.
- **No amounts:** main ingredients without an amount ("Eggs, to taste") can't be scaled, so the site names them at the end of
  Finalise and when servings are set for that recipe (`unmeasuredMains`; not staples, pantry items, optional or "to serve").
- **Planned servings** default to 4 whatever the recipe serves. When they differ, the bot's line and the recipe's card say so
  ("recipe serves 1, scaled to 4"). They can be staged at any time (`stage_set_shopping_servings`): they apply on top of the list (always
  written for 2 servings), so they never need a review. What's at home (the stocktake card) is checked against the
  rebuilt list by item name.
- **Asking to save in chat** ("ok save it") while collecting: the agent explains the shopping list
  has to be made first and offers chips *Finalise list* · *Not yet*. It never saves itself; Save
  stays a tap by a person (below).
- **No list needed** when the tray doesn't change next week (e.g. only a typo fix
  or promoting a draft): Save is available straight away, no Finalise step.

#### Save

- Re-validates everything against the repo as it is now (things may have changed since staging,
  e.g. an edit through the MCP), then commits once, with the photos, and empties the tray. The
  chat gets a summary with the new cards, shown as "Publishing…" until the pages are live (§7.3).
- If a staged item clashes (its recipe was changed, renamed, promoted or removed elsewhere since
  it was staged), Save stops and nothing is committed. The card is flagged with a one-line reason
  ("changed elsewhere"), but has no buttons of its own: **the bot resolves it** (decided, Q17). It
  explains what changed and asks with chips (e.g. *Keep yours (15 min)* · *Keep theirs (20 min)* ·
  *Drop it*), or takes a typed answer. Tapping the flagged card asks the bot about it. If the fix
  changes next week, the list goes out of date and Finalise list comes back, like any tray change.
- Save is a **button press by a person**, never a model tool call. The model can suggest it; only
  the user commits. That's also the main defence against instructions hidden in fetched pages or
  screenshots: at worst they put something odd in the tray, where you see it before saving.

#### 7 days, then it expires (decided)

We shop for a week, so a tray lives **7 days from its first item**:

- The tray strip shows when it expires ("until Fri"). From a day before, opening the chat says
  "The tray expires tomorrow" with *Finalise list* / *Save to site* chips.
- On expiry the items and their staged photos are deleted. The chats that added them keep their
  history, so it can be rebuilt by asking.
- Saving empties the tray; the next item starts a new 7-day tray.
- Errors found while staging (dry-run of each change) show on the card straight away, so an
  expiring tray isn't full of surprises.

#### Quick fixes: "Save now" (decided, Q5)

A fix like "it's 35 minutes, not 25" goes into the tray as a card like everything else. If it
doesn't touch the week's plan, its card has its own **Save now**, which commits just that item (one
commit, one deploy; same re-check and same human tap as Save). The rest of the tray waits. This
stops quick fixes getting stuck behind an unfinished week or lost when a tray expires. The agent
never commits directly.

The server decides what qualifies, from the change itself:

- **Can be saved alone:** title, steps, notes, time, calories, tags, course, photo, promoting a
  draft, and ingredient edits to a recipe that isn't in next week.
- **Waits for Finalise:** new recipes, removals, adding to or taking off next week, the week switch,
  servings, and ingredient edits to a recipe in next week (they change the shopping list, so they
  mark it out of date).

### 7.2 Page context

Every page embeds a small JSON literal at build time (allowed by the static rules):
`{ "page": "recipe", "slug": "steamed-rice", "title": "Steamed rice" }`, `{ "page": "index" }`,
`{ "page": "shopping" }`. The chat (`pageState` in `src/lib/chat/turn.ts`) adds live UI state that matters (recipe page: selected servings;
index: active filter and search text) and sends it with every message.

- The server **re-resolves** the slug itself (`get_recipe`) instead of trusting page text, and
  injects it as a short system note on that turn ("The user is viewing: Steamed rice
  (steamed-rice), serves 4, a regular recipe, in this week, not in next week").
- **Vocabulary clash to settle in the prompt:** on a recipe page, "add this recipe" can't mean
  create (it exists). It should mean "add it to next week" (stage `set_week_recipes`), since
  planning is always for next week, the same as plan-recipes. The bot says "this week" and "next
  week" to users; `current` / `next` stay tool words.
- The panel shows the context as a dismissable chip above the input ("On: Steamed rice") so the
  user knows what "this" refers to and can drop it.

### 7.3 Navigation

- The bot only offers (`offer_navigation`); the user taps.
- Links swap pages in place (Astro's `ClientRouter`: the next page's static HTML is fetched and its
  `<body>` swapped in, no full page load), and the chat island is kept (`transition:persist`), so the
  panel, the conversation, a reply still streaming, the unsent text and a card half answered simply
  stay. The chat takes the new page's context (`#page-context`), its empty chat's starters and the
  new `<body>`'s classes on `astro:after-swap` (`pageSwapped()` in `app.ts`).
- A real page load (reload, a link typed in, a magic link, a page that couldn't be swapped) still
  restores the panel: open state and the active conversation id in `sessionStorage`, history
  re-fetched (editor) or read from `localStorage` (anonymous), and the picks on an open review card
  (`recipes-chat-card`).
- That restore is within one visit (one tab: a `sessionStorage` marker, `recipes-chat-visit`). A new
  visit starts a new conversation, signed in or not: the visitor's stored history is cleared and an
  editor's last conversation isn't reopened (it stays in the Chats list); the tray is untouched. A
  magic link back from a sign-in started in the chat counts as the same visit, and an editor whose
  newest reply hasn't been seen (`/chat/me` `last_reply`) gets that conversation.
- Navigating while a reply is still streaming is fine: a swap doesn't cut the stream (a real page load
  still would; an editor's turn then carries on on the server and is picked up, §11).
- **Deploy lag:** a recipe saved a minute ago has no page yet. Cards and links for just-saved
  recipes show "Publishing…" and stay disabled until the page exists (the server can check with a
  HEAD request to the Pages URL; the client asks `/chat/status`, not the Pages URL directly).

### 7.4 Structured ingredients and the server-built shopping list (built, phase 7)

Built from **`docs/structured-ingredients.md`**. Finalise used to have the model write the whole list (match, scale,
convert, add up and split every ingredient across the week's recipes), and on 16 Nov 2026 that ran out of tokens
or time on both attempts. The proposal makes each recipe's ingredients structured data in its frontmatter (amount,
unit from a fixed list, name, note, and the catalogue `item`), the only place they live: the page's ingredient
list, the servings selector, `scale_recipe` and the shopping list are generated from it. An ingredient catalogue
in the repo (`data/ingredients.json`) holds aisles, shopping units and conversions; `buildShoppingList` is a plain
sum in today's `shopping-list.json` format. Finalise then stages the built list with no model call, and the model
only reviews it with small patches (pack sizes, merges, notes, the user's asks). The tray rebuilds the list on
every change, so it is never out of date; Finalise list becomes a short review (the promote question, the model's
review when something is flagged, then one card asking which optional items to keep) before Save.

## 8. Safety, abuse and cost

- **Spend caps** are the credit limits on the two OpenRouter keys (D3): public traffic can't touch
  the editors' budget.
- **Rate limits** on `/chat` on top, so the public cap isn't burned by one visitor: per IP for
  anonymous (e.g. 20 messages/hour, 100/day), plus a cap on message length and turns per chat.
  Editors get generous limits. Counters in Supabase (no new service).
- **Public chat is read-only**: it gets the public key, the public model, the read and UI tools,
  no attachments and no `fetch_url`.
- **Prompt injection** from fetched recipe pages and screenshots: content is data; writes only
  stage; only a human tap on Save commits; regular recipes still can't be deleted (server rule).
- **Rendering model output:** the chat never turns model text into markup (no `innerHTML`, no `dangerouslySetInnerHTML`: `src/lib/chat/render.ts` +
  `src/islands/chat/RichText.tsx`, and a test scans the chat's source for them). A tiny renderer
  supports paragraphs, bold, lists and links, and allows only links to the site's own origin
  (anything else is shown as plain text). Cards are built from server data, not model text.
- **Secrets:** nothing secret in the prompt; the Supabase service key and both OpenRouter keys live
  only in Vercel env.
- **`fetch_url`** only fetches public http(s) URLs (no private IPs or localhost), with size and
  time limits, so it can't be used to probe Vercel's network.
- **Privacy:** chats are stored. Say so in the panel's first-run line.

### 8.1 Observability (Langfuse)

Every chat turn is traced in **Langfuse**, so we can see what the agent did, what it cost and where
it went wrong, and so the model trial (Q9) has real numbers.

**What a trace holds.** One trace per `/chat` request (one user turn):

| Field | Value |
| --- | --- |
| Session | the conversation id, so a whole chat reads as one session |
| User | the Supabase user id for editors; `public` plus a hashed IP for visitors (never the raw IP or email) |
| Tags / metadata | mode (`public` / `editor`), model, page context, tray state, prompt version (the git sha of the system prompt and workflow guide) |
| Root | an `agent` observation named `chat`: the user's message in, the answer out (that is the trace's input and output), with the turn's model on it (so the trace list shows which model answered) and `timing` in metadata: `firstTextMs`, the turn's own time to first token as the user feels it (tools and earlier rounds included), and `turnMs` |
| Generations | `generate-response`, one per model call, nested under the root: every message the model saw (system prompt included, photos as media), its answer as an assistant message with its tool calls and thinking, tokens (OpenAI usage schema, so cached and reasoning tokens are split out), cost (OpenRouter returns it in `usage`), time to first token, finish reason, the provider OpenRouter sent the call to and the model id it reports (`provider`, `servedModel` in metadata: speed and quality vary by provider; when the served model differs from the one asked for, it becomes the generation's model and `requestedModel` keeps the other); `suggest-replies` for the chips follow-up |
| Other traces | `generate-recipe-photo` (a generated photo: made in the background, so its own trace, but in the turn's session, for the same user, with the turn's trace id as `requestedBy`; tags `image` plus `tray`, `regenerate` or `mcp`; the photo itself is the `generate-image` generation's output, uploaded as media), `photo lot` / `photo report` (photo reading: `photo-grouping` and each `photo read n` are generations with their tokens and cost), `chat follow-up`, `tray`, `tray-save` |
| Tool calls | one per call, named after the tool, a sibling of the generation that asked for it: `retriever` for lookups (the read tools), `tool` for everything else; arguments, result, the `tool_call_id`, `access` level, and **refused** (WARNING) when 4.1's dispatcher blocks it |
| Events | tray changes (staged, dropped, Finalise, promote question answered, clash), Save / Save now with the commit link, rate-limit hits, OpenRouter out-of-credit |

**Scores** (quality signals, per trace):

- Thumbs up / down, **for editors only** (decided, Q19), sent through `/chat` and recorded as the
  Langfuse score `user-feedback` on that turn's trace (1 = up, 0 = down). Visitors see no controls.
  See "Feedback controls" in §9 for how they look and behave
  ([sketch](https://claude.ai/artifact/LRzwSs6zavKTLxNeqzahCv)).
- Automatic: tool error, refused tool call, empty reply, the user dropping a tray item the bot just
  staged, a Finalise that ended in a typed "not yet".

**How it's wired.**

- The Langfuse JS SDK v6 (`@langfuse/tracing` + `@langfuse/otel`, OpenTelemetry) in the Vercel
  functions, on its own TracerProvider (never the global one). `lib/langfuse.ts` wraps it in a small
  `startTrace()` API (`generation`, `span`, `event`, `finish`) that the agent loop, Save and photo
  generation use. Trace attributes (user, session, tags, trace name, prompt version) are propagated
  to every observation; observation names are stable (no round numbers or models in them).
  Environment and release come from the deployment. Scores go through `@langfuse/client`
  (`POST /api/public/scores`). `/mcp` itself makes no model calls, so it isn't traced.
- Spans are batched and flushed when a trace finishes, kept alive with Vercel's `waitUntil`, so
  tracing never adds latency. **If Langfuse is down or slow, the chat carries on**: tracing errors
  are swallowed and logged once.
- Env vars on Vercel: `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL`. Without
  them tracing is off and nothing else changes.
- OpenRouter can also forward its own request logs to Langfuse ("broadcast"); check whether that's
  worth turning on alongside, or whether our own traces are enough (ours have the tool calls and
  tray events, OpenRouter's don't).
- Prompts stay in git (the workflow guides already live there); Langfuse only records which
  version a trace used.

**Privacy.** Traces contain what people typed, so:

- Never in a trace: Supabase tokens, API keys, `Authorization` headers, raw IPs, emails. Callers
  never record them, and a mask on the span processor redacts any that slip through (emails,
  bearer tokens, JWTs, OpenRouter / Langfuse / GitHub keys).
- Screenshots and photos sent in chat are uploaded with the trace (decided), so a bad recipe
  import can be checked against what the model actually saw. Generated dish photos are linked, not
  re-uploaded.
- Traces are kept for **a month** (decided), longer than the chats themselves (2 weeks, Q8), so
  something reported late can still be looked into. Set via Langfuse's data retention, or a monthly
  clean-up if the plan doesn't offer it.
- **Langfuse Cloud**, EU region (decided, Q18), so chat text stays in one place.

**What it's for in practice:**

- Cost per chat and per day, for each key, against the OpenRouter credit limits (Q10).
- The model trial (Q9): the Langfuse dataset `chat-editor-turns` (source: `mcp-server/evals/chat-editor-turns.json`)
  holds single editor turns taken from real chats, each with the tools it must and mustn't call; `npm run eval` in
  `mcp-server/` replays them through the real `/chat` handler with only the model real (GitHub and Supabase faked), scores
  them with code checks (no LLM judge yet) and records each run as a Langfuse experiment, so a candidate model's runs are
  compared with the current model's baseline case by case (`mcp-server/evals/README.md`). A full planning run (photos,
  several turns) isn't in it yet.
- Debugging: a thumbs-down or a failed Save links straight to the trace with every tool call.
- Security: refused write attempts and failed token checks show up as events and can be filtered.

## 9. UI

Follow `design.md`: stroke icons (a speech-bubble icon, no emoji), cherry accent, purple only for
draft kickers, calm states.

**Feedback controls** (editors only; 8.1, [sketch](https://claude.ai/artifact/LRzwSs6zavKTLxNeqzahCv)):

- **Where:** one pair per turn, under the bot's last message of that turn (one turn is one trace,
  so one score), left-aligned, before that turn's suggested-reply chips. Earlier turns keep their
  pair, dimmed to about half opacity, and still work.
- **Look:** two thumb icons (up, down) as 32px round icon buttons with 17px stroke icons in
  `--icon-muted`, no labels, no emoji; a `--track` circle on hover. `aria-label` "Good reply" /
  "Bad reply", `aria-pressed` for the chosen one.
- **Thumbs up:** one tap fills the icon in `--accent-strong` and shows a muted "Thanks" beside it.
  The score is sent at once.
- **Thumbs down:** fills the same way, sends the score at once, and opens a small box under the row:
  "What went wrong? (optional)", reason chips you can pick several of (*Wrong recipe* · *Didn't do
  what I asked* · *Wrong amounts* · *Too slow* · *Something else*; picked chips get the accent
  border on `--current-soft`), a one-line "Add a note" field, and *Skip* (text button) · *Send*
  (small primary button). Send adds the reasons and note to the score as its comment; Skip keeps
  the plain thumbs down.
- **After sending:** the box closes to one muted line beside the icons, "Sent: Wrong amounts" (or
  just "Sent").
- **Changing it:** tapping the other thumb switches the score (thumbs down opens the box again);
  tapping the chosen thumb clears it (the score is deleted).

- **Bubble:** 56px round, `--accent-strong`, bottom-right with 16px + safe-area inset. Closing the
  panel never stops an answer. While one is on its way (a message, Finalise list, Save to site) the
  bubble has a turning ring; when it arrives (or fails) the ring becomes the unread dot, until the
  panel is opened. Both are kept in `sessionStorage` (`recipes-chat-ui`: `unread`, `pending`), so they
  follow you to other pages of the tab: an editor's turn left mid-answer is picked up on the next page
  (`resumePending`: it waits on `ended_turns` like a dropped stream does) and the panel there shows
  "Still working on it…" with the input held until it ends. A visitor's turn can't follow (it ends
  with the page), but on the same page it gets the ring and the dot too.
- **Panel:** on a phone, a full-height bottom sheet (reusing `.sheet`); from 720px, a 400×640
  floating panel anchored to the bubble. Header: chat title, Chats list, New chat, close.
  Back closes an enlarged photo first, then (on a phone, where it covers the page) the panel.
- **Collisions:** the shopping page has a sticky Save bar and its own bottom sheets. The
  bubble moves up above the Save bar (the recipe page's cook bar is at the top) and hides while another sheet is
  open. The recipe page's two scroll panes from 720px must not be covered.
- **Mobile keyboard:** size the panel with `visualViewport`, so the input stays above the keyboard.
- **Streaming:** text streams in; tool activity shows as one quiet status line ("Looking through
  the recipes…"), not raw tool names.
- **A dropped stream doesn't lose an editor's turn:** a phone that switches to another app or tab
  (or a page change) drops the stream, which the browser reports only as "network error". An
  editor's turn is not tied to the connection: it runs to the end on the server (kept alive with
  Vercel's `waitUntil`), its answer and tray changes are stored, and a turn that fails stores a
  marker row (no content, `ui.error`, never shown to the model). `GET /chat/conversations/:id`
  returns `ended_turns` (`{ turnId: null | "error" }`). The panel, having had the turn id from
  the stream's `meta`, says "Still working on it… The answer will show here when it's ready",
  checks every 4s while the page is visible (and at once when it comes back), then shows the
  conversation as stored. It gives up after 6 minutes. A visitor's turn, stored nowhere, still
  stops with the connection, and a stream that ends without `done` counts as dropped.
- **Wake lock:** the recipe page's "Keep screen on" keeps working while the panel is open.

## 10. Gaps found in the brief

1. **CLAUDE.md's framing** (Notion replacement, static-first with exceptions) no longer fits;
   rewrite it (§2).
2. **Tool drift** between MCP and chat unless they share one registry (D2).
3. **Trusting client history** would let anyone forge tool results; editors' history must be
   server-owned (D4).
4. **Abuse and cost** of a public endpoint calling a paid model (§8).
5. **"Add" on an existing recipe**: "add this recipe" on its own page means "add to next week" (§7.2).
6. **Deploy lag**: saved recipes aren't on the site for a minute or two (§7.3).
7. **Navigation** keeps the chat: links swap pages in place and the island is kept; a real page load restores it (§7.3).
8. **Inputs the editor flow depends on**: today you hand over screenshots and links. The chat needs
   image attachments (camera / photo library) and our own `fetch_url` (D3: no hosted web fetch
   through OpenRouter). The recipe's own photo (source-link image, else generated, else the upload
   link) still needs to work from chat.
9. **The plan-recipes guide assumes an MCP client** (`AskUserQuestion`, one `batch_changes`). In
   chat, `ask_user` chips and the tray replace those; the guide needs a short "in chat" section
   or a chat-specific variant, kept in `mcp-server/workflows/`. It was also written for a strong
   Claude model: check that the editor model follows it, and tighten the guide where it doesn't.
10. **Two editors at once**: a shared tray (D5) with per-user chats means each tray item records
    who added it and why, and a conflict rule (the server re-validates on Save; the second Save
    sees the first's result).
11. **Undo after save**: today nothing reverts a commit. At least show what was committed with a
    link; a revert tool is a later phase.
12. **Observability**: tool calls, errors, cost and quality per chat, in Langfuse (8.1).

## 11. Suggested additional features

Ranked roughly by value for effort:

1. **Cooking help on recipe pages** (read-only, high value): substitutions, "what's step 4
   again?", unit conversions, scaling to 6, using the page context and the selected servings.
2. **Page-aware starter prompts** as chips (the suggested-reply component, 6.1) when a chat is empty: on a recipe page "Add to this
   week", "Swap an ingredient"; on the index "Something quick tonight"; on the shopping page "What's
   left to buy?".
3. **"What can I make with what's at home?"** using the stocktake on `shopping-list.json`.
4. **Stocktake by chat** for editors: "we've got 6 eggs and plenty of rice" → stages the
   `/stocktake` update.
5. **Switch weeks by chat**: on the day next week starts, the week switch card (7.1, Q13b) asks
   about each of this week's drafts (liked / not for us / not tried yet), the same decisions
   plan-recipes asks, staged as one `start_next_week` with the answers on it.
6. **Week balance**: totals for the planned week (calories, protein, how many fish/veg dinners)
   shown on the tray.
7. **Voice input** (Web Speech API, progressive) for hands-busy cooking. *Later.*
8. **Diff view** for staged edits (before/after of the changed lines) on the tray card. *Later.*
9. **Revert last save** (a server tool that reverts the chat's last commit). *Later.*

Built in phase 6 (1, 3, 4 and 6 above): `scale_recipe` (the recipe page's scaling rules, now `scaledMarkdown` / `formatQuantity` in `shared/`, one copy for the site and the backend), `recipes_from_home` (`lib/at-home.ts`, ranks the book by the stocktake; starter chip on the shopping page), `stage_stocktake` (an "At home" tray card, same validation as `/stocktake`, refused with a 409 if the list changed since it was staged, Save now eligible) and the tray's week balance line (`weekBalance` in `lib/tray.ts`, from recipe data, no model). Item 5 (switching weeks by chat) is the Finalise flow of phase 4.

## 12. Phases

Each phase ships and is useful on its own.

| # | Phase | Contents | Depends on |
| --- | --- | --- | --- |
| 0 | Groundwork | CLAUDE.md rewrite (§2), tool registry refactor (D2) with the dispatcher, `access` levels and the registry-wide auth test (4.1), `search_recipes`, page-context JSON in the build | – |
| 1 | Read-only chat | Bubble + panel, `/chat` streaming through OpenRouter (public key + model), catalogue prompt, anonymous mode, local history, rate limits, safe renderer, suggested replies (6.1), Langfuse tracing (8.1) | 0 |
| 2 | Cards + navigation | `show_recipes`, `offer_navigation` and action chips, panel restore across page loads, starter chips | 1 |
| 3 | Sign-in + per-user chats | Shared sign-in store (4.2, `src/lib/auth.ts`), editor key + model, Supabase tables, chats list, server-owned history, editors' thumbs up / down (8.1) | 1 |
| 4 | Editor writes via the tray | Staging with dry-run validation, `ask_user` chips (Finalise needs them), "Save now" for quick fixes, household tray UI ("added by", 7-day expiry), photos generated on staging (Supabase Storage), Finalise list → Save → one `batch_changes`, clash handling, publishing state | 2, 3 |
| 5 | Full plan-recipes in chat | Image attachments, `fetch_url`, `ask_user` chips, photo handling, chat section in the workflow guide | 4 |
| 6 | Extras | §11, picked by value | 4 |
| 7 | Structured ingredients + server-built list (proposed, 7.4, `docs/structured-ingredients.md`) | Ingredients as frontmatter data + migration, ingredient catalogue (`data/ingredients.json`), `buildShoppingList`, Finalise = build then review patches, catalogue write-back | 4 |

## 13. Decisions and open questions

Decided:

- **Q1.** Anyone can chat; visitors who aren't signed in get read-only chat.
- **Q2.** Public and editor chats use different models, both through OpenRouter, each on its own
  key with its own spend cap (D3).
- **Q3.** One plan tray per household (D5).
- **Q4.** Chat history is per user (§5).
- Suggested replies on most turns (6.1).
- CLAUDE.md gets reframed rather than patched (§2).
- Tray: photos generated when a recipe is staged; the shopping list is built by "Finalise list" before Save appears; a tray expires 7 days after its first item; quick fixes that don't touch the week get their own "Save now" (7.1, Q5).
- Sign-in stays email + password + email code; no Google or Apple for now (4.2).
- Planning always starts in next week; this week is only ever next week promoted by the switch (7.1).
- **Q6.** One editors list for everything: `SHOPPING_EDITORS` becomes `EDITORS` (old name kept as a
  fallback).
- **Q8.** Chats are deleted 2 weeks after their last message (§5).
- **Q13.** The tray collects without asking; at Finalise, if next week already has recipes and the tray adds more, the
  agent asks whether it's ready to become this week (*Start next week* · *No, just add these*). The second is the explicit ask to
  add to a planned next week: the list's review and Save follow. A typed "not yet" does nothing (7.1).
- **Q13b.** Starting next week is the **week switch card**, reachable any time ("Start next week (n)" starter chip,
  "promote next week", "make next week current", or Finalise): what moves up, what goes back to the book, and every draft
  of this week with Liked / Not for us / Not tried yet. Nothing is preselected and nothing is assumed: *Start the week*
  stays off until each draft has an answer, the server refuses an incomplete one, and the switch operation itself refuses
  to run without an answer per draft. Not tried yet keeps the draft in this week. Nothing is staged before *Start the week*;
  then one Switch card carries the answers (7.1).
- **Q15.** The tray strip stays full size (cards in a sideways-scrolling row) normally, and folds
  to one line ("Tray · 8 changes") while the keyboard is open, so the conversation keeps room
  while typing. It comes back when the keyboard closes or the message is sent (7.1).
- **Q16.** Tray cards are grouped, in the order Save applies them: switch, this week's drafts
  (promote/remove), new recipes, added to next week, edits, shopping list; newest first within a
  group (7.1).
- **Q17.** Clashes at Save are resolved through the bot: the card is only flagged with the reason;
  the bot explains and asks with chips (7.1).
- **Q18.** Langfuse Cloud, EU region; traces kept a month, screenshots included (8.1).
- **Q19.** Thumbs up / down for editors only (8.1).
- **Q14.** One Save for the week: adding to next week waits for Finalise (it changes the list);
  Save now stays for quick fixes only.

Open (Petro will settle these):

- **Q9.** Which models to start with for `CHAT_PUBLIC_MODEL` and `CHAT_EDITOR_MODEL`. Suggest a
  short trial in phase 1/4: a handful of real questions and one full plan-recipes run, comparing
  tool-calling reliability and cost per chat.
- **Q10.** Credit limits for the two keys (sets how tight the public rate limits need to be).
- **Q20.** Structured ingredients and the server-built shopping list (7.4): go ahead with the rollout? Its own questions (S1–S4) are in
  `docs/structured-ingredients.md`.



## 14. Switches

Three levels, from small to complete: `CHAT_PUBLIC_ENABLED=false` on Vercel (editors only, server-enforced) with `CHAT_PUBLIC=false` in the site build (the bubble hides for visitors); `CHAT_ENABLED=false` on Vercel (every `/chat` route answers 503 `{ disabled: true }` before any other work; `/mcp` and `/stocktake` carry on); and no `CHAT_API_URL` in the site build (no chat code at all). The server variables are read per request; Vercel applies a changed value on the next deployment (Redeploy). The panel shows a locked state for each case. With `CHAT_PUBLIC_ENABLED=false` but the bubble still showing to visitors, a signed-out visitor's panel asks `GET /chat/me` (no token) on load and opens on the sign-in screen ("Chat is for signed-in editors", Sign in) before anything can be typed; while it is asking the panel says "Opening the chat…" and sending waits, and the answer is kept for the tab (`recipes-chat-public` in `sessionStorage`) so later pages show it at once and ask again quietly.
