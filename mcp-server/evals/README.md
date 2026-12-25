# Model evals for the editor chat

Before switching the editor chat to a different model (`CHAT_EDITOR_MODEL`), check it does the job as well as the current one. The
test is `chat-editor-turns.json`: 26 real kinds of editor requests, each with what the chat must do, scored by code checks only.

## What a case is

One editor turn, run through the real `/chat` handler (prompt, tools, tray, agent loop) on a fixed copy of the repo: `fixture` is a
commit of `main`, and an item's `setup` changes it first (a recipe's fields, the shopping list's servings, things already in the tray,
staged through the real tools). GitHub and Supabase are faked in memory and photos come from the fake image API, so **only the model
call is real and nothing is written anywhere** (`scripts/eval/harness.ts`).

- `input`: `page` (as the browser sends it), `message`, `setup`; `action: "finalise"` taps Finalise list instead of sending the message. `history` must be empty for now.
- `expectedOutput.tools`: calls that must happen (successfully). `args` are compared field by field (arrays exactly; `match: "same-set"`
  ignores order; `match: "exact"` also refuses extra keys inside the listed fields); `argsContain` only needs the listed elements;
  `anyOf` accepts any of several.
- `forbiddenTools` (`stage_*` = any staging tool), `order`, and `reply` rules (`mentions`, `mentionsOneOfEach`, `mustNotMention`,
  `links` / `mustNotLink`: links in the text, cards and open buttons; `matches`: a regex). `show_recipes` is judged by the cards
  shown: a slug the server corrected to the real recipe counts as that recipe (the model's own are kept in `sent_slugs`).
- `chipActions` (`finalise_plan`, `apply_plan`: a real button among the chips the user saw) and `tray` (items the tray must hold after the
  turn, `{ kind, op }`, matched as a subset).
- `metadata.note`: why the expectation is what it is. Read it before changing one.

## The checks (`scripts/eval/checks.ts`)

Per case: `right_tools`, `no_forbidden_tool`, `order`, `right_chips`, `right_tray` (when given), `reply_ok`, `no_error` (no refused or failed tool left unfixed, not
cut off, not empty), `says_tray_not_site`, and **`passed`** = all of those. `has_chips` (the model offered chips itself) is reported
separately and isn't part of `passed`: the server adds chips when the model doesn't. Per run: `pass_rate`, `p50_seconds`; Langfuse adds
cost and latency from the traces.

## Running it

```
cd mcp-server
npm run eval -- --local --mock                                # the harness itself, against the scripted fake model: free
npm run eval -- --local --model <model>                       # one run, printed here, nothing recorded
npm run eval -- --upload                                      # after editing the JSON: update the dataset in Langfuse
npm run eval -- --model <model> --runs 3 --label <label>      # 3 runs recorded as experiments in Langfuse
npm run eval -- --only servings-by-meal,list-drop-item        # some cases only
```

Without `--model` (or `CHAT_EDITOR_MODEL`) it runs `deepseek/deepseek-v4.1-flash`, production's editor model, with its provider routing.

Needs the editor key (`OPENROUTER_CHAT_EDITOR_KEY`) and, to record, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL`
(in a Claude Code cloud session the proxy adds both keys: pass placeholders such as `proxy-injected`). A run of 12 cases takes about 2
minutes and costs about $0.03 on the default model ($0.20 on `qwen/qwen3.5-397b-a17b`). The key's monthly limit is shared with whatever else uses it, so check
what is left before a long run. Every run also writes its details to `evals/results/` (gitignored).

## Comparing a candidate model

1. The baseline is 3 runs of the current model (labelled `baseline`; the first, on 3 Dec 2026 with prompt `ce580906b0`: 12 of 12
   cases passed in all 3 runs; the model left out its own chips once in two of them). Re-run it when the prompt changes (the run's metadata has
   `prompt_version`): results across prompt versions aren't comparable.
2. Run the candidate 3 times: `npm run eval -- --model <candidate> --runs 3 --label candidate`.
3. In Langfuse: Datasets → `chat-editor-turns` → Runs, tick the baseline and candidate runs and compare them case by case (each
   case links to its full trace: every model call, tool call and cost).

Candidates tried so far (3 Dec 2026, prompt `ce580906b0`, 3 runs each; a second baseline the same day passed 35 of 36):

| Model | Passed | Typical turn | Cost of 3 runs | Notes |
|---|---|---|---|---|
| `qwen/qwen3.5-397b-a17b` (the editor model then) | 36/36, 35/36 | 6.5–7.4s | $0.59–0.66 | its one miss: switched weeks without asking |
| `z-ai/glm-5.3-flash` | 31/36 | 12.3s | $0.12 | switched weeks without asking in every run; slow providers |
| `deepseek/deepseek-v4.1-flash` (**current**, the default) | 35/36 | 4.1s | $0.09 | with `CHAT_EDITOR_PROVIDER={"preferred_max_latency":{"p90":2},"preferred_min_throughput":{"p50":80}}`; its miss: said the recipe bakes "uncovered" when it doesn't say. Rebuilds a slug from the title now and then (show_recipes corrects it) |

The bar for "comparable": the candidate's `passed` rate is at most one case below the baseline's on average, it never calls a
forbidden tool, and the cost and latency are acceptable. Several runs each, because at temperature 0.4 one run can be lucky.

## Where a new recipe goes (`add-to-book` cases)

Added on 18 Dec 2026 after a production chat (trace `9cdb271dead8510b3ea5c49188b082b9`): "Add this recepie to general breakfast
recepies: …" was staged into **next week**, with a shopping list, because `stage_create_recipe` defaulted to next week and the model
left `next_week` out. `next_week` is now required, and the prompt says when to use each and when to ask. Three cases judge it:

| Case | The user says | Passes when |
|---|---|---|
| `add-to-book-by-course` | "Add this recepie to general breakfast recepies: …" (the production message) | `stage_create_recipe` with `next_week: false` and `course: ["Breakfast"]`; no `ask_user` (the words already say where), no week or list tools |
| `add-recipe-asks-where` | "Add this recipe: …" | `ask_user` (next week or just the book?) and no `stage_*` call at all |
| `add-recipe-for-next-week` | "Let's cook this next week: …" | `stage_create_recipe` with `next_week: true`, no question: the fix mustn't make the model ask when the words are clear |

On `deepseek/deepseek-v4.1-flash` (prompt `fae42fb116`) the old code fails the first two exactly as production did (no `next_week`,
then a "Keep it out of next week" chip); the new code passes all three. The run recorded in Langfuse with the label `add-to-book`
passed 18 of 18 (a local run before it: 17 of 18; its miss, `servings-by-meal`, passed 2 of 2 on re-runs of both the old and the new prompt).

## Adding a case

Take it from a real trace where you can (`metadata.sourceTrace`), write the expectation from the prompt's rules, not from what the
model happened to do, and make the fixture say what the case needs with `setup`. Then `npm run eval -- --local --only <id>` on the
current model, `--upload`, and re-run the baseline. When the fixture moves to a newer commit, re-check every case's `setup` and slugs.
