// Runs ONE editor chat turn for the evals the way production does (the real POST /chat handler, prompt, tools, tray and agent loop),
// with everything outside faked except the model: GitHub is a fixed copy of the repo (the dataset's fixture commit, plus the item's
// setup), Supabase is in memory, photo generation is the fake image API. Nothing real is written anywhere.
//
// The environment must be set (setEvalEnv) before this module is imported: lib/config.ts reads it on import.
import { execFileSync } from "node:child_process";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createFakeGitHub, createFakeSupabase, createMockOpenRouter, createFakeImageApi } from "../fakes.ts";
import type { ToolCallRecord, TurnOutput } from "./checks.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const SUPABASE = "https://sb.eval";
const EDITOR = { id: "00000000-0000-4000-8000-00000000e7a1", email: "eval@example.com" };
const TOKEN = "eval-editor-token";

/** Sets what lib/config.ts reads. Call before importing this module (or anything under lib/ or api/). */
export function setEvalEnv({ model, mock }: { model: string; mock: boolean }) {
  const env: Record<string, string> = {
    GITHUB_TOKEN: "eval-github",
    MCP_AUTH_TOKEN: "eval-secret",
    PUBLIC_SITE_URL: "https://petrotiurin.github.io/favourite-recipes", // the links the prompt teaches, as in production
    SUPABASE_URL: SUPABASE,
    SUPABASE_ANON_KEY: "eval-anon",
    SUPABASE_SERVICE_ROLE_KEY: "eval-service",
    EDITORS: EDITOR.email,
    OPENROUTER_CHAT_PUBLIC_KEY: "eval-unused",
    OPENROUTER_API_KEY: "eval-fake-images", // photo generation: the fake image API below
    CHAT_VISION_MODEL: "eval/no-photos",
    CHAT_INTERNAL_SECRET: "eval-internal",
    CHAT_EDITOR_HOURLY_LIMIT: "100000",
    LANGFUSE_TRACING_ENVIRONMENT: "eval", // eval traces stay out of production dashboards
    LANGFUSE_RELEASE: `eval-${new Date().toISOString().slice(0, 10)}`,
  };
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  process.env.CHAT_EDITOR_MODEL = model;
  // The editor key: a real one from the environment, else a placeholder (in a Claude Code cloud session the proxy adds the real key).
  process.env.OPENROUTER_CHAT_EDITOR_KEY ||= process.env.OPENROUTER_API_KEY_EVAL || "proxy-injected";
  if (mock) process.env.OPENROUTER_BASE_URL = "http://openrouter.fake/api/v1";
}

/** Extracts the fixture commit's recipes, photos, catalogue and shopping list once, into a temp folder. Returns its file URL. */
export function extractFixture(sha: string): URL {
  const dir = mkdtempSync(join(tmpdir(), "chat-eval-"));
  const paths = ["recipes", "images/recipes", "data", "shopping-list.json", "astro.config.ts"];
  const tar = execFileSync("git", ["-C", REPO, "archive", "--format=tar", sha, ...paths], { maxBuffer: 512 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  if (!existsSync(join(dir, "recipes"))) throw new Error(`Fixture ${sha} has no recipes/`);
  return pathToFileURL(`${dir}/`);
}

export interface EvalInput {
  page: Record<string, unknown>;
  history: { role: string; content: string }[];
  message: string;
  /** A button instead of a message: "finalise" is Finalise list. */
  action?: "finalise";
  setup?: {
    recipes?: Record<string, Record<string, unknown>>;
    shoppingList?: { servings?: Record<string, number> };
    tray?: { tool: string; args: Record<string, unknown> }[];
  };
}

const yamlValue = (v: unknown): string => (Array.isArray(v) ? `[${v.join(", ")}]` : typeof v === "string" && /[:#'"\[\]{}]/.test(v) ? JSON.stringify(v) : String(v));

/** Changes frontmatter fields of a recipe file (only top-level, one-line fields; null removes one). */
export function patchFrontmatter(md: string, patch: Record<string, unknown>): string {
  const end = md.indexOf("\n---", 4);
  let head = md.slice(0, end);
  for (const [k, v] of Object.entries(patch)) {
    const line = new RegExp(`^${k}:.*$`, "m");
    if (v === null) head = head.replace(new RegExp(`^${k}:.*\\n?`, "m"), "");
    else if (line.test(head)) head = head.replace(line, `${k}: ${yamlValue(v)}`);
    else head = head.replace(/^(slug:.*)$/m, `$1\n${k}: ${yamlValue(v)}`);
  }
  return head + md.slice(end);
}

/**
 * show_recipes is judged by the cards the user saw: a slug the server matched to the real recipe (its result's corrected_slugs) counts as
 * that recipe. The model's own slugs stay in `sent_slugs`.
 */
export function shownSlugs(args: Record<string, unknown>, result: string | undefined): Record<string, unknown> {
  let corrected: Record<string, string> = {};
  try {
    corrected = JSON.parse(result || "{}").corrected_slugs || {};
  } catch {}
  if (!Array.isArray(args.slugs) || !Object.keys(corrected).length) return args;
  return { ...args, slugs: args.slugs.map((s) => (typeof s === "string" && corrected[s]) || s), sent_slugs: args.slugs };
}

export async function createHarness({ fixture, mock }: { fixture: URL; mock: boolean }) {
  const chat = await import("../../api/chat.ts");
  const tools = await import("../../lib/tools.ts");
  const { clearCache } = await import("../../lib/cache.ts");
  const langfuse = await import("../../lib/langfuse.ts");

  const images = createFakeImageApi();
  const mockModel = mock ? createMockOpenRouter({ delayMs: 0 }) : null;
  let github = createFakeGitHub({ root: fixture });
  let supabase = createFakeSupabase({ url: SUPABASE, anonKey: "eval-anon", serviceKey: "eval-service", users: { [TOKEN]: EDITOR } });

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://api.github.com/")) return github.fetch(url, init);
    if (url.startsWith(SUPABASE)) return supabase.fetch(url, init);
    if (url.startsWith("https://openrouter.ai/api/v1/images")) return images.fetch(url, init);
    if (mockModel && url.startsWith("http://openrouter.fake/")) return mockModel.fetch(url, init);
    return realFetch(input, init);
  }) as typeof fetch;

  const editor = () => tools.makeCaller({ role: "editor", email: EDITOR.email, userId: EDITOR.id });

  /** Runs one turn on a fresh copy of the fixture. Returns what the checks need, plus the turn's trace id. */
  async function runTurn(input: EvalInput): Promise<TurnOutput & { traceId?: string; ms: number }> {
    if (input.history?.length) throw new Error("Items with history aren't supported yet: editor history is server-stored, seed it first.");
    github = createFakeGitHub({ root: fixture });
    supabase = createFakeSupabase({ url: SUPABASE, anonKey: "eval-anon", serviceKey: "eval-service", users: { [TOKEN]: EDITOR } });
    for (const [slug, patch] of Object.entries(input.setup?.recipes || {})) {
      const path = `recipes/${slug}.md`;
      if (!github.files.has(path)) throw new Error(`setup: no recipe ${slug} in the fixture`);
      github.files.set(path, Buffer.from(patchFrontmatter(github.files.get(path).toString(), patch)));
    }
    if (input.setup?.shoppingList?.servings) {
      const list = JSON.parse(github.files.get("shopping-list.json").toString());
      list.servings = { ...list.servings, ...input.setup.shoppingList.servings };
      github.files.set("shopping-list.json", Buffer.from(JSON.stringify(list, null, 2) + "\n"));
    }
    clearCache();
    for (const step of input.setup?.tray || []) {
      const res = await tools.dispatch(step.tool, step.args, editor(), { chat: { emit() {} } }); if (process.env.EVAL_DEBUG) console.error("setup", step.tool, JSON.stringify(res).slice(0, 300));
      const text = JSON.stringify(res);
      if (/"isError":true/.test(text)) throw new Error(`setup: ${step.tool} failed: ${text.slice(0, 400)}`);
    }

    const started = Date.now();
    const res = await chat.POST(new Request("https://eval.local/chat", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "x-forwarded-for": "203.0.113.77" },
      body: JSON.stringify({ message: input.message, page: input.page, ...(input.action ? { action: input.action } : {}) }),
    }));
    const body = await res.text();
    const ms = Date.now() - started;
    if (res.status !== 200) return { reply: "", toolCalls: [], error: `HTTP ${res.status}: ${body.slice(0, 300)}`, ms };

    let reply = "";
    let error: string | undefined;
    let chips: unknown[] = [];
    for (const block of body.split("\n\n").filter(Boolean)) {
      const name = block.match(/^event: (.*)$/m)?.[1];
      const data = JSON.parse(block.match(/^data: (.*)$/m)?.[1] || "null");
      if (name === "text") reply += data.delta;
      if (name === "suggestions") chips = data.replies || [];
      if (name === "error") error = data.message || JSON.stringify(data);
    }
    // The stored turn: the model's tool calls and their results, in order (an editor's turn is stored before the stream ends).
    const rows = supabase.tables.messages.filter((m: any) => m.role === "assistant" || m.role === "tool");
    const results = new Map<string, string>();
    for (const m of rows) if (m.role === "tool") results.set(m.content.tool_call_id, typeof m.content.content === "string" ? m.content.content : JSON.stringify(m.content.content));
    const toolCalls: ToolCallRecord[] = [];
    for (const m of rows) {
      for (const c of m.content.tool_calls || []) {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(c.function.arguments || "{}"); } catch { args = { _unparsed: c.function.arguments }; }
        const result = results.get(c.id);
        toolCalls.push({ name: c.function.name, args: c.function.name === "show_recipes" ? shownSlugs(args, result) : args, result });
      }
    }
    const traceId = rows.find((m: any) => m.trace_id)?.trace_id;
    const cut = /stopped before it finished|taking longer than expected/i.test(reply);
    await langfuse.idle();
    const tray = (supabase.tables.trays[0]?.items || []).map((i: any) => ({ kind: i.kind, op: i.op, error: i.error ?? null }));
    return { reply, toolCalls, chips, tray, error, cut, traceId, ms };
  }

  /**
   * Turns tracing on for the run (registered globally, so the experiment runner records into Langfuse). Behind an HTTPS proxy (a Claude
   * Code cloud session) the default OTLP exporter connects directly and fails, so spans go through an exporter whose agent uses the proxy.
   */
  async function startTracing(): Promise<boolean> {
    const { config } = await import("../../lib/config.ts");
    if (process.env.HTTPS_PROXY && config.langfuseBaseUrl) {
      const https = await import("node:https");
      const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-http");
      langfuse.useTestExporter(new OTLPTraceExporter({
        url: `${config.langfuseBaseUrl}/api/public/otel/v1/traces`,
        headers: {
          Authorization: `Basic ${Buffer.from(`${config.langfusePublicKey}:${config.langfuseSecretKey}`).toString("base64")}`,
          "x-langfuse-sdk-name": "javascript",
          "x-langfuse-public-key": String(config.langfusePublicKey),
          "x-langfuse-ingestion-version": "4",
        },
        // proxyEnv: Node's built-in proxy support (Node 22.21+ / 24.5+), the same HTTPS_PROXY that fetch uses with NODE_USE_ENV_PROXY=1
        httpAgentOptions: async () => new https.Agent({ keepAlive: true, proxyEnv: process.env } as any),
      }));
    }
    return langfuse.ensureTracing({ global: true });
  }

  return { runTurn, startTracing, flushTracing: langfuse.flushTracing };
}
