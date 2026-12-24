#!/usr/bin/env node
// Model evals for the editor chat: replays the turns in evals/chat-editor-turns.json against a model and scores each with code checks
// (scripts/eval/checks.ts). Every turn runs through the real /chat handler on a fixed copy of the repo with GitHub and Supabase faked
// (scripts/eval/harness.ts): only the model call is real, nothing is written anywhere.
//
//   npm run eval -- --runs 3                                     baseline: 3 runs of the default model (production's editor model), recorded in Langfuse
//   npm run eval -- --model <candidate> --runs 3                a candidate, then compare the runs in Langfuse (Datasets > chat-editor-turns > Runs)
//   npm run eval -- --upload                                     create / update the dataset in Langfuse from the JSON (do this after editing it)
//   npm run eval -- --only edit-course-by-name,switch-asks-first  just these items
//   npm run eval -- --local                                       print the results here, record nothing (also what happens without Langfuse keys)
//   npm run eval -- --mock                                        the scripted fake model: checks the harness itself, costs nothing
//
// Needs: OPENROUTER_CHAT_EDITOR_KEY (or a proxy that adds it), and for Langfuse LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_BASE_URL.
// Traces go to the Langfuse environment "eval", so they stay out of production dashboards.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { setEvalEnv } from "./eval/harness.ts";
import { runChecks, type CheckResult, type Expected } from "./eval/checks.ts";

const { values: opts } = parseArgs({
  options: {
    model: { type: "string" },
    runs: { type: "string", default: "1" },
    only: { type: "string" },
    label: { type: "string" },
    upload: { type: "boolean", default: false },
    local: { type: "boolean", default: false },
    mock: { type: "boolean", default: false },
  },
});

const DATA = fileURLToPath(new URL("../evals/chat-editor-turns.json", import.meta.url));
interface Item { id: string; input: any; expectedOutput: Expected; metadata: Record<string, unknown> }
const dataset: { dataset: string; description: string; fixture: string; items: Item[] } = JSON.parse(readFileSync(DATA, "utf8"));
const only = opts.only ? new Set(opts.only.split(",").map((s) => s.trim())) : null;
const items = dataset.items.filter((i) => !only || only.has(i.id));
if (only && items.length !== only.size) throw new Error(`Unknown item(s): ${[...only].filter((id) => !dataset.items.some((i) => i.id === id)).join(", ")}`);
const itemId = (id: string) => `${dataset.dataset}--${id}`; // Langfuse dataset item ids are project-wide

// The default is what production runs (CHAT_EDITOR_MODEL on Vercel), with its provider routing: keep the two in step. It is also the cheap one:
// about a sixth of the previous model's cost.
const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";
const model = opts.mock ? "test/mock-model" : opts.model || process.env.CHAT_EDITOR_MODEL || DEFAULT_MODEL;
if (model === DEFAULT_MODEL) process.env.CHAT_EDITOR_PROVIDER ||= '{"preferred_max_latency":{"p90":2},"preferred_min_throughput":{"p50":80}}';
setEvalEnv({ model, mock: opts.mock });
const { config } = await import("../lib/config.ts");
const { PROMPT_VERSION } = await import("../lib/chat-prompt.ts");
const useLangfuse = !opts.local && !opts.mock && !!(config.langfusePublicKey && config.langfuseSecretKey && config.langfuseBaseUrl);
const { LangfuseClient } = await import("@langfuse/client");
const client = useLangfuse || opts.upload ? new LangfuseClient({ publicKey: config.langfusePublicKey, secretKey: config.langfuseSecretKey, baseUrl: config.langfuseBaseUrl }) : null;

// --- upload ------------------------------------------------------------------------------------------------------------------------

if (opts.upload) {
  if (!client || !config.langfuseBaseUrl) throw new Error("--upload needs LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL");
  await client.api.datasets.create({ name: dataset.dataset, description: dataset.description, metadata: { fixture: dataset.fixture, source: "mcp-server/evals/chat-editor-turns.json" } });
  for (const item of dataset.items) {
    await client.api.datasetItems.create({
      id: itemId(item.id),
      datasetName: dataset.dataset,
      input: item.input,
      expectedOutput: item.expectedOutput,
      metadata: { ...item.metadata, id: item.id, fixture: dataset.fixture },
    });
  }
  console.log(`Uploaded ${dataset.items.length} items to the Langfuse dataset "${dataset.dataset}".`);
  if (!opts.model) process.exit(0);
}

// --- run ---------------------------------------------------------------------------------------------------------------------------

const { extractFixture, createHarness } = await import("./eval/harness.ts");
const harness = await createHarness({ fixture: extractFixture(dataset.fixture), mock: opts.mock });
const runs = Math.max(1, Number(opts.runs) || 1);
const day = new Date().toISOString().slice(0, 10);
const scoresOf = (checks: CheckResult[]) => checks.map((c) => ({ name: c.name, value: c.value, comment: c.comment, dataType: "NUMERIC" as const }));
const expectedOf = (raw: unknown): Expected => raw as Expected;

interface Row { id: string; run: number; checks: CheckResult[]; ms: number; calls: string[]; reply: string; traceId?: string; toolCalls?: unknown[] }
const rows: Row[] = [];

function printRun(run: number, runRows: Row[], url?: string) {
  const names = ["passed", "right_tools", "no_forbidden_tool", "order", "reply_ok", "no_error", "has_chips", "says_tray_not_site"];
  console.log(`\nRun ${run}/${runs} · ${model} · prompt ${PROMPT_VERSION}`);
  for (const r of runRows) {
    const failed = r.checks.filter((c) => !c.value && c.name !== "passed");
    console.log(`  ${failed.length ? "✗" : "✓"} ${r.id.padEnd(26)} ${String(Math.round(r.ms / 100) / 10).padStart(5)}s  ${failed.map((c) => `${c.name}: ${c.comment}`).join(" | ")}`);
  }
  const avg = (n: string) => { const v = runRows.flatMap((r) => r.checks.filter((c) => c.name === n).map((c) => c.value)); return v.length ? `${Math.round((100 * v.reduce((a, b) => a + b, 0)) / v.length)}%` : "–"; };
  console.log(`  ${names.map((n) => `${n} ${avg(n)}`).join(" · ")}`);
  if (url) console.log(`  Langfuse: ${url}`);
}

if (useLangfuse && client) {
  const { flushTracing } = harness;
  await harness.startTracing();
  const remote = await client.dataset.get(dataset.dataset);
  const wanted = new Set(items.map((i) => itemId(i.id)));
  const data = remote.items.filter((i: any) => wanted.has(i.id));
  if (data.length !== items.length) throw new Error(`The Langfuse dataset has ${data.length} of the ${items.length} items: run with --upload first.`);
  for (let run = 1; run <= runs; run++) {
    const runRows: Row[] = [];
    const result = await client.experiment.run({
      name: `editor model: ${model}`,
      runName: `${model} · ${opts.label || day} · run ${run}/${runs}${only ? ` · ${items.length} items` : ""}`,
      description: `Editor chat, code checks only. Prompt ${PROMPT_VERSION}, fixture ${dataset.fixture}.`,
      metadata: { model, run, runs, prompt_version: PROMPT_VERSION, fixture: dataset.fixture, label: opts.label, provider_routing: process.env.CHAT_EDITOR_PROVIDER || null, first_token_timeout_ms: process.env.CHAT_FIRST_TOKEN_TIMEOUT_MS || "default" },
      data,
      maxConcurrency: 1, // one turn at a time: the fakes are swapped per item
      task: async ({ input }: any) => harness.runTurn(input),
      evaluators: [
        async ({ output, expectedOutput, metadata }: any) => {
          const checks = runChecks(expectedOf(expectedOutput), output);
          runRows.push({ id: String(metadata?.id), run, checks, ms: output.ms, calls: output.toolCalls.map((c: any) => c.name), reply: output.reply, traceId: output.traceId, toolCalls: output.toolCalls });
          return scoresOf(checks);
        },
      ],
      runEvaluators: [
        async ({ itemResults }: any) => {
          const passed = itemResults.map((r: any) => r.evaluations.find((e: any) => e.name === "passed")?.value ?? 0);
          const ms = itemResults.map((r: any) => r.output?.ms ?? 0).sort((a: number, b: number) => a - b);
          return [
            { name: "pass_rate", value: passed.reduce((a: number, b: number) => a + b, 0) / Math.max(1, passed.length), comment: `${passed.filter(Boolean).length} of ${passed.length} items passed every check` },
            { name: "p50_seconds", value: (ms[Math.floor(ms.length / 2)] || 0) / 1000 },
          ];
        },
      ],
    });
    await flushTracing();
    await client.flush();
    printRun(run, runRows, result.datasetRunUrl);
    rows.push(...runRows);
  }
} else {
  if (!opts.local && !opts.mock) console.log("No Langfuse keys: running locally, nothing is recorded (pass --local to hide this).");
  for (let run = 1; run <= runs; run++) {
    const runRows: Row[] = [];
    for (const item of items) {
      const out = await harness.runTurn(item.input);
      runRows.push({ id: item.id, run, checks: runChecks(item.expectedOutput, out), ms: out.ms, calls: out.toolCalls.map((c) => c.name), reply: out.reply, toolCalls: out.toolCalls });
    }
    printRun(run, runRows);
    rows.push(...runRows);
  }
}

const dir = fileURLToPath(new URL("../evals/results/", import.meta.url));
mkdirSync(dir, { recursive: true });
const file = `${dir}${new Date().toISOString().replace(/[:.]/g, "-")}-${model.replace(/[^\w.-]+/g, "_")}.json`;
writeFileSync(file, JSON.stringify({ model, prompt_version: PROMPT_VERSION, fixture: dataset.fixture, runs, rows }, null, 2) + "\n");
console.log(`\nDetails: ${file}`);
process.exit(0); // background work (photo generation) may still be pending: nothing of it matters to the eval
