# Model evals for the editor chat

Before switching the editor chat to a different model (`CHAT_EDITOR_MODEL`), check it does the job as well as the current one. The
test is `chat-editor-turns.json`: 12 real kinds of editor requests, each with what the chat must do, scored by code checks only.

## What a case is

One editor turn, run through the real `/chat` handler (prompt, tools, tray, agent loop) on a fixed copy of the repo: `fixture` is a
commit of `main`, and an item's `setup` changes it first (a recipe's fields, the shopping list's servings, things already in the tray,
staged through the real tools). GitHub and Supabase are faked in memory and photos come from the fake image API, so **only the model
call is real and nothing is written anywhere** (`scripts/eval/harness.ts`).

- `input`: `page` (as the browser sends it), `message`, `setup`. `history` must be empty for now.
- `expectedOutput.tools`: calls that must happen (successfully). `args` are compared field by field (arrays exactly; `match: "same-set"`
  ignores order; `match: "exact"` also refuses extra keys inside the listed fields); `argsContain` only needs the listed elements;
  `anyOf` accepts any of several.
- `forbiddenTools` (`stage_*` = any staging tool), `order`, and `reply` rules (`mentions`, `mentionsOneOfEach`, `mustNotMention`,
  `links` / `mustNotLink`: links in the text, cards and open buttons; `matches`: a regex).
- `metadata.note`: why the expectation is what it is. Read it before changing one.

## The checks (`scripts/eval/checks.ts`)

Per case: `right_tools`, `no_forbidden_tool`, `order` (when given), `reply_ok`, `no_error` (no refused or failed tool left unfixed, not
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

Needs the editor key (`OPENROUTER_CHAT_EDITOR_KEY`) and, to record, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL`
(in a Claude Code cloud session the proxy adds both keys: pass placeholders such as `proxy-injected`). A run of 12 cases takes about 2
minutes and costs about $0.20 on the current model (baseline of 3 Dec 2026: 3 runs, $0.57). Every run also writes its details to `evals/results/` (gitignored).

## Comparing a candidate model

1. The baseline is 3 runs of the current model (labelled `baseline`; the first, on 3 Dec 2026 with prompt `ce580906b0`: 12 of 12
   cases passed in all 3 runs; the model left out its own chips once in two of them). Re-run it when the prompt changes (the run's metadata has
   `prompt_version`): results across prompt versions aren't comparable.
2. Run the candidate 3 times: `npm run eval -- --model <candidate> --runs 3 --label candidate`.
3. In Langfuse: Datasets → `chat-editor-turns` → Runs, tick the baseline and candidate runs and compare them case by case (each
   case links to its full trace: every model call, tool call and cost).

The bar for "comparable": the candidate's `passed` rate is at most one case below the baseline's on average, it never calls a
forbidden tool, and the cost and latency are acceptable. Several runs each, because at temperature 0.4 one run can be lucky.

## Adding a case

Take it from a real trace where you can (`metadata.sourceTrace`), write the expectation from the prompt's rules, not from what the
model happened to do, and make the fixture say what the case needs with `setup`. Then `npm run eval -- --local --only <id>` on the
current model, `--upload`, and re-run the baseline. When the fixture moves to a newer commit, re-check every case's `setup` and slugs.
