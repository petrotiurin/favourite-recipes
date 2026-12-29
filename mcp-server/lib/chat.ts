// The chat agent (docs/chatbot-design.md D1, D3, 6.1, 7.2): one user turn = a loop of OpenRouter chat-completion calls
// (streamed) with tool calling. Every tool call the model makes goes through dispatch() with the caller, which is what
// enforces access; the model is only OFFERED what the role may call. The client's history is untrusted and is reduced
// to plain user/assistant text before it gets here.
import { createHash } from "node:crypto";
import { z } from "zod";
import { config, COURSES } from "./config.ts";
import { TOOLS, accessOf, toolDefinitions, dispatch, asksToUsePhoto } from "./tools.ts";
import { catalogue, catalogueText, getRecipe, isDraft, isThisWeek, isNextWeek } from "./recipes.ts";
import { systemPrompt, SUGGEST_REPLIES_TOOL, EDITOR_SUGGEST_REPLIES_TOOL, SHOW_RECIPES_TOOL, OFFER_NAVIGATION_TOOL, ASK_USER_TOOL, REVIEW_DRAFTS_TOOL, REVIEW_OPTIONAL_TOOL, FIX_PHOTO_GROUPS_TOOL, PROMPT_VERSION } from "./chat-prompt.ts";
import { correctionCard } from "./photo-groups.ts";
import { optionalCard } from "./optional-review.ts";
import { switchCard } from "./draft-review.ts";
import { isPromoteQuestion, PROMOTE_OPTIONS } from "./shortcuts.ts";
import { trayAction, trayView, loadTray, finaliseState } from "./tray.ts";
import { loadBook, buildCards, buildNavigation, cleanReplyList, cleanQuestion, isRecord, errorName } from "./chat-ui.ts";
import type { Book } from "./chat-ui.ts";
import { errorMessage, errorStatus } from "./errors.ts";
import type { Role } from "./types/common.ts";
import type { MessageUi, ToolCall } from "./types/rows.ts";
import type {
  ChatEvent,
  ChatEventDataMap,
  ChatMessage,
  ChatToolContext,
  CompletionRequest,
  CompletionResult,
  ContentPart,
  CutReason,
  HistoryMessage,
  ModelToolCall,
  PageState,
  RunChatOptions,
  RunChatResult,
  StreamChunk,
  Suggestion,
  ToolChoice,
  ToolDefinition,
  ToolOutput,
  TurnMessage,
} from "./types/chat.ts";

export const MAX_TURNS = 20; // messages kept from the client's history
export const MAX_USER_CHARS = 2000;
export const MAX_ASSISTANT_CHARS = 4000;
export const MAX_TOOL_ROUNDS = 6;
const MAX_TOOL_RESULT_CHARS = 12000;
// tools whose answers are legitimately long (the tray with its recipes, the whole shopping list, a fetched page)
const RESULT_CAPS: Record<string, number> = { get_tray: 40000, get_shopping_list: 24000, fetch_url: 24000 };
// Limits on what ONE model reply may ask for, so a single request can't fan out into thousands of GitHub calls or a huge prompt.
export const MAX_CALLS_PER_ROUND = 4; // tool calls honoured per model reply (the rest get an error result)
export const MAX_FROM_PHOTO_CALLS_PER_ROUND = 8; // ...unless they are all stage_create_recipe({ from_photo }) calls: tiny, so six recipes go in one round
export const MAX_TOOL_CALLS_PER_TURN = 10; // data and write tool calls per user turn (UI tools like suggest_replies don't count)
export const MAX_RESULT_CHARS_PER_TURN = 80_000; // total tool-result text added to the thread in one turn
const TEMPERATURE = 0.4;

// --- Langfuse (design 8.1): how a turn's steps show up in a trace ---------------------------------------------------------------
const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
// Read tools that only look something up are retrievers; everything else (stage tools, the tray, the UI tools, scaling) is a tool.
const COMPUTED_READS = new Set(["scale_recipe"]);
export function observationType(name: string): "retriever" | "tool" {
  const tool = TOOL_BY_NAME.get(name);
  return tool && accessOf(tool) === "read" && !COMPUTED_READS.has(name) ? "retriever" : "tool";
}

/** A model call's answer as an OpenAI-style assistant message, so Langfuse renders the text, the tool calls (as cards) and the thinking. */
export function assistantOutput(result: Pick<CompletionResult, "text" | "toolCalls" | "reasoning">) {
  return {
    role: "assistant",
    content: result.text || null,
    ...(result.toolCalls?.length ? { tool_calls: result.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments || "{}" } })) } : {}),
    ...(result.reasoning ? { reasoning: result.reasoning } : {}),
  };
}

/** An error with a message that is safe to show the visitor. */
export class ChatError extends Error {
  declare status: number;
  declare kind: string;
  constructor(message: string, { status = 500, kind = "error" }: { status?: number; kind?: string } = {}) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}

const RESTING = "The chat is resting, try again later.";
const GENERIC = "Something went wrong with the chat. Try again in a moment.";

/** Maps an OpenRouter failure to something friendly. 402 (out of credit) and a dead key both mean "resting". */
export function friendlyOpenRouterError(status: number, bodyText = "") {
  if (status === 402 || status === 401 || status === 403 || /insufficient|credit/i.test(bodyText)) return new ChatError(RESTING, { status: 503, kind: "out-of-credit" });
  // a text-only model sent a photo
  if (/image|modalit|vision|multimodal|multi-modal|image_url/i.test(bodyText) && /support|accept|not (?:allowed|available|valid)|invalid|cannot|can't|unsupported|no endpoints/i.test(bodyText)) {
    return new ChatError("This chat model can't read photos — paste the recipe text or a link instead.", { status: 400, kind: "no-vision" });
  }
  if (status === 429) return new ChatError("The chat is busy right now. Try again in a minute.", { status: 503, kind: "busy" });
  return new ChatError(GENERIC, { status: 502, kind: "upstream" });
}

// --- the client's messages: untrusted ----------------------------------------------------------------------------

/**
 * Reduces whatever the client sent to the last MAX_TURNS plain-text user/assistant messages. Anything else (system, tool,
 * tool_calls, unknown roles, non-string content) is dropped, so the client can't inject tool results or system messages.
 * The conversation must start with and end on a user message; returns [] if there is none.
 */
export function sanitizeMessages(raw: unknown): { role: "user" | "assistant"; content: string }[] {
  if (!Array.isArray(raw)) return [];
  const clean: { role: "user" | "assistant"; content: string }[] = [];
  const given: unknown[] = raw;
  for (const m of given) {
    if (!isRecord(m) || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") continue;
    const content = m.content.trim().slice(0, m.role === "user" ? MAX_USER_CHARS : MAX_ASSISTANT_CHARS);
    if (content) clean.push({ role: m.role, content });
  }
  const last = clean.slice(-MAX_TURNS);
  while (last.length && last[0].role !== "user") last.shift();
  return last.length && last[last.length - 1].role === "user" ? last : [];
}

// --- page context: re-resolved by the server, never trusted -------------------------------------------------------

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const oneLine = (s: unknown, max: number): string => String(s ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim().slice(0, max);
const weekWords = (d: { current?: unknown; next?: unknown }): string => (isThisWeek(d) && isNextWeek(d) ? "in this week and next week" : isThisWeek(d) ? "in this week, not in next week" : isNextWeek(d) ? "in next week, not in this week" : "in neither week");

/**
 * A short note about the page the user is on, or "". For a recipe page the slug is looked up in the repo (title, servings and status
 * come from OUR data, not from the page); live UI state is reduced to validated values.
 */
export async function pageNote(page: unknown): Promise<string> {
  if (!isRecord(page) || page.dismissed === true) return "";
  switch (page.page) {
    case "recipe": {
      const slug = page.slug;
      if (typeof slug !== "string" || !SLUG.test(slug)) return "";
      let data;
      try {
        ({ data } = await getRecipe(slug));
      } catch {
        return "";
      }
      const servings = page.servings;
      const picked = typeof servings === "number" && Number.isInteger(servings) && servings >= 1 && servings <= 24 ? ` They have ${servings} servings selected on the page.` : "";
      return `The user is viewing: ${data.title} (${data.slug}), serves ${data.serves}, ${data.calories} kcal each, ${isDraft(data) ? "a draft (not tried yet)" : "a regular recipe"}, ${weekWords(data)}.${picked} "This recipe" or "this" means ${data.title}.`;
    }
    case "index": {
      const filter = COURSES.some((c) => c === page.filter) ? ` filtered to ${page.filter}` : "";
      const search = oneLine(page.search, 60);
      return `The user is on the home page (the recipe list)${filter}${search ? `; they typed ${JSON.stringify(search)} in the search box` : ""}.`;
    }
    case "next-week":
      return "The user is on the Next week page, which lists the recipes planned for next week.";
    case "shopping":
      return "The user is on the shopping list page (the list for next week's recipes; for a signed-in editor the kitchen check first).";
    case "use-by":
      return "The user is on the use-by page (the last delivery's use-by dates and what is in the freezer).";
    default:
      return "";
  }
}

// --- OpenRouter streaming ----------------------------------------------------------------------------------------

// What is read of a streamed chunk. A field of the wrong type is ignored (as if it were absent), never trusted.
const opt = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
const usageSchema = z.looseObject({
  prompt_tokens: opt(z.number()),
  completion_tokens: opt(z.number()),
  total_tokens: opt(z.number()),
  cost: opt(z.number()),
  prompt_tokens_details: opt(z.looseObject({ cached_tokens: opt(z.number()), audio_tokens: opt(z.number()) })),
  completion_tokens_details: opt(z.looseObject({ reasoning_tokens: opt(z.number()), audio_tokens: opt(z.number()) })),
});
const streamChunkSchema: z.ZodType<StreamChunk> = z.looseObject({
  error: z.unknown().optional(),
  usage: opt(usageSchema),
  provider: opt(z.string()),
  model: opt(z.string()),
  choices: opt(
    z.array(
      z.looseObject({
        finish_reason: opt(z.string().nullable()),
        delta: opt(
          z.looseObject({
            content: opt(z.string()),
            reasoning: opt(z.string()),
            reasoning_content: opt(z.string()),
            tool_calls: opt(z.array(z.looseObject({ index: opt(z.number()), id: opt(z.string()), function: opt(z.looseObject({ name: opt(z.string()), arguments: opt(z.string()) })) }))),
          })
        ),
      })
    )
  ),
});

/** Yields the parsed JSON of each `data:` event of an SSE response body. */
async function* sseEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<StreamChunk> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buffer.search(/\r?\n\r?\n/)) !== -1) {
      const block = buffer.slice(0, i);
      buffer = buffer.slice(i).replace(/^\r?\n\r?\n/, "");
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (!data || data === "[DONE]") continue;
      try {
        const chunk = streamChunkSchema.safeParse(JSON.parse(data));
        if (chunk.success) yield chunk.data;
      } catch {
        // a comment or partial line we don't need
      }
    }
  }
}

/** Drops <think>…</think> (and <thinking>…</thinking>) spans from streamed text, even when a tag is split across chunks. */
export function createThinkFilter() {
  let buf = "";
  let inside = false;
  const OPEN = /<think(?:ing)?>/i;
  const CLOSE = /<\/think(?:ing)?>/i;
  const MAXTAG = 12;
  return {
    push(chunk: string): string {
      buf += chunk;
      let out = "";
      for (;;) {
        if (inside) {
          const m = CLOSE.exec(buf);
          if (!m) {
            buf = buf.slice(-MAXTAG); // keep a possible partial closing tag
            return out;
          }
          buf = buf.slice(m.index + m[0].length);
          inside = false;
        } else {
          const m = OPEN.exec(buf);
          if (m) {
            out += buf.slice(0, m.index);
            buf = buf.slice(m.index + m[0].length);
            inside = true;
            continue;
          }
          const lt = buf.lastIndexOf("<");
          if (lt !== -1 && buf.length - lt < MAXTAG && /^<\/?t?h?i?n?k?i?n?g?>?$/i.test(buf.slice(lt))) {
            out += buf.slice(0, lt);
            buf = buf.slice(lt); // maybe the start of a tag: wait for more
          } else {
            out += buf;
            buf = "";
          }
          return out;
        }
      }
    },
    flush(): string {
      const rest = inside ? "" : buf;
      buf = "";
      return rest;
    },
  };
}

/**
 * One streamed model call. Calls onText(delta) as text arrives; resolves to { text, toolCalls, usage, finishReason, cut, ms, reasoning,
 * firstTokenAt }.
 * toolCalls: [{ id, name, arguments (string) }]. cut: "length" (stopped at max_tokens), "dropped" (the stream ended with no finish
 * reason: the provider gave up or timed out mid-answer) or null (a normal end). A tool call the provider hadn't finished is often not
 * passed on at all, so a cut answer can look like an empty one: `cut` is what tells them apart.
 */
interface StreamArgs {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  model: string;
  apiKey: string | undefined;
  signal?: AbortSignal;
  onText: (delta: string) => void;
  onToolProgress?: (call: ModelToolCall) => void;
  maxTokens: number;
  toolChoice?: ToolChoice;
  /** OpenRouter's provider routing for this call (config.chatEditorProvider for editors). */
  provider?: Record<string, unknown>;
}

/** No first token in time (config.chatFirstTokenTimeoutMs): the call is sent once more. */
class FirstTokenTimeout extends Error {
  declare provider: string | undefined;
  constructor(ms: number, provider: string | undefined) {
    super(`No first token after ${ms}ms${provider ? ` from ${provider}` : ""}`);
    this.name = "FirstTokenTimeout";
    this.provider = provider;
  }
}

/**
 * One streamed model call, sent once more if it hasn't started answering within config.chatFirstTokenTimeoutMs (a provider that stalls;
 * OpenRouter picks again on the retry). Nothing has reached the user by then, so the retry is invisible apart from the wait.
 */
async function streamCompletion(args: StreamArgs): Promise<CompletionResult> {
  const limit = config.chatFirstTokenTimeoutMs;
  if (!limit) return streamOnce(args, 0);
  try {
    return await streamOnce(args, limit);
  } catch (err) {
    if (!(err instanceof FirstTokenTimeout) || args.signal?.aborted) throw err;
    console.warn(`Model call (model ${args.model}): ${err.message}; sending it again`);
    const result = await streamOnce(args, 0);
    return { ...result, retried: { afterMs: limit, provider: err.provider } };
  }
}

async function streamOnce({ messages, tools, model, apiKey, signal, onText, onToolProgress, maxTokens, toolChoice = "auto", provider: routing }: StreamArgs, firstTokenMs: number): Promise<CompletionResult> {
  const started = Date.now();
  // the first-token timer: aborts this try only (the caller's signal still ends the whole call)
  const stall = new AbortController();
  let provider: string | undefined; // who OpenRouter sent the call to (e.g. "Together"): speed and quality vary by provider
  const timer = firstTokenMs ? setTimeout(() => stall.abort(new FirstTokenTimeout(firstTokenMs, provider)), firstTokenMs) : undefined;
  const callSignal = signal ? AbortSignal.any([signal, stall.signal]) : stall.signal;
  const stalled = () => stall.signal.aborted && !signal?.aborted;
  try {
    const request: CompletionRequest = {
      model,
      messages,
      ...(tools?.length ? { tools, tool_choice: toolChoice } : {}),
      stream: true,
      stream_options: { include_usage: true },
      usage: { include: true },
      temperature: TEMPERATURE,
      max_tokens: maxTokens,
      ...(routing ? { provider: routing } : {}),
    };
    let res;
    try {
      res = await fetch(`${config.openrouterBaseUrl}/chat/completions`, {
        method: "POST",
        signal: callSignal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": config.siteUrl,
          "X-Title": "Our Favourite Recipes",
        },
        body: JSON.stringify(request),
      });
    } catch (err) {
      if (stalled()) throw stall.signal.reason;
      if (errorName(err) === "AbortError" || errorName(err) === "TimeoutError") throw err;
      console.error("OpenRouter request failed:", errorMessage(err));
      throw new ChatError(GENERIC, { status: 502, kind: "upstream" });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error(`OpenRouter answered ${res.status} (model ${model}): ${text.slice(0, 600)}`);
      throw friendlyOpenRouterError(res.status, text);
    }

    let text = "";
    let reasoning = ""; // the model's thinking: never shown to the user, kept for the trace
    let firstTokenAt: Date | undefined; // time to first token, for the trace
    let usage: StreamChunk["usage"];
    let finishReason: string | undefined;
    let servedModel: string | undefined; // the model id OpenRouter reports, which can differ from the one asked for (a fallback, a variant)
    const thinking = createThinkFilter();
    const toolText = createToolTextFilter();
    const calls: ModelToolCall[] = []; // by index
    if (!res.body) throw new TypeError("The model's answer has no body");
    try {
      for await (const event of sseEvents(res.body)) {
        if (event.provider) provider = event.provider;
        if (event.model) servedModel = event.model;
        if (event.error) {
          console.error(`OpenRouter stream error${provider ? ` (provider ${provider})` : ""}:`, JSON.stringify(event.error).slice(0, 300));
          throw friendlyOpenRouterError(Number(isRecord(event.error) ? event.error.code : undefined) || 500, JSON.stringify(event.error));
        }
        if (event.usage) usage = event.usage;
        const choice = event.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const delta = choice.delta || {};
        // delta.reasoning / reasoning_content / reasoning_details are the model's thinking: never shown. Some models inline it as <think>…</think>.
        const thought = typeof delta.reasoning === "string" ? delta.reasoning : typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
        if (!firstTokenAt && (thought || delta.content || delta.tool_calls?.length)) {
          firstTokenAt = new Date();
          clearTimeout(timer);
        }
        if (thought) reasoning += thought;
        if (typeof delta.content === "string" && delta.content) {
          const visible = toolText.push(thinking.push(delta.content));
          if (visible) {
            text += visible;
            onText(visible);
          }
        }
        for (const tc of delta.tool_calls || []) {
          const call = (calls[tc.index ?? 0] ||= { id: "", name: "", arguments: "" });
          if (tc.id) call.id = tc.id;
          if (tc.function?.name) call.name += tc.function.name;
          if (tc.function?.arguments) call.arguments += tc.function.arguments;
          if (onToolProgress && call.name) onToolProgress(call);
        }
      }
    } catch (err) {
      if (stalled()) throw stall.signal.reason;
      throw err;
    }
    const tail = toolText.push(thinking.flush()) + toolText.flush();
    if (tail) {
      text += tail;
      onText(tail);
    }
    const toolCalls = calls.filter((c) => c?.name).map((c, i) => ({ ...c, id: c.id || `call_${i}_${Math.random().toString(36).slice(2, 8)}` }));
    const cut = finishReason === "length" ? "length" : finishReason ? null : "dropped";
    return { text, toolCalls, usage, finishReason, cut, ms: Date.now() - started, reasoning, firstTokenAt, provider, servedModel, ...(toolText.dropped() ? { toolText: toolText.dropped() } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

// How models write a tool call when it comes out as text: DeepSeek (<｜DSML｜…, <｜tool▁calls▁begin｜>), Qwen / Hermes (<tool_call>), and the XML style.
const TOOL_TEXT = ["<｜", "<|dsml", "<|tool", "<tool_call", "<function_calls", "<function="];

/**
 * Holds back a tool call written as text (a model whose tools were just taken away, or a provider that didn't parse it): everything from its opening
 * marker on is dropped, even when the marker is split across chunks. `dropped()` is that text, "" when there was none.
 */
export function createToolTextFilter() {
  let buf = "";
  let dropped = "";
  return {
    push(chunk: string): string {
      if (dropped) {
        dropped += chunk;
        return "";
      }
      buf += chunk;
      const low = buf.toLowerCase();
      const at = Math.min(...TOOL_TEXT.map((m) => low.indexOf(m)).filter((i) => i !== -1)); // Infinity when there is none
      let out: string;
      if (at !== Infinity) {
        out = buf.slice(0, at);
        dropped = buf.slice(at);
        buf = "";
        return out;
      }
      const lt = low.lastIndexOf("<");
      const partial = lt !== -1 && TOOL_TEXT.some((m) => m.startsWith(low.slice(lt))); // maybe the start of a marker: wait for more
      out = partial ? buf.slice(0, lt) : buf;
      buf = partial ? buf.slice(lt) : "";
      return out;
    },
    flush(): string {
      const rest = buf;
      buf = "";
      return rest;
    },
    dropped: () => dropped,
  };
}

/** One log line about a model call that was cut off or came back empty: enough to tell a timeout from the token cap. */
function logRound(label: string, model: string, maxTokens: number, result: CompletionResult) {
  const u = result.usage;
  console.warn(
    `${label} (model ${model}${result.provider ? ` via ${result.provider}` : ""}): finish ${result.finishReason || "none"}${result.cut ? `, cut off (${result.cut})` : ""}, ${Math.round(result.ms / 1000)}s, ` +
      `tokens ${u ? `${u.prompt_tokens ?? "?"} in / ${u.completion_tokens ?? "?"} out${u.completion_tokens_details?.reasoning_tokens ? ` (${u.completion_tokens_details.reasoning_tokens} reasoning)` : ""}` : "unknown"} of max ${maxTokens}, ` +
      `text ${result.text.length} chars, calls ${result.toolCalls.map((c) => c.name).join(",") || "none"}`
  );
}

/** What the user is told when the model was cut off before it could answer. */
export function cutOffLine(cut: CutReason, { photo }: { photo?: boolean } = {}) {
  const why = cut === "length" ? "it ran out of room for its answer" : "the connection to it ended early (most likely it took too long)";
  return `Sorry, the model stopped before it finished: ${why}. Nothing was added. ${photo ? "Try again, or send a tighter crop of just the recipe, or paste the link if it's from a website." : "Try again in a moment, or ask for a bit less at once."}`;
}

// --- tools ----------------------------------------------------------------------------------------------------

const STATUS: Record<string, string> = {
  stage_update_recipe: "Adding the edit to the tray…",
  stage_promote_recipe: "Adding that to the tray…",
  stage_remove_draft: "Adding that to the tray…",
  stage_set_week_recipes: "Adding that to next week in the tray…",
  stage_start_next_week: "Adding the switch to the tray…",
  stage_shopping_list_edits: "Updating the shopping list…",
  stage_set_shopping_servings: "Adding that to the tray…",
  stage_stocktake: "Adding what's at home to the tray…",
  stage_use_by: "Adding the use-by change to the tray…",
  get_use_by: "Checking the use-by dates…",
  get_tray: "Reading next week's recipes…",
  resolve_clash: "Sorting that out…",
  drop_tray_item: "Taking that out of the tray…",
  search_recipes: "Looking through the recipes…",
  list_recipes: "Looking through the recipes…",
  get_recipe: "Reading the recipe…",
  fetch_url: "Reading the link…",
  read_recipe_photos: "Sending your photos to be read…",
  scale_recipe: "Scaling the recipe…",
  recipes_from_home: "Checking what's at home…",
  get_shopping_list: "Checking the shopping list…",
};

/**
 * What to tell the user while a tool runs (or while the model is still writing its arguments): specific where the arguments say what it is
 * ("Adding Lemon Garlic Pasta to the tray…", "Reading Pancakes…", "Building the shopping list: 9 items so far…"). `args` is the parsed
 * arguments, `raw` the argument text streamed so far (it may be incomplete JSON); `titles` maps slug -> recipe title.
 */
export function statusFor(name: string, { args, raw = "", titles }: { args?: unknown; raw?: string; titles?: Map<string, string> } = {}): string {
  const a: Record<string, unknown> = isRecord(args) ? args : {};
  const title = a.title || raw.match(/"title"\s*:\s*"((?:[^"\\]|\\.)+)"/)?.[1];
  const slug = a.slug || raw.match(/"slug"\s*:\s*"([a-z0-9-]+)"/)?.[1];
  const named = typeof slug === "string" ? titles?.get(slug) : undefined;
  switch (name) {
    case "stage_create_recipe": {
      const fromPhoto = a.from_photo || raw.match(/"from_photo"\s*:\s*"([^"]+)"/)?.[1];
      return title ? `Adding ${title} to the tray…` : fromPhoto ? `Adding the recipe from ${String(fromPhoto).slice(0, 30)} to the tray…` : "Adding the recipe to the tray…";
    }
    case "get_recipe":
      return named ? `Reading ${named}…` : STATUS.get_recipe;
    case "stage_update_recipe":
      return named ? `Adding the edit to ${named} to the tray…` : STATUS.stage_update_recipe;
    case "stage_promote_recipe":
      return named ? `Promoting ${named} in the tray…` : STATUS.stage_promote_recipe;
    case "stage_remove_draft":
      return named ? `Adding the removal of ${named} to the tray…` : STATUS.stage_remove_draft;
    default:
      return STATUS[name] || "Working on it…";
  }
}

const repliesSchema = z.object({ replies: z.array(z.unknown()).min(1) });

/**
 * Cleans what the model passed to suggest_replies (see chat-ui.ts cleanReplyList). `book` (slug -> recipe) is what an action
 * reply's slug is checked against; without it only plain-string replies survive.
 */
export function cleanReplies(args: unknown, book: Book | null | undefined, opts?: { editor?: boolean }): Suggestion[] {
  const parsed = repliesSchema.safeParse(args);
  return parsed.success ? cleanReplyList(parsed.data.replies, book, opts) : [];
}

/** Appends the site note to a user message whose content is text or text + image parts. */
function withNote(content: string | ContentPart[], note: string): string | ContentPart[] {
  const add = `\n\n[Note from the site, not from the user: ${note}]`;
  if (!Array.isArray(content)) return `${content}${add}`;
  const parts = content.map((p) => ({ ...p }));
  const first = parts.find((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text");
  if (first) first.text += add;
  else parts.unshift({ type: "text", text: add.trim() });
  return parts;
}

/** Safe chips from the page, for when a model gave none (the same ideas as the panel's starters; never anything that changes the site). */
export function defaultChips(page: { page?: unknown } | null | undefined, editor: boolean): Suggestion[] {
  const by: Record<string, string[]> = {
    recipe: editor ? ["Swap an ingredient", "What goes with it?"] : ["Swap an ingredient", "What goes with it?", "Something similar"],
    index: ["Something quick tonight", "Light and healthy"],
    "next-week": ["What's planned?", "What's on this week?"],
    shopping: ["What's left to buy?", "What can I make from what's at home?"],
    "use-by": ["What needs using up?", "What's on this week?"],
  };
  const key = page?.page;
  return (typeof key === "string" ? by[key] : undefined) || ["Something quick tonight", "What's on this week?"];
}

/**
 * Chips for a turn whose model gave none and whose nudge gave none: tied to what the turn did where possible (cards were shown, something was staged),
 * else the page's safe starters.
 */
export async function turnChips({ page, editor, ui, fixReplies, staged }: { page: PageState; editor: boolean; ui: MessageUi; fixReplies: (replies: Suggestion[]) => Promise<Suggestion[]>; staged: boolean }): Promise<Suggestion[]> {
  const firstCard = ui.cards?.[0];
  if (firstCard) return [{ label: "Open the first one", url: firstCard.url }, "Under 20 minutes", "Something lighter"];
  if (editor && staged) {
    const chips = await fixReplies(["Finalise list", "Save to site"]); // become real buttons only when the tray allows them
    return [...chips, "Add another"].slice(0, 3);
  }
  return defaultChips(page, editor);
}

const normText = (t: unknown): string => String(t || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * A chip that pairs a photo with a recipe ("Use photo 5 for Caesar Salad", "Make photo 2 the soup's photo"): the model never sees the photos, so
 * that pairing is a guess, and a misleading chip is worse than none. Dropped; the user can still say it in their own words.
 */
export const photoPairingChip = (text: string): boolean =>
  /\b(use|set|make|put|keep|take)\b[^]*\b(photo|picture|pic|image)s?\b/i.test(text) || /\b(photo|picture|pic|image)[-\s]?\d+\b[^]*\b(for|as|on)\b/i.test(text);

const UI_TOOLS = new Set<string>(["suggest_replies", "show_recipes", "offer_navigation", "ask_user", "review_drafts", "review_optional", "fix_photo_groups"]);

const resultText = (result: ToolOutput | null | undefined, max = MAX_TOOL_RESULT_CHARS): string => {
  const text = (result?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  return text.length > max ? `${text.slice(0, max)}\n… (cut: ${text.length - max} more characters)` : text;
};

const READ_TOOLS = new Set<string>(TOOLS.filter((t) => accessOf(t) === "read").map((t) => t.name));

const STAGE_TOOLS = new Set<string>(TOOLS.filter((t) => accessOf(t) === "stage").map((t) => t.name));

/**
 * The tool definitions offered to a role: the registry's read tools (minus the workflow guides) plus the UI tools; an editor also gets the
 * stage tools (they change the plan tray, never the repo) and ask_user. The write tools stay out of chat for good: saving is its own
 * request (POST /chat/plan/apply), a button a person taps.
 */
export function offeredTools(role: Role): ToolDefinition[] {
  const base = toolDefinitions(role).filter((t) => READ_TOOLS.has(t.function.name) && t.function.name !== "get_workflow_guide" && t.function.name !== "preview_next_week" && (role === "editor" || t.function.name !== "fetch_url"));
  const ui = [role === "editor" ? EDITOR_SUGGEST_REPLIES_TOOL : SUGGEST_REPLIES_TOOL, SHOW_RECIPES_TOOL, OFFER_NAVIGATION_TOOL];
  if (role !== "editor") return [...base, ...ui];
  return [...base, ...toolDefinitions(role).filter((t) => STAGE_TOOLS.has(t.function.name)), ...ui, ASK_USER_TOOL, REVIEW_DRAFTS_TOOL, REVIEW_OPTIONAL_TOOL, FIX_PHOTO_GROUPS_TOOL];
}

// --- the loop --------------------------------------------------------------------------------------------------

/**
 * Runs one user turn. Emits events through emit({ type: "text" | "status" | "suggestions" | "cards" | "navigation" | "done", ... }); throws ChatError
 * for failures (the caller turns it into an `error` event).
 *   caller    frozen { role, ... } from makeCaller; decides what dispatch() allows
 *   messages  already sanitized (sanitizeMessages) for a visitor; for an editor the server's own stored history plus the new
 *             user message (full OpenAI-format messages, tool calls and results included)
 *   apiKey    the OpenRouter key for this role
 *   attachments  the editor's photos on this message, [{ path }] in order (stage tools may use one as a recipe photo)
 *   page      the client's page context (untrusted; see pageNote)
 *   trace     a Langfuse trace (or a no-op)
 */
export async function runChat({ caller, messages, page, emit: rawEmit, trace, signal, attachments = [], photos = [], userText: userTextOverride, followUp = false, model = config.chatPublicModel, apiKey = config.chatPublicKey, origin, extraNote, conversation, maxTokens = caller.role === "editor" ? config.chatEditorMaxTokens : config.chatPublicMaxTokens }: RunChatOptions): Promise<RunChatResult> {
  const stagedCards = new Map<string, { label: string; problem: boolean }>(); // what this turn put in the tray, in words, by card: staging a card again replaces its entry
  let shownUi = false; // cards, a question, replies, a button or a tray change reached the user this turn
  const emit = (event: ChatEvent) => {
    if (["cards", "question", "review", "optional", "photo_groups", "suggestions", "navigation", "tray"].includes(event.type)) shownUi = true;
    if (event.type === "tray" && event.label) stagedCards.set(event.added?.[0] || event.label, { label: event.label, problem: !!event.problem });
    rawEmit(event);
  };
  const tools = offeredTools(caller.role);
  const offered = new Set(tools.map((t) => t.function.name));
  const toolsVersion = createHash("sha256").update(JSON.stringify(tools)).digest("hex").slice(0, 10); // changes when a tool's definition does (Langfuse)

  let rows: string;
  try {
    rows = catalogueText(await catalogue());
  } catch (err) {
    console.error("Couldn't load the catalogue:", errorMessage(err));
    rows = "";
  }
  const lastMsg: HistoryMessage | undefined = messages[messages.length - 1];
  const lastContent = lastMsg?.content;
  const userText = userTextOverride !== undefined ? userTextOverride : Array.isArray(lastContent) ? lastContent.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n") : String(lastContent ?? "");
  const note = [await pageNote(page), extraNote].filter(Boolean).join("\n");
  const book = await loadBook();

  // Stable prefix first (system prompt + catalogue, then the conversation); the volatile page note rides on the latest user message,
  // as plain text, so it works on every model (not all accept a system message mid-conversation) and doesn't break the cached prefix.
  const convo = messages.map((m) => ({ ...m }));
  if (note) {
    const last = convo[convo.length - 1];
    if (last.role === "user") last.content = withNote(last.content, note);
  }
  const thread: ChatMessage[] = [{ role: "system", content: systemPrompt(rows, { editor: caller.role === "editor" }) }, ...convo];
  const turn: TurnMessage[] = []; // everything added after this is new this turn (an editor's turn is stored)
  const add = (message: TurnMessage) => {
    thread.push(message);
    turn.push(message);
  };
  const ui: MessageUi = {}; // what the panel shows again on reload: { cards, nav, replies }

  let suggestions = false;
  let askedUser = false;
  let navigationOffered = false;
  const seenCalls = new Map<string, string>(); // "name\nargs" -> the result already given this turn
  let turnCalls = 0;
  let resultChars = 0;
  let reply = "";
  // Chips of this turn only: answers of an EARLIER ask_user are not suggestions now, and "Save to site" / "Finalise list" typed as plain text
  // become the real buttons (when the tray allows them) or go.
  const oldOptions = new Set(
    messages.flatMap((m): ToolCall[] => (m.role === "assistant" ? (m.tool_calls || []) : [])).filter((c) => c.function?.name === "ask_user").flatMap((c): unknown[] => {
      try {
        const args: unknown = JSON.parse(c.function.arguments);
        const options = isRecord(args) ? args.options : undefined;
        return Array.isArray(options) ? options : [];
      } catch {
        return [];
      }
    }).map((o) => normText(o))
  );
  let trayChoice: "apply_plan" | "finalise_plan" | null | undefined; // looked up once when a plain chip asks for it
  const PLAN_WORDS = /^(save to site|save|save it|finalise list|finalize list|finalise|finalize|finalise the list)(\s*\(\d+\))?$/i;
  const fixReplies = async (replies: Suggestion[]): Promise<Suggestion[]> => {
    const out: Suggestion[] = [];
    for (const given of replies) {
      // "Finalise list" made as a link to a page looks like the button but does nothing: it is read as the plain words
      const r = typeof given !== "string" && caller.role === "editor" && "url" in given && PLAN_WORDS.test(given.label.trim()) ? given.label : given;
      if (typeof r !== "string") {
        out.push(r);
        continue;
      }
      if (caller.role === "editor" && PLAN_WORDS.test(r.trim())) {
        if (trayChoice === undefined) {
          try {
            trayChoice = trayAction(await trayView(await loadTray(), caller));
          } catch {
            trayChoice = null;
          }
        }
        const choice = trayChoice;
        if (choice && !out.some((x) => typeof x === "object" && "action" in x && x.action === choice)) out.push({ label: choice === "apply_plan" ? "Save to site" : "Finalise list", action: choice });
        continue;
      }
      if (oldOptions.has(normText(r))) continue; // a leftover answer of an earlier question
      if (caller.role === "editor" && photoPairingChip(r)) {
        console.warn(`Dropped a chip that pairs a photo with a recipe: ${JSON.stringify(r.slice(0, 60))}`);
        continue;
      }
      out.push(r);
    }
    return out;
  };
  // Photos on this message that the model never sent to the reader (it said "I'll read it" and made no call): it is asked ONCE more, with only that
  // tool, and decides. The site never sends them on its own: they may not be recipes at all, or the user asked about something else. Not when it asked
  // something first (the next turn's note reminds it), nor when the photo is meant as a recipe's own picture.
  const remindOfPhotos = async () => {
    if (caller.role !== "editor" || followUp || !conversation || !attachments.length || !offered.has("read_recipe_photos")) return;
    if (askedPhotos || askedUser || stoppedLong || lastCut || asksToUsePhoto(userText)) return;
    const it = attachments.length === 1 ? "photo" : "photos";
    const say = (line: string) => {
      const delta = reply.trim() ? `\n\n${line}` : line;
      reply += delta;
      emit({ type: "text", delta });
      add({ role: "assistant", content: line });
    };
    const promised = /\bread(ing)?\b/i.test(reply) && /\b(photo|picture|screenshot|image)s?\b/i.test(reply);
    const ask = `you haven't called read_recipe_photos, so the ${it} the user attached to their last message ${attachments.length === 1 ? "is" : "are"} not being read. If the user wants a recipe from ${attachments.length === 1 ? "it" : "them"}, or you said you would read ${attachments.length === 1 ? "it" : "them"}, call read_recipe_photos now. If their message is about something else, don't call it: answer only "no". What you write here is not shown to the user.`;
    const nudgeMessages: ChatMessage[] = [...thread, { role: "user", content: `[Note from the site, not from the user: ${ask}]` }];
    const gen = trace.generation({ name: "photo-reminder", model, input: nudgeMessages, modelParameters: { temperature: TEMPERATURE, max_tokens: 1000, tool_choice: "auto" }, metadata: { promptVersion: PROMPT_VERSION } });
    let wants = false;
    try {
      const out = await streamCompletion({ messages: nudgeMessages, tools: tools.filter((t) => t.function.name === "read_recipe_photos"), model, apiKey, signal: callSignal, maxTokens: 1000, provider: routing, onText: () => {} });
      gen.end({ output: assistantOutput(out), usage: out.usage, finishReason: out.finishReason, completionStartTime: out.firstTokenAt, servedModel: out.servedModel, metadata: { provider: out.provider } });
      wants = out.toolCalls.some((c) => c.name === "read_recipe_photos");
    } catch (err) {
      gen.end({ error: errorMessage(err) });
      if (errorName(err) === "AbortError" && !pastDeadline(err)) throw err;
      console.warn(`The photo reminder (model ${model}) failed: ${errorMessage(err).slice(0, 300)}`);
    }
    console.warn(`The model (${model}) didn't call read_recipe_photos for this message's photos; reminded, it ${wants ? "did" : "didn't"}`);
    if (!wants) {
      if (promised) say(`I haven't started reading your ${it} yet. Say "read the ${it}" and I will.`); // never leave a promise nobody keeps
      return;
    }
    const span = trace.span({ name: "read_recipe_photos", type: observationType("read_recipe_photos"), input: {}, metadata: { reminded: true } });
    // plain arguments: a reminder starts the reading of this message's photos, never a correction
    const out = await dispatch("read_recipe_photos", {}, caller, { origin, chat: { emit, trace, conversationTitle: conversation.title, conversationId: conversation.id, attachments, photos, userText, followUp } });
    span.end({ output: resultText(out, MAX_TOOL_RESULT_CHARS), error: out.isError });
    // not a tool call in the stored chat: the next turn's note says where the reading stands (progressNote)
    if (out.isError) say(`Sorry, I couldn't start reading your ${it} just now. Try again in a while, or paste the recipe's text.`);
    else if (!promised) say(`I'm reading your ${it} now and I'll come back when that's done.`);
  };
  let askedPhotos = false; // the model called read_recipe_photos itself this turn
  let finalRound = false;
  let lastStatus = "";
  const titles = new Map<string, string>([...book].map(([slug, r]): [string, string] => [slug, r.title]));
  let roundNote = ""; // told to the model on its next call, not stored
  const startedAt = Date.now();
  let stoppedLong = false;
  let wroteToolText = false; // the turn's last model call wrote a tool call as text: what it was about to do was not done
  let retriedToolText = false;
  let lastCut: CutReason | null = null; // "length" | "dropped": a model call of this turn was cut off (see streamCompletion)
  // The hard stop: the budget above is only checked between model calls, and one call (a thinking model writing the whole shopping list) can
  // run for minutes, past Vercel's maxDuration. Every model call of the turn is aborted at the deadline instead; `signal` is still the client's.
  const deadline = AbortSignal.timeout(Math.max(1, config.chatTurnDeadlineMs));
  const routing = caller.role === "editor" ? config.chatEditorProvider : undefined; // OpenRouter provider routing (CHAT_EDITOR_PROVIDER)
  const callSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const pastDeadline = (err: unknown) => deadline.aborted && !signal?.aborted && (errorName(err) === "TimeoutError" || errorName(err) === "AbortError");
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    // A turn that has been going too long (a slow model looping through tools) stops with a clear line instead of running on in silence.
    if (round > 0 && Date.now() - startedAt > config.chatTurnBudgetMs) {
      stoppedLong = true;
      break;
    }
    finalRound = round === MAX_TOOL_ROUNDS; // out of rounds: one last call without tools, so the user always gets an answer
    if (finalRound) roundNote += "\n\n[Note from the site, not a tool result: that was the last step of this turn, no tool can be called any more. Answer the user now in plain words: what is done, and what still needs fixing.]";
    const generation = trace.generation({
      name: "generate-response",
      model,
      input: roundNote ? thread.map((m, i) => (i === thread.length - 1 && m.role === "tool" ? { ...m, content: m.content + roundNote } : m)) : thread,
      modelParameters: { temperature: TEMPERATURE, max_tokens: maxTokens, tool_choice: finalRound ? "none" : "auto" },
      metadata: { round: round + 1, promptVersion: PROMPT_VERSION, toolsVersion, tools: finalRound ? [] : [...offered] },
    });
    let result: CompletionResult;
    let separate = reply.trim() !== ""; // text from an earlier round: start this one in a new paragraph
    // A follow-up round must not say again what the user already has (some models restate their greeting or summary after every tool call):
    // its first words are held back and compared with this turn's text so far; a repeat is swallowed.
    let held = "";
    let guard = reply.trim() ? "check" : "pass"; // check | drop | pass
    let kept = "";
    const emitText = (delta: string) => {
      if (separate) {
        separate = false;
        delta = `\n\n${delta.replace(/^\s+/, "")}`;
      }
      reply += delta;
      kept += delta;
      emit({ type: "text", delta });
    };
    const before = reply;
    const repeats = (t: string) => {
      const n = normText(t);
      return n.length >= 12 && normText(before).includes(n.slice(0, Math.min(n.length, 40)));
    };
    try {
      result = await streamCompletion({
        messages: roundNote ? thread.map((m, i) => (i === thread.length - 1 && m.role === "tool" ? { ...m, content: m.content + roundNote } : m)) : thread,
        tools: finalRound ? [] : tools,
        model,
        apiKey,
        signal: callSignal,
        maxTokens,
        provider: routing,
        onToolProgress: (call) => {
          // the model is still writing a tool call (a recipe, the shopping list can take a while): say what it is, as it grows
          const text = statusFor(call.name, { raw: call.arguments, titles });
          if (text !== lastStatus) {
            lastStatus = text;
            emit({ type: "status", text });
          }
        },
        onText: (delta) => {
          if (guard === "pass") return emitText(delta);
          if (guard === "drop") return;
          held += delta;
          if (normText(held).length >= 40) {
            if (repeats(held)) guard = "drop";
            else {
              guard = "pass";
              emitText(held);
            }
          }
        },
      });
    } catch (err) {
      generation.end({ error: errorMessage(err) });
      if (!pastDeadline(err)) throw err;
      // Out of time mid-call: whatever it was writing is dropped (a half-written tool call is never run); the turn ends with the clear line.
      if (guard === "check" && held && !repeats(held)) emitText(held);
      if (kept) add({ role: "assistant", content: kept });
      lastCut = "dropped";
      stoppedLong = true;
      break;
    }
    if (guard === "check" && held && !repeats(held)) emitText(held);
    if (guard !== "pass" && !kept) result = { ...result, text: "" }; // what was swallowed isn't part of the turn's text
    generation.end({ output: assistantOutput(result), usage: result.usage, finishReason: result.finishReason, completionStartTime: result.firstTokenAt, servedModel: result.servedModel, metadata: { cut: result.cut, ms: result.ms, provider: result.provider, ...(result.retried ? { retried: result.retried } : {}), ...(result.toolText ? { toolCallAsText: result.toolText.slice(0, 2000) } : {}) } });
    if (result.cut) lastCut = result.cut;
    if (result.cut || (!result.text.trim() && !result.toolCalls.length)) logRound(`Chat round ${round + 1} ${result.cut ? "was cut off" : "came back empty"}`, model, maxTokens, result);

    wroteToolText = !!result.toolText && (!result.toolCalls.length || finalRound);
    if (wroteToolText) {
      console.warn(`Chat round ${round + 1} wrote a tool call as text (model ${model}${result.provider ? ` via ${result.provider}` : ""}): not shown`);
      // While there are rounds left and it said nothing else, the same call once more usually comes back as a real tool call.
      if (!finalRound && !retriedToolText && !kept.trim()) {
        retriedToolText = true;
        continue;
      }
    }

    if (!result.toolCalls.length || finalRound) {
      add({ role: "assistant", content: kept || "" });
      break;
    }

    add({
      role: "assistant",
      content: kept || null,
      tool_calls: result.toolCalls.map((c): ToolCall => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments || "{}" } })),
    });
    if (result.toolCalls.some((c) => c.name === "read_recipe_photos")) askedPhotos = true;
    let roundCalls = 0;
    const work = result.toolCalls.filter((c) => !UI_TOOLS.has(c.name));
    const fromPhotoRound = work.length > 0 && work.every((c) => c.name === "stage_create_recipe" && /"from_photo"\s*:/.test(c.arguments || ""));
    const roundLimit = fromPhotoRound ? MAX_FROM_PHOTO_CALLS_PER_ROUND + (result.toolCalls.length - work.length) : MAX_CALLS_PER_ROUND;
    for (const call of result.toolCalls) {
      if (++roundCalls > roundLimit) {
        add({ role: "tool", tool_call_id: call.id, content: `Error: too many tool calls at once (at most ${roundLimit} per step). Ask for fewer.` });
        continue;
      }
      const key = `${call.name}\n${call.arguments || "{}"}`;
      if (seenCalls.has(key)) {
        // the same call again: reuse its answer (it still counts toward the turn's size budget)
        let again = seenCalls.get(key) ?? "";
        if (resultChars + again.length > MAX_RESULT_CHARS_PER_TURN) again = "Error: this turn has already read as much as it can. Answer with what you have.";
        resultChars += again.length;
        add({ role: "tool", tool_call_id: call.id, content: again });
        continue;
      }
      if (!UI_TOOLS.has(call.name) && ++turnCalls > MAX_TOOL_CALLS_PER_TURN) {
        add({ role: "tool", tool_call_id: call.id, content: `Error: too many tool calls in one turn (at most ${MAX_TOOL_CALLS_PER_TURN}). Answer with what you have.` });
        continue;
      }
      let args: unknown;
      try {
        args = call.arguments ? JSON.parse(call.arguments) : {};
      } catch {
        add({ role: "tool", tool_call_id: call.id, content: "Error: the arguments were not valid JSON." });
        continue;
      }
      const span = trace.span({ name: call.name, type: observationType(call.name), input: args, metadata: { tool_call_id: call.id, access: UI_TOOLS.has(call.name) ? "ui" : accessOf(TOOL_BY_NAME.get(call.name)) } });
      let content: string;
      if (call.name === "suggest_replies") {
        let replies = askedUser ? [] : cleanReplies(args, book, { editor: caller.role === "editor" });
        if (replies.length) replies = await fixReplies(replies);
        if (replies.length) {
          suggestions = true;
          ui.replies = replies;
          emit({ type: "suggestions", replies });
        }
        content = JSON.stringify({ shown: replies.length > 0 });
        span.end({ output: content });
      } else if (call.name === "ask_user") {
        const q = askedUser ? null : cleanQuestion(args);
        if (q) {
          if (isPromoteQuestion(q.question)) Object.assign(q, { options: [...PROMOTE_OPTIONS], multi: false }); // answered by the server (lib/shortcuts.ts)
          askedUser = true;
          ui.question = q;
          delete ui.replies;
          emit({ type: "question", ...q });
        }
        content = JSON.stringify(q ? { shown: true, note: "End your turn now: the answer arrives as the user's next message." } : { shown: false, error: askedUser ? "One question per turn." : "Give a question and 2-6 short options." });
        span.end({ output: content });
      } else if (call.name === "review_drafts") {
        // the week switch card, built from the book (never from the model); its Done is answered by the server (lib/draft-review.ts)
        let card: ChatEventDataMap["review"] | null = null;
        let empty = false;
        if (caller.role === "editor" && offered.has("review_drafts") && !askedUser) {
          try {
            card = await switchCard();
            if (!card.moving?.length) {
              empty = true;
              card = null;
            }
          } catch (err) {
            console.error("Building the week switch card failed:", errorMessage(err));
          }
        }
        if (card) {
          askedUser = true;
          ui.review = card;
          delete ui.replies;
          delete ui.question;
          emit({ type: "review", ...card });
        }
        content = JSON.stringify(
          card
            ? { shown: true, drafts: card.drafts.length, note: "End your turn now. The user answers every draft on the card and taps Start the week; the site stages the switch with their answers and carries on." }
            : { shown: false, error: askedUser ? "One question per turn." : empty ? "Next week has no recipes, so there is nothing to start: tell the user to plan next week first." : "The card couldn't be shown." }
        );
        span.end({ output: content });
      } else if (call.name === "review_optional") {
        // the optional items card, built from the tray's list (never from the model); Done is answered by the server (lib/optional-review.ts)
        let card: ChatEventDataMap["optional"] | null = null;
        if (caller.role === "editor" && offered.has("review_optional") && !askedUser) {
          try {
            const st = await finaliseState(caller);
            if (st?.built) card = await optionalCard(st.built.optional, st.list?.op.edits || [], st.built.droppedOptional, st.items);
          } catch (err) {
            console.error("Building the optional items card failed:", errorMessage(err));
          }
        }
        if (card) {
          askedUser = true;
          ui.optional = card;
          delete ui.replies;
          delete ui.question;
          emit({ type: "optional", ...card });
        }
        content = JSON.stringify(card ? { shown: true, items: card.items.length, note: "End your turn now: the site stages the answers when the user taps Done." } : { shown: false, error: askedUser ? "One question per turn." : "The tray's list has no optional items." });
        span.end({ output: content });
      } else if (call.name === "fix_photo_groups") {
        // the correction view, built from photo_reads (never from the model); Done is answered by the server (lib/photo-groups.ts)
        let card: ChatEventDataMap["photo_groups"] | null = null;
        if (caller.role === "editor" && offered.has("fix_photo_groups") && !askedUser && conversation?.id) {
          try {
            card = await correctionCard(conversation.id);
          } catch (err) {
            console.error("Building the photo correction view failed:", errorMessage(err));
          }
        }
        if (card) {
          askedUser = true;
          ui.photo_groups = card;
          delete ui.replies;
          delete ui.question;
          emit({ type: "photo_groups", ...card });
        }
        content = JSON.stringify(card ? { shown: true, recipes: card.groups.length, note: "End your turn now in a few words (e.g. tap the photo that's in the wrong recipe): the site regroups and reads the photos again when the user taps Done." } : { shown: false, error: askedUser ? "One question per turn." : "No photos have been read in this chat yet." });
        span.end({ output: content });
      } else if (call.name === "show_recipes") {
        const { cards, dropped, corrected } = buildCards(book, isRecord(args) ? args.slugs : undefined);
        if (cards.length) {
          ui.cards = [...(ui.cards || []), ...cards].slice(0, 8);
          emit({ type: "cards", cards });
        }
        content = JSON.stringify(cards.length ? { shown: true, count: cards.length, ...(Object.keys(corrected).length ? { corrected_slugs: corrected } : {}), ...(dropped.length ? { ignored_unknown_slugs: dropped } : {}) } : { shown: false, error: "None of those slugs are in our book." });
        span.end({ output: content });
      } else if (call.name === "offer_navigation") {
        const nav = navigationOffered ? null : buildNavigation(book, isRecord(args) ? args : {});
        if (nav) {
          navigationOffered = true;
          ui.nav = { label: nav.label, url: nav.url };
          emit({ type: "navigation", label: nav.label, url: nav.url });
        }
        content = JSON.stringify(nav ? { shown: true } : { shown: false, error: navigationOffered ? "One button per answer." : "Unknown recipe slug or page." });
        span.end({ output: content });
      } else if (!offered.has(call.name)) {
        // Layer 2 of the auth model: a tool the model wasn't offered is refused here, before dispatch is even asked.
        console.warn(`Model asked for a tool it was not offered: "${call.name}" (role ${caller.role})`);
        content = `Error: "${call.name}" is not available here.`;
        span.end({ output: content, refused: true });
      } else {
        emit({ type: "status", text: statusFor(call.name, { args, titles }) });
        const chat: ChatToolContext = { emit, trace, conversationTitle: conversation?.title, conversationId: conversation?.id, attachments, photos, userText, followUp };
        const out: ToolOutput = await dispatch(call.name, args, caller, { origin, chat });
        content = resultText(out, RESULT_CAPS[call.name] || MAX_TOOL_RESULT_CHARS);
        span.end({ output: content, error: out.isError && !/^Not allowed/.test(content), refused: out.isError && /^Not allowed/.test(content) });
        if (out.isError) content = `Error: ${content}`;
      }
      if (resultChars + content.length > MAX_RESULT_CHARS_PER_TURN) content = "Error: this turn has already read as much as it can. Answer with what you have.";
      resultChars += content.length;
      seenCalls.set(key, content);
      add({ role: "tool", tool_call_id: call.id, content });
    }
    // The model already spoke and only asked for things to SHOW (chips, cards, a button, a question): nothing is left to say, and asking it
    // again is what makes some models repeat themselves. Finish the turn.
    if (result.toolCalls.every((c) => UI_TOOLS.has(c.name)) && (kept.trim() || askedUser)) break;
    // Text plus data or stage tools: that text is already on the user's screen. Tell the model so, on the last tool result (a message after
    // tool results would break the pairing some providers require).
    // (Only the copy sent to the model carries the note; it is never stored.)
    roundNote = kept.trim() ? `\n\n[Note from the site, not a tool result: you already told the user: "${oneLine(kept, 600)}". Continue from there; don't repeat it.]` : "";
  }
  if (stoppedLong) {
    console.warn(`Chat turn stopped after ${Math.round((Date.now() - startedAt) / 1000)}s (budget ${config.chatTurnBudgetMs}ms)`);
    const line = `${reply.trim() ? "\n\n" : ""}That is taking longer than expected, so I've stopped here. Anything already in the tray is still there: tell me to carry on if you want.`;
    reply += line;
    emit({ type: "text", delta: line });
    add({ role: "assistant", content: line.trim() });
  }
  // A turn that staged something but said nothing gets a fixed one-line confirmation built from what was staged (some models stop after the tool).
  // A card that still has a problem is never reported as simply added: it blocks Save.
  // So is a turn whose last model call was a tool call written as text (out of rounds, usually): the fix it announced was not made.
  if (stagedCards.size && (!reply.trim() || (wroteToolText && [...stagedCards.values()].some((c) => c.problem)))) {
    const said = reply.trim() !== "";
    const labels = (problem: boolean) => [...new Set([...stagedCards.values()].filter((c) => c.problem === problem).map((c) => c.label))].join("; ");
    const [added, broken] = [labels(false), labels(true)];
    const line = [added && !said && `Added to the tray: ${added}.`, broken && `In the tray, but not ready to save: ${broken}. The card shows what still needs fixing.`].filter(Boolean).join(" ");
    const delta = said ? `\n\n${line}` : line;
    reply += delta;
    emit({ type: "text", delta });
    add({ role: "assistant", content: line });
  }
  await remindOfPhotos();
  // Chips on (almost) every answer (design 6.1): a model that forgot them gets ONE cheap nudge that offers nothing but suggest_replies; if even
  // that fails, safe chips from the page. No retries, and never after an error (errors leave runChat before this point).
  if (!suggestions && !askedUser && reply.trim() && !stoppedLong) {
    let nudged: Suggestion[] = [];
    // Try 1 forces the tool. Some providers/models refuse a forced tool_choice (Qwen's thinking mode, for one): then try 2 offers the same single
    // tool without forcing it and asks in words. Whatever goes wrong is logged with the provider's reason, so it shows in the logs.
    const attempts: { toolChoice: ToolChoice; ask: string }[] = [
      { toolChoice: { type: "function", function: { name: "suggest_replies" } }, ask: "your answer is done. Call suggest_replies now with 2-4 short replies the user might want to say next, based on what you just said. Do not write any text." },
      { toolChoice: "auto", ask: "Call suggest_replies now with 2-4 short follow-ups to your last answer. Only call the tool; write no other text." },
    ];
    for (const [n, attempt] of attempts.entries()) {
      const nudgeMessages: ChatMessage[] = [...thread, { role: "user", content: `[Note from the site, not from the user: ${attempt.ask}]` }];
      const gen = trace.generation({
        name: "suggest-replies",
        model,
        input: nudgeMessages,
        modelParameters: { temperature: TEMPERATURE, max_tokens: 200, tool_choice: typeof attempt.toolChoice === "string" ? attempt.toolChoice : "suggest_replies" },
        metadata: { attempt: n + 1, promptVersion: PROMPT_VERSION },
      });
      try {
        const out = await streamCompletion({
          messages: nudgeMessages,
          tools: [caller.role === "editor" ? EDITOR_SUGGEST_REPLIES_TOOL : SUGGEST_REPLIES_TOOL],
          toolChoice: attempt.toolChoice,
          model,
          apiKey,
          signal: callSignal,
          maxTokens: 200,
          provider: routing,
          onText: () => {},
        });
        gen.end({ output: assistantOutput(out), usage: out.usage, finishReason: out.finishReason, completionStartTime: out.firstTokenAt, servedModel: out.servedModel, metadata: { provider: out.provider, ...(out.retried ? { retried: out.retried } : {}) } });
        const call = out.toolCalls.find((c) => c.name === "suggest_replies");
        if (call) {
          try {
            nudged = cleanReplies(JSON.parse(call.arguments || "{}"), book, { editor: caller.role === "editor" });
          } catch {
            nudged = [];
          }
        }
        if (nudged.length) nudged = await fixReplies(nudged);
        if (nudged.length) break;
        console.warn(`Chips nudge ${n + 1} (model ${model}) gave no usable chips: finish ${out.finishReason || "?"}, calls ${out.toolCalls.map((c) => c.name).join(",") || "none"}, text ${JSON.stringify(String(out.text).slice(0, 300))}${call ? `, arguments ${String(call.arguments).slice(0, 300)}` : ""}`);
      } catch (err) {
        gen.end({ error: errorMessage(err) });
        if (pastDeadline(err)) break; // out of time: page chips below
        if (errorName(err) === "AbortError") throw err;
        console.warn(`Chips nudge ${n + 1} (model ${model}) failed: ${errorStatus(err) || ""} ${err instanceof ChatError ? err.kind : ""} ${errorMessage(err).slice(0, 300)}`);
        if (!(err instanceof ChatError) || err.kind !== "upstream") break; // out of credit, busy, no vision...: a second try would only cost more
      }
    }
    if (!nudged.length) nudged = await turnChips({ page, editor: caller.role === "editor", ui, fixReplies, staged: stagedCards.size > 0 });
    if (nudged.length) {
      suggestions = true;
      ui.replies = nudged;
      emit({ type: "suggestions", replies: nudged });
    }
  }
  if (!reply.trim() && !shownUi) {
    // never end a turn in silence
    // A cut-off answer says so (a photo turn writing a whole recipe is the usual one); only a model that really said nothing gets the generic line.
    const photo = attachments.length > 0 || (Array.isArray(lastContent) && lastContent.some((p) => p.type === "image_url"));
    console.warn(`Chat turn ended with no text and nothing shown${lastCut ? ` (cut off: ${lastCut})` : ""}: sending the fallback line`);
    reply = lastCut ? cutOffLine(lastCut, { photo }) : "Sorry, I didn't manage to answer that. Could you try again?";
    emit({ type: "text", delta: reply });
    add({ role: "assistant", content: reply });
  }
  emit({ type: "done", suggestions });
  // This turn's new model messages (assistant tool calls, tool results, the final answer), the panel extras on the last
  // assistant one, ready to be stored for an editor.
  const produced = [...turn];
  const lastAssistant = produced.findLastIndex((m) => m.role === "assistant");
  const target = produced[lastAssistant];
  if (target?.role === "assistant" && Object.keys(ui).length) produced[lastAssistant] = { ...target, ui };
  return { reply, suggestions, produced, shown: shownFor(ui) };
}

/** What the panel showed besides the text, for the trace: card slugs, chip labels, the question, the button. */
export function shownFor(ui: MessageUi): Record<string, unknown> | undefined {
  const shown: Record<string, unknown> = {};
  if (ui.cards?.length) shown.cards = ui.cards.map((c) => c.slug);
  if (ui.replies?.length) shown.replies = ui.replies.map((r) => (typeof r === "string" ? r : r.label));
  if (ui.question) shown.question = { text: ui.question.question, options: ui.question.options };
  if (ui.review) shown.review = ui.review.drafts.map((d) => d.slug);
  if (ui.optional) shown.optional = ui.optional.items.map((i) => i.item);
  if (ui.photo_groups) shown.photo_groups = ui.photo_groups.groups.map((g) => g.photos);
  if (ui.nav) shown.navigation = ui.nav.label;
  return Object.keys(shown).length ? shown : undefined;
}
