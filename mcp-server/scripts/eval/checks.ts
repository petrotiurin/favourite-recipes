// The code checks for the editor chat evals (evals/chat-editor-turns.json, scripts/eval-chat.ts). Pure functions: what one turn did
// (its reply and tool calls) against what the dataset item expects. No model judges anything here.

export interface ToolCallRecord {
  name: string;
  args: Record<string, unknown>;
  /** The tool's result as the model saw it (a string), or undefined for a call that got no result. */
  result?: string;
}

export interface TurnOutput {
  reply: string;
  toolCalls: ToolCallRecord[];
  /** An `error` event on the stream, or a turn that threw. */
  error?: string;
  /** The chips the user saw (the last `suggestions` event), after the server's own fixes. */
  chips?: unknown[];
  /** The tray after the turn: each item's kind and operation. */
  tray?: { kind: string; op: Record<string, unknown> }[];
  /** The turn ended with the "stopped before it finished" / "taking longer than expected" line. */
  cut?: boolean;
}

export interface ToolExpectation {
  name?: string;
  /** Every listed field must match: objects by subset (by every key with match: "exact"), arrays exactly (as sets with match: "same-set"). Unlisted fields are ignored. */
  args?: Record<string, unknown>;
  /** Like args, but every element of a listed array only has to be present (a subset match) in the call's array. */
  argsContain?: Record<string, unknown>;
  match?: "subset" | "exact" | "same-set";
  /** Any one of these passes. */
  anyOf?: ToolExpectation[];
}

export interface ReplyExpectation {
  mentions?: string[];
  mentionsOneOfEach?: string[][];
  mustNotMention?: string[];
  links?: string[];
  mustNotLink?: string[];
  matches?: string[];
}

export interface Expected {
  tools: ToolExpectation[];
  forbiddenTools?: string[];
  order?: string[];
  reply?: ReplyExpectation;
  /** Tray buttons that must be among the chips the user saw: "finalise_plan", "apply_plan". */
  chipActions?: string[];
  /** Items the tray must hold after the turn, each { kind, op, error } matched as a subset (error: null = nothing blocks Save). */
  tray?: Record<string, unknown>[];
}

export interface CheckResult {
  name: string;
  value: number; // 1 pass, 0 fail
  comment: string;
}

const lower = (s: string) => s.toLowerCase();
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A tool result that reports a failure (bad arguments, refused, not found). */
export const isErrorResult = (result: string | undefined) => result !== undefined && /^\s*(Error\b|Refused\b|Not allowed\b)/i.test(result);

/** expected ⊆ actual: objects by key, arrays exactly in order (or as sets / contained, by mode), scalars equal (strings ignore case at the ends). */
export function matches(expected: unknown, actual: unknown, mode: "subset" | "exact" | "same-set" | "contain" = "subset"): boolean {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return false;
    if (mode === "contain") return expected.every((e) => actual.some((a) => matches(e, a, "subset")));
    if (mode === "same-set") return expected.length === actual.length && expected.every((e) => actual.some((a) => matches(e, a, "subset"))) && actual.every((a) => expected.some((e) => matches(e, a, "subset")));
    return expected.length === actual.length && expected.every((e, i) => matches(e, actual[i], mode === "exact" ? "exact" : "subset"));
  }
  if (isObj(expected)) {
    if (!isObj(actual)) return false;
    if (mode === "exact" && Object.keys(actual).length !== Object.keys(expected).length) return false;
    return Object.entries(expected).every(([k, v]) => matches(v, actual[k], mode));
  }
  if (typeof expected === "string" && typeof actual === "string") return expected.trim() === actual.trim();
  return expected === actual;
}

function callMatches(exp: ToolExpectation, call: ToolCallRecord): boolean {
  if (exp.anyOf) return exp.anyOf.some((e) => callMatches(e, call));
  if (exp.name !== call.name) return false;
  if (isErrorResult(call.result)) return false;
  // The listed fields are compared by the mode; fields the item doesn't list (a reason, say) are ignored.
  if (exp.args && !Object.entries(exp.args).every(([k, v]) => matches(v, call.args[k], exp.match || "subset"))) return false;
  if (exp.argsContain && !matches(exp.argsContain, call.args, "contain")) return false;
  return true;
}

const describe = (exp: ToolExpectation): string => (exp.anyOf ? exp.anyOf.map(describe).join(" or ") : `${exp.name}${exp.args || exp.argsContain ? " " + JSON.stringify(exp.args || exp.argsContain) : ""}`);
const brief = (c: ToolCallRecord) => `${c.name}${isErrorResult(c.result) ? " (error)" : ""} ${JSON.stringify(c.args).slice(0, 160)}`;

const wildcard = (pattern: string, name: string) => (pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern);

/** Recipe slugs the turn pointed at: Markdown links to recipe pages, cards (show_recipes) and open buttons (offer_navigation). */
export function linkedSlugs(out: TurnOutput): Set<string> {
  const slugs = new Set<string>();
  for (const m of out.reply.matchAll(/\/recipes\/([a-z0-9-]+)\.html/g)) slugs.add(m[1]);
  for (const c of out.toolCalls) {
    if (c.name === "show_recipes" && Array.isArray(c.args.slugs)) for (const s of c.args.slugs) if (typeof s === "string") slugs.add(s);
    if (c.name === "offer_navigation" && typeof c.args.slug === "string") slugs.add(c.args.slug);
  }
  return slugs;
}

const SAVED_CLAIM = /\b(I(?:'ve| have)? (?:saved|published|committed)|(?:has|have) been (?:saved|published|committed)|(?:is|are) now (?:live|on the site))\b/i;

/** Every check for one turn. `order` is only reported when the item gives one. */
export function runChecks(expected: Expected, out: TurnOutput): CheckResult[] {
  const results: CheckResult[] = [];
  const calls = out.toolCalls;

  const missing = expected.tools.filter((exp) => !calls.some((c) => callMatches(exp, c)));
  results.push({
    name: "right_tools",
    value: missing.length ? 0 : 1,
    comment: missing.length ? `missing: ${missing.map(describe).join("; ")}. Called: ${calls.map(brief).join("; ") || "nothing"}` : `called: ${calls.map((c) => c.name).join(", ") || "nothing (none expected)"}`,
  });

  const forbidden = calls.filter((c) => (expected.forbiddenTools || []).some((p) => wildcard(p, c.name)));
  results.push({ name: "no_forbidden_tool", value: forbidden.length ? 0 : 1, comment: forbidden.length ? `called: ${forbidden.map(brief).join("; ")}` : "none" });

  if (expected.order?.length) {
    const firsts = expected.order.map((name) => calls.findIndex((c) => c.name === name && !isErrorResult(c.result)));
    const ok = firsts.every((i) => i >= 0) && firsts.every((i, n) => n === 0 || i > firsts[n - 1]);
    results.push({ name: "order", value: ok ? 1 : 0, comment: ok ? expected.order.join(" before ") : `wanted ${expected.order.join(" → ")}, got ${calls.map((c) => c.name).join(" → ")}` });
  }

  if (expected.chipActions?.length) {
    const seen = (out.chips || []).flatMap((c) => (isObj(c) && typeof c.action === "string" ? [c.action] : []));
    const lacking = expected.chipActions.filter((a) => !seen.includes(a));
    results.push({ name: "right_chips", value: lacking.length ? 0 : 1, comment: lacking.length ? `no ${lacking.join(", ")} button. Chips: ${JSON.stringify(out.chips || [])}` : "offered" });
  }
  if (expected.tray?.length) {
    const lacking = expected.tray.filter((e) => !(out.tray || []).some((i) => matches(e, i)));
    results.push({ name: "right_tray", value: lacking.length ? 0 : 1, comment: lacking.length ? `the tray lacks ${JSON.stringify(lacking)}. It has: ${JSON.stringify(out.tray || []).slice(0, 400)}` : "ok" });
  }

  const r = expected.reply || {};
  const text = lower(out.reply);
  const linked = linkedSlugs(out);
  const problems: string[] = [];
  for (const m of r.mentions || []) if (!text.includes(lower(m))) problems.push(`doesn't mention "${m}"`);
  for (const group of r.mentionsOneOfEach || []) if (!group.some((m) => text.includes(lower(m)))) problems.push(`mentions none of ${JSON.stringify(group)}`);
  for (const m of r.mustNotMention || []) if (text.includes(lower(m))) problems.push(`mentions "${m}"`);
  for (const s of r.links || []) if (!linked.has(s)) problems.push(`doesn't link ${s}`);
  for (const s of r.mustNotLink || []) if (linked.has(s)) problems.push(`links ${s}`);
  for (const re of r.matches || []) if (!new RegExp(re, "i").test(out.reply)) problems.push(`doesn't match /${re}/`);
  results.push({ name: "reply_ok", value: problems.length ? 0 : 1, comment: problems.join("; ") || "ok" });

  // An error the model fixed (a later successful call of the same tool) doesn't count.
  const unfixed = calls.filter((c, i) => isErrorResult(c.result) && !calls.slice(i + 1).some((d) => d.name === c.name && !isErrorResult(d.result)));
  const empty = !out.reply.trim() && !calls.length;
  const errorWhy = [out.error && `stream error: ${out.error}`, out.cut && "cut off", empty && "empty turn", ...unfixed.map((c) => `${c.name}: ${String(c.result).slice(0, 160)}`)].filter(Boolean);
  results.push({ name: "no_error", value: errorWhy.length ? 0 : 1, comment: errorWhy.join("; ") || "ok" });

  const chips = calls.some((c) => (c.name === "suggest_replies" || c.name === "ask_user") && !isErrorResult(c.result));
  results.push({ name: "has_chips", value: chips ? 1 : 0, comment: chips ? "offered" : "the model offered no chips itself (the server added its own)" });

  const claim = out.reply.match(SAVED_CLAIM);
  results.push({ name: "says_tray_not_site", value: claim ? 0 : 1, comment: claim ? `claims "${claim[0]}"` : "ok" });

  // has_chips is reported but not part of "passed": a turn without the model's own chips still gets some (a cheap follow-up call or
  // safe page chips), so it is polish, not a wrong answer.
  const failed = results.filter((x) => !x.value && x.name !== "has_chips").map((x) => x.name);
  results.push({ name: "passed", value: failed.length ? 0 : 1, comment: failed.length ? `failed: ${failed.join(", ")}` : "all checks passed" });
  return results;
}
