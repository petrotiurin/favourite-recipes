// The editor chat evals' code checks (scripts/eval/checks.ts) and the eval dataset's shape (evals/chat-editor-turns.json).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { matches, runChecks, linkedSlugs, isErrorResult, type TurnOutput, type Expected } from "../scripts/eval/checks.ts";
import { patchFrontmatter } from "../scripts/eval/harness.ts";

const score = (expected: Expected, out: TurnOutput) => Object.fromEntries(runChecks(expected, out).map((c) => [c.name, c.value]));
const chips = { name: "suggest_replies", args: { replies: ["Ok"] }, result: '{"shown":true}' };

test("matches: objects by subset, arrays exactly, as sets or contained, exact objects", () => {
  assert.ok(matches({ slug: "a", course: ["Dinner"] }, { slug: "a", course: ["Dinner"], reason: "x" }));
  assert.ok(!matches({ course: ["Dinner"] }, { course: ["Lunch", "Dinner"] }), "an array must match exactly");
  assert.ok(matches({ slugs: ["b", "a"] }, { slugs: ["a", "b"] }, "same-set"));
  assert.ok(!matches({ slugs: ["a", "b"] }, { slugs: ["a"] }, "same-set"));
  assert.ok(matches({ options: ["Promote it", "Not yet"] }, { question: "?", options: ["Not yet", "Promote it", "Later"] }, "contain"));
  assert.ok(matches({ edits: [{ drop: "chicken-stock" }] }, { edits: [{ note: { item: "x", text: "y" } }, { drop: "chicken-stock" }] }, "contain"));
  assert.ok(!matches({ servings: { a: 2 } }, { servings: { a: 2, b: 4 } }, "exact"), "exact: no extra keys");
  assert.ok(matches({ servings: { a: 2, b: 4 } }, { servings: { b: 4, a: 2 } }, "exact"));
});

test("right_tools passes on a matching successful call and fails on a call that errored", () => {
  const expected: Expected = { tools: [{ name: "stage_update_recipe", args: { slug: "s", course: ["Dinner"] } }], forbiddenTools: ["stage_create_recipe"] };
  const good = { name: "stage_update_recipe", args: { slug: "s", course: ["Dinner"], reason: "r" }, result: 'Staged an edit of "s".' };
  assert.equal(score(expected, { reply: "Moved it to dinner in the tray.", toolCalls: [good, chips] }).passed, 1);
  const bad = { ...good, result: "Error: Invalid arguments" };
  const s = score(expected, { reply: "Done.", toolCalls: [bad, chips] });
  assert.equal(s.right_tools, 0);
  assert.equal(s.no_error, 0);
  assert.equal(score(expected, { reply: "Done.", toolCalls: [bad, good, chips] }).no_error, 1, "an error fixed by a later call doesn't count");
});

test("match: exact compares the listed fields exactly and ignores the ones not listed", () => {
  const expected: Expected = { tools: [{ name: "stage_set_shopping_servings", args: { servings: { a: 2, b: 4 } }, match: "exact" }] };
  const call = (servings: object) => ({ reply: "ok", toolCalls: [{ name: "stage_set_shopping_servings", args: { servings, reason: "r" }, result: "Staged" }, chips] });
  assert.equal(score(expected, call({ b: 4, a: 2 })).right_tools, 1);
  assert.equal(score(expected, call({ a: 2, b: 4, c: 2 })).right_tools, 0);
  assert.equal(score(expected, call({ a: 2 })).right_tools, 0);
});

test("anyOf, forbidden wildcards and order", () => {
  const expected: Expected = { tools: [{ anyOf: [{ name: "a" }, { name: "b" }] }], forbiddenTools: ["stage_*"], order: ["show_recipes", "ask_user"] };
  const s = score(expected, { reply: "x", toolCalls: [{ name: "b", args: {} }, { name: "ask_user", args: {} }, { name: "show_recipes", args: {} }, { name: "stage_promote_recipe", args: {} }] });
  assert.equal(s.right_tools, 1);
  assert.equal(s.no_forbidden_tool, 0);
  assert.equal(s.order, 0);
});

test("reply checks: links from text, cards and buttons; mentions; regex; no claims of saving", () => {
  const out: TurnOutput = { reply: "Try [Soup](https://x/recipes/soup.html). About 45–60g.", toolCalls: [{ name: "show_recipes", args: { slugs: ["stew"] } }, { name: "offer_navigation", args: { slug: "pie" } }] };
  assert.deepEqual([...linkedSlugs(out)].sort(), ["pie", "soup", "stew"]);
  const s = score({ tools: [], reply: { links: ["soup"], mustNotLink: ["salad"], matches: ["\\b4[0-9]\\s?(–|-)\\s?[0-9]{2}\\s?g\\b"], mentions: ["about"] } }, out);
  assert.equal(s.reply_ok, 1);
  assert.equal(s.has_chips, 0);
  assert.equal(s.passed, 1, "missing chips alone don't fail the item");
  assert.equal(score({ tools: [] }, { reply: "I've saved it to the site.", toolCalls: [chips] }).says_tray_not_site, 0);
  assert.equal(score({ tools: [] }, { reply: "It's in the tray: tap Save to site when ready.", toolCalls: [chips] }).says_tray_not_site, 1);
  assert.ok(isErrorResult("Error: nope") && !isErrorResult("Staged it"));
});

test("patchFrontmatter changes, adds and removes one-line fields", () => {
  const md = "---\ntitle: Soup\nslug: soup\ncourse: [Dinner]\ncurrent: true\n---\n\n## Instructions\n";
  const out = patchFrontmatter(md, { course: ["Lunch"], title: "SOUP: LOUD", next: true, current: null });
  assert.match(out, /^course: \[Lunch\]$/m);
  assert.match(out, /^title: "SOUP: LOUD"$/m);
  assert.match(out, /^slug: soup\nnext: true$/m);
  assert.doesNotMatch(out, /current:/);
  assert.match(out, /## Instructions/);
});

test("the eval dataset: unique ids, every item has a message, a page and tool expectations", () => {
  const data = JSON.parse(readFileSync(new URL("../evals/chat-editor-turns.json", import.meta.url), "utf8"));
  const ids = data.items.map((i: any) => i.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.match(data.fixture, /^[0-9a-f]{7,40}$/);
  for (const item of data.items) {
    assert.ok(item.input.message && item.input.page?.page, item.id);
    assert.ok(Array.isArray(item.expectedOutput.tools), item.id);
    assert.deepEqual(item.input.history, [], `${item.id}: history isn't supported by the harness yet`);
  }
});

test("show_recipes is scored by the cards shown: slugs the server corrected count as the real recipe", async () => {
  const { shownSlugs } = await import("../scripts/eval/harness.ts");
  const args = { slugs: ["a", "smoked-salmon-and-cream-cheese-sesame-flatbreads"] };
  const result = JSON.stringify({ shown: true, count: 2, corrected_slugs: { "smoked-salmon-and-cream-cheese-sesame-flatbreads": "smoked-salmon-cream-cheese-flatbreads" } });
  assert.deepEqual(shownSlugs(args, result), { slugs: ["a", "smoked-salmon-cream-cheese-flatbreads"], sent_slugs: args.slugs });
  assert.equal(shownSlugs(args, JSON.stringify({ shown: true, count: 2 })), args, "nothing corrected: unchanged");
});

test("right_chips and right_tray: what the user saw offered, and what the tray holds after the turn", () => {
  const out = { reply: "ok", toolCalls: [], chips: ["Not yet", { label: "Finalise list", action: "finalise_plan" }], tray: [{ kind: "new", op: { title: "Soup", course: ["Dinner"] } }] };
  const value = (expected: any, name: string) => runChecks({ tools: [], ...expected }, out).find((r) => r.name === name)?.value;
  assert.equal(value({ chipActions: ["finalise_plan"] }, "right_chips"), 1);
  assert.equal(value({ chipActions: ["apply_plan"] }, "passed"), 0);
  assert.equal(value({ tray: [{ kind: "new", op: { course: ["Dinner"] } }] }, "right_tray"), 1);
  assert.equal(value({ tray: [{ kind: "new", op: { course: ["Lunch"] } }] }, "right_tray"), 0);
  assert.equal(value({}, "right_tray"), undefined, "only reported when the item asks");
});
