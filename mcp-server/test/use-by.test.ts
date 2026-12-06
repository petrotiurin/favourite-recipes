// Use-by dates and frozen items (../docs/use-by.md): the rules of set_use_by, the MCP tools and batch_changes, the chat's Use by card and
// the shopping page's /use-by endpoint, all against the fake GitHub and Supabase.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { clearCache } from "../lib/cache.ts";
import { addDays } from "../../shared/use-by.ts";

Object.assign(process.env, {
  GITHUB_TOKEN: "gh-test", MCP_AUTH_TOKEN: "secret", PUBLIC_SITE_URL: "https://site.test/favourite-recipes", SUPABASE_URL: "https://sb.test",
  SUPABASE_ANON_KEY: "anon-test", SUPABASE_SERVICE_ROLE_KEY: "service-test", EDITORS: "owner@example.com", OPENROUTER_CHAT_PUBLIC_KEY: "or-public-test",
  OPENROUTER_CHAT_EDITOR_KEY: "or-editor-test", OPENROUTER_API_KEY: "or-image-test", CHAT_PUBLIC_HOURLY_LIMIT: "100000", CHAT_EDITOR_HOURLY_LIMIT: "100000",
  CHAT_EDITOR_DAILY_LIMIT: "100000", CHAT_PUBLIC_TOTAL_HOURLY_LIMIT: "100000",
});
const { createFakeGitHub, createFakeSupabase } = await import("../scripts/fakes.ts");
let github: any, supabase: any;
const realFetch = globalThis.fetch;
let tools: any, useBy: any, api: any, chat: any, config: any, gh: any;
before(async () => {
  globalThis.fetch = async (url: any, init: any) => {
    const s = String(url);
    if (s.startsWith("https://api.github.com/")) return github.fetch(s, init);
    if (s.startsWith("https://sb.test/")) return supabase.fetch(s, init);
    return realFetch(url, init);
  };
  tools = await import("../lib/tools.ts");
  useBy = await import("../lib/use-by.ts");
  api = await import("../api/use-by.ts");
  chat = await import("../api/chat.ts");
  gh = await import("../lib/github.ts");
  ({ config } = await import("../lib/config.ts"));
});
const OWNER = "00000000-0000-4000-8000-0000000000e1";
const agent = () => tools.makeCaller({ role: "agent" });
const editor = () => tools.makeCaller({ role: "editor", email: "owner@example.com", userId: OWNER });
beforeEach(() => {
  clearCache();
  github = createFakeGitHub({ clean: true });
  github.files.delete("use-by.json");
  supabase = createFakeSupabase({
    url: "https://sb.test", anonKey: "anon-test", serviceKey: "service-test",
    users: { "owner-token": { id: OWNER, email: "owner@example.com" }, "stranger-token": { id: "s1", email: "stranger@example.com" } },
  });
  config.shoppingEditors = ["owner@example.com"];
  config.supabaseServiceKey = "service-test";
});

const TODAY = (await import("../lib/use-by.ts")).homeToday();
const D = (n: number) => addDays(TODAY, n);
const stored = () => JSON.parse(github.files.get("use-by.json").toString());
const text = (r: any) => r.content.map((c: any) => c.text).join("\n");
const call = async (name: string, args: any, caller = agent(), ctx?: any) => tools.dispatch(name, args, caller, ctx);
const CAT: any = {
  coriander: { name: "Coriander", section: "Fresh produce", unit: "bunch" },
  "chicken-breast": { name: "Chicken breasts", section: "Meat & fish", unit: "g" },
  milk: { name: "Milk", section: "Dairy & eggs", unit: "ml", aliases: ["semi-skimmed milk"] },
  salt: { name: "Salt", section: "Pantry", unit: "g", staple: true },
  water: { name: "Water", section: "Pantry", unit: "ml", skip: true },
};

// --- the rules (pure) -----------------------------------------------------------------------------------------------------

test("mergeUseBy: a delivery replaces the file; names resolve; the next one drops what it doesn't have", () => {
  const first = useBy.mergeUseBy(null, { replace: true, delivered: "2026-12-05", items: [{ item: "coriander", use_by: "2026-12-07" }, { item: "semi-skimmed milk", use_by: "2026-12-12" }, { item: "chicken-breast", use_by: "2026-12-09", frozen: true }] }, CAT, "2026-12-05");
  assert.deepEqual(first.file, { delivered: "2026-12-05", items: { coriander: { use_by: "2026-12-07" }, milk: { use_by: "2026-12-12" }, "chicken-breast": { use_by: "2026-12-09", frozen: true } } });
  assert.equal(first.changed.length, 3);
  const second = useBy.mergeUseBy(first.file, { replace: true, delivered: "2026-12-12", items: [{ item: "milk", use_by: "2026-12-19" }] }, CAT, "2026-12-12");
  assert.deepEqual(second.file, { delivered: "2026-12-12", items: { milk: { use_by: "2026-12-19" } } });
  assert.deepEqual(second.warnings, ["dropped from the last delivery: Coriander", "dropped from the last delivery: Chicken breasts"]);
  // a delivery reports every item it records, even one whose date didn't change
  const again = useBy.mergeUseBy(second.file, { replace: true, delivered: "2026-12-19", items: [{ item: "milk", use_by: "2026-12-19" }] }, CAT, "2026-12-19");
  assert.deepEqual(again.changed.map((c: any) => c.id), ["milk"]);
});

test("mergeUseBy: a patch freezes, unfreezes (keeping the date) and a new date clears frozen unless frozen comes with it", () => {
  const file = { delivered: "2026-12-05", items: { coriander: { use_by: "2026-12-07" }, milk: { use_by: "2026-12-12" }, "chicken-breast": { use_by: "2026-12-09", frozen: true } } };
  const r = useBy.mergeUseBy(file, { items: [{ item: "coriander", frozen: true }, { item: "chicken-breast", use_by: "2026-12-20" }, { item: "milk", use_by: "2026-12-15", frozen: true }] }, CAT, "2026-12-06");
  assert.deepEqual(r.file.items, { coriander: { use_by: "2026-12-07", frozen: true }, "chicken-breast": { use_by: "2026-12-20" }, milk: { use_by: "2026-12-15", frozen: true } });
  assert.equal(r.file.delivered, "2026-12-05", "a patch keeps the delivery day");
  assert.deepEqual(r.warnings, []);
  // unfreezing a date that has passed warns (saved anyway)
  const late = useBy.mergeUseBy(file, { items: [{ item: "chicken-breast", frozen: false }] }, CAT, "2026-12-15");
  assert.deepEqual(late.file.items["chicken-breast"], { use_by: "2026-12-09" });
  assert.match(late.warnings[0], /Chicken breasts \(chicken-breast\) is unfrozen, but its use-by \(Wed 9 Dec\) has already passed/);
  // a date in the past warns; the same entry again is no change
  const past = useBy.mergeUseBy(file, { items: [{ item: "milk", use_by: "2026-12-01" }, { item: "coriander", use_by: "2026-12-07" }] }, CAT, "2026-12-06");
  assert.match(past.warnings[0], /Milk \(milk\): its use-by, Tue 1 Dec, has already passed/);
  assert.deepEqual(past.changed.map((c: any) => c.id), ["milk"]);
});

test("mergeUseBy: refuses with every problem and its fix, and nothing else", () => {
  const file = { delivered: "2026-12-05", items: { milk: { use_by: "2026-12-12" } } };
  assert.throws(
    () => useBy.mergeUseBy(file, { items: [{ item: "caviar", use_by: "2026-12-07" }, { item: "salt", use_by: "2027-01-01" }, { item: "water", frozen: true }, { item: "milk", use_by: "12/12/2026" }, { item: "milk" }, { item: "coriander", frozen: true }] }, CAT, "2026-12-06"),
    (err: any) => {
      assert.ok(err instanceof useBy.UseByError);
      assert.equal(err.status, 400);
      assert.match(err.message, /"caviar" isn't in the ingredient catalogue/);
      assert.match(err.message, /"salt" \(salt\) is a pantry staple/);
      assert.match(err.message, /"water" \(water\) is never bought/);
      assert.match(err.message, /use_by "12\/12\/2026" is not a date: write it as YYYY-MM-DD/);
      assert.match(err.message, /"milk" \(milk\) is sent twice/);
      assert.match(err.message, /"coriander" has no use-by date saved yet, so it can't be frozen alone/);
      return true;
    }
  );
  assert.throws(() => useBy.mergeUseBy(null, { replace: true, items: [{ item: "milk", use_by: "2026-12-12" }] }, CAT, "2026-12-06"), /needs delivered/);
  assert.throws(() => useBy.mergeUseBy(null, { replace: true, delivered: "2026-12-05", items: [{ item: "milk", frozen: true }] }, CAT, "2026-12-06"), /every item of a new delivery needs its use_by/);
  assert.throws(() => useBy.mergeUseBy(file, { items: [{ item: "milk", frozen: "yes" as any }] }, CAT, "2026-12-06"), /frozen is true or false/);
  assert.throws(() => useBy.mergeUseBy(file, { items: [] }, CAT, "2026-12-06"), /at least one item/);
});

// --- the MCP tools ----------------------------------------------------------------------------------------------------------

test("set_use_by: a delivery is one commit of use-by.json, sorted; patches after it; refusals commit nothing", async () => {
  const r = await call("set_use_by", { replace: true, delivered: D(-1), items: [{ item: "spinach", use_by: D(1) }, { item: "coriander", use_by: D(0) }, { item: "chicken breast", use_by: D(4), frozen: true }] });
  assert.equal(r.isError, undefined, text(r));
  assert.match(text(r), /Saved and committed to main/);
  assert.equal(github.commitLog.length, 1);
  assert.deepEqual(github.commitLog[0].paths, ["use-by.json"]);
  assert.match(github.commitLog[0].message, new RegExp(`^Record use-by dates for the ${D(-1)} delivery \\(3 items\\)`));
  assert.deepEqual(Object.keys(stored().items), ["chicken-breast", "coriander", "spinach"], "keys sorted");

  const bad = await call("set_use_by", { items: [{ item: "salt", frozen: true }] });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /pantry staple/);
  assert.equal(github.commitLog.length, 1);

  const patch = await call("set_use_by", { items: [{ item: "coriander", frozen: true }, { item: "chicken-breast", frozen: false }] });
  assert.equal(patch.isError, undefined, text(patch));
  assert.match(text(patch), /Coriander \(coriander\): .* -> frozen/);
  assert.equal(github.commitLog.length, 2);
  assert.match(github.commitLog[1].message, /^Update use-by dates \(froze coriander, unfroze chicken-breast\)/);
  assert.deepEqual(stored().items.coriander, { use_by: D(0), frozen: true });
  assert.deepEqual(stored().items["chicken-breast"], { use_by: D(4) });

  const same = await call("set_use_by", { items: [{ item: "coriander", frozen: true }] });
  assert.match(text(same), /Nothing changed/);
  assert.equal(github.commitLog.length, 2);

  const warned = await call("set_use_by", { items: [{ item: "spinach", use_by: D(-2) }] });
  assert.match(text(warned), /Warnings \(saved anyway; tell the user\):\n- Spinach \(spinach\): its use-by, .* has already passed/);
});

test("get_use_by: every item with its state today and the planned recipes that use it; a public read", async () => {
  const none = await call("get_use_by", {}, tools.makeCaller({ role: "public" }));
  assert.match(text(none), /No use-by dates are saved/);
  await call("set_week_recipes", { week: "this", slugs: ["sesame-avocado-chopped-chicken-bowl"], add: true });
  await call("set_use_by", { replace: true, delivered: D(-3), items: [{ item: "coriander", use_by: D(-1) }, { item: "spinach", use_by: D(1) }, { item: "chicken-breast", use_by: D(2), frozen: true }, { item: "milk", use_by: D(9) }] });
  const out = text(await call("get_use_by", {}, tools.makeCaller({ role: "public" })));
  const lines = out.split("\n");
  assert.match(lines[0], new RegExp(`^Delivery of ${D(-3)}: 4 items\\. Today is ${TODAY}`));
  assert.match(lines[1], /^coriander \| Coriander \| .* \| PAST ITS USE-BY \| sesame-avocado-chopped-chicken-bowl \(this week\)$/);
  assert.match(lines[2], /^spinach \| Spinach \| .* \| use soon \| sesame-avocado-chopped-chicken-bowl \(this week\)$/);
  assert.match(lines[3], /^milk \| Milk \| .* \| fine \| -$/);
  assert.match(lines[4], /^chicken-breast \| .* \| frozen \| sesame-avocado-chopped-chicken-bowl \(this week\)$/, "frozen last");
});

test("batch_changes: set_use_by rides in the same commit as other changes", async () => {
  const r = await call("batch_changes", { operations: [{ action: "set_week_recipes", week: "this", slugs: ["sesame-avocado-chopped-chicken-bowl"], add: true }, { action: "set_use_by", replace: true, delivered: TODAY, items: [{ item: "coriander", use_by: D(3) }] }] });
  assert.equal(r.isError, undefined, text(r));
  assert.match(text(r), /2\. Use-by dates: the .* delivery, 1 item\(s\)/);
  assert.equal(github.commitLog.length, 1);
  assert.deepEqual(github.commitLog[0].paths.sort(), ["recipes/sesame-avocado-chopped-chicken-bowl.md", "use-by.json"]);
  const bad = await call("batch_changes", { operations: [{ action: "set_use_by", items: [{ item: "caviar", use_by: D(3) }] }] });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /operations\[0\] \(set_use_by\) failed, so nothing was committed/);
});

test("the server may only write use-by.json at the root", () => {
  assert.equal(gh.isAllowedPath("use-by.json"), true);
  assert.equal(gh.isAllowedPath("data/use-by.json"), false);
  assert.equal(gh.isAllowedPath("use-by.json.bak"), false);
});

// --- the chat's Use by card -------------------------------------------------------------------------------------------------

const planGet = async () => (await (await chat.GET(new Request("https://mcp.test/api/chat?route=plan", { headers: { authorization: "Bearer owner-token", "x-forwarded-for": "198.51.100.77" } }))).json()).tray;
const apply = (body: any) => chat.POST(new Request("https://mcp.test/api/chat?route=plan/apply", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer owner-token", "x-forwarded-for": "198.51.100.78" }, body: JSON.stringify(body) }));

test("stage_use_by: one Use by card that merges, refuses bad input up front, and Save now commits it", async () => {
  await call("set_use_by", { replace: true, delivered: D(-1), items: [{ item: "coriander", use_by: D(1) }, { item: "milk", use_by: D(6) }] });
  const commits = github.commitLog.length;
  const ctx = { chat: { emit() {} } };
  const bad = await call("stage_use_by", { items: [{ item: "salt", frozen: true }] }, editor(), ctx);
  assert.equal(bad.isError, true);
  assert.match(text(bad), /pantry staple/);
  assert.equal(await planGet(), null, "nothing staged");
  const agentTry = await call("stage_use_by", { items: [{ item: "milk", frozen: true }] }, agent(), {});
  assert.equal(agentTry.isError, true, "the agent has no chat to stage in");

  assert.equal((await call("stage_use_by", { items: [{ item: "milk", frozen: true }] }, editor(), ctx)).isError, undefined);
  assert.equal((await call("stage_use_by", { items: [{ item: "coriander", use_by: D(4) }] }, editor(), ctx)).isError, undefined);
  const t = await planGet();
  assert.equal(t.count, 1, "merged into one card");
  const card = t.items[0];
  assert.equal(card.kind, "useby");
  assert.equal(card.title, "Use by: 2 items");
  assert.deepEqual(card.preview[0].items, ["Milk: frozen", `Coriander: use-by ${D(4)}`]);
  assert.equal(card.save_now, true);
  assert.equal(t.needs_list, false);
  assert.equal(github.commitLog.length, commits, "staging commits nothing");
  const res = await apply({ item_id: card.id });
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  assert.equal(github.commitLog.length, commits + 1);
  assert.deepEqual(github.commitLog.at(-1).paths, ["use-by.json"]);
  assert.deepEqual(stored().items, { coriander: { use_by: D(4) }, milk: { use_by: D(6), frozen: true } });
});

// --- the shopping page's /use-by -----------------------------------------------------------------------------------------

const SITE = "https://site.test";
const post = (body: any, token: string | null = "owner-token", origin = SITE) =>
  api.POST(new Request("https://mcp.test/use-by", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: typeof body === "string" ? body : JSON.stringify(body) }));

test("/use-by: only a signed-in editor saves, from the site's origin, for the dates the page was built with", async () => {
  await call("set_use_by", { replace: true, delivered: D(-1), items: [{ item: "coriander", use_by: D(1) }, { item: "milk", use_by: D(6) }, { item: "chicken-breast", use_by: D(3) }] });
  const commits = github.commitLog.length;

  const preflight = api.OPTIONS(new Request("https://mcp.test/use-by", { method: "OPTIONS", headers: { Origin: SITE } }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), SITE);
  assert.equal(api.OPTIONS(new Request("https://mcp.test/use-by", { method: "OPTIONS", headers: { Origin: "https://evil.example" } })).headers.get("access-control-allow-origin"), null);

  const change = [{ item: "milk", frozen: true, use_by: D(6), base: D(6) }, { item: "coriander", use_by: D(5), frozen: false, base: D(1) }];
  assert.equal((await post({ items: change }, null)).status, 401);
  assert.equal((await post({ items: change }, "expired-token")).status, 401);
  assert.equal((await post({ items: change }, "stranger-token")).status, 403);
  assert.equal((await post("{ nope")).status, 400);
  assert.equal((await post({ items: [] })).status, 400);
  assert.equal((await post({ items: [{ item: "milk", frozen: true }] })).status, 400, "base is required");
  const badDate = await post({ items: [{ item: "milk", use_by: "soon", base: D(6) }] });
  assert.equal(badDate.status, 400);
  assert.match((await badDate.json()).error, /not a date/);
  // the agent gave coriander a new date after this page was built: refused, naming it, nothing saved
  const stale = await post({ items: [{ ...change[0] }, { ...change[1], base: D(2) }] });
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).error, /^Coriander changed since this page was loaded/);
  // an item that isn't in the delivery (any more) is stale too: the page can't add items
  assert.equal((await post({ items: [{ item: "spinach", use_by: D(3), base: D(3) }] })).status, 409);
  assert.equal(github.commitLog.length, commits, "nothing committed for a refused save");

  const saved = await post({ items: change });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(saved.headers.get("access-control-allow-origin"), SITE);
  const body = await saved.json();
  assert.equal(body.changed, 2);
  assert.deepEqual(body.items.milk, { use_by: D(6), frozen: true });
  assert.equal(github.commitLog.length, commits + 1);
  assert.deepEqual(github.commitLog.at(-1).paths, ["use-by.json"]);
  assert.match(github.commitLog.at(-1).message, /^Update use-by dates \(2 items, 1 frozen\)\n\nSaved from the shopping page\./);
  assert.deepEqual(stored().items, { "chicken-breast": { use_by: D(3) }, coriander: { use_by: D(5) }, milk: { use_by: D(6), frozen: true } });

  // sending what is already saved commits nothing
  const again = await post({ items: [{ item: "milk", frozen: true, base: D(6) }] });
  assert.equal(again.status, 200);
  assert.equal((await again.json()).commit, null);
  assert.equal(github.commitLog.length, commits + 1);
});

test("/use-by: with no dates saved, or the endpoint not set up, it says so", async () => {
  const none = await post({ items: [{ item: "milk", frozen: true, base: D(6) }] });
  assert.equal(none.status, 409);
  assert.match((await none.json()).error, /no use-by dates saved/);
  const editors = config.shoppingEditors;
  config.shoppingEditors = [];
  try {
    const off = await post({ items: [{ item: "milk", frozen: true, base: D(6) }] });
    assert.equal(off.status, 503);
    assert.match((await off.json()).error, /missing environment variables EDITORS/);
  } finally {
    config.shoppingEditors = editors;
  }
});
