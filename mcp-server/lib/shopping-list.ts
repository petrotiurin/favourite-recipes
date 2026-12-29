import { ChangeSet, assertCanCommit } from "./github.ts";
import type { CommitResult } from "./github.ts";
import { listRecipes, isNextWeek, bookIngredients } from "./recipes.ts";
import { loadCatalogue, shopAmount, SECTIONS, CatalogueError } from "./catalogue.ts";
import { config, SHOPPING_LIST_PATH } from "./config.ts";
import { cached } from "./cache.ts";
import { createHash } from "node:crypto";
import { sameIngredient } from "./ingredient-match.ts";
import { BASE_SERVINGS, DEFAULT_SERVINGS, parseQuantity, neededAmount as exactNeededAmount, loadShoppingList } from "../../shared/shopping-list.ts";
import type { Plan } from "../../shared/shopping-list.ts";
import { idsByName, loadAtHome, serializeAtHome } from "../../shared/at-home.ts";
import { deliveredForList, homeDay, weekState } from "../../shared/week-state.ts";
import { isDate, shortDay, type UseByFile } from "../../shared/use-by.ts";
import { homeToday, readUseBy } from "./use-by.ts";
import type { Catalogue } from "../../shared/catalogue.ts";
import type { Caller, Now } from "./types/common.ts";
import type { BookRecipe, ListRow } from "./types/recipe.ts";
import type {
  BuiltList,
  ListEdit,
  ListStatus,
  OptionalAnswers,
  OptionalItem,
  UnmeasuredRecipe,
  Remaining,
  ReviewFlag,
  Section,
  Servings,
  ShoppingItem,
  ShoppingList,
  ShoppingRow,
  BuiltSection,
  ShoppingSectionInput,
  StaleEdit,
  StockItem,
  StockUpdate,
  StoredShoppingList,
} from "./types/shopping.ts";

// The shopping list is for NEXT WEEK's recipes (`next: true`). The agent combines their
// ingredients itself; this module only validates and stores the result as shopping-list.json
// at the repo root, which build.js turns into shopping-list.html. The file records which
// recipes it was built from. The site shows the saved list until a new one is saved: after
// the switch (start_next_week) those recipes are this week's and the list stays, so it
// covers this week until next week is planned and a new list saved (keep in sync with
// loadShoppingList in shared/shopping-list.ts, which the site reads it with too).

export const shoppingPageUrl = () => `${config.siteUrl}/shopping-list.html`;

// Every quantity on the list is written for BASE_SERVINGS of each recipe. The list also stores
// `servings` (slug -> how many people each recipe is cooked for this week, set by the agent):
// the page opens on that plan and rescales each recipe's share of every item. A recipe without
// a planned value gets DEFAULT_SERVINGS. Both constants, parseQuantity and the maths of neededAmount are in shared/shopping-list.ts.
export { BASE_SERVINGS, DEFAULT_SERVINGS, parseQuantity };
export const MAX_SERVINGS = 12;

export class ShoppingListError extends Error {}

// Kitchen measures the shopping list must not use: the agent converts them to g / ml / counts (recipes keep theirs).
const KITCHEN_MEASURE = /\b(tbsps?|tsps?|tablespoons?|teaspoons?|cups?|oz|ounces?|lbs?|pounds?|heaped|pinch(es)?|handfuls?)\b/i;

export function validateSections(sections: ShoppingSectionInput[] | undefined) {
  const errors: string[] = [];
  if (!sections?.length) errors.push("sections: at least one section is required");
  const seen = new Map<string, string>();
  (sections || []).forEach((s, i) => {
    if (!s.name?.trim()) errors.push(`sections[${i}]: name is required (e.g. "Fresh produce")`);
    if (!s.items?.length) errors.push(`sections[${i}] "${s.name}": at least one item is required`);
    (s.items || []).forEach((item, j) => {
      if (item.quantity && KITCHEN_MEASURE.test(item.quantity)) {
        errors.push(`"${item.name}": quantity "${item.quantity}" uses a kitchen measure: convert it to g or ml (or a count) and add the amounts into ONE number`);
      } else if (item.quantity && item.quantity.includes("+")) {
        errors.push(`"${item.name}": quantity "${item.quantity}" mixes amounts: add them up into one number in one unit`);
      }
      const key = item.name?.trim().toLowerCase();
      if (!key) {
        errors.push(`sections[${i}].items[${j}]: name is required`);
      } else if (seen.has(key)) {
        errors.push(`"${item.name}" is listed twice (${seen.get(key)} and "${s.name}"): combine it into one line with the total quantity`);
      } else {
        seen.set(key, `"${s.name}"`);
      }
    });
  });
  if (errors.length) throw new ShoppingListError(`Shopping list rejected:\n- ${errors.join("\n- ")}`);
}

/**
 * Every item names the next-week recipes it is for (`recipes`: slugs), so the page can show which
 * dish each ingredient goes into. Each slug must be a next-week recipe, and every next-week recipe
 * must have at least one item (a recipe with nothing on the list was most likely left out).
 */
export function validateItemRecipes(sections: ShoppingSectionInput[], nextSlugs: string[]) {
  const next = new Set(nextSlugs);
  const used = new Set<string>();
  const errors: string[] = [];
  for (const s of sections) {
    for (const item of s.items) {
      if (!item.recipes?.length) {
        errors.push(`"${item.name}": recipes is required: the slugs of the next-week recipes it is for`);
        continue;
      }
      for (const slug of item.recipes) {
        if (next.has(slug)) used.add(slug);
        else errors.push(`"${item.name}": "${slug}" is not a next-week recipe (next week: ${[...next].join(", ")})`);
      }
      errors.push(...amountErrors(item));
    }
  }
  const missing = [...next].filter((slug) => !used.has(slug));
  if (missing.length && !errors.length) {
    errors.push(`no item is for ${missing.join(", ")}: every next-week recipe's ingredients must be on the list, each item naming its recipes`);
  }
  if (errors.length) throw new ShoppingListError(`Shopping list rejected:\n- ${errors.join("\n- ")}`);
}

/**
 * An item for several recipes says how much of its (2-serving) quantity each one needs
 * (`amounts`: slug -> number in the item's unit), so the page can scale each recipe on its own.
 * They must add up to the quantity. A one-recipe item doesn't need it.
 */
function amountErrors(item: ShoppingSectionInput["items"][number]): string[] {
  const slugs = [...new Set(item.recipes)];
  const q = parseQuantity(item.quantity);
  const example = `e.g. amounts: { ${slugs.slice(0, 2).map((s, i) => `"${s}": ${i ? 1 : 2}`).join(", ")} }`;
  const amounts = item.amounts;
  if (!amounts || !Object.keys(amounts).length) {
    return slugs.length > 1 && q
      ? [`"${item.name}": amounts is required for an item with several recipes: how much of "${item.quantity}" (2 servings) each recipe needs, in the same unit, ${example}`]
      : [];
  }
  if (!q) return [`"${item.name}": amounts needs a quantity that is one number (and unit), e.g. "400g" or "3"`];
  const keys = Object.keys(amounts);
  const errors: string[] = [];
  const extra = keys.filter((k) => !slugs.includes(k));
  const missing = slugs.filter((k) => !keys.includes(k));
  if (extra.length || missing.length) {
    errors.push(`"${item.name}": amounts must have exactly the item's recipes (${slugs.join(", ")})${missing.length ? `, missing ${missing.join(", ")}` : ""}${extra.length ? `, not in recipes: ${extra.join(", ")}` : ""}`);
  }
  if (keys.some((k) => !(amounts[k] > 0))) errors.push(`"${item.name}": every amount must be a positive number`);
  const total = keys.reduce((n, k) => n + (Number(amounts[k]) || 0), 0);
  if (!errors.length && Math.abs(total - q.amount) > Math.max(0.05, q.amount * 0.01)) {
    errors.push(`"${item.name}": amounts add up to ${round(total)}, but quantity is "${item.quantity}": they must match`);
  }
  return errors;
}

const round = (n: number): number => Math.round(n * 100) / 100;

/** The planned servings for each of `slugs`: the given ones, else what `previous` planned, else DEFAULT_SERVINGS. */
export function resolveServings(slugs: Iterable<string>, given: Servings = {}, previous: Servings | null = {}): Servings {
  return Object.fromEntries([...slugs].sort().map((slug) => [slug, given[slug] ?? previous?.[slug] ?? DEFAULT_SERVINGS]));
}

export function validateServings(servings: Servings | undefined, allowed: Iterable<string>, what: string) {
  const ok = new Set(allowed);
  const errors = Object.entries(servings || {}).flatMap(([slug, n]) => [
    ...(ok.has(slug) ? [] : [`servings: "${slug}" is not ${what} (${[...ok].join(", ")})`]),
    ...(Number.isInteger(n) && n >= 1 && n <= MAX_SERVINGS ? [] : [`servings: "${slug}" must be a whole number from 1 to ${MAX_SERVINGS}`]),
  ]);
  if (errors.length) throw new ShoppingListError(`Servings rejected:\n- ${errors.join("\n- ")}`);
}

/** The stored file from validated sections: dates it, records the recipes and the plan, tidies every item. */
export function assembleShoppingList(sections: ShoppingSectionInput[], slugs: string[], now = new Date(), servings: Servings = resolveServings(slugs), optional: OptionalAnswers = {}): StoredShoppingList {
  return {
    updated: now.toISOString().slice(0, 10),
    recipes: [...slugs].sort(),
    servings,
    ...(Object.keys(optional).length ? { optional } : {}),
    sections: sections.map((s) => ({
      name: s.name.trim(),
      items: s.items.map((item) => {
        const recipes = [...new Set(item.recipes || [])];
        const given = item.amounts;
        const amounts = recipes.length > 1 && given ? Object.fromEntries(recipes.map((slug) => [slug, typeof given[slug] === "number" ? round(given[slug]) : null])) /* null: that recipe gives no amount */ : null;
        return {
          name: item.name.trim(),
          ...(item.quantity?.trim() ? { quantity: item.quantity.trim() } : {}),
          ...(item.note?.trim() ? { note: item.note.trim() } : {}),
          ...(recipes.length ? { recipes } : {}),
          ...(amounts ? { amounts } : {}),
        };
      }),
    })),
  };
}

export const serializeShoppingList = (list: ShoppingList): string => `${JSON.stringify(list, null, 2)}\n`;

// --- Stocktake: what's already at home -------------------------------------------------------------
// Saved from the shopping page's kitchen check by a signed-in editor (api/stocktake.ts). Each item may carry
// `have`: true (got enough of it) or a number (that much at home, in the item's own unit, e.g. 2 of
// "4" lemons or 150 of "400g" rice). `have` is an absolute amount, so it isn't rescaled with the
// servings selector. A new list from update_shopping_list starts without a stocktake. `stocktake` (the time) says the kitchen was checked, which only the
// page's Done does: single items recorded from the chat set their `have` without it (docs/guided-week.md).
export const AT_HOME_PATH = "data/at-home.json";

export class StocktakeError extends ShoppingListError {
  declare status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const itemKey = (item: { name?: unknown; quantity?: unknown } | null | undefined): string => `${String(item?.name ?? "").trim().toLowerCase()}\n${String(item?.quantity ?? "").trim()}`;

/** slug -> planned servings for every recipe the list covers (DEFAULT_SERVINGS where it has none, e.g. older lists). */
export const planOf = (list: Pick<ShoppingList, "recipes" | "servings"> | null | undefined): Servings => resolveServings(list?.recipes || [], list?.servings || {});

/** How much of an item the plan needs (shared/shopping-list.ts), rounded to 2 decimals: null without an amount. */
export function neededAmount(item: ShoppingItem, plan: Plan): number | null {
  const need = exactNeededAmount(item, plan);
  return need === null ? null : round(need);
}

/** What's left to buy for one item at the planned servings: { status: "buy" | "partial" | "home", need, remaining }. */
export function remainingFor(item: ShoppingItem, plan: Plan = {}): Remaining {
  const need = neededAmount(item, plan);
  if (item.have === true) return { status: "home", need, remaining: 0 };
  if (typeof item.have !== "number" || need === null) return { status: "buy", need, remaining: need };
  const remaining = round(need - item.have);
  return remaining > 0 ? { status: "partial", need, remaining } : { status: "home", need, remaining: 0 };
}

/**
 * Applies a stocktake sent by the page. `items` must be exactly the stored list's items (name +
 * quantity), so a page loaded before the agent replaced the list can't write onto the new one. `now`: when the kitchen was checked; null records
 * the items and leaves the list's `stocktake` as it is.
 */
export function applyStocktake(list: ShoppingList | null | undefined, items: unknown, now: Date | null = new Date()): ShoppingList {
  if (!list?.sections?.length) throw new StocktakeError("There is no shopping list to save a stocktake for.", 409);
  if (!Array.isArray(items)) throw new StocktakeError("items must be an array.");
  const sentItems: StockItem[] = items;
  const sent = new Map(sentItems.map((i) => [itemKey(i), i]));
  const stored = list.sections.flatMap((s) => s.items);
  if (sent.size !== items.length || sent.size !== stored.length || stored.some((i) => !sent.has(itemKey(i)))) {
    throw new StocktakeError("The shopping list has changed since this page was loaded. Reload the page and check the kitchen again.", 409);
  }
  const errors: string[] = [];
  const sections = list.sections.map((s) => ({
    ...s,
    items: s.items.map(({ have: _old, ...item }): ShoppingItem => {
      const have = sent.get(itemKey(item))!.have;
      if (have === undefined || have === false || have === 0) return item;
      if (have === true) return { ...item, have };
      if (typeof have !== "number" || !Number.isFinite(have) || have < 0) {
        errors.push(`"${item.name}": have must be true or a positive number`);
      } else if (!parseQuantity(item.quantity)) {
        errors.push(`"${item.name}" has no amount, so it can only be marked as at home (have: true)`);
      }
      return { ...item, have: Math.round(have * 100) / 100 };
    }),
  }));
  if (errors.length) throw new StocktakeError(`Stocktake rejected:\n- ${errors.join("\n- ")}`);
  return { ...list, ...(now ? { stocktake: now.toISOString() } : {}), sections };
}

/** A fingerprint of the list's items (name + quantity): what a staged stocktake was made against. */
export const listSignature = (list: ShoppingList | null | undefined): string => createHash("sha1").update(JSON.stringify((list?.sections || []).flatMap((s) => s.items).map(itemKey))).digest("hex").slice(0, 16);

/**
 * Resolves what the user said is at home ({ name, have: true | amount | false/0 to clear }) against the stored list's items: the name as written
 * (any case), else the one item it is the same ingredient as. Returns the list's whole item set with those `have`s changed (the shape
 * applyStocktake wants), and what changed.
 */
export function mergeStocktake(list: ShoppingList | null | undefined, updates: unknown): { items: StockItem[]; changed: StockItem[] } {
  if (!list?.sections?.length) throw new StocktakeError("There is no shopping list to record what's at home against.", 409);
  const stored = list.sections.flatMap((s) => s.items);
  const changed = new Map<ShoppingItem, boolean | number | undefined>(); // item -> have
  const unknown: string[] = [];
  for (const u of (Array.isArray(updates) ? updates : []) as (StockUpdate | null | undefined)[]) {
    const name = String(u?.name ?? "").trim();
    const exact = stored.filter((i) => i.name.trim().toLowerCase() === name.toLowerCase());
    const close = exact.length ? exact : stored.filter((i) => sameIngredient(i.name, name));
    if (close.length !== 1) unknown.push(close.length ? `"${name}" matches several items (${close.map((i) => i.name).join(", ")}): use the exact name` : `"${name}"`);
    else changed.set(close[0], u!.have);
  }
  if (unknown.length) throw new StocktakeError(`Not on the shopping list: ${unknown.join(", ")}. The list's items are: ${stored.map((i) => i.name).join(", ")}.`);
  const items = stored.map((i) => ({ name: i.name, quantity: i.quantity, have: changed.has(i) ? changed.get(i) : i.have }));
  return { items, changed: [...changed].map(([i, have]) => ({ name: i.name, quantity: i.quantity, have })) };
}

/**
 * Remembers the answers for the next kitchen check's guess (data/at-home.json, shared/at-home.ts), by catalogue id. Items whose name isn't in the
 * catalogue are left out.
 */
async function rememberAtHome(cs: ChangeSet, items: readonly { name: string; have?: boolean | number }[], now: Date): Promise<void> {
  const [raw, catalogue] = await Promise.all([cs.read(AT_HOME_PATH), loadCatalogue(cs)]);
  const memory = loadAtHome(raw?.toString("utf8"), (m) => console.warn(m));
  const ids = idsByName(catalogue);
  const on = homeToday(now);
  for (const { name, have } of items) {
    const id = ids.get(name.trim().toLowerCase());
    if (id) memory[id] = { have: have || false, on };
  }
  cs.write(AT_HOME_PATH, Buffer.from(serializeAtHome(memory)));
}

/**
 * Records what's at home (a partial update by item name) on the stored list: the same validation as the page's stocktake (applyStocktake).
 * It is a few items somebody mentioned, not a kitchen check, so the list doesn't count as checked because of it.
 * `signature`: the list signature the update was made against; a different list now is a 409 (Reload and do it again). Without a ChangeSet it
 * commits; with one (the plan tray's dry run and Save) it only stages the file.
 */
export async function updateStocktake(updates: unknown, batch: ChangeSet | null | undefined, caller: Caller | null | undefined, { signature, now = new Date() }: { signature?: string; now?: Date } = {}) {
  assertCanCommit(caller);
  const cs = batch || new ChangeSet();
  const stored = await readStoredList(cs);
  if (signature && listSignature(stored) !== signature) throw new StocktakeError("The shopping list changed since this was staged, so what's at home may not match it any more. Drop it and say it again.", 409);
  const { items, changed } = mergeStocktake(stored, updates);
  const list = applyStocktake(stored, items, null);
  cs.write(SHOPPING_LIST_PATH, Buffer.from(serializeShoppingList(list)));
  await rememberAtHome(cs, changed, now);
  const subject = `Update shopping list stocktake (${changed.length} item${changed.length === 1 ? "" : "s"} by chat)`;
  const commit = batch ? null : await cs.commit(`${subject}\n\nSaved from the chat.`, caller);
  return { list, changed, commit, subject };
}

/**
 * The kitchen check's Done: commits the stocktake to shopping-list.json and the answers to data/at-home.json (one commit = one site deploy). Saved
 * again after the delivery's dates are in (an old tab), it keeps the first time, so the week doesn't go back to "ready to order".
 */
export async function saveStocktake(items: unknown, caller: Caller | null | undefined, now = new Date()): Promise<{ list: ShoppingList; commit: CommitResult; counts: { home: number; partial: number } }> {
  assertCanCommit(caller); // defence in depth: callers must say who they are, see lib/tools.ts
  const cs = new ChangeSet();
  const [stored, useBy] = await Promise.all([readStoredList(cs), readUseBy(cs)]);
  const closed = !!stored?.stocktake && deliveredForList(stored, useBy?.delivered);
  const list = applyStocktake(stored, items, closed ? null : now);
  cs.write(SHOPPING_LIST_PATH, Buffer.from(serializeShoppingList(list)));
  const all = list.sections.flatMap((s) => s.items);
  await rememberAtHome(cs, all, now);
  const counts = { home: 0, partial: 0 };
  const plan = planOf(list);
  for (const item of all) {
    const { status } = remainingFor(item, plan);
    if (status === "home" || status === "partial") counts[status]++;
  }
  const commit = await cs.commit(
    `Update shopping list stocktake (${counts.home} of ${all.length} items at home, ${counts.partial} partly)\n\nSaved from the shopping page.`,
    caller
  );
  return { list, commit, counts };
}

const fmtAmount = (amount: number | boolean | null | undefined, unit: string): string => `${amount}${!unit ? "" : /^(g|kg|ml|l)$/i.test(unit) ? unit : ` ${unit}`}`;

/** The planned servings as text, e.g. "- spicy-tuna-loaded-sweet-potato: 1". */
export const servingsLines = (list: ShoppingList | null | undefined): string[] => Object.entries(planOf(list)).map(([slug, n]) => `- ${slug}: ${n}`);

/**
 * The servings get_shopping_list reports at: the plan saved on the site (what the shopping page opens on), or, only when the user
 * asked for other servings, an override (one number for every recipe, or { slug: n } on top of the saved plan). An override is never saved.
 */
export function planFor(list: ShoppingList | null | undefined, override?: number | Servings): Servings {
  const saved = planOf(list);
  if (override === undefined) return saved;
  if (typeof override === "number") return Object.fromEntries(Object.keys(saved).map((slug) => [slug, override]));
  validateServings(override, Object.keys(saved), "on the saved shopping list");
  return { ...saved, ...override };
}

const dayWords = (iso: string | null | undefined): string => shortDay(homeDay(iso));

/**
 * Where the week is, in words, for get_shopping_list's first line: may an agent order from this list? (docs/guided-week.md; the state is
 * shared/week-state.ts, the same as the site's home card.)
 */
export function orderLine(list: ShoppingList, status: ListStatus, useBy: Pick<UseByFile, "delivered"> | null): string {
  const state = weekState(list, useBy?.delivered);
  if (state === "dates") return `Order: DELIVERED. This list was ordered and its use-by dates are in (delivery of ${shortDay(useBy!.delivered)}). There is nothing to order from it.`;
  if (state === "ordered") return `Order: ALREADY ORDERED (${dayWords(list.ordered)}). Don't order it again. Next: the use-by dates, the day after the delivery (get_workflow_guide({ name: "use-by" })).`;
  if (status === "outdated") return "Order: NOT READY. Next week's recipes changed after this list was made: it has to be rebuilt first (update_shopping_list with build: true), then the kitchen checked again.";
  if (state === "checked") return `Order: READY TO ORDER. The kitchen was checked on ${dayWords(list.stocktake)}; buy exactly what is under "To buy".`;
  return "Order: NOT READY. The kitchen isn't checked yet, so this list may have things that are already at home. Ask the user before ordering (they check it on the page).";
}

/**
 * mark_ordered: the order for the saved list is placed (Muse has read the shop's confirmation email). `on`: the day in the email, else now.
 * Refuses a day before the list was made (an older order's email). Already marked, or already delivered, changes nothing.
 */
export async function markOrdered({ on }: { on?: string }, batch: ChangeSet | null | undefined, caller: Caller | null | undefined, now = new Date()) {
  assertCanCommit(caller);
  const cs = batch || new ChangeSet();
  const [list, useBy] = await Promise.all([readStoredList(cs), readUseBy(cs)]);
  if (!list) throw new ShoppingListError("There is no shopping list, so there is no order to mark.");
  if (on !== undefined) {
    if (!isDate(on)) throw new ShoppingListError(`ordered_on "${on}" is not a date: write it as YYYY-MM-DD, the day in the confirmation email`);
    if (on > homeToday(now)) throw new ShoppingListError(`ordered_on ${on} is in the future: send the day the order was placed, not the delivery day`);
    if (list.updated && on < list.updated) throw new ShoppingListError(`An order placed on ${on} can't be for this list, which was made on ${list.updated}: that email is about an older order. Nothing was marked.`);
  }
  const state = weekState(list, useBy?.delivered);
  if (state === "dates" || state === "ordered") return { list, state, commit: null, subject: null };
  // midday, so the day reads the same in any time zone; the time itself is only known for "now"
  const ordered = on === undefined || on === homeToday(now) ? now.toISOString() : `${on}T12:00:00.000Z`;
  const updated: ShoppingList = { ...list, ordered };
  cs.write(SHOPPING_LIST_PATH, Buffer.from(serializeShoppingList(updated)));
  const subject = `Mark the shopping list as ordered (${homeDay(ordered)})`;
  const commit = batch ? null : await cs.commit(`${subject}\n\nUpdated via the recipes MCP server.`, caller);
  return { list: updated, state: "ordered" as const, unchecked: !list.stocktake, commit, subject };
}

/** What mark_ordered did, in one line. */
export const markOrderedLine = (r: Awaited<ReturnType<typeof markOrdered>>): string =>
  r.subject
    ? `Marked as ordered (${dayWords(r.list.ordered)}).${r.unchecked ? " The kitchen check was never saved for this list: tell the user." : ""}`
    : r.state === "dates"
      ? "Nothing changed: this list was already delivered and its use-by dates are in."
      : `Nothing changed: it was already marked as ordered (${dayWords(r.list.ordered)}).`;

/** An item's quantity at `plan` (e.g. "800ml", "3", "2 bunch"), or its stored text when it has no amount. What agents are shown, never the base. */
export function scaledQuantity(item: ShoppingItem, plan: Plan): string {
  const q = parseQuantity(item.quantity);
  return q ? fmtAmount(neededAmount(item, plan), q.unit) : item.quantity || "";
}

/**
 * What to buy (minus the stocktake, if any) and what to skip, for get_shopping_list. The amounts are FINAL: already worked out for
 * each recipe's servings (the plan saved on the site, or `override`), so the agent shops them as they are and never scales them.
 */
export function stocktakeLines(list: ShoppingList | null | undefined, override?: number | Servings): string[] {
  if (!list?.sections?.length) return [];
  const plan = planFor(list, override);
  const overridden = override !== undefined;
  const buy: string[] = [];
  const home: string[] = [];
  for (const s of list.sections) {
    for (const item of s.items) {
      const { status, need, remaining } = remainingFor(item, plan);
      const q = parseQuantity(item.quantity);
      const note = item.note ? ` (${item.note})` : "";
      const needText = q ? fmtAmount(need, q.unit) : item.quantity;
      if (status === "home") home.push(`- ${item.name}${needText ? `: ${needText}` : ""}`);
      else if (status === "partial") buy.push(`- ${s.name} / ${item.name}: ${fmtAmount(remaining, q!.unit)}${note} [have ${fmtAmount(item.have, q!.unit)} of ${needText}]`);
      else buy.push(`- ${s.name} / ${item.name}${needText ? `: ${needText}` : ""}${note}`);
    }
  }
  const less = !!list.stocktake || home.length > 0 || buy.some((l) => l.includes(" [have "));
  const people = new Set(Object.values(plan));
  const only = people.size === 1 ? [...people][0] : 0;
  const forWhom = only ? `${only} serving${only === 1 ? "" : "s"} of every recipe` : "each recipe's servings listed above";
  return [
    overridden
      ? "Servings per recipe: OVERRIDE for this answer only (the plan saved on the site and the shopping page are unchanged; set_shopping_servings saves a plan):"
      : "Servings per recipe, as planned on the site (the shopping page opens on these; already applied to every amount below):",
    ...Object.entries(plan).map(([slug, n]) => `- ${slug}: ${n}`),
    "",
    list.stocktake
      ? `Stocktake saved ${list.stocktake}: the user has marked what's already at home.`
      : less
        ? "Stocktake: the kitchen isn't checked yet. Only what the family mentioned in the chat is taken off."
        : "Stocktake: none saved, so everything on the list is to buy.",
    `To buy (FINAL amounts: already worked out for ${forWhom}${less ? ", minus what's at home" : ""}. Buy exactly these; never multiply or scale them again):`,
    ...(buy.length ? buy : ["- nothing: everything is at home"]),
    ...(less ? ["", "Already at home (skip):", ...(home.length ? home : ["- nothing"])] : []),
  ];
}

/**
 * "current" when the stored list covers exactly next week's recipes, "outdated" when next week has changed since
 * (the site keeps showing the old list until it is rewritten), "not planned" when next week is empty (e.g. just
 * after start_next_week: the page keeps showing the last list, now for this week), "none" when there's no list.
 */
export function shoppingListStatus(list: ShoppingList | null | undefined, nextSlugs: string[]): ListStatus {
  if (!list || !Array.isArray(list.sections) || !list.sections.length) return "none";
  if (!nextSlugs.length) return "not planned";
  const covered = [...(list.recipes || [])].sort().join("\n");
  return covered === [...nextSlugs].sort().join("\n") ? "current" : "outdated";
}

export async function readStoredList(cs: ChangeSet): Promise<ShoppingList | null> {
  const raw = await cs.read(SHOPPING_LIST_PATH);
  return raw ? loadShoppingList(raw.toString("utf8")) : null;
}

/** A read (no ChangeSet): the stored list comes from a short cache shared with the recipe index; with a ChangeSet it is fresh. */
export async function getShoppingList(cs?: ChangeSet): Promise<{ list: ShoppingList | null; next: ListRow[]; status: ListStatus }> {
  const [list, recipes] = await Promise.all([
    cs ? readStoredList(cs) : cached(`shopping-list:${config.repo}@${config.branch}`, () => readStoredList(new ChangeSet())),
    listRecipes(cs),
  ]);
  const next = recipes.filter(isNextWeek);
  return { list, next, status: shoppingListStatus(list, next.map((r) => r.slug)) };
}

/**
 * Without a ChangeSet it commits straight away; with one (batch_changes) it only stages the file.
 * `servings` (slug -> people) plans individual recipes; the others keep what the previous list
 * planned for them, else DEFAULT_SERVINGS.
 */
export async function updateShoppingList(sections: ShoppingSectionInput[], batch: ChangeSet | null | undefined, servings: Servings = {}, caller: Caller | null | undefined) {
  assertCanCommit(caller); // defence in depth: callers must say who they are, see lib/tools.ts
  const cs = batch || new ChangeSet();
  validateSections(sections);
  const next = (await listRecipes(cs)).filter(isNextWeek);
  if (!next.length) {
    throw new ShoppingListError(
      'Next week has no recipes, so there is nothing to shop for. Plan it first: create_recipe with week: "next", or set_week_recipes with week: "next". The page keeps showing the last list until then.'
    );
  }
  const slugs = next.map((r) => r.slug);
  validateServings(servings, slugs, "a next-week recipe");
  validateItemRecipes(sections, slugs);
  const previous = await readStoredList(cs);
  const list = assembleShoppingList(sections, slugs, new Date(), resolveServings(slugs, servings, previous?.servings));
  cs.write(SHOPPING_LIST_PATH, Buffer.from(serializeShoppingList(list)));
  const subject = `Update shopping list (${next.length} next-week recipe${next.length === 1 ? "" : "s"})`;
  const commit = batch ? null : await cs.commit(`${subject}\n\nUpdated via the recipes MCP server.`, caller);
  return { list, next, commit, subject };
}

/**
 * Changes how many people individual recipes on the saved list are planned for (slug -> servings),
 * without rebuilding the list: quantities stay at the 2-serving base and the stocktake (absolute
 * amounts) is kept. The page opens on the new plan once the site redeploys.
 */
export async function setShoppingServings(servings: Servings, batch: ChangeSet | null | undefined, caller: Caller | null | undefined, via = "Updated via the recipes MCP server.") {
  assertCanCommit(caller); // defence in depth: callers must say who they are, see lib/tools.ts
  const cs = batch || new ChangeSet();
  const list = await readStoredList(cs);
  if (!list?.sections?.length) {
    throw new ShoppingListError("There is no shopping list yet: build one with update_shopping_list (it takes servings too).");
  }
  if (!Object.keys(servings || {}).length) throw new ShoppingListError("servings: give at least one recipe, e.g. { \"slug\": 1 }");
  validateServings(servings, list.recipes || [], "on the shopping list");
  const before = planOf(list);
  const changed = Object.entries(servings).filter(([slug, n]) => before[slug] !== n);
  if (!changed.length) return { list, changed, commit: null, subject: null };
  const updated = { ...list, servings: resolveServings(list.recipes || [], servings, before) };
  cs.write(SHOPPING_LIST_PATH, Buffer.from(serializeShoppingList(updated)));
  const subject = `Set shopping list servings (${changed.map(([slug, n]) => `${slug}: ${n}`).join(", ")})`;
  const commit = batch ? null : await cs.commit(`${subject}\n\n${via}`, caller);
  return { list: updated, changed, commit, subject };
}

// --- the list as a sum (docs/structured-ingredients.md section 3) ------------------------------------------------------------------
// Every next-week recipe's ingredients are data pointing at catalogue items, so the list is arithmetic: convert each amount to the item's
// shopping unit, scale it to 2 servings, add it up per item, keeping each recipe's share. No model, deterministic, milliseconds. The model only
// reviews the result, with small patches (applyListEdits), and the user decides about the optional items.

const plural: Record<string, string> = { clove: "cloves", can: "cans", slice: "slices", bunch: "bunches", sprig: "sprigs", piece: "pieces" };
const roundShare = (n: number, unit: string | null | undefined): number => (unit === "g" || unit === "ml" ? (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10) : Math.round(n * 1000) / 1000);
const sumOf = (shares: Record<string, number>): number => Object.values(shares).reduce((a, b) => a + b, 0);
const pluralOf = (unit: string | null | undefined): string | undefined => (unit ? plural[unit] : undefined);

/**
 * One row per catalogue item next week needs: { item, name, section, unit, shares: { slug: amount at 2 servings }, recipes, optional, notes }.
 * `recipes`: [{ slug, serves, ingredients }]. Resolves { rows: Map, empty: [slugs with no ingredients], problems: [text] }. Pure.
 */
export function listRows(recipes: Pick<BookRecipe, "slug" | "serves" | "ingredients">[], catalogue: Catalogue): { rows: Map<string, ShoppingRow>; empty: string[]; problems: string[] } {
  const rows = new Map<string, ShoppingRow>();
  const empty: string[] = [];
  const problems: string[] = [];
  for (const r of [...recipes].sort((a, b) => a.slug.localeCompare(b.slug))) {
    const ingredients = r.ingredients || [];
    if (!ingredients.length) {
      empty.push(r.slug);
      continue;
    }
    const factor = BASE_SERVINGS / (Number(r.serves) || BASE_SERVINGS);
    for (const ing of ingredients) {
      const entry = catalogue[ing.item];
      if (!entry) {
        problems.push(`${r.slug}: ${ing.name} points at no catalogue item (${ing.item || "none"})`);
        continue;
      }
      if (entry.skip) continue;
      let row = rows.get(ing.item);
      if (!row) {
        row = { item: ing.item, name: entry.name, section: entry.section && SECTIONS.includes(entry.section) ? entry.section : "Pantry", unit: entry.staple ? null : entry.unit, shares: {}, recipes: [], optional: true, notes: [] };
        rows.set(ing.item, row);
      }
      if (!row.recipes.includes(r.slug)) row.recipes.push(r.slug);
      row.optional = row.optional && ing.optional === true;
      if (entry.staple) continue;
      let amount: number | null;
      try {
        amount = shopAmount(ing, entry);
      } catch (err) {
        if (!(err instanceof CatalogueError)) throw err;
        problems.push(`${r.slug}: ${err.message}`);
        continue;
      }
      if (amount === null) continue; // "to taste" / "to serve": on the list, no quantity
      row.shares[r.slug] = (row.shares[r.slug] || 0) + amount * factor;
    }
  }
  return { rows, empty, problems };
}

/**
 * Per recipe, its main ingredients with no amount ("Eggs, to taste"): they go on the list without a quantity and no servings change can scale
 * them, so Finalise and a servings change say so. Not staples, pantry seasonings, optional lines or anything "to serve": those need none.
 */
export function unmeasuredMains(recipes: (Pick<BookRecipe, "slug" | "ingredients"> & { title?: string })[], catalogue: Catalogue): UnmeasuredRecipe[] {
  return recipes.flatMap((r) => {
    const lines = r.ingredients || [];
    const measured = new Set(lines.filter((i) => i.amount !== undefined && i.amount !== null).map((i) => i.item));
    const names = lines
      .filter((i) => {
        const entry = catalogue[i.item];
        return entry && !entry.staple && !entry.skip && entry.section !== "Pantry" && !i.optional && !measured.has(i.item) && !/\bto serve\b|\bgarnish|\ba few\b|\bzest\b/i.test(`${i.name} ${i.note || ""}`);
      })
      .map((i) => i.name);
    return names.length ? [{ slug: r.slug, title: r.title || r.slug, names: [...new Set(names)] }] : [];
  });
}

const nameList = (names: string[]): string => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
/** The line about them, for the chat and the agents: "Breakfast Quesadillas has no amounts for eggs and milk: ...". */
export const unmeasuredLine = (list: readonly UnmeasuredRecipe[]): string =>
  list.length ? `${list.map((u) => `${u.title} has no amounts for ${nameList(u.names.map((n) => n.toLowerCase()))}`).join("; ")}, so the list shows no quantity for that, whatever the servings.` : "";

/** The saved list's optional answers that still hold: every recipe that needs the item now was on that list too. */
function savedAnswers(previous: ShoppingList | null, next: Pick<BookRecipe, "slug" | "ingredients">[]): OptionalAnswers {
  const seen = new Set(previous?.recipes || []);
  return Object.fromEntries(Object.entries(previous?.optional || {}).filter(([item]) => next.every((r) => seen.has(r.slug) || !(r.ingredients || []).some((i) => i.item === item))));
}

/** What a patch is called in the review and on the card, in plain words. */
export function editLabel(edit: ListEdit, rows?: Map<string, ShoppingRow>): string {
  const name = (id: string) => rows?.get(id)?.name || id;
  if (edit.drop) return `leave off ${name(edit.drop)}`;
  if (edit.round_up) return `round ${name(edit.round_up)} up`;
  if (edit.merge) return `${name(edit.merge[1])} merged into ${name(edit.merge[0])}`;
  if (edit.note) return `${name(edit.note.item)}: "${edit.note.text}"`;
  if (edit.move) return `${name(edit.move.item)} in ${edit.move.section}`;
  if (edit.rename) return `${name(edit.rename.item)} renamed "${edit.rename.name}"`;
  if (edit.scale) return `${name(edit.scale.item)} x${edit.scale.factor}`;
  return "an edit";
}

/** Which item a patch is about (the key review patches are kept and replaced by). */
export const editTarget = (edit: ListEdit): string | null => edit.drop || edit.round_up || edit.merge?.[1] || edit.note?.item || edit.move?.item || edit.rename?.item || edit.scale?.item || null;
const editKind = (edit: ListEdit): string | undefined => (["drop", "round_up", "merge", "note", "move", "rename", "scale"] as const).find((k) => edit[k] !== undefined);
/** Two patches replace each other when they do the same kind of thing to the same item (a newer note replaces the older one). */
export const sameEdit = (a: ListEdit, b: ListEdit): boolean => editKind(a) === editKind(b) && editTarget(a) === editTarget(b);

/**
 * Applies review patches to the rows, in order. A patch whose item is gone (the recipe that needed it was removed) or that can't apply is
 * returned in `stale` with why, and skipped. Resolves { rows, stale: [{ edit, why }] }. Pure (rows are copied).
 */
export function applyListEdits(rows: Map<string, ShoppingRow>, edits: ListEdit[] = [], plan: Plan = {}): { rows: Map<string, ShoppingRow>; stale: StaleEdit[] } {
  const out = new Map<string, ShoppingRow>([...rows].map(([id, r]) => [id, { ...r, shares: { ...r.shares }, recipes: [...r.recipes], notes: [...r.notes] }]));
  const stale: StaleEdit[] = [];
  for (const edit of edits) {
    const target = editTarget(edit);
    const row = target === null ? undefined : out.get(target);
    if (!row) {
      stale.push({ edit, why: `${editLabel(edit, rows)} no longer applies: ${target} isn't on the list any more` });
      continue;
    }
    if (edit.drop) out.delete(target!);
    else if (edit.round_up) {
      // whole at the planned servings (what the shopping page shows), the extra going to the recipe that needs most of it
      const planned = plannedTotal(row, plan);
      if (!Object.keys(row.shares).length || (row.unit !== "count" && !pluralOf(row.unit))) stale.push({ edit, why: `${row.name} isn't counted, so it can't be rounded up` });
      else {
        const top = Object.entries(row.shares).sort((a, b) => b[1] - a[1])[0][0];
        row.shares[top] += ((Math.ceil(planned - 1e-9) - planned) * BASE_SERVINGS) / servingsIn(plan, top);
      }
    } else if (edit.merge) {
      const into = out.get(edit.merge[0]);
      if (!into) stale.push({ edit, why: `${edit.merge[0]} isn't on the list` });
      else if (into === row) stale.push({ edit, why: "merging an item with itself" });
      else if (into.unit !== row.unit) stale.push({ edit, why: `${into.name} (${into.unit || "no amount"}) and ${row.name} (${row.unit || "no amount"}) aren't bought in the same unit` });
      else {
        for (const [slug, n] of Object.entries(row.shares)) into.shares[slug] = (into.shares[slug] || 0) + n;
        into.recipes = [...new Set([...into.recipes, ...row.recipes])];
        into.optional = into.optional && row.optional;
        into.notes = [...new Set([...into.notes, ...row.notes])];
        out.delete(target!);
      }
    } else if (edit.note) row.notes = [String(edit.note.text).trim()].filter(Boolean);
    else if (edit.move) {
      if (!SECTIONS.includes(edit.move.section)) stale.push({ edit, why: `"${edit.move.section}" isn't one of the aisles (${SECTIONS.join(", ")})` });
      else row.section = edit.move.section;
    } else if (edit.rename) row.name = String(edit.rename.name).trim() || row.name;
    else if (edit.scale) {
      const f = Number(edit.scale.factor);
      if (!(f > 0 && f <= 10)) stale.push({ edit, why: "scale factor must be between 0 and 10" });
      else for (const slug of Object.keys(row.shares)) row.shares[slug] *= f;
    }
  }
  return { rows: out, stale };
}

const servingsIn = (plan: Plan | undefined, slug: string): number => plan?.[slug] ?? DEFAULT_SERVINGS;
/** An item's total at the planned servings (each recipe's share scaled by its servings / 2), as the shopping page shows it. */
const plannedTotal = (row: ShoppingRow, plan: Plan): number => Object.entries(row.shares).reduce((n, [slug, a]) => n + (a * servingsIn(plan, slug)) / BASE_SERVINGS, 0);

const words = (name: unknown): string[] => String(name).toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2).map((w) => w.replace(/(es|s)$/, ""));

/** What the server asks the model to look at (section 6, step 2): [{ key, item, text }]. Keys are stable, so a reviewed flag stays reviewed. */
export function reviewFlags(rows: Map<string, ShoppingRow>, empty: string[] = [], plan: Plan = {}): ReviewFlag[] {
  const flags: ReviewFlag[] = [];
  const list = [...rows.values()];
  for (const row of list) {
    const total = sumOf(row.shares);
    const planned = plannedTotal(row, plan);
    if ((row.unit === "count" || pluralOf(row.unit)) && planned > 0 && Math.abs(planned - Math.round(planned)) > 0.01) flags.push({ key: `fraction:${row.item}`, item: row.item, text: `${Math.round(planned * 100) / 100} ${row.name.toLowerCase()} at the planned servings is a fraction: round up (round_up) or leave it` });
    if (((row.unit === "g" || row.unit === "ml") && total > 3000) || (row.unit === "count" && total > 30)) flags.push({ key: `large:${row.item}`, item: row.item, text: `${row.name}: ${Math.round(total)}${row.unit === "count" ? "" : row.unit} is a lot: check it` });
  }
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const [a, b] = [list[i], list[j]];
      const wa = words(a.name);
      const wb = words(b.name);
      if (!wa.length || !wb.length || a.unit !== b.unit) continue; // only what could be merged
      if (wa.every((w) => wb.includes(w)) || wb.every((w) => wa.includes(w))) {
        const pair = [a.item, b.item].sort();
        flags.push({ key: `close:${pair.join("+")}`, item: pair[0], text: `"${a.name}" and "${b.name}" are close names on different items: merge them (merge) if they're the same thing` });
      }
    }
  }
  for (const slug of empty) flags.push({ key: `empty:${slug}`, item: null, text: `${slug} has no ingredients recorded, so nothing on the list is for it` });
  return flags;
}

/** The rows as the stored list's sections (the format the site's shopping island, src/islands/Shopping.tsx, reads): aisles in order, items by name, 2-serving quantities and shares. */
export function rowsToSections(rows: Map<string, ShoppingRow>): BuiltSection[] {
  const bySection = new Map<string, BuiltSection["items"]>(SECTIONS.map((s) => [s, []]));
  for (const row of [...rows.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const shares = Object.fromEntries(Object.entries(row.shares).map(([slug, n]) => [slug, roundShare(n, row.unit)] as [string, number]).filter(([, n]) => n > 0));
    const total = Math.round(sumOf(shares) * 100) / 100;
    const quantity = total > 0 && row.unit ? (row.unit === "g" || row.unit === "ml" ? `${total}${row.unit}` : row.unit === "count" ? `${total}` : `${total} ${total > 1 ? plural[row.unit] || row.unit : row.unit}`) : "";
    const note = [...row.notes, ...(row.optional ? ["optional"] : [])].join(", ");
    const item: BuiltSection["items"][number] = {
      name: row.name,
      ...(quantity ? { quantity } : {}),
      ...(note ? { note } : {}),
      recipes: [...row.recipes].sort(),
      // every share when the item is for several recipes, even if only one of them measures it (the others: "to taste"), so the page scales each
      ...(quantity && row.recipes.length > 1 ? { amounts: shares } : {}),
    };
    bySection.get(row.section)?.push(item);
  }
  return [...bySection].filter(([, items]) => items.length).map(([name, items]) => ({ name, items }));
}

/**
 * The whole list for next week: `recipes` (next week's, with their ingredients), the catalogue, and review patches. Resolves { sections,
 * rows (after the patches), optional: [{ item, name, quantity, recipes }] (items only optional ingredients need), flags, unmeasured, stale, empty,
 * problems }. `given`: answers to the optional items; a "drop" only leaves off an item that is still optional.
 */
export function buildShoppingList(recipes: (Pick<BookRecipe, "slug" | "serves" | "ingredients"> & { title?: string })[], catalogue: Catalogue, patches: ListEdit[] = [], plan: Plan = {}, given: OptionalAnswers = {}): BuiltList {
  const { rows: raw, empty, problems } = listRows(recipes, catalogue);
  const patched = new Set(patches.map((e) => e.drop));
  const answers: OptionalAnswers = {};
  for (const r of raw.values()) {
    const a = !r.optional ? undefined : patched.has(r.item) ? "drop" : given[r.item];
    if (a) answers[r.item] = a;
  }
  const edits = [...patches, ...Object.keys(answers).filter((item) => answers[item] === "drop" && !patched.has(item)).map((item): ListEdit => ({ drop: item }))];
  const { rows, stale } = applyListEdits(raw, edits, plan);
  const sections = rowsToSections(rows);
  const quantityOf = new Map(sections.flatMap((s) => s.items).map((i) => [i.name, i.quantity]));
  const optional = [...rows.values()].filter((r) => r.optional).map((r) => ({ item: r.item, name: r.name, quantity: quantityOf.get(r.name) || "", recipes: [...r.recipes].sort() }));
  // optional items an answer left off: still asked about (unticked) if the card is shown again
  const droppedOptional = [...raw.values()]
    .filter((r) => r.optional && !rows.has(r.item) && edits.some((e) => e.drop === r.item))
    .map((r) => ({ item: r.item, name: r.name, quantity: rowsToSections(new Map([[r.item, r]]))[0]?.items[0]?.quantity || "", recipes: [...r.recipes].sort() }));
  return { sections, rows, optional, droppedOptional, flags: reviewFlags(rows, empty, plan), unmeasured: unmeasuredMains(recipes, catalogue), answers, stale, empty, problems };
}

/**
 * update_shopping_list with build: true: builds next week's list from the recipes in the ChangeSet (the batch's or tray's earlier changes
 * included), applies the review patches, and stages (or commits) it. `optional` (the tray's) is the optional items card's answers: the ones saved
 * with the list are then taken along, and all of them saved with the new one. Resolves { list, next, built, commit, subject }.
 */
export async function buildAndSaveShoppingList({ edits = [], optional }: { edits?: ListEdit[]; optional?: OptionalAnswers } = {}, batch: ChangeSet | null | undefined, servings: Servings = {}, caller: Caller | null | undefined) {
  assertCanCommit(caller); // defence in depth: callers must say who they are, see lib/tools.ts
  const cs = batch || new ChangeSet();
  const book = await bookIngredients(cs);
  const next = book.filter(isNextWeek);
  if (!next.length) {
    throw new ShoppingListError('Next week has no recipes, so there is nothing to shop for. Plan it first: create_recipe with week: "next", or set_week_recipes with week: "next". The page keeps showing the last list until then.');
  }
  const slugs = next.map((r) => r.slug);
  validateServings(servings, slugs, "a next-week recipe");
  const previous = await readStoredList(cs);
  const plan = resolveServings(slugs, servings, previous?.servings);
  const built = buildShoppingList(next, await loadCatalogue(cs), edits, plan, optional ? { ...savedAnswers(previous, next), ...optional } : {});
  if (built.problems.length) throw new ShoppingListError(`The list can't be built:\n- ${built.problems.join("\n- ")}\nFix those recipes' ingredients (update_recipe) first.`);
  if (!built.sections.length) throw new ShoppingListError(`Next week's recipes (${slugs.join(", ")}) have no ingredients recorded, so there is nothing to shop for.`);
  validateSections(built.sections); // a safety net: holds by construction
  const list = assembleShoppingList(built.sections, slugs, new Date(), plan, optional ? built.answers : {});
  cs.write(SHOPPING_LIST_PATH, Buffer.from(serializeShoppingList(list)));
  const subject = `Update shopping list (${next.length} next-week recipe${next.length === 1 ? "" : "s"})`;
  const commit = batch ? null : await cs.commit(`${subject}\n\nBuilt from the recipes via the recipes MCP server.`, caller);
  return { list, next, built, commit, subject };
}

/** What the built list asks the agent to look at: the flags, the optional items, patches that no longer apply. */
export function builtReport(built: BuiltList | null | undefined): string[] {
  if (!built) return [];
  return [
    ...(built.flags.length ? ["To review (patch with edits only if needed):", ...built.flags.map((f) => `- [${f.key}] ${f.text}`)] : ["Nothing flagged for review."]),
    ...(built.unmeasured.length ? [`No amounts (tell the user): ${unmeasuredLine(built.unmeasured)}`] : []),
    ...(built.optional.length ? [`Optional items (only garnishes and extras need them; ask the user which to keep, all kept by default, and drop the others with edits: [{ drop: id }]): ${built.optional.map((o) => `${o.name} (${o.item})`).join(", ")}`] : []),
    ...(built.stale.length ? [`Patches that didn't apply: ${built.stale.map((x) => x.why).join("; ")}`] : []),
  ];
}

