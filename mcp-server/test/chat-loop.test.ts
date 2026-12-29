// The agent loop's guards: no repeated text within a turn, thinking never shown, a turn never ends in silence, provider errors made friendly.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { checkEvent } from "./chat-event-check.ts";

Object.assign(process.env, { GITHUB_TOKEN: "gh-test", MCP_AUTH_TOKEN: "secret", PUBLIC_SITE_URL: "https://site.test/favourite-recipes", SUPABASE_URL: "https://sb.test", SUPABASE_ANON_KEY: "anon-test", SUPABASE_SERVICE_ROLE_KEY: "service-test", EDITORS: "owner@example.com", OPENROUTER_CHAT_PUBLIC_KEY: "or-public-test", CHAT_PUBLIC_MODEL: "test/model", CHAT_PUBLIC_HOURLY_LIMIT: "1000", CHAT_PUBLIC_DAILY_LIMIT: "1000", CHAT_PUBLIC_TOTAL_HOURLY_LIMIT: "100000" });
const { createFakeGitHub, createFakeSupabase } = await import("../scripts/fakes.ts");
const github = createFakeGitHub({ clean: true });
let scripted: any;
let requests: any;
let failWith: any;
let rejectForced = false; // the provider refuses a forced tool_choice
const sse = (events: any) => new Response(new ReadableStream({ start(c) { const enc = new TextEncoder(); for (const e of events) c.enqueue(enc.encode(`data: ${e === "[DONE]" ? e : JSON.stringify(e)}\n\n`)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });
const modelTurn = ({ text = "", chunks, reasoning, calls = [], finish, usage }: any) => {
  const chunk = (delta: any, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
  const ev: any[] = [];
  if (reasoning) ev.push(chunk({ role: "assistant", content: "", reasoning }), chunk({ reasoning_content: reasoning }));
  for (const c of chunks || [text]) ev.push(chunk({ content: c }));
  calls.forEach((c: any, index: any) => ev.push(chunk({ tool_calls: [{ index, id: `c${index}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } }] })));
  if (finish !== false) ev.push(chunk({}, finish || (calls.length ? "tool_calls" : "stop"))); // finish: false = the stream just stops (a timeout)
  if (usage) ev.push({ choices: [], usage });
  if (finish !== false) ev.push("[DONE]");
  return sse(ev);
};
const realFetch = globalThis.fetch;
let supabase: any, chat: any;
before(async () => {
  globalThis.fetch = async (url: any, init: any) => {
    const s = String(url);
    if (s.startsWith("https://api.github.com/")) return github.fetch(s, init);
    if (s === "https://openrouter.ai/api/v1/chat/completions") {
      requests.push(JSON.parse(init.body));
      if (rejectForced && typeof requests.at(-1).tool_choice === "object") return new Response('{"error":{"message":"tool_choice is not supported with thinking mode"}}', { status: 400 });
      if (failWith) return new Response(failWith.body, { status: failWith.status });
      const next = scripted.shift() || {};
      if (next.hang) {
        // a model call that never finishes (a slow thinking model): it only ends when its signal aborts, as a real fetch body does
        return new Response(new ReadableStream({ start(c) {
          c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: next.hang }, finish_reason: null }] })}\n\n`));
          init.signal?.addEventListener("abort", () => c.error(init.signal.reason));
        } }), { headers: { "content-type": "text/event-stream" } });
      }
      return modelTurn(next);
    }
    if (s.startsWith("https://sb.test/")) return supabase.fetch(s, init);
    return realFetch(url, init);
  };
  chat = await import("../api/chat.ts");
});
beforeEach(() => {
  supabase = createFakeSupabase({ url: "https://sb.test", anonKey: "anon-test", serviceKey: "service-test" });
  requests = [];
  failWith = null;
  rejectForced = false;
});
let n = 0;
async function turn(turns: any, content = "hi") {
  scripted = turns;
  const res = await chat.POST(new Request("https://mcp.test/chat", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${++n % 250}` }, body: JSON.stringify({ messages: [{ role: "user", content }] }) }));
  const out: any[] = [];
  for (const block of (await res.text()).split("\n\n").filter(Boolean)) out.push(checkEvent({ name: block.match(/^event: (.*)$/m)[1], data: JSON.parse(block.match(/^data: (.*)$/m)[1]) }));
  return out;
}
const textOf = (evs: any) => evs.filter((e: any) => e.name === "text").map((e: any) => e.data.delta).join("");
const REPLIES = { name: "suggest_replies", arguments: { replies: ["Quick ones", "Light ones"] } };

test("text plus UI-only tool calls ends the turn: the model isn't called again", async () => {
  const evs = await turn([{ text: "Here you go.", calls: [REPLIES] }, { text: "Here you go. (said again)" }]);
  assert.equal(requests.length, 1);
  assert.equal(textOf(evs), "Here you go.");
  assert.ok(evs.some((e) => e.name === "suggestions"));
  assert.equal(evs.at(-1).name, "done");
});

test("text plus a data tool: the follow-up is told what was already said, and a repeat of it is swallowed", async () => {
  const said = "Hello there, I'm the cooking helper and I will look through the book for you now.";
  const evs = await turn([
    { text: said, calls: [{ name: "search_recipes", arguments: { text: "soup" } }] },
    { text: `${said} Found three soups.`, calls: [{ name: "search_recipes", arguments: { text: "stew" } }] },
    { text: "Three soups and a stew are in the book.", calls: [REPLIES] },
  ], "soup or stew?");
  const text = textOf(evs);
  assert.equal(text.split("cooking helper").length, 2, `the greeting appears once: ${JSON.stringify(text)}`);
  assert.match(text, /Three soups and a stew are in the book\./);
  const lastTool = requests[1].messages.at(-1);
  assert.equal(lastTool.role, "tool");
  assert.match(lastTool.content, /you already told the user: "Hello there/);
  assert.match(lastTool.content, /don't repeat it/);
});

test("a greeting restated in every round is shown once", async () => {
  const greet = "Hi! Happy to help with dinner ideas.";
  const evs = await turn([
    { text: greet, calls: [{ name: "search_recipes", arguments: { text: "a" } }] },
    { text: greet, calls: [{ name: "search_recipes", arguments: { text: "b" } }] },
    { text: greet, calls: [{ name: "search_recipes", arguments: { text: "c" } }] },
    { text: "Here are some ideas.", calls: [REPLIES] },
  ]);
  const text = textOf(evs);
  assert.equal(text.split("Happy to help").length, 2);
  assert.match(text, /Here are some ideas/);
});

test("short, different follow-ups still stream; reasoning fields and <think> spans are never shown", async () => {
  const evs = await turn([
    { reasoning: "(no emoji though, just hello!)", chunks: ["<thi", "nk>secret plan", " here</think>Look", "ing now."], calls: [{ name: "search_recipes", arguments: { text: "x" } }] },
    { text: "Done.", calls: [REPLIES] },
  ]);
  assert.equal(textOf(evs), "Looking now.\n\nDone.");
  assert.ok(!JSON.stringify(evs).includes("secret plan") && !JSON.stringify(evs).includes("no emoji"));
});

test("a turn with no text and nothing shown ends with a short message, never silence", async () => {
  const evs = await turn([{}]);
  assert.match(textOf(evs), /didn't manage to answer/);
  assert.equal(evs.at(-1).name, "done");
  // UI alone is an answer
  const cards = await turn([{ calls: [{ name: "show_recipes", arguments: { slugs: ["nope"] } }] }, {}]);
  assert.ok(cards.some((e) => e.name === "text"), "nothing shown (unknown slug) still gets the line");
});

test("a cut-off answer says so and is logged: the token cap and a stream that just stops", async () => {
  const warn = console.warn;
  const logged: any[] = [];
  console.warn = (...a) => logged.push(a.join(" "));
  try {
    const capped = await turn([{ finish: "length", usage: { prompt_tokens: 9000, completion_tokens: 4000, completion_tokens_details: { reasoning_tokens: 3100 } } }]);
    assert.match(textOf(capped), /stopped before it finished: it ran out of room/);
    assert.doesNotMatch(textOf(capped), /didn't manage to answer/);
    assert.equal(capped.at(-1).name, "done");
    assert.ok(logged.some((l) => /round 1 was cut off .*finish length, cut off \(length\).*4000 out \(3100 reasoning\) of max/.test(l)), logged.join("\n"));

    logged.length = 0;
    const dropped = await turn([{ finish: false }]);
    assert.match(textOf(dropped), /connection to it ended early/);
    assert.ok(logged.some((l) => /finish none, cut off \(dropped\).*tokens unknown/.test(l)), logged.join("\n"));

    // an empty answer that ended normally keeps the generic line, and is logged too
    logged.length = 0;
    assert.match(textOf(await turn([{}])), /didn't manage to answer/);
    assert.ok(logged.some((l) => /round 1 came back empty .*finish stop/.test(l)), logged.join("\n"));
  } finally {
    console.warn = warn;
  }
});

test("the cut-off line suggests a tighter crop when a photo was attached", async () => {
  const { cutOffLine } = await import("../lib/chat.ts");
  assert.match(cutOffLine("dropped", { photo: true }), /tighter crop/);
  assert.doesNotMatch(cutOffLine("length"), /crop/);
});

test("provider errors: out of credit, a text-only model asked to read a photo, anything else", async () => {
  const { friendlyOpenRouterError } = await import("../lib/chat.ts");
  assert.equal(friendlyOpenRouterError(400, '{"error":{"message":"No endpoints found that support image input"}}').message, "This chat model can't read photos — paste the recipe text or a link instead.");
  assert.equal(friendlyOpenRouterError(404, "model does not support image_url content").kind, "no-vision");
  assert.equal(friendlyOpenRouterError(402, "Insufficient credits").kind, "out-of-credit");
  assert.equal(friendlyOpenRouterError(500, "boom").kind, "upstream");
  failWith = { status: 400, body: '{"error":{"message":"Model does not support image input (multimodal)"}}' };
  const err = console.error;
  const logged: any[] = [];
  console.error = (...a) => logged.push(a.join(" "));
  try {
    const evs = await turn([]);
    assert.equal(evs.filter((e) => e.name === "error").length, 1);
    assert.match(evs.find((e) => e.name === "error").data.message, /can't read photos/);
    assert.ok(logged.some((l) => /OpenRouter answered 400 \(model test\/model\)/.test(l) && /multimodal/.test(l)), "the provider's error is logged");
  } finally {
    console.error = err;
  }
});

test("a stream always ends with content or an error event, never empty", async () => {
  // the provider connection fails before anything is sent
  failWith = { status: 500, body: "" };
  const err = console.error;
  console.error = () => {};
  try {
    const evs = await turn([]);
    assert.ok(evs.some((e) => e.name === "error"));
  } finally {
    console.error = err;
  }
});

test("status lines say what is happening: the recipe being read, being added, the list updated", async () => {
  const { statusFor } = await import("../lib/chat.ts");
  const titles = new Map<any, any>([["avocado-toast", "Avocado Toast"]]);
  assert.equal(statusFor("get_recipe", { args: { slug: "avocado-toast" }, titles }), "Reading Avocado Toast…");
  assert.equal(statusFor("get_recipe", { raw: '{"slug": "avocado-toast"', titles }), "Reading Avocado Toast…", "from half-streamed arguments");
  assert.equal(statusFor("stage_create_recipe", { raw: '{"title": "Lemon Garlic Pasta", "course": ["Din' }), "Adding Lemon Garlic Pasta to the tray…");
  assert.equal(statusFor("stage_create_recipe", { raw: '{"cou' }), "Adding the recipe to the tray…");
  assert.equal(statusFor("stage_shopping_list_edits", { raw: '{"edits":[{"round_up":"lime"}' }), "Updating the shopping list…");
  assert.equal(statusFor("no_such_tool"), "Working on it…");
  const slug = "avocado-toast";
  const evs = await turn([{ text: "", calls: [{ name: "get_recipe", arguments: { slug } }] }, { text: "Done.", calls: [REPLIES] }]);
  assert.ok(evs.some((e) => e.name === "status" && /^Reading /.test(e.data.text)));
});

test("an answer without chips gets ONE cheap follow-up that offers only suggest_replies; if that fails, safe chips from the page; errors cost nothing extra", async () => {
  let evs = await turn([{ text: "Chicken is great here." }, { calls: [{ name: "suggest_replies", arguments: { replies: ["Under 20 minutes", "Without thighs"] } }] }]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].tools.map((t: any) => t.function.name), ["suggest_replies"]);
  assert.deepEqual(requests[1].tool_choice, { type: "function", function: { name: "suggest_replies" } });
  assert.equal(requests[1].max_tokens, 200);
  assert.deepEqual(evs.find((e) => e.name === "suggestions").data.replies, ["Under 20 minutes", "Without thighs"]);
  assert.equal(evs.at(-1).data.suggestions, true);
  assert.equal(textOf(evs), "Chicken is great here.", "the nudge adds no text");
  // the nudge fails (the model gives nothing usable): safe defaults, no second try
  requests.length = 0;
  evs = await turn([{ text: "Hello." }, {}, {}]);
  assert.equal(requests.length, 3, "two nudge attempts, no more");
  assert.ok(evs.find((e) => e.name === "suggestions").data.replies.length >= 2);
  // a model that already gave chips isn't nudged
  requests.length = 0;
  await turn([{ text: "Hi.", calls: [REPLIES] }]);
  assert.equal(requests.length, 1);
  // an error doesn't trigger another billable call
  requests.length = 0;
  failWith = { status: 500, body: "" };
  const err = console.error;
  console.error = () => {};
  try {
    await turn([]);
  } finally {
    console.error = err;
  }
  assert.equal(requests.length, 1);
});

test("a turn over its time budget stops between model calls with a clear line", async () => {
  const { config } = await import("../lib/config.ts");
  const saved = config.chatTurnBudgetMs;
  config.chatTurnBudgetMs = -1;
  const warn = console.warn;
  console.warn = () => {};
  try {
    const evs = await turn([{ calls: [{ name: "search_recipes", arguments: { text: "x" } }] }, { text: "never" }]);
    assert.match(textOf(evs), /taking longer than expected, so I've stopped/);
    assert.equal(requests.length, 1, "no further model calls");
    assert.equal(evs.at(-1).name, "done");
  } finally {
    config.chatTurnBudgetMs = saved;
    console.warn = warn;
  }
});

test("a model call still running at the turn's deadline is cut short: the turn ends with the clear line instead of being killed mid-stream", async () => {
  const { config } = await import("../lib/config.ts");
  const saved = config.chatTurnDeadlineMs;
  config.chatTurnDeadlineMs = 150;
  const warn = console.warn;
  console.warn = () => {};
  try {
    const evs = await turn([{ calls: [{ name: "search_recipes", arguments: { text: "x" } }] }, { hang: "Building the list for you now, one moment please. " }]);
    assert.match(textOf(evs), /Building the list for you now/, "what it had already said stays");
    assert.match(textOf(evs), /taking longer than expected, so I've stopped/);
    assert.equal(requests.length, 2, "no chips nudge after the deadline");
    assert.equal(evs.at(-1).name, "done");
    assert.ok(!evs.some((e) => e.name === "error"));
  } finally {
    config.chatTurnDeadlineMs = saved;
    console.warn = warn;
  }
});

test("the chips nudge retries once WITHOUT a forced tool_choice when the provider refuses it, and logs why when it gets nothing", async () => {
  rejectForced = true;
  const err = console.error;
  const warn = console.warn;
  const logged: any[] = [];
  console.error = (...a) => logged.push(a.join(" "));
  console.warn = (...a) => logged.push(a.join(" "));
  try {
    let evs = await turn([{ text: "Sure." }, { calls: [{ name: "suggest_replies", arguments: { replies: ["Another one", "Something lighter"] } }] }]);
    assert.equal(requests.length, 3, "answer, the refused forced nudge, the unforced nudge");
    assert.equal(requests[2].tool_choice, "auto");
    assert.deepEqual(requests[2].tools.map((t: any) => t.function.name), ["suggest_replies"]);
    assert.match(requests[2].messages.at(-1).content, /Call suggest_replies now with 2-4 short follow-ups to your last answer/);
    assert.deepEqual(evs.find((e) => e.name === "suggestions").data.replies, ["Another one", "Something lighter"]);
    assert.ok(logged.some((l) => /OpenRouter answered 400/.test(l) && /thinking mode/.test(l)), "the provider's reason is logged");
    // nothing usable twice: logged with what came back, then chips tied to the turn
    logged.length = 0;
    requests.length = 0;
    rejectForced = false;
    evs = await turn([{ calls: [{ name: "show_recipes", arguments: { slugs: ["avocado-toast"] } }], text: "Try this." }, { text: "no tool here" }, { text: "still no tool" }]);
    const chips = evs.find((e) => e.name === "suggestions")?.data.replies;
    assert.ok(logged.some((l) => /Chips nudge 2 .* gave no usable chips/.test(l) && /still no tool/.test(l)));
    assert.equal(chips?.length, 3);
    assert.equal(chips[0].label, "Open the first one");
    assert.match(chips[0].url, /recipes\/.+\.html$/);
    assert.deepEqual(chips.slice(1), ["Under 20 minutes", "Something lighter"]);
  } finally {
    console.error = err;
    console.warn = warn;
  }
});

// --- a tool call written as text --------------------------------------------------------------------------------------------------

const DSML = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="stage_update_recipe">\n<｜DSML｜ parameter name="slug" string="true">x</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';

test("the tool-text filter drops a call written as text in any style, split anywhere, and leaves ordinary text alone", async () => {
  const { createToolTextFilter } = await import("../lib/chat.ts");
  const run = (text: string, size: number) => {
    const f = createToolTextFilter();
    let out = "";
    for (let i = 0; i < text.length; i += size) out += f.push(text.slice(i, i + size));
    return { out: out + f.flush(), dropped: f.dropped() };
  };
  for (const size of [1, 3, 7, 1000]) {
    for (const call of [DSML, '<tool_call>{"name":"x"}</tool_call>', "<|tool_calls_begin|>x", "<function_calls>x", "<function=x>y"]) {
      assert.deepEqual(run(`One moment. ${call}`, size), { out: "One moment. ", dropped: call });
    }
    for (const plain of ["Under 5 < 6 minutes, <b>bold</b>", "ends with <", "I <3 soup <tool", "a < b <func"]) assert.deepEqual(run(plain, size), { out: plain, dropped: "" });
  }
});

test("a tool call written as text is never shown: the call is asked for once more, and the real one runs", async (t) => {
  t.mock.method(console, "warn", () => {});
  const evs = await turn([{ text: DSML }, { calls: [{ name: "search_recipes", arguments: { text: "soup" } }] }, { text: "Three soups.", calls: [REPLIES] }], "soup?");
  assert.equal(textOf(evs), "Three soups.");
  assert.equal(requests.length, 3);
});

test("out of rounds: the last call is told there are no more tools, and a tool call written as text there never reaches the user", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { MAX_TOOL_ROUNDS } = await import("../lib/chat.ts");
  const evs = await turn([...Array.from({ length: MAX_TOOL_ROUNDS }, (_, i) => ({ calls: [{ name: "search_recipes", arguments: { text: `soup ${i}` } }] })), { text: DSML, chunks: DSML.match(/[\s\S]{1,5}/g) }, { calls: [REPLIES] }]);
  assert.doesNotMatch(JSON.stringify(evs), /DSML/);
  assert.match(textOf(evs), /didn't manage to answer/);
  const last = requests[MAX_TOOL_ROUNDS];
  assert.ok(!last.tools);
  assert.match(last.messages.at(-1).content, /no tool can be called any more/);
});
