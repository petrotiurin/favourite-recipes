// The shopping page's numbers and what the browser keeps for it (src/islands/Shopping.tsx and KitchenCheck.tsx draw them): how much a row needs at the
// planned servings, what is left to buy after the kitchen check, and the localStorage the page keeps per list (unsaved answers). What was
// saved from this browser and isn't deployed yet is src/lib/week-local.ts. Nothing here imports zod (see shared/shopping-quantity.ts): the islands are
// browser modules.
import { formatAmount } from "../../shared/quantity.ts";
import { neededAmount, parseQuantity, type Plan } from "../../shared/shopping-quantity.ts";
import type { ShoppingItem } from "../../shared/shopping-list.ts";
import type { WeekProps } from "./week-local.ts";


/** What the page hands the island (Astro writes it into the page as props). */
export interface ShoppingProps {
  sections: { name: string; items: ShoppingItem[] }[];
  /** Where the week is, and which list this is (`week.version`). */
  week: WeekProps;
  /** What the kitchen check opens with when nobody has checked yet: row id -> at home (shared/at-home.ts). */
  guess: Have;
  /** Row id -> its ingredient icon's address; a row without one has none yet. */
  icons?: Record<string, string>;
  /** The /stocktake endpoint, when this build lets an editor save the kitchen check. */
  stocktakeApi: string | null;
}

/** Ids of the items at home: true (enough) or how much, in the item's own unit. */
export type Have = Record<string, boolean | number>;

export interface Row {
  id: string;
  item: ShoppingItem;
  amount?: number;
  unit: string;
}
export interface Aisle {
  name: string;
  rows: Row[];
}

/** The aisles' rows with an id each (`section-item`) and the quantity's number and unit. */
export function buildAisles(sections: ShoppingProps["sections"]): Aisle[] {
  return sections.map((section, si) => ({
    name: section.name,
    rows: section.items.map((item, ii) => {
      const q = parseQuantity(item.quantity);
      return { id: `${si}-${ii}`, item, ...(q ? { amount: q.amount } : {}), unit: q?.unit ?? "" };
    }),
  }));
}

/** Where things are kept, in the order you walk the kitchen. `short`: its jump button. An aisle named nowhere here is in the cupboard. */
const PLACES = [
  { name: "Fridge & fresh", short: "Fridge", aisles: ["Fresh produce", "Meat & fish", "Dairy & eggs"] },
  { name: "Cupboard", short: "Cupboard", aisles: [] },
  { name: "Freezer", short: "Freezer", aisles: ["Frozen"] },
] as const;
export interface Place {
  name: string;
  short: string;
  aisles: Aisle[];
}

/** The aisles by where they're kept; places and aisles with no rows are left out. */
export function placesOf(aisles: Aisle[]): Place[] {
  const placeOf = (aisle: string) => PLACES.find((p) => (p.aisles as readonly string[]).includes(aisle)) ?? PLACES[1];
  return PLACES.map((p) => ({ name: p.name, short: p.short, aisles: aisles.filter((a) => a.rows.length > 0 && placeOf(a.name) === p) })).filter((p) => p.aisles.length > 0);
}

// --- quantities ---

/** How much of the row the chosen servings need, in its unit; null for a quantity with no number. */
export function need(row: Row, servings: Plan): number | null {
  return row.amount === undefined ? null : neededAmount(row.item, servings);
}
export function needText(row: Row, servings: Plan): string {
  if (row.amount === undefined) return row.item.quantity || "";
  const n = need(row, servings)!;
  return Math.abs(n - row.amount) < 1e-9 ? row.item.quantity || "" : formatAmount(n, row.unit);
}
export const amountText = (row: Row, value: number): string => formatAmount(value, row.unit);

/** Stepper steps: halves for a few of something, else 1; grams and millilitres by a round step that suits the amount. */
export function stepFor(row: Row, servings: Plan): number {
  const n = need(row, servings) ?? 0;
  if (!/^(g|kg|ml|l)$/i.test(row.unit)) return n < 4 ? 0.5 : 1;
  return n >= 1000 ? 100 : n >= 400 ? 50 : n >= 100 ? 25 : n >= 30 ? 10 : 5;
}

/** { status: "buy" | "partial" | "home", left } at the chosen servings, for a stocktake `h`. */
export function remaining(row: Row, h: Have, servings: Plan): { status: "buy" | "partial" | "home"; left: number | null } {
  const v = h[row.id];
  if (v === true) return { status: "home", left: 0 };
  if (typeof v === "number" && v > 0 && row.amount !== undefined) {
    const left = need(row, servings)! - v;
    return left > 1e-9 ? { status: "partial", left } : { status: "home", left: 0 };
  }
  return { status: "buy", left: need(row, servings) };
}

export function counts(rows: Row[], h: Have, servings: Plan): { buy: number; home: number; partly: number } {
  const c = { buy: 0, home: 0, partly: 0 };
  for (const row of rows) {
    const s = remaining(row, h, servings).status;
    if (s === "home") c.home++;
    else {
      c.buy++;
      if (s === "partial") c.partly++;
    }
  }
  return c;
}
export function shortDate(iso: string | null): string {
  const d = new Date(iso ?? "");
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** An amount at home (0..need) as a kitchen check answer: all of it is `true`, so it doesn't depend on servings; none is undefined. */
export const answerFor = (needed: number, value: number): true | number | undefined => (value >= needed - 1e-9 ? true : value > 1e-9 ? Math.round(value * 100) / 100 : undefined);

/** One tap of − or + on a row's amount at home. */
export function stepHave(row: Row, have: Have, servings: Plan, direction: 1 | -1): true | number | undefined {
  const n = need(row, servings);
  if (n === null) return direction > 0 ? true : undefined;
  const h = have[row.id];
  const now = h === true ? n : typeof h === "number" ? Math.min(h, n) : 0;
  const step = stepFor(row, servings);
  // from an odd amount (a full 330g in steps of 25) the first tap goes to the next round one
  const next = direction > 0 ? (Math.floor(now / step + 1e-6) + 1) * step : (Math.ceil(now / step - 1e-6) - 1) * step;
  return answerFor(n, Math.max(0, next));
}

/** What the kitchen check opens with: the saved answers once it's checked, else the guess, with anything the family already mentioned on top. */
export function startingHave(props: Pick<ShoppingProps, "guess">, listed: Have, checked: boolean): Have {
  return checked ? { ...listed } : { ...props.guess, ...listed };
}

// --- what the browser keeps (localStorage; it can throw in private mode or with storage blocked, and everything still works without it) ---

export const keysFor = (version: string) => ({
  pending: `shopping-stocktake:${version}`,
  draft: `shopping-check:${version}`,
  servings: `shopping-servings-saved:${version}`,
  delivery: `shopping-delivery:${version}`,
});

export function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}
export function save(key: string, value: unknown): void {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* kept for this page view only */
  }
}

/** The answers the saved list was built with. */
export function listedHave(aisles: Aisle[]): Have {
  const have: Have = {};
  for (const { rows } of aisles) for (const r of rows) if (r.item.have !== undefined && r.item.have !== false) have[r.id] = r.item.have;
  return have;
}

/** Forgets what this browser kept for other lists (and for the page as it was before the guided week). */
export function forgetOtherLists(version: string): void {
  const mine = Object.values(keysFor(version));
  try {
    localStorage.removeItem("shopping-collapsed");
    for (const k of Object.keys(localStorage)) if (/^shopping-(ticks|stocktake|draft|check|plan|servings-saved|delivery):/.test(k) && !mine.includes(k)) localStorage.removeItem(k);
  } catch {
    /* nothing kept */
  }
}
