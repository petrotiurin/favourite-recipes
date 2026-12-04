<!--
The week switch ("start next week"), included in plan-recipes.md (step 0b) and served on its own as the start-next-week workflow.
Keep it in step with startNextWeek / switchPreview in lib/recipes.ts and the preview_next_week / start_next_week tools in lib/tools.ts.
-->

**What the user may call it.** "Start next week", "promote next week", "make next week current", "move next week up / to this week", "switch weeks", "next week has started", "the new week has begun": all of these are **the week switch**. Never answer them with `promote_recipe` on next week's recipes: those haven't been cooked yet (the server refuses with `PROMOTE_NOT_TRIED`). "Promote" + a **recipe's name** ("we loved the pitta, promote it") is `promote_recipe` for that draft. "Move the soup to this week" is one recipe (`set_week_recipes` week "this"), not the switch. If you can't tell which they mean, ask (AskUserQuestion: "Start next week" / "Promote a recipe") and never guess.

**What the switch does.** One operation, `start_next_week`, in one commit:
- every recipe in **next week** moves up to this week, and next week ends empty;
- **regular** recipes in this week go back to the book (no question; `carry_over` keeps one in this week if the user asks);
- every **draft** in this week gets the user's answer: `liked` (promoted to a regular recipe, leaves the week), `remove` (not for us: deleted with its photo), `keep` (not tried yet: stays a draft, in this week) or `book` (not tried, back to the book; only when the user asks for that). A draft that is **also planned for next week** stays in this week whatever the answer; `remove` keeps it, and you tell the user ("You didn't like X, but it's on next week's plan, so I kept it.");
- the shopping list is not touched (it was built for these recipes).

The switch does the promoting and removing itself: don't send `promote_recipe` / `remove_draft` for this week's drafts.

**Steps.**
1. Call `preview_next_week`. It lists what moves up, what goes back to the book, and this week's drafts, each with the question to ask.
2. If it warns that next week is empty, don't switch: say so and offer to plan next week. Only an explicit "yes, start an empty week" is `allow_empty: true`.
3. If there are drafts, call `AskUserQuestion` **before** any write: one question per draft ("Did you like Harissa Tuna Pitta?"; the tool takes up to 4 questions per call, use more calls for more), with exactly these options, none preselected or marked as recommended:
   - "Liked it": becomes a regular recipe
   - "Not for us": removed from the site (the recipe and its photo)
   - "Not tried yet": stays a draft, in this week
   If `AskUserQuestion` isn't available, ask in plain chat (one numbered list, every draft) and wait. **Every draft needs an answer from the user.** Never fill one in, never treat a skipped or unclear answer as one: ask again. The server refuses a switch with any draft unanswered.
4. Send `start_next_week({ drafts: { "<slug>": "liked" | "remove" | "keep", … } })`, or inside `batch_changes` one `{ action: "start_next_week", drafts }` operation **before** anything that plans the new next week.
5. Tell the user what happened, as bullets: this week now, promoted, removed, kept in this week, back in the book, and any disliked draft kept because it's on next week's plan.

**When the server refuses, it says how to fix it.** Every refusal starts with a code; nothing was changed, so fix it and send the same call again:

| Code | Means | Fix |
| --- | --- | --- |
| `SWITCH_DRAFTS_UNANSWERED` | Drafts in this week have no answer (it names them) | Ask the user about each one (step 3), then send `drafts` with every one of them |
| `SWITCH_UNKNOWN_DRAFT` | An answer for a recipe that isn't one of this week's drafts | Use the slugs the error (or `preview_next_week`) lists |
| `SWITCH_BAD_ANSWER` | An answer that isn't liked / remove / keep / book | Use one of those |
| `SWITCH_NEXT_EMPTY` | Next week has no recipes | Plan next week first, or `allow_empty: true` if the user asked for an empty week |
| `SWITCH_NOT_THIS_WEEK` | `carry_over` names a recipe that isn't in this week | Leave it out |
| `SWITCH_AFTER_PLANNING` | In a batch, the switch comes after operations that plan next week | Put `start_next_week` first |
| `SWITCH_TWICE` | Two switches in one batch | Keep one |
| `PROMOTE_NOT_TRIED` | `promote_recipe` on a draft that is only planned for next week | If the user meant the week switch, do the switch; if they really cooked it, pass `tried: true` |
| `PROMOTE_NOT_DRAFT` | `promote_recipe` on a regular recipe | Nothing to promote; if they meant the week switch, do the switch |
