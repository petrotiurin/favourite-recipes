// The guided week (../docs/guided-week.md): the kitchen check, the order mark Muse sets from the confirmation email, and the use-by dates that
// end the order, whoever saves them. Muse is a real MCP client talking to /mcp; the editor's browser is requests to the page endpoints; GitHub and
// Supabase are fakes. The clock is moved with node:test's mock timers, so a week passes in one test.
import { test, before, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { clearCache } from "../lib/cache.ts";
import { weekState } from "../../shared/week-state.ts";

Object.assign(process.env, {
  GITHUB_TOKEN: "gh-test", MCP_AUTH_TOKEN: "secret", PUBLIC_SITE_URL: "https://site.test/favourite-recipes", SUPABASE_URL: "https://sb.test",
  SUPABASE_ANON_KEY: "anon-test", SUPABASE_SERVICE_ROLE_KEY: "service-test", EDITORS: "owner@example.com",
});
const { createFakeGitHub, createFakeSupabase } = await import("../scripts/fakes.ts");
let github: any, supabase: any, muse: any, mcp: any;
const endpoint: Record<string, any> = {};
const realFetch = globalThis.fetch;
before(async () => {
  globalThis.fetch = async (url: any, init: any) => {
    const s = String(url);
    if (s.startsWith("https://api.github.com/")) return github.fetch(s, init);
    if (s.startsWith("https://sb.test/")) return supabase.fetch(s, init);
    if (s.startsWith("https://mcp.test/")) return mcp[init?.method || "GET"](new Request(s, init));
    return realFetch(url, init);
  };
  mcp = await import("../api/mcp.ts");
  endpoint.stocktake = await import("../api/stocktake.ts");
  endpoint["use-by"] = await import("../api/use-by.ts");
  endpoint.servings = await import("../api/servings.ts");
  endpoint.made = await import("../api/made.ts");
  const { config } = await import("../lib/config.ts");
  config.shoppingEditors = ["owner@example.com"];
  muse = new Client({ name: "muse", version: "1" });
  await muse.connect(new StreamableHTTPClientTransport(new URL("https://mcp.test/mcp?key=secret")));
});

const LIST = {
  updated: "2026-03-02",
  recipes: ["pasta", "soup"],
  servings: { pasta: 4, soup: 2 },
  sections: [
    { name: "Fresh produce", items: [{ name: "Coriander", quantity: "1 bunch", recipes: ["soup"] }] },
    { name: "Meat & fish", items: [{ name: "Chicken breasts", quantity: "300g", recipes: ["pasta"] }] },
    { name: "Dairy & eggs", items: [{ name: "Milk", quantity: "400ml", recipes: ["pasta", "soup"], amounts: { pasta: 200, soup: 200 } }] },
    { name: "Pantry", items: [{ name: "Rice", quantity: "200g", recipes: ["pasta"] }] },
  ],
};
const recipe = (slug: string, title: string) => `---\ntitle: ${title}\nslug: ${slug}\nimage: /images/recipes/${slug}.jpg\ncourse: [Dinner]\ntotal_mins: 20\nserves: 2\ncalories: 400\nnext: true\ningredients:\n  - { amount: 200, unit: ml, name: milk, item: milk }\n---\n\n## Instructions\n\n1. Heat the **milk**.\n`;
const at = (iso: string) => mock.timers.setTime(Date.parse(iso));
beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-03-02T19:00:00Z") });
  clearCache();
  github = createFakeGitHub({ clean: true });
  github.files.set("shopping-list.json", Buffer.from(JSON.stringify(LIST)));
  github.files.set("use-by.json", Buffer.from(JSON.stringify({ delivered: "2026-02-26", items: { milk: { use_by: "2026-03-05" }, spinach: { use_by: "2026-03-01" } } })));
  github.files.delete("data/at-home.json");
  for (const p of ["pasta", "soup"]) github.files.set(`recipes/${p}.md`, Buffer.from(recipe(p, p)));
  supabase = createFakeSupabase({ url: "https://sb.test", anonKey: "anon-test", serviceKey: "service-test", users: { "owner-token": { id: "u1", email: "owner@example.com" }, "stranger-token": { id: "s1", email: "stranger@example.com" } } });
});
afterEach(() => mock.timers.reset());

const file = (p: string) => JSON.parse(github.files.get(p).toString());
const state = () => weekState(file("shopping-list.json"), file("use-by.json").delivered);
const tell = async (name: string, args: any = {}) => {
  const r = await muse.callTool({ name, arguments: args });
  return { text: r.content.map((c: any) => c.text).join("\n") as string, error: !!r.isError };
};
const post = async (name: string, body: any, token: string | null = "owner-token") => {
  const res = await endpoint[name].POST(new Request(`https://mcp.test/${name}`, { method: "POST", headers: { Origin: "https://site.test", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
};
const check = (have: Record<string, true | number> = {}) =>
  post("stocktake", { items: file("shopping-list.json").sections.flatMap((s: any) => s.items).map((i: any) => ({ name: i.name, quantity: i.quantity, ...(have[i.name] ? { have: have[i.name] } : {}) })) });
const firstLine = async () => (await tell("get_shopping_list")).text.split("\n")[0];

test("a whole week: check, order, confirmation email, delivery, dates, freeze", async () => {
  assert.equal(state(), "planned");
  assert.match(await firstLine(), /^Order: NOT READY\. The kitchen isn't checked yet/);

  assert.equal((await check({ Rice: true, Milk: 200 })).status, 200);
  assert.equal(state(), "checked");
  assert.deepEqual(file("data/at-home.json"), { "chicken-breast": { have: false, on: "2026-03-02" }, coriander: { have: false, on: "2026-03-02" }, milk: { have: 200, on: "2026-03-02" }, rice: { have: true, on: "2026-03-02" } });
  const list = await tell("get_shopping_list");
  assert.match(list.text, /^Order: READY TO ORDER\. The kitchen was checked on Mon 2 Mar/);
  assert.match(list.text, /Milk: 400ml \[have 200ml of 600ml\]/);
  assert.match(list.text, /Already at home \(skip\):\n- Rice/);

  at("2026-03-03T09:00:00Z");
  const marked = await tell("mark_ordered", { ordered_on: "2026-03-03" });
  assert.equal(marked.error, false, marked.text);
  assert.match(marked.text, /^Marked as ordered \(Tue 3 Mar\)\./);
  assert.equal(state(), "ordered");
  assert.match(await firstLine(), /^Order: ALREADY ORDERED \(Tue 3 Mar\)\. Don't order it again/);
  const commits = github.commitLog.length;
  assert.match((await tell("mark_ordered")).text, /already marked as ordered/);
  assert.equal(github.commitLog.length, commits, "marking twice commits once");

  at("2026-03-06T10:00:00Z"); // delivered on the 5th, the emails read the day after
  const dates = await tell("set_use_by", { replace: true, delivered: "2026-03-05", items: [{ item: "milk", use_by: "2026-03-14" }, { item: "coriander", use_by: "2026-03-07" }, { item: "chicken-breast", use_by: "2026-03-08" }] });
  assert.equal(dates.error, false, dates.text);
  assert.equal(state(), "dates");
  assert.match(await firstLine(), /^Order: DELIVERED\./);
  assert.match((await tell("mark_ordered")).text, /already delivered/);

  // freezing and changing one's mind, long after the order is closed
  assert.equal((await post("use-by", { items: [{ item: "chicken-breast", use_by: "2026-03-08", frozen: true, base: "2026-03-08" }] })).status, 200);
  assert.equal(file("use-by.json").items["chicken-breast"].frozen, true);
  assert.equal((await post("use-by", { items: [{ item: "chicken-breast", use_by: "2026-03-08", frozen: false, base: "2026-03-08" }] })).status, 200);
  assert.equal(file("use-by.json").items["chicken-breast"].frozen, undefined);
  assert.equal(state(), "dates");
});

test("Muse forgets to mark the order, or marks it late: the dates still end the week", async () => {
  await check();
  at("2026-03-06T10:00:00Z");
  await tell("set_use_by", { replace: true, delivered: "2026-03-05", items: [{ item: "milk", use_by: "2026-03-14" }] });
  assert.equal(state(), "dates");
  // the kitchen checked, no dates yet, and the mark only set after the delivery
  github.files.set("use-by.json", Buffer.from(JSON.stringify({ delivered: "2026-02-26", items: { milk: { use_by: "2026-03-05" } } })));
  await tell("mark_ordered");
  assert.equal(state(), "ordered");
  await tell("set_use_by", { replace: true, delivered: "2026-03-05", items: [{ item: "milk", use_by: "2026-03-14" }] });
  assert.equal(state(), "dates");
});

test("mark_ordered refuses an older order's email, a future day and no list; an order without a kitchen check is marked, and said", async () => {
  const old = await tell("mark_ordered", { ordered_on: "2026-02-24" });
  assert.equal(old.error, true);
  assert.match(old.text, /can't be for this list, which was made on 2026-03-02/);
  assert.match((await tell("mark_ordered", { ordered_on: "2026-03-09" })).text, /in the future/);
  assert.match((await tell("mark_ordered", { ordered_on: "yesterday" })).text, /not a date/);
  assert.equal(github.commitLog.length, 0);
  assert.match((await tell("mark_ordered")).text, /kitchen check was never saved/);
  github.files.delete("shopping-list.json");
  assert.match((await tell("mark_ordered")).text, /There is no shopping list/);
});

test("dates by hand end the order; more can be added; Muse's replace them later and keep what is frozen", async () => {
  await check();
  const early = await post("use-by", { delivery: true, items: [{ item: "milk", use_by: "2026-03-12" }] });
  assert.equal(early.status, 409, "nothing is ordered yet");
  await tell("mark_ordered");
  assert.equal((await post("use-by", { delivery: true, items: [{ item: "milk", use_by: "2026-03-12" }] }, "stranger-token")).status, 403);
  assert.equal((await post("use-by", { delivery: true, items: [{ item: "milk" }] })).status, 400);
  // the same day as the order: it still closes
  const first = await post("use-by", { delivery: true, items: [{ item: "chicken-breast", use_by: "2026-03-08" }] });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.delivered, "2026-03-02");
  assert.deepEqual(file("use-by.json").items, { "chicken-breast": { use_by: "2026-03-08" } }, "the last delivery's dates are gone");
  assert.equal(state(), "dates");
  assert.equal((await post("use-by", { delivery: true, items: [{ item: "milk", use_by: "2026-03-12" }] })).status, 200);
  const clash = await post("use-by", { delivery: true, items: [{ item: "milk", use_by: "2026-03-13" }] });
  assert.equal(clash.status, 409);
  assert.match(clash.body.error, /^Milk already got a date/);
  await post("use-by", { items: [{ item: "chicken-breast", use_by: "2026-03-08", frozen: true, base: "2026-03-08" }] });

  at("2026-03-03T10:00:00Z");
  await tell("set_use_by", { replace: true, delivered: "2026-03-02", items: [{ item: "chicken-breast", use_by: "2026-03-09" }, { item: "coriander", use_by: "2026-03-06" }] });
  assert.deepEqual(file("use-by.json").items, { "chicken-breast": { use_by: "2026-03-09", frozen: true }, coriander: { use_by: "2026-03-06" } });

  // next week's delivery is a new one: nothing stays frozen
  at("2026-03-12T10:00:00Z");
  await tell("set_use_by", { replace: true, delivered: "2026-03-11", items: [{ item: "chicken-breast", use_by: "2026-03-16" }] });
  assert.deepEqual(file("use-by.json").items, { "chicken-breast": { use_by: "2026-03-16" } });
});

test("a new list starts over; changing servings keeps the marks; an old tab can't reopen a delivered week", async () => {
  await check({ Coriander: true });
  await tell("mark_ordered");
  const s = await post("servings", { servings: { pasta: 2 } });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.deepEqual(s.body.servings, { pasta: 2, soup: 2 });
  assert.equal(state(), "ordered");
  assert.match(github.commitLog.at(-1).message, /Saved from the Next week page/);
  at("2026-03-06T10:00:00Z");
  await tell("set_use_by", { replace: true, delivered: "2026-03-05", items: [{ item: "milk", use_by: "2026-03-14" }] });
  await check();
  assert.equal(state(), "dates");
  const r = await tell("update_shopping_list", { build: true });
  assert.equal(r.error, false, r.text);
  assert.equal(file("shopping-list.json").ordered, undefined);
  assert.equal(file("shopping-list.json").stocktake, undefined);
  assert.equal(state(), "planned");
});

test("/servings refuses strangers, nonsense and recipes that aren't on the list", async () => {
  assert.equal((await post("servings", { servings: { pasta: 2 } }, null)).status, 401);
  assert.equal((await post("servings", { servings: { pasta: 2 } }, "stranger-token")).status, 403);
  assert.equal((await post("servings", {})).status, 400);
  assert.equal((await post("servings", { servings: [2] })).status, 400);
  for (const servings of [{ pasta: 0 }, { pasta: 1.5 }, { pasta: "2" }, { cake: 2 }]) assert.equal((await post("servings", { servings })).status, 409, JSON.stringify(servings));
  assert.equal(github.commitLog.length, 0);
});

test("/made marks this week's recipes in one commit; the dates know; a new week starts with nothing made", async () => {
  for (const [slug, item] of [["tacos", "milk"], ["stew", "spinach"]]) {
    github.files.set(`recipes/${slug}.md`, Buffer.from(recipe(slug, slug).replace("next: true", "current: true").replace("name: milk, item: milk", `name: ${item}, item: ${item}`)));
  }
  const md = (slug: string) => github.files.get(`recipes/${slug}.md`).toString();
  assert.equal((await post("made", { made: { stew: true } }, null)).status, 401);
  assert.equal((await post("made", { made: { stew: true } }, "stranger-token")).status, 403);
  for (const body of [{}, { made: {} }, { made: ["stew"] }, { made: { stew: "yes" } }]) assert.equal((await post("made", body)).status, 400, JSON.stringify(body));
  const refused = await post("made", { made: { stew: true, pasta: true } });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /^pasta isn't in this week any more/);
  assert.equal(github.commitLog.length, 0);

  const s = await post("made", { made: { stew: true, tacos: true } });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(github.commitLog.length, 1);
  assert.match(md("stew"), /\ncurrent: true\nmade: true\n/);
  const dates = (await tell("get_use_by")).text;
  assert.match(dates, /^spinach .*PAST ITS USE-BY, but its recipes are made \| stew \(this week, made already\)$/m);
  await post("made", { made: { tacos: false } });
  assert.doesNotMatch(md("tacos"), /made/);
  assert.equal((await post("made", { made: { tacos: false } })).status, 200);
  assert.equal(github.commitLog.length, 2, "nothing to change, nothing committed");

  await tell("set_week_recipes", { week: "next", slugs: ["stew"], add: true });
  const r = await tell("start_next_week", { drafts: {} });
  assert.equal(r.error, false, r.text);
  assert.match(md("stew"), /\ncurrent: true\n/);
  assert.doesNotMatch(md("stew"), /made: true/);
  await post("made", { made: { stew: true } });
  await tell("set_week_recipes", { week: "this", slugs: ["stew"], add: false });
  assert.doesNotMatch(md("stew"), /made: true|current: true/);
});

test("an outdated list isn't ready, even with the kitchen checked; the mark works in a batch", async () => {
  await check();
  github.files.set("recipes/extra.md", Buffer.from(recipe("extra", "Extra")));
  clearCache();
  assert.match(await firstLine(), /^Order: NOT READY\. Next week's recipes changed/);
  const r = await tell("batch_changes", { operations: [{ action: "mark_ordered", ordered_on: "2026-03-02" }, { action: "set_use_by", replace: true, delivered: "2026-03-02", items: [{ item: "milk", use_by: "2026-03-10" }] }] });
  assert.equal(r.error, false, r.text);
  assert.equal(github.commitLog.length, 2, "the check and the batch");
  assert.equal(state(), "dates");
});

test("the order guide is served whole, for Muse", async () => {
  const { text } = await tell("get_workflow_guide", { name: "order" });
  for (const part of ["READY TO ORDER", "mark_ordered({ ordered_on", "## What to buy", "## Non-negotiable preferences", "## Report back"]) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /<!--/);
  assert.match((await tell("get_workflow_guide", { name: "use-by" })).text, /Read the delivery emails/);
});
