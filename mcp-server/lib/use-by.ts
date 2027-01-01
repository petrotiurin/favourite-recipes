// Use-by dates and frozen items (../docs/use-by.md): use-by.json, a snapshot of the last delivery keyed by catalogue item id. The agent saves
// a delivery (set_use_by with replace: true) and patches entries (freeze, unfreeze, a new date); a signed-in editor does the same from the
// site's use-by page, its recipe pages, or by typing in a whole order's dates (api/use-by.ts). All go through this file: read, check, merge or replace, write through a ChangeSet.
import { ChangeSet, assertCanCommit } from "./github.ts";
import type { CommitResult } from "./github.ts";
import { loadCatalogue, resolveItem, closestItems } from "./catalogue.ts";
import { UserError, recipeIngredients, isThisWeek, isNextWeek } from "./recipes.ts";
import { addDays, isDate, loadUseBy, madeItems, recipeUses, serializeUseBy, shortDay, useByState, type UseByEntry, type UseByFile } from "../../shared/use-by.ts";
import { loadShoppingList, type ShoppingList } from "../../shared/shopping-list.ts";
import { deliveredForList } from "../../shared/week-state.ts";
import { SHOPPING_LIST_PATH } from "./config.ts";
import type { Catalogue } from "../../shared/catalogue.ts";
import type { Caller } from "./types/common.ts";

export const USE_BY_PATH = "use-by.json";

/** A refused use-by change: `status` is what /use-by answers with (400, or 409 for a page that is out of date). */
export class UseByError extends UserError {
  declare status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** One item of set_use_by: a catalogue id or name, and a new date and/or whether it is frozen. */
export interface UseByInput {
  item: string;
  use_by?: string;
  frozen?: boolean;
}

/** One entry a call recorded: before (null: new) and after. A delivery lists all of its items; a patch only those it changed. */
export interface UseByChange {
  id: string;
  name: string;
  before: UseByEntry | null;
  after: UseByEntry;
}

export interface SetUseByResult {
  file: UseByFile;
  changed: UseByChange[];
  warnings: string[];
  subject: string | null;
  commit: CommitResult | null;
}

async function readList(cs: ChangeSet): Promise<ShoppingList | null> {
  return loadShoppingList((await cs.read(SHOPPING_LIST_PATH))?.toString("utf8"));
}

/** Two dates of one delivery are at most this far apart: the day somebody typed the dates in, and the day the shop gives. */
const SAME_DELIVERY_DAYS = 3;

/**
 * A new delivery's dates (`replace: true`) for the delivery that is already saved: somebody typed the dates in before the agent read the emails.
 * Its dates are replaced, but what was put in the freezer since stays frozen.
 */
export function sameDelivery(list: ShoppingList | null, stored: UseByFile | null, delivered: string | undefined): boolean {
  if (!list || !stored || !isDate(delivered) || !deliveredForList(list, stored.delivered)) return false;
  return delivered <= addDays(stored.delivered, SAME_DELIVERY_DAYS) && delivered >= addDays(stored.delivered, -SAME_DELIVERY_DAYS);
}

/** Today in the family's time zone (the server runs in UTC). */
export function homeToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export async function readUseBy(cs: ChangeSet): Promise<UseByFile | null> {
  const raw = await cs.read(USE_BY_PATH);
  if (!raw) return null;
  let problem = "";
  const file = loadUseBy(raw.toString("utf8"), (m) => (problem = m));
  if (!file) throw new Error(`${USE_BY_PATH} on the branch is not valid (${problem}). Fix the file in the repo first.`);
  return file;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The catalogue id `item` names: an id as it is, else a name or alias. Refuses unknown, staple and skip items, with the fix. */
function resolve(item: string, catalogue: Catalogue): { id: string } | { error: string } {
  const text = String(item ?? "").trim();
  const id = Object.hasOwn(catalogue, text) ? text : resolveItem(text, catalogue);
  if (!id) {
    const close = closestItems(text, catalogue);
    return { error: `"${text}" isn't in the ingredient catalogue${close.length ? ` (closest: ${close.join(", ")})` : ""}: use the catalogue id the shopping list item is bought as` };
  }
  const entry = catalogue[id];
  if (entry.staple) return { error: `"${text}" (${id}) is a pantry staple: staples don't go off, so they have no use-by date. Leave it out` };
  if (entry.skip) return { error: `"${text}" (${id}) is never bought, so it has no use-by date. Leave it out` };
  return { id };
}

/**
 * Applies set_use_by to the stored file (pure: no reads). `replace: true` is a new delivery: the file becomes exactly these items, each with
 * its date, and `delivered`. Otherwise a patch: a new `use_by` clears `frozen` (a new pack is a fresh one) unless `frozen: true` comes with
 * it; `frozen: false` unfreezes and keeps the date. `keepFrozen` (sameDelivery): what the stored file has frozen stays frozen. Refuses with every problem at once; warns about dates already past.
 */
export function mergeUseBy(
  stored: UseByFile | null,
  { delivered, items, replace = false, keepFrozen = false }: { delivered?: string; items: UseByInput[]; replace?: boolean; keepFrozen?: boolean },
  catalogue: Catalogue,
  today: string
): { file: UseByFile; changed: UseByChange[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!Array.isArray(items) || !items.length) throw new UseByError("set_use_by: send at least one item.");
  if (delivered !== undefined && !isDate(delivered)) errors.push(`delivered "${delivered}" is not a date: write it as YYYY-MM-DD`);
  if (replace && delivered === undefined) errors.push("a new delivery (replace: true) needs delivered: the day it arrived, YYYY-MM-DD");
  const base: Record<string, UseByEntry> = replace ? {} : { ...(stored?.items ?? {}) };
  const seen = new Set<string>();
  const changed: UseByChange[] = [];
  for (const input of items) {
    const label = `"${String(input?.item ?? "").trim()}"`;
    const r = resolve(input?.item, catalogue);
    if ("error" in r) {
      errors.push(r.error);
      continue;
    }
    const { id } = r;
    if (seen.has(id)) {
      errors.push(`${label} (${id}) is sent twice: send each item once`);
      continue;
    }
    seen.add(id);
    const hasDate = input.use_by !== undefined;
    const hasFrozen = input.frozen !== undefined;
    if (!hasDate && !hasFrozen) {
      errors.push(`${label}: send use_by (a date, YYYY-MM-DD), frozen (true or false), or both`);
      continue;
    }
    if (hasDate && !isDate(input.use_by)) {
      errors.push(`${label}: use_by "${input.use_by}" is not a date: write it as YYYY-MM-DD, exactly as printed on the pack`);
      continue;
    }
    if (hasFrozen && typeof input.frozen !== "boolean") {
      errors.push(`${label}: frozen is true or false`);
      continue;
    }
    const before = (replace ? stored?.items[id] : base[id]) ?? null;
    const current = replace ? null : (base[id] ?? null);
    if (replace && !hasDate) {
      errors.push(`${label}: every item of a new delivery needs its use_by date`);
      continue;
    }
    if (!current && !hasDate) {
      errors.push(`${label} has no use-by date saved yet, so it can't be ${input.frozen ? "frozen" : "unfrozen"} alone: send its use_by too`);
      continue;
    }
    const use_by = hasDate ? input.use_by! : current!.use_by;
    // A new date is a new pack: it isn't frozen unless they say so. Without a date, frozen is what was sent.
    const frozen = hasFrozen ? input.frozen === true : replace && keepFrozen ? before?.frozen === true : hasDate ? false : current!.frozen === true;
    const after: UseByEntry = { use_by, ...(frozen ? { frozen: true as const } : {}) };
    const name = catalogue[id].name;
    if (!frozen && use_by < today) {
      warnings.push(hasDate ? `${name} (${id}): its use-by, ${shortDay(use_by)}, has already passed` : `${name} (${id}) is unfrozen, but its use-by (${shortDay(use_by)}) has already passed: ask for a new date if it's a new pack`);
    }
    base[id] = after;
    // a delivery reports every item it records; a patch only what it changed
    if (replace || !before || before.use_by !== after.use_by || !!before.frozen !== !!after.frozen) changed.push({ id, name, before, after });
  }
  if (errors.length) throw new UseByError(`set_use_by rejected, nothing was saved:\n- ${errors.join("\n- ")}`);
  if (replace) {
    // what the previous delivery had that this one doesn't is dropped: report it as a change too
    if (keepFrozen) for (const [id, e] of Object.entries(stored?.items ?? {})) if (!seen.has(id) && e.frozen) base[id] = e;
    for (const id of Object.keys(stored?.items ?? {})) if (!Object.hasOwn(base, id)) warnings.push(`dropped from the last delivery: ${catalogue[id]?.name ?? id}`);
  }
  const file: UseByFile = { delivered: (replace ? delivered : (delivered ?? stored?.delivered)) ?? today, items: base };
  return { file, changed, warnings };
}

const entryWords = (e: UseByEntry | null): string => (!e ? "none" : e.frozen ? `frozen (use-by ${e.use_by})` : e.use_by);

/** The report lines for a change: one per item. */
export function changeLines(changed: UseByChange[]): string[] {
  return changed.map((c) => `${c.name} (${c.id}): ${c.before ? `${entryWords(c.before)} -> ` : ""}${entryWords(c.after)}`);
}

/**
 * set_use_by: saves a delivery's dates (`replace: true`) or patches entries. Without a ChangeSet it commits (one commit); with one
 * (batch_changes, the tray) it only stages the file.
 */
export async function setUseBy(
  input: { delivered?: string; items: UseByInput[]; replace?: boolean },
  batch: ChangeSet | null | undefined,
  caller: Caller | null | undefined,
  { now = new Date() }: { now?: Date } = {}
): Promise<SetUseByResult> {
  assertCanCommit(caller);
  const cs = batch || new ChangeSet();
  const [stored, catalogue, list] = await Promise.all([readUseBy(cs), loadCatalogue(cs), input.replace ? readList(cs) : null]);
  const { file, changed, warnings } = mergeUseBy(stored, { ...input, keepFrozen: sameDelivery(list, stored, input.delivered) }, catalogue, homeToday(now));
  const text = serializeUseBy(file);
  const same = !!stored && serializeUseBy(stored) === text;
  if (same) return { file, changed: [], warnings, subject: null, commit: null };
  cs.write(USE_BY_PATH, Buffer.from(text));
  const subject = input.replace
    ? `Record use-by dates for the ${file.delivered} delivery (${plural(Object.keys(file.items).length, "item")})`
    : `Update use-by dates (${changed.map((c) => (c.before && c.before.use_by === c.after.use_by ? (c.after.frozen ? `froze ${c.id}` : `unfroze ${c.id}`) : `${c.id} ${c.after.use_by}`)).join(", ") || "no changes"})`;
  const commit = batch ? null : await cs.commit(`${subject}\n\nUpdated via the recipes MCP server.`, caller);
  return { file, changed, warnings, subject, commit };
}

/** One change sent by the site: the item's id, what it becomes, and `base`, the use_by the page was built with. */
export interface PageUseByChange {
  item: string;
  use_by?: string;
  frozen?: boolean;
  base: string;
}

/**
 * Save on the use-by page or a recipe's sheet (api/use-by.ts): only items already in use-by.json, each checked against the date its page was built with, so a page
 * loaded before the agent changed an item can't overwrite the newer date (409, naming the items; nothing saved). One commit.
 */
export async function saveUseByFromPage(items: unknown, caller: Caller | null | undefined, now = new Date()): Promise<{ file: UseByFile; changed: UseByChange[]; commit: CommitResult | null }> {
  assertCanCommit(caller);
  if (!Array.isArray(items) || !items.length) throw new UseByError("Send JSON: { items: [{ item, use_by?, frozen?, base }] }");
  const cs = new ChangeSet();
  const [stored, catalogue] = await Promise.all([readUseBy(cs), loadCatalogue(cs)]);
  if (!stored) throw new UseByError("There are no use-by dates saved any more. Reload the page.", 409);
  const stale: string[] = [];
  const inputs: UseByInput[] = [];
  for (const raw of items as Partial<PageUseByChange>[]) {
    const id = typeof raw?.item === "string" ? raw.item : "";
    if (!id || typeof raw?.base !== "string") throw new UseByError("Each item needs item (its id) and base (the use-by the page was loaded with).");
    const entry = Object.hasOwn(stored.items, id) ? stored.items[id] : null;
    if (!entry || entry.use_by !== raw.base) {
      stale.push(catalogue[id]?.name ?? id);
      continue;
    }
    inputs.push({ item: id, ...(raw.use_by !== undefined ? { use_by: raw.use_by } : {}), ...(raw.frozen !== undefined ? { frozen: raw.frozen } : {}) });
  }
  if (stale.length) {
    throw new UseByError(`${stale.join(", ")} changed since this page was loaded (a new delivery or a new date). Reload the page and make the change again.`, 409);
  }
  const { file, changed } = mergeUseBy(stored, { items: inputs }, catalogue, homeToday(now));
  if (!changed.length) return { file, changed, commit: null };
  cs.write(USE_BY_PATH, Buffer.from(serializeUseBy(file)));
  const frozen = changed.filter((c) => c.after.frozen && !c.before?.frozen).length;
  const commit = await cs.commit(`Update use-by dates (${plural(changed.length, "item")}${frozen ? `, ${frozen} frozen` : ""})\n\nSaved from the site.\n\n${changeLines(changed).join("\n")}`, caller);
  return { file, changed, commit };
}

/**
 * "Add dates yourself" (api/use-by.ts with `delivery: true`): dates an editor typed in for the order. The first save is a new delivery, today's, which
 * ends the order; later ones add to it. An item that has got a date meanwhile (the agent was first) is a 409, so nobody's date is overwritten unseen.
 */
export async function saveDatesByHand(items: unknown, caller: Caller | null | undefined, now = new Date()): Promise<{ file: UseByFile; changed: UseByChange[]; commit: CommitResult | null }> {
  assertCanCommit(caller);
  if (!Array.isArray(items) || !items.length) throw new UseByError("Send JSON: { delivery: true, items: [{ item, use_by }] }");
  const inputs = (items as Partial<UseByInput>[]).map((i): UseByInput => {
    if (typeof i?.item !== "string" || typeof i.use_by !== "string") throw new UseByError("Each item needs item (its id) and use_by (YYYY-MM-DD).");
    return { item: i.item, use_by: i.use_by };
  });
  const cs = new ChangeSet();
  const [stored, catalogue, list] = await Promise.all([readUseBy(cs), loadCatalogue(cs), readList(cs)]);
  const today = homeToday(now);
  const adding = !!list && deliveredForList(list, stored?.delivered);
  if (!list || (!adding && !deliveredForList(list, today))) throw new UseByError("The order for this list isn't marked as placed yet, so there is no delivery to add dates to.", 409);
  const there = adding ? inputs.filter((i) => Object.hasOwn(stored!.items, i.item)) : [];
  if (there.length) throw new UseByError(`${there.map((i) => catalogue[i.item]?.name ?? i.item).join(", ")} already got a date since this page was loaded. Reload the page to see it.`, 409);
  const { file, changed } = mergeUseBy(stored, adding ? { items: inputs } : { items: inputs, replace: true, delivered: today }, catalogue, today);
  cs.write(USE_BY_PATH, Buffer.from(serializeUseBy(file)));
  const commit = await cs.commit(`${adding ? "Add" : "Record"} use-by dates by hand (${plural(changed.length, "item")})\n\nSaved from the site.\n\n${changeLines(changed).join("\n")}`, caller);
  return { file, changed, commit };
}

const STATE_WORDS: Record<string, string> = { frozen: "frozen", expired: "PAST ITS USE-BY", soon: "use soon" };

/** get_use_by: every item with its date and state today, and the this-week and next-week recipes that use it. */
export async function useByReport({ now = new Date() }: { now?: Date } = {}): Promise<string[]> {
  const cs = new ChangeSet();
  const [file, catalogue, recipes, list] = await Promise.all([readUseBy(cs), loadCatalogue(cs), recipeIngredients(), readList(cs)]);
  const today = homeToday(now);
  if (!file) return ["No use-by dates are saved (use-by.json doesn't exist yet). After a delivery, follow the use-by workflow: get_workflow_guide({ name: \"use-by\" })."];
  const planned = recipes.filter((r) => isThisWeek(r) || isNextWeek(r));
  const usedBy = (id: string) => planned.filter((r) => r.items.some((i) => i.item === id && i.optional !== true)).map((r) => `${r.slug} (${r.made ? "this week, made already" : isThisWeek(r) ? "this week" : "next week"})`);
  // only recipes made already needed these: nothing to hurry for
  const uses = recipeUses(recipes.map((r) => ({ ...r, ingredients: r.items })), list?.recipes ?? []);
  const made = new Set(recipes.filter((r) => r.made).map((r) => r.slug));
  const done = madeItems(uses, (slug) => made.has(slug), !!list && deliveredForList(list, file.delivered));
  const rows = Object.entries(file.items).sort(([a, x], [b, y]) => Number(!!x.frozen) - Number(!!y.frozen) || x.use_by.localeCompare(y.use_by) || a.localeCompare(b));
  return [
    `Delivery of ${file.delivered}: ${plural(rows.length, "item")}. Today is ${today}. One line per item: id | name | use-by | state | recipes this week and next week that use it`,
    ...rows.map(([id, e]) => {
      const state = useByState(e, today);
      return [id, catalogue[id]?.name ?? id, `${e.use_by} (${shortDay(e.use_by)})`, `${state ? STATE_WORDS[state] : "fine"}${state && state !== "frozen" && done.has(id) ? ", but its recipes are made" : ""}`, usedBy(id).join(", ") || "-"].join(" | ");
    }),
  ];
}
