# Symptoms -> causes

What the user saw or a log line said, what it usually means, where to look, and where it lives in the code. Grep the code for the
exact text when a line isn't here; these are the ones that come up.

## What the user sees in the chat

| The panel says | Usually | Look at | Code |
| --- | --- | --- | --- |
| "That is taking longer than expected, so I've stopped here…" | The turn hit `CHAT_TURN_BUDGET_MS` (200s, checked between model calls) or a model call was still running at `CHAT_TURN_DEADLINE_MS` (250s, aborted). Typical cause: the model looping on a tool that keeps failing (e.g. `stage_update_shopping_list` rejected again and again), or a slow thinking model writing a whole shopping list | Langfuse: count of `generate-response`, their durations and `finishReason`, and the tool observations (repeated `Error:` / `PROBLEM on the card`); Vercel warn `Chat turn stopped after Ns` | `lib/chat.ts` (`stoppedLong`, `chatTurnBudgetMs`), `lib/config.ts` |
| "Sorry, the model stopped before it finished: it ran out of room…" | `finish_reason: length`: the answer (often a big tool call) didn't fit `max_tokens` (`CHAT_EDITOR_MAX_TOKENS` / `CHAT_PUBLIC_MAX_TOKENS`) | Langfuse generation WARNING "cut off at max_tokens", its output tokens; Vercel `Chat round N was cut off` | `cutOffLine`, `logRound` in `lib/chat.ts` |
| "…the connection to it ended early (most likely it took too long)" | The provider stream ended with no finish reason (timeout / provider dropped it), a half-written tool call is lost | Vercel `was cut off (dropped)`, the generation's duration in Langfuse | `streamCompletion` in `lib/chat.ts` |
| "Sorry, I didn't manage to answer that. Could you try again?" | The model returned nothing at all, and nothing was cut | Vercel `Chat turn ended with no text and nothing shown`; the generation output in Langfuse | `lib/chat.ts` |
| "The chat is resting, try again later." | OpenRouter 402/401/403: out of credit or a dead/revoked key | Vercel `OpenRouter answered 402 (model …)`; Langfuse event `out-of-credit`; OpenRouter credit for that key | `friendlyOpenRouterError` in `lib/chat.ts` |
| "The chat is busy right now…" | OpenRouter 429 (provider rate limit) | Vercel `OpenRouter answered 429` | same |
| "This chat model can't read photos…" | OpenRouter refused a chat request with an error about images. The chat model is never sent photos (the reader, `CHAT_VISION_MODEL`, gets them), so find what put an image in the request; don't switch `CHAT_EDITOR_MODEL` to a vision model | Vercel `OpenRouter answered 400 … image`; the request in the Langfuse generation | same |
| "Something went wrong with the chat…" | Any other upstream failure, or an unexpected exception | Vercel `level:error` for `/chat` (`OpenRouter request failed`, `OpenRouter stream error`, a stack trace) | `lib/chat.ts`, `api/chat.ts` |
| A friendly rate-limit message (HTTP 429) | Visitor over `CHAT_PUBLIC_HOURLY_LIMIT` (20) / daily (100) / site-wide 300 an hour, or an editor over 200 an hour | Vercel `Chat rate limit (hour) hit by …`; `rate_limits` table | `lib/rate-limit.ts` |
| Locked panel ("switched off" / "editors only") | `CHAT_ENABLED=false` or `CHAT_PUBLIC_ENABLED=false` on Vercel (needs a redeploy to change) | Vercel env vars | `lib/chat-switch.ts` |
| Signed-in editor treated as a visitor | Their email isn't in `EDITORS` (or `SHOPPING_EDITORS`) for that environment | Vercel env vars per target (Preview vs Production differ) | `lib/auth.ts`, `lib/config.ts` |
| Avatar shows signed in but the chat stays on "Opening the chat…" or the locked sign-in screen, until a reload | The chat island woke before the sign-in store was started; the chat calls `startAuth` itself to prevent this, so check that call still runs | Supabase auth logs show a sign-in with no `/auth/v1/user` check after it; PostHog has the taps | `src/lib/auth.ts` (`startAuth`), `src/islands/chat/Chat.tsx` |
| Finalise list keeps asking "Is it ready to become this week?", and "Not yet" never leads to Save | The promote question: a typed "not yet" stages nothing and stops. It is asked only when next week has recipes and the tray adds more; "No, just add these" carries on to Save | The `trays` row (`kind`s in items), the turns after "Finalise list" | `plansNextWeek` in `lib/tray.ts`, the `finalise` branch in `api/chat.ts` |
| A recipe asked for "in the book" / "our breakfast recipes" landed in next week (a List card appeared with it) | The `stage_create_recipe` call had `next_week: true`: the model misread the wording. `next_week` is required, and a call without it is refused with "Say where the recipe goes…" | The `trays` row: the `new` item's `op.week` (`"next"` = next week, absent = book only) and a `list` item; the call's arguments in the `role='assistant'` row or the Langfuse tool observation. To fix the tray by hand: drop `op.week` and the `list` item, bump `version` | `stageCreateShape` / `NEXT_WEEK_MISSING` in `lib/tools.ts`, the "Where a new recipe goes" rule in `lib/chat-prompt.ts`; evals `add-to-book-*` |
| Code-like text in a reply (`<｜DSML｜ calls>`, `<tool_call>`) | The model wrote a tool call as text, usually on the last call of a turn that used all `MAX_TOOL_ROUNDS` (6), which has no tools. It should never be shown: the reply says the card still needs fixing | Langfuse: `metadata.toolCallAsText` on the `generate-response`; Vercel `wrote a tool call as text`; which `PROBLEM on the card` kept the rounds busy | `createToolTextFilter` in `lib/chat.ts` |
| "I'll read your photo" and then nothing | The model never called `read_recipe_photos`. It is reminded once at the end of the turn and decides; if it still doesn't, the reply says the reading hasn't started | Langfuse: the `photo-reminder` generation, then `read_recipe_photos` with `metadata.reminded`; Vercel `didn't call read_recipe_photos` | `remindOfPhotos` in `lib/chat.ts` |
| A card keeps the same catalogue problem however often the bot "fixes" it | The fix never reaches the card, or the model sees only part of the problem: an edit keeps only the fields in `EDIT_FIELDS` (`catalogue` must be one), and the problem text is cut at `MAX_PROBLEM_CHARS` | The `stage_update_recipe` observations: the same `PROBLEM` after a call that carried the `catalogue` fix | `EDIT_FIELDS`, `MAX_PROBLEM_CHARS`, `tidyError` in `lib/tray.ts` |

## Tool results the model got (the tool observations in Langfuse; also `messages` rows with `role = 'tool'`)

| Result | Means |
| --- | --- |
| `Error: Invalid arguments for "<tool>": <path>: Required` | The model's arguments failed the zod schema (a required field missing, wrong type). Repeated, it is what burns a turn's time budget. Check the generation's output: often the model was cut off mid-arguments or "forgot" a big field like `sections` |
| `PROBLEM on the card: …` | Staged, but the dry run found a problem (e.g. a multi-recipe shopping item without `amounts`, a kitchen measure in a quantity); the card shows it and Save refuses until it's fixed (`lib/tools.ts`, `lib/operations.ts`, `lib/shopping-list.ts` rules) |
| `Error: "<tool>" is not available here.` / Vercel `Model asked for a tool it was not offered` | The model called a tool its role isn't offered (a visitor asking to add a recipe). Expected and harmless; WARNING "refused" in Langfuse |
| `Not allowed…` / Vercel `Refused tool …` | `dispatch()` refused by role (`lib/tools.ts`); should only happen if the offered list and the registry disagree: a bug |
| `Error: too many tool calls…` / `…already read as much as it can` | Per-reply (4) / per-turn (10) / 80k-character caps in `lib/chat.ts` |

## Log lines (Vercel) worth knowing

| Line | Means |
| --- | --- |
| `Chat rate limiting is on its in-memory fallback because Supabase failed.` / `Rate limit check failed, using the in-memory limiter` | Supabase RPC `rate_limit_hit` failed (Supabase down, wrong `SUPABASE_SERVICE_ROLE_KEY`, migration missing); limits still apply per instance. Check Supabase `query_logs` |
| `Editor chat is not set up: …` | Missing `OPENROUTER_CHAT_EDITOR_KEY`/`OPENROUTER_API_KEY` or `SUPABASE_SERVICE_ROLE_KEY` in that environment |
| `Saving the answer failed:` / `Saving the chat failed:` / `Loading the tray failed:` / `Saving the tray failed:` | A Supabase write/read from `lib/chat-store.ts` / `lib/tray-store.ts` failed; the turn may have run but not been stored. Supabase API logs at that time |
| `Photo for a staged item failed:` / `Remaking a photo failed:` | Photo from the source link or the image model failed (`lib/tray-photos.ts`, `lib/image-generation.ts`); Langfuse `generate-recipe-photo` with ERROR has the model's message |
| `Langfuse … failed (further failures are not logged)` | Tracing failed once (bad keys, Langfuse down); the chat is unaffected. Check the three `LANGFUSE_*` vars |
| `The … and the … are the same OpenRouter key` | Public and editor chat share a key: public traffic can spend the editor budget. Config warning, not an error |
| `Failed sign-in check (bad token) from visitor …` | An expired/invalid Supabase token was sent; the panel refreshes or asks to sign in again. Many in a row = auth misconfigured (`SUPABASE_URL`/`SUPABASE_ANON_KEY` mismatch between site build and Vercel) |
| `Purging old chats failed:` | `purge_old_chats()` RPC failed (migration missing or permissions) |
| `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/var/task/mcp-server/api/….ts' imported from /var/task/mcp-server/api/….js` (logged at info level, every request incl. `OPTIONS`) | One `api/*.ts` imports another: Vercel compiles each api file to `.js` and ships only `lib/**`, `workflows/**`, `../shared/**` as `.ts`, so the function dies on load and the page sees a network/CORS failure. Move the shared code into `lib/` (`test/api-imports.test.ts` guards this) |

## The tray

- `status = 'finalising'` that never ends: a Finalise turn was killed (function timeout). It counts as collecting again after 6
  minutes (`FINALISE_STALE_MS` in `lib/tray.ts`).
- "Why has X no quantity?": the recipe gives no amount for it ("to taste"), so no servings change can scale it. The bot says so when
  servings are set and at Finalise (`unmeasuredMains`); the fix is amounts in the recipe.
- "Why wasn't I asked about the optional items?" / an item is missing: answered earlier this week, kept in `optional` in
  `shopping-list.json`; the List card names what was left off.
- Save answers 409: the tray changed since the panel loaded (optimistic `version`), the shopping list changed since a stocktake
  was staged, or a clash with the repo (Langfuse `tray-clash` event). `lib/plan-apply.ts`.
- `expires_at` passed: the tray is 7 days old and is treated as empty.

## Deploys

- Vercel deployment CANCELED "Ignored Build Step command returned exit code 0": the commit didn't touch `mcp-server/`. Normal.
- Vercel ERROR: read the build events (`/v3/deployments/<uid>/events`).
- The site (GitHub Pages) didn't update: the Actions "deploy" run for that commit on `main`; Save's commit link is in the
  `tray-save` event in Langfuse.
