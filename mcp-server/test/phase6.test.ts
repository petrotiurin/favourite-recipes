// Phase 6 extras: cooking help (scale_recipe), what can I make from what's at home, stocktake by chat, week balance.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { clearCache } from "../lib/cache.ts";
import { checkEvent } from "./chat-event-check.ts";

Object.assign(process.env, {
  GITHUB_TOKEN: "gh-test", MCP_AUTH_TOKEN: "secret", PUBLIC_SITE_URL: "https://site.test/favourite-recipes", SUPABASE_URL: "https://sb.test",
  SUPABASE_ANON_KEY: "anon-test", SUPABASE_SERVICE_ROLE_KEY: "service-test", EDITORS: "owner@example.com", OPENROUTER_CHAT_PUBLIC_KEY: "or-public-test",
  OPENROUTER_CHAT_EDITOR_KEY: "or-editor-test", OPENROUTER_API_KEY: "or-image-test", CHAT_PUBLIC_HOURLY_LIMIT: "100000", CHAT_EDITOR_HOURLY_LIMIT: "100000",
  CHAT_EDITOR_DAILY_LIMIT: "100000", CHAT_PUBLIC_TOTAL_HOURLY_LIMIT: "100000",
});
const { createFakeGitHub, createMockOpenRouter, createFakeSupabase, createFakeImageApi } = await import("../scripts/fakes.ts");
let github: any, openrouter: any, supabase: any, images: any;
const realFetch = globalThis.fetch;
let chat: any, tools: any, background: any, config: any, photos: any;
before(async () => {
  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith("https://api.github.com/")) return github.fetch(s, init);
    if (s === "https://openrouter.ai/api/v1/chat/completions") return openrouter.fetch(s, init);
    if (s === "https://openrouter.ai/api/v1/images") return images.fetch(s, init);
    if (s.startsWith("https://sb.test/")) return supabase.fetch(s, init);
    return realFetch(url, init);
  };
  chat = await import("../api/chat.ts");
  tools = await import("../lib/tools.ts");
  background = await import("../lib/background.ts");
  photos = await import("../lib/tray-photos.ts");
  ({ config } = await import("../lib/config.ts"));
});
const OWNER = "00000000-0000-4000-8000-0000000000e1";
const editor = () => tools.makeCaller({ role: "editor", email: "owner@example.com", userId: OWNER });
beforeEach(() => {
  clearCache();
  github = createFakeGitHub({ clean: true });
  openrouter = createMockOpenRouter({ delayMs: 0 });
  images = createFakeImageApi();
  supabase = createFakeSupabase({ url: "https://sb.test", anonKey: "anon-test", serviceKey: "service-test", users: { "owner-token": { id: OWNER, email: "owner@example.com" } } });
  config.shoppingEditors = ["owner@example.com"];
  config.supabaseServiceKey = "service-test";
  photos.deps.lookup = async () => [{ address: "93.184.216.34" }];
});
let ip = 0;
const post = (body: any, token?: any) => chat.POST(new Request("https://mcp.test/chat", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `203.0.113.${++ip % 250}`, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }));
async function events(res: any) {
  const out = [];
  for (const block of (await res.text()).split("\n\n").filter(Boolean)) out.push(checkEvent({ name: block.match(/^event: (.*)$/m)[1], data: JSON.parse(block.match(/^data: (.*)$/m)[1]) }));
  return out;
}
const textOf = (evs: any) => evs.filter((e: any) => e.name === "text").map((e: any) => e.data.delta).join("");
const slugs = () => [...github.files.keys()].filter((p) => p.startsWith("recipes/")).map((p) => p.slice(8, -3)).sort();

// --- 1. cooking help --------------------------------------------------------------------------------------------------------

test("scale_recipe is a read tool for everyone, scales to N, and refuses to multiply a non-scalable list", async () => {
  const slug = slugs()[0];
  const { data } = await (await import("../lib/recipes.ts")).getRecipe(slug);
  const res = await tools.dispatch("scale_recipe", { slug, servings: 6 }, tools.makeCaller({ role: "public" }));
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, new RegExp(`serves ${data.serves} as written, scaled to 6`));
  assert.ok(res.content[0].text.split("\n").filter((l: any) => l.startsWith("- ")).length > 2);
  assert.equal((await tools.dispatch("scale_recipe", { slug, servings: 0 }, editor())).isError, true);
  assert.equal((await tools.dispatch("scale_recipe", { slug: "nope-nope", servings: 2 }, editor())).isError, true);
});

test("cooking help on a recipe page: swap, scale and 'what's step 2' read the recipe first", async () => {
  const slug = slugs()[0];
  const ask = async (content: any) => {
    openrouter.requests.length = 0;
    const res = await post({ messages: [{ role: "user", content }], page: { page: "recipe", slug, servings: 4 } });
    return { evs: await events(res), calls: openrouter.requests.map((r: any) => r.messages.findLast((m: any) => m.role === "tool")?.content).filter(Boolean) };
  };
  let r = await ask("scale it for 6");
  assert.match(r.calls[0], /scaled to 6/);
  assert.match(textOf(r.evs), /For 6 people/);
  r = await ask("what's step 2");
  assert.match(r.calls[0], /## Instructions/, "get_recipe was read");
  assert.match(textOf(r.evs), /Step 2: /);
  r = await ask("swap the crème fraîche");
  assert.match(r.calls[0], /^---/m);
  assert.match(textOf(r.evs), /swap/);
  assert.match(openrouter.requests[0].messages.at(-1).content, /4 servings selected/);
  assert.match(openrouter.requests[0].messages[0].content, /Cooking help/);
});

// --- 2. what's at home ------------------------------------------------------------------------------------------------------

const putStocktake = async (haveNames: any, extra: any[] = []) => {
  const list = { updated: "2026-11-01", recipes: [], servings: {}, stocktake: "2026-11-02T10:00:00.000Z", sections: [{ name: "Everything", items: [...haveNames.map((name: any) => ({ name, quantity: "1", have: true, recipes: [] })), ...extra] }] };
  github.files.set("shopping-list.json", Buffer.from(JSON.stringify(list)));
  clearCache();
};

test("ingredient matching: same words or whole-word containment, plurals folded, nothing looser", async () => {
  const { sameIngredient } = await import("../lib/at-home.ts");
  assert.ok(sameIngredient("Eggs", "egg"));
  assert.ok(sameIngredient("cherry tomatoes", "Tomatoes"));
  assert.ok(sameIngredient("Basmati rice", "rice"));
  assert.ok(!sameIngredient("rice", "licorice"), "whole words only");
  assert.ok(!sameIngredient("pea", "peanut butter"));
  assert.ok(!sameIngredient("", "rice"));
});

test("recipes_from_home ranks the book by what the stocktake says is at home, and says so when there is no stocktake", async () => {
  github.files.set("shopping-list.json", Buffer.from(JSON.stringify({ updated: "2026-11-01", recipes: [], servings: {}, sections: [{ name: "x", items: [{ name: "Milk", quantity: "1", recipes: [] }] }] })));
  clearCache();
  const none = await tools.dispatch("recipes_from_home", {}, tools.makeCaller({ role: "public" }));
  assert.match(none.content[0].text, /No stocktake is saved/);
  const { recipeIngredients } = await import("../lib/recipes.ts");
  const { STAPLES } = await import("../lib/recipes.ts");
  const book = await recipeIngredients();
  const target = book.find((r: any) => r.ingredients.filter((n: any) => !STAPLES.test(n)).length >= 3)!;
  const names: string[] = [...new Set<string>(target.ingredients.filter((n: any) => !STAPLES.test(n)).map((n: any) => n.toLowerCase()))];
  await putStocktake(names);
  const out = await tools.dispatch("recipes_from_home", { limit: 5 }, tools.makeCaller({ role: "public" }));
  const rows = out.content[0].text.split("\n").filter((l: any) => / \| \d+\/\d+ \| /.test(l));
  assert.ok(rows.length >= 1 && rows.length <= 5);
  assert.match(rows[0], new RegExp(`^${target.slug} \\| .* \\| ${names.length}/${names.length} \\| nothing$`) , "a recipe with everything at home comes first with nothing missing");
  // partly at home counts; an item marked 0 or not at home doesn't
  await putStocktake([names[0]], [{ name: names[1], quantity: "4", have: 0, recipes: [] }]);
  const part = (await tools.dispatch("recipes_from_home", { limit: 12 }, editor())).content[0].text;
  assert.match(part, new RegExp(`At home \\(stocktake .*\\): ${names[0].replace(/[()]/g, ".")}\\.`, "i"));
  // no stocktake at all vs. a stocktake with nothing at home
  github.files.set("shopping-list.json", Buffer.from(JSON.stringify({ updated: "2026-11-01", recipes: [], servings: {}, stocktake: "2026-11-02T10:00:00.000Z", sections: [{ name: "x", items: [{ name: "Milk", quantity: "1", recipes: [] }] }] })));
  clearCache();
  assert.match((await tools.dispatch("recipes_from_home", {}, editor())).content[0].text, /nothing marked as at home/);
});

test("the shopping page's starter and the chat flow: ask what can be made, get cards", async () => {
  const { recipeIngredients, STAPLES } = await import("../lib/recipes.ts");
  const target = (await recipeIngredients()).find((r: any) => r.ingredients.filter((n: any) => !STAPLES.test(n)).length >= 3)!;
  await putStocktake(target.ingredients.filter((n: any) => !STAPLES.test(n)));
  const res = await post({ messages: [{ role: "user", content: "What can I make from what's at home?" }], page: { page: "shopping" } });
  const evs = await events(res);
  assert.ok(evs.some((e) => e.name === "cards" && e.data.cards.some((c: any) => c.slug === target.slug)));
  assert.ok(openrouter.requests[0].tools.some((t: any) => t.function.name === "recipes_from_home"));
});

// --- 3. stocktake by chat -----------------------------------------------------------------------------------------------------

const STOCK_LIST = { updated: "2026-11-01", recipes: [], servings: {}, sections: [{ name: "Pantry", items: [{ name: "Eggs", quantity: "12", recipes: [] }, { name: "Basmati rice", quantity: "500g", recipes: [] }, { name: "Parsley", recipes: [] }] }] };
const putList = (list: any) => { github.files.set("shopping-list.json", Buffer.from(JSON.stringify(list))); clearCache(); };
const say = async (message: any, conversation_id?: any) => {
  const res = await post({ message, conversation_id, page: { page: "shopping" } }, "owner-token");
  assert.equal(res.status, 200);
  const evs = await events(res);
  await background.backgroundIdle();
  return { evs, conversation_id: evs.find((e) => e.name === "meta")?.data.conversation_id };
};
const planGet = async () => (await (await chat.GET(new Request("https://mcp.test/api/chat?route=plan", { headers: { authorization: "Bearer owner-token", "x-forwarded-for": "198.51.100.77" } }))).json()).tray;
const apply = (body: any) => chat.POST(new Request("https://mcp.test/api/chat?route=plan/apply", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer owner-token", "x-forwarded-for": "198.51.100.78" }, body: JSON.stringify(body) }));

test("stocktake by chat: 'we've got 6 eggs and plenty of rice' becomes one At home card that Save now commits with the page's validation", async () => {
  putList(STOCK_LIST);
  await say("we've got 6 eggs and plenty of rice");
  let t = await planGet();
  assert.equal(t.count, 1);
  const card = t.items[0];
  assert.equal(card.kind, "stocktake");
  assert.equal(card.title, "At home: 2 items");
  assert.deepEqual(card.preview[0].items, ["Eggs: 6", "Basmati rice: enough"]);
  assert.equal(card.error, null);
  assert.equal(t.needs_list, false, "it doesn't change next week");
  assert.equal(t.can_save, true);
  assert.equal(card.save_now, true);
  assert.equal(github.commitLog.length, 0, "staging commits nothing");
  const res = await apply({ item_id: card.id });
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  assert.equal(github.commitLog.length, 1);
  assert.deepEqual(github.commitLog[0].paths.sort(), ["data/at-home.json", "shopping-list.json"]);
  const saved = JSON.parse(github.files.get("shopping-list.json").toString());
  assert.equal(saved.stocktake, undefined, "a few items mentioned in the chat are not a kitchen check");
  const by = Object.fromEntries(saved.sections[0].items.map((i: any) => [i.name, i.have]));
  assert.deepEqual(by, { Eggs: 6, "Basmati rice": true, Parsley: undefined });
  assert.equal((await planGet())?.count ?? 0, 0, "the card is gone after Save");
});

test("a second 'we've got' merges into the same card; items not on the list are said so and nothing is staged for them", async () => {
  putList(STOCK_LIST);
  const { conversation_id } = await say("we've got 6 eggs");
  await say("we have plenty of parsley", conversation_id);
  const t = await planGet();
  assert.equal(t.count, 1);
  assert.equal(t.items[0].preview[0].items.length, 2);
  const none = await say("we've got caviar", conversation_id);
  assert.match(textOf(none.evs), /None of that is on the shopping list/);
  assert.equal((await planGet()).count, 1);
});

test("the stocktake rules of the shopping page apply: an amount on an item with no amount, or a list that changed since, is refused", async () => {
  putList(STOCK_LIST);
  const r = await tools.dispatch("stage_stocktake", { items: [{ name: "Parsley", have: 3 }] }, editor(), { chat: { emit() {} } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /can only be marked as at home/);
  assert.equal(await planGet(), null, "nothing was staged");
  // unknown names are refused with the list's names for the model
  const bad = await tools.dispatch("stage_stocktake", { items: [{ name: "Caviar", have: true }] }, editor(), { chat: { emit() {} } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /Not on the shopping list: "Caviar"\. The list's items are: Eggs, Basmati rice, Parsley/);
  // the list changes on the site after staging: Save refuses (nothing committed) and the card says why
  const ok1 = await tools.dispatch("stage_stocktake", { items: [{ name: "Eggs", have: 6 }, { name: "Parsley", have: true }] }, editor(), { chat: { emit() {} } });
  assert.doesNotMatch(ok1.content[0].text, /PROBLEM/);
  putList({ ...STOCK_LIST, sections: [{ name: "Pantry", items: [{ name: "Eggs", quantity: "6", recipes: [] }] }] });
  const saved = await apply({});
  assert.equal(saved.status, 409);
  assert.match((await saved.json()).error, /shopping list changed/);
  assert.equal(github.commitLog.length, 0);
});

test("stage_stocktake is a stage tool: refused for the public and for the agent role's /mcp surface", async () => {
  const warn = console.warn; console.warn = () => {};
  try {
    const res = await tools.dispatch("stage_stocktake", { items: [{ name: "Eggs", have: true }] }, tools.makeCaller({ role: "public" }), { chat: { emit() {} } });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Not allowed/);
  } finally { console.warn = warn; }
  assert.equal(tools.accessOf(tools.TOOLS.find((t: any) => t.name === "stage_stocktake")), "stage");
});

// --- 4. week balance ------------------------------------------------------------------------------------------------------------

test("weekBalance: recipes, dinners, average kcal and total time, from recipe data", async () => {
  const { weekBalance } = await import("../lib/tray.ts");
  assert.equal(weekBalance([]), null);
  assert.deepEqual(weekBalance([{ course: ["Dinner"], calories: 500, total_mins: 30 }, { course: ["Lunch", "Dinner"], calories: 301, total_mins: 45 }, { course: ["Snack"], calories: 100, total_mins: 5 }]), { recipes: 3, dinners: 2, avg_kcal: 300, total_mins: 80 });
  assert.deepEqual(weekBalance([{ course: [], total_mins: 10 }] as any), { recipes: 1, dinners: 0, avg_kcal: null, total_mins: 10 });
});

test("the tray reports next week as it will be after Save (staged recipes included), computed on the server", async () => {
  const slug = slugs().find((s) => s);
  await tools.dispatch("stage_set_week_recipes", { slugs: [slug], add: true }, editor(), { chat: { emit() {} } });
  await say("add a new recipe: balance pasta");
  const t = await planGet();
  assert.equal(t.balance.recipes, 2);
  assert.ok(t.balance.avg_kcal > 0 && t.balance.total_mins >= 20);
  assert.ok(t.balance.dinners >= 1, "the staged pasta is a dinner");
  // the panel's line from these numbers is tested with the panel (src/lib/chat/clean.test.ts, "the week balance line")
});

// --- chat result sizes -----------------------------------------------------------------------------------------------------------

test("get_shopping_list in chat is a compact table at the planned servings that fits the result cap for the real list; the stored file is never returned", async () => {
  const { readFileSync } = await import("node:fs");
  const real = JSON.parse(readFileSync(new URL("../../shopping-list.json", import.meta.url), "utf8"));
  const names = real.sections.flatMap((s: any) => s.items.map((i: any) => i.name));
  assert.ok(names.length > 0, "the repo's list has items"); // how many changes every week
  putList(real);
  const inChat = (await tools.dispatch("get_shopping_list", {}, editor(), { chat: { emit() {} } })).content[0].text;
  const viaMcp = (await tools.dispatch("get_shopping_list", {}, tools.makeCaller({ role: "agent" }))).content[0].text;
  assert.ok(!viaMcp.includes("```json") && !inChat.includes("```json"), "the stored file is never returned");
  assert.ok(!inChat.includes("```json"));
  assert.ok(inChat.length < 24000, `chat result is ${inChat.length} characters`);
  const at100 = Math.round((inChat.length / names.length) * 100); // this week's list may be short: a 100-item one has to fit too
  assert.ok(at100 < 24000, `a 100-item list would be about ${at100} characters`);
  for (const name of names) assert.ok(inChat.includes(` | ${name} | `), `${name} is in the compact list`);
  assert.match(inChat, /Recipes: R1=/);
  assert.match(inChat, /needed at the servings above/);
  // the table's amounts are at the site's plan, not the stored 2-serving base
  const one = real.sections.flatMap((s: any) => s.items).find((i: any) => /^\d+(\.\d+)?$/.test(i.quantity || "") && (i.recipes || []).length === 1);
  const n = real.servings?.[one.recipes[0]] ?? 4;
  assert.ok(inChat.includes(` | ${one.name} | ${Math.round(((Number(one.quantity) * n) / 2) * 100) / 100} | `), `${one.name} is at ${n} servings in the table`);
  // whatever the cap cuts must not be the list: the cap for this tool holds all of it
  const { readFileSync: _r } = await import("node:fs");
  void _r;
  const chatSrc = readFileSync(new URL("../lib/chat.ts", import.meta.url), "utf8");
  assert.match(chatSrc, /get_shopping_list: 24000/);
});

test("stocktake by chat finds Pantry items on the real list", async () => {
  const { readFileSync } = await import("node:fs");
  const real = JSON.parse(readFileSync(new URL("../../shopping-list.json", import.meta.url), "utf8"));
  putList(real);
  const pantry = real.sections.find((s: any) => /pantry/i.test(s.name))?.items.find((i: any) => !i.quantity || true);
  assert.ok(pantry, "the real list has a Pantry section");
  const r = await tools.dispatch("stage_stocktake", { items: [{ name: pantry.name, have: true }] }, editor(), { chat: { emit() {} } });
  assert.equal(r.isError, undefined, r.content[0].text);
});

test("history replay keeps ask_user calls, their results and the tapped answers; a cap never starts inside a tool exchange", async () => {
  const store = await import("../lib/chat-store.ts");
  const row = (role: any, content: any) => ({ role, content });
  const ask = { role: "assistant", content: "", tool_calls: [{ id: "q1", type: "function", function: { name: "ask_user", arguments: '{"question":"Did you like Soup?","options":["Liked","Not for us"]}' } }], ui: { question: { question: "Did you like Soup?" } } };
  const rows = [
    row("user", { role: "user", content: "Finalise list" }),
    row("assistant", ask),
    row("tool", { role: "tool", tool_call_id: "q1", content: '{"shown":true}' }),
    row("user", { role: "user", content: "Liked" }),
    row("assistant", { role: "assistant", content: "", tool_calls: [{ id: "p1", type: "function", function: { name: "stage_promote_recipe", arguments: '{"slug":"soup"}' } }] }),
    row("tool", { role: "tool", tool_call_id: "p1", content: "Staged." }),
    row("assistant", { role: "assistant", content: "Done." }),
  ];
  const h: any[] = store.historyForModel(rows);
  assert.deepEqual(h.map((m) => m.role), ["user", "assistant", "tool", "user", "assistant", "tool", "assistant"]);
  assert.equal(h[1].tool_calls[0].function.name, "ask_user");
  assert.equal(h[3].content, "Liked");
  assert.ok(!("ui" in h[1]), "panel extras don't go to the model");
  // a cap that would cut between the question and its result starts at the next user message instead
  const capped: any[] = store.historyForModel(rows, 5);
  assert.equal(capped[0].role, "user");
  assert.equal(capped[0].content, "Liked");
  assert.ok(capped.every((m, i) => m.role !== "tool" || capped[i - 1]?.tool_calls || capped[i - 1]?.role === "tool"));
});

test("the site build (astro build) can write to another folder (BUILD_OUT_DIR), leaving ../dist alone", async () => {
  const { mkdtempSync, existsSync, statSync, rmSync, readdirSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const root = new URL("../../", import.meta.url).pathname;
  const out = mkdtempSync(`${tmpdir()}/recipes-dist-`);
  const before = existsSync(`${root}dist`) ? statSync(`${root}dist`).mtimeMs : null;
  try {
    const r = spawnSync("node", ["node_modules/astro/bin/astro.mjs", "build"], { cwd: root, env: { ...process.env, BUILD_OUT_DIR: out, ASTRO_CACHE_DIR: `${out}-cache`, CHAT_API_URL: "http://localhost:8788/chat" }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(`${out}/index.html`));
    assert.ok(readdirSync(`${out}/_astro`).some((f) => /^Chat\.[\w-]+\.js$/.test(f)), "the chat island's script is there");
    assert.equal(existsSync(`${root}dist`) ? statSync(`${root}dist`).mtimeMs : null, before, "../dist wasn't touched");
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(`${out}-cache`, { recursive: true, force: true });
  }
});

// --- chat summary wording, chips -----------------------------------------------------------------------------------------------

test("the Save summary speaks in titles and plain words, not slugs and tool jargon", async () => {
  const { chatLine } = await import("../lib/plan-apply.ts");
  const title = (s: any) => (({ "almond-croissant-oats": "Almond Croissant Oats", soup: "Soup", "avocado-toast": "Avocado Toast" }) as Record<string, string>)[s] || s;
  assert.equal(chatLine({ kind: "switch", op: { carry_over: ["soup"] } }, { started: ["a", "b", "c"] }, title), "Started the new week with 3 recipes");
  assert.equal(chatLine({ kind: "promote", op: { slug: "almond-croissant-oats" } }, {}, title), "Almond Croissant Oats is now a regular recipe");
  assert.equal(chatLine({ kind: "new", op: { title: "Lemon Garlic Pasta", week: "next" } }, {}, title), "New: Lemon Garlic Pasta (draft), planned for next week");
  assert.equal(chatLine({ kind: "next", op: { slugs: ["soup"], add: true } }, {}, title), "Soup added to next week");
  assert.equal(chatLine({ kind: "list" }, { list: { sections: [{ items: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({ name: `x${n}` })) }] }, next: [1, 2] }, title), "Shopping list: 9 items for 2 recipes");
  assert.equal(chatLine({ kind: "edit", op: { slug: "avocado-toast", total_mins: 35 } }, {}, title), "Updated Avocado Toast (time)");
  for (const line of [chatLine({ kind: "promote", op: { slug: "soup" } }, {}, title), chatLine({ kind: "list" }, { list: { sections: [] }, next: [] }, title)]) assert.doesNotMatch(String(line), /draft ->|weeks unchanged|covering| x\d/);
});

test("chips: a plain 'Save to site' becomes the real button when the tray allows it and is dropped otherwise; an earlier question's answers aren't suggestions", async () => {
  const slug = slugs()[0];
  await tools.dispatch("stage_update_recipe", { slug, total_mins: 41 }, editor(), { chat: { emit() {} } });
  const ask = async (replies: any, history: any[] = []) => {
    // a scripted editor turn: the mock model isn't used, so run the loop through a tiny fake
    const { runChat } = await import("../lib/chat.ts");
    const emitted: any = [];
    let round = 0;
    const saved = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("/chat/completions")) {
        const events = round++ === 0
          ? [{ choices: [{ delta: { content: "Done." } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "suggest_replies", arguments: JSON.stringify({ replies }) } }] } }] }, { choices: [{ delta: {}, finish_reason: "tool_calls" }] }]
          : [{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }];
        return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      }
      return saved(url, init);
    };
    try {
      await runChat({ caller: editor(), messages: [...history, { role: "user", content: "ok" }], page: {}, emit: (e: any) => emitted.push(e), trace: { enabled: false, traceId: undefined, link: {}, generation: () => ({ end() {} }), span: () => ({ end() {} }), event() {}, finish() {} }, apiKey: "k", model: "m" });
    } finally {
      globalThis.fetch = saved;
    }
    return emitted.find((e: any) => e.type === "suggestions")?.replies || [];
  };
  // a quick fix is ready to save at once
  assert.deepEqual(await ask(["Save to site", "Under 20 minutes"]), [{ label: "Save to site", action: "apply_plan" }, "Under 20 minutes"]);
  // a tray that needs its list built offers Finalise instead
  await tools.dispatch("stage_set_week_recipes", { slugs: [slugs()[1]], add: true }, editor(), { chat: { emit() {} } });
  assert.deepEqual(await ask(["Save to site", "Finalise list"]), [{ label: "Finalise list", action: "finalise_plan" }]);
  // made as a link to a page, it still becomes the button (it used to only open the shopping page)
  assert.deepEqual(await ask([{ label: "Finalise list", action: { navigate: "shopping" } }, "Not yet"]), [{ label: "Finalise list", action: "finalise_plan" }, "Not yet"]);
  // an empty tray: the chips go
  supabase.tables.trays.length = 0;
  assert.deepEqual(await ask(["Save to site", "Finalise list", "Something else"]), ["Something else"]);
  // answers of an earlier ask_user are not suggestions
  const history = [{ role: "user", content: "finalise" }, { role: "assistant", content: "", tool_calls: [{ id: "q", type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: "Liked?", options: ["Liked", "Not for us", "Not tried yet"] }) } }] }, { role: "tool", tool_call_id: "q", content: "{}" }, { role: "user", content: "Liked" }];
  assert.deepEqual(await ask(["Liked", "Not for us", "Show me soups"], history), ["Show me soups"]);
});

test("model calls: the editor's provider routing (CHAT_EDITOR_PROVIDER) is sent; a call with no first token in time is sent once more", async () => {
  const { runChat } = await import("../lib/chat.ts");
  const { config } = await import("../lib/config.ts");
  const saved = { fetch: globalThis.fetch, provider: config.chatEditorProvider, timeout: config.chatFirstTokenTimeoutMs };
  const bodies: any[] = [];
  const gens: any[] = [];
  const sseOf = (events: any[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  globalThis.fetch = async (url: any, init: any) => {
    if (!String(url).includes("/chat/completions")) return saved.fetch(url, init);
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (bodies.length === 1) {
      // a stalled provider: says who it is, then nothing until the call is cancelled
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(sseOf([{ provider: "Slowpoke", choices: [{ delta: { role: "assistant", content: "" } }] }]).replace("data: [DONE]\n\n", "")));
          init.signal.addEventListener("abort", () => c.error(init.signal.reason));
        },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(sseOf([{ provider: "Quick", choices: [{ delta: { content: "Here you go." } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]), { headers: { "content-type": "text/event-stream" } });
  };
  config.chatEditorProvider = { preferred_max_latency: { p90: 2 }, ignore: ["river"] };
  config.chatFirstTokenTimeoutMs = 50;
  const emitted: any[] = [];
  const trace = { enabled: false, traceId: undefined, link: {}, generation: () => ({ end(x: any) { gens.push(x); } }), span: () => ({ end() {} }), event() {}, finish() {} };
  try {
    await runChat({ caller: editor(), messages: [{ role: "user", content: "hi" }], page: {}, emit: (e: any) => emitted.push(e), trace, apiKey: "k", model: "m" });
    assert.deepEqual(bodies[0].provider, { preferred_max_latency: { p90: 2 }, ignore: ["river"] });
    assert.ok(bodies.length >= 2, "the stalled call was sent again");
    assert.deepEqual(bodies[1].messages, bodies[0].messages, "the same request");
    assert.equal(emitted.filter((e) => e.type === "text").map((e) => e.delta).join(""), "Here you go.");
    const first = gens.find((g) => g?.output);
    assert.equal(first.metadata.provider, "Quick");
    assert.deepEqual(first.metadata.retried, { afterMs: 50, provider: "Slowpoke" });
    // the public chat keeps OpenRouter's default routing
    bodies.length = 0;
    await runChat({ caller: tools.makeCaller({ role: "public" }), messages: [{ role: "user", content: "hi" }], page: {}, emit() {}, trace, apiKey: "k", model: "m" });
    assert.ok(bodies.length && bodies.every((b) => !("provider" in b)));
  } finally {
    globalThis.fetch = saved.fetch;
    config.chatEditorProvider = saved.provider;
    config.chatFirstTokenTimeoutMs = saved.timeout;
  }
});
