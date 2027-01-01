// Use-by dates (docs/use-by.md): what a date means on a given day, and how it is written. Its own file, with no zod in it, so the browser can
// import it (the recipe page's script and the shopping island's Use by tab); use-by.ts has the file's schema and re-exports all of this.
// Dates are plain local dates, "YYYY-MM-DD": what is printed on the pack. Nothing here knows what day it is unless it is told (`today`).

/** One item of the last delivery: its use-by date, and `frozen: true` once it went into the freezer (the date then stops counting). */
export interface UseByEntry {
  use_by: string;
  frozen?: true;
}

/** What an ingredient line or a Use by row shows: frozen beats the date; else past its date, use soon (today or tomorrow), or nothing. */
export type UseByState = "frozen" | "expired" | "soon" | null;

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar date in the form "YYYY-MM-DD" (2026-02-30 is not). */
export function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** The date `days` after `iso` (negative for before). */
export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Today in the reader's own time zone, as "YYYY-MM-DD" (not UTC: just after midnight in the UK in summer is still yesterday in UTC). */
export function localToday(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The state of one item on `today`. */
export function useByState(entry: UseByEntry | null | undefined, today: string): UseByState {
  if (!entry) return null;
  if (entry.frozen) return "frozen";
  if (!isDate(entry.use_by)) return null;
  if (entry.use_by < today) return "expired";
  if (entry.use_by <= addDays(today, 1)) return "soon";
  return null;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Sat 5 Dec" (no year: a delivery's dates are all within a few weeks). */
export function shortDay(iso: string): string {
  if (!isDate(iso)) return iso;
  const d = new Date(`${iso}T00:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** The date button's words: "Today", "Tomorrow", "Yesterday", else "Mon 14 Dec". */
export function dayLabel(iso: string, today: string): string {
  if (iso === today) return "Today";
  if (iso === addDays(today, 1)) return "Tomorrow";
  if (iso === addDays(today, -1)) return "Yesterday";
  return shortDay(iso);
}

/** The icon's accessible label and tooltip, e.g. "Past its use-by (Sat 5 Dec)". null when the line shows no icon. */
export function useByLabel(entry: UseByEntry | null | undefined, today: string): string | null {
  const state = useByState(entry, today);
  if (!entry || !state) return null;
  const day = shortDay(entry.use_by);
  if (state === "frozen") return `Frozen (use-by was ${day})`;
  if (state === "expired") return `Past its use-by (${day})`;
  return entry.use_by === today ? `Use soon: use-by today (${day})` : `Use soon: use-by tomorrow (${day})`;
}

/**
 * The Use by tab's order: by date, soonest first, frozen items last (their dates don't count), then by name. `name` gives a row's name.
 */
export function useByOrder<T extends { entry: UseByEntry; name: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => Number(!!a.entry.frozen) - Number(!!b.entry.frozen) || (a.entry.use_by < b.entry.use_by ? -1 : a.entry.use_by > b.entry.use_by ? 1 : 0) || a.name.localeCompare(b.name));
}

/**
 * A recipe's first use-by (docs/use-by.md, "The first use-by"): the soonest date among its lines' entries that aren't frozen (recipeUseBy's
 * output: optional lines and items not in the delivery are already null). null when there is none: nothing is shown.
 */
export function firstUseBy(entries: readonly (UseByEntry | null | undefined)[]): string | null {
  let first: string | null = null;
  for (const e of entries) if (e && !e.frozen && isDate(e.use_by) && (first === null || e.use_by < first)) first = e.use_by;
  return first;
}

/** "Mon 7": the tile's tab (the month is left out: a delivery's dates are within a few weeks). */
export function tabDay(iso: string): string {
  return isDate(iso) ? shortDay(iso).replace(/ \S+$/, "") : iso;
}

/** What a recipe's first use-by is on `today`: past, today, tomorrow or later (frozen doesn't arise: firstUseBy leaves frozen lines out). */
export type FirstUseByState = "expired" | "today" | "tomorrow" | "later";

export function firstUseByState(iso: string, today: string): FirstUseByState {
  if (iso < today) return "expired";
  if (iso === today) return "today";
  if (iso === addDays(today, 1)) return "tomorrow";
  return "later";
}

/**
 * The recipe page's words beside the calories: the word in bold, then the day without the weekday ("tomorrow · 7 Dec", "past · 5 Dec"), or
 * a later date in bold ("Wed 9 Dec"). The icon says "use by", so the words don't; the label does. `strong` is the bold part.
 */
export function firstUseByWords(iso: string, today: string): { strong: string; rest: string } {
  const state = firstUseByState(iso, today);
  if (state === "later") return { strong: shortDay(iso), rest: "" };
  const day = shortDay(iso).replace(/^\S+ /, "");
  return { strong: state === "expired" ? "past" : state, rest: ` · ${day}` };
}

/** The first use-by's accessible label and tooltip, e.g. "Use by tomorrow (Mon 7 Dec)", "Past its use-by (Sat 5 Dec)", "Use by Wed 9 Dec". */
export function firstUseByLabel(iso: string, today: string): string {
  const state = firstUseByState(iso, today);
  const day = shortDay(iso);
  if (state === "expired") return `Past its use-by (${day})`;
  if (state === "later") return `Use by ${day}`;
  return `Use by ${state} (${day})`;
}

/** One recipe's claim on the delivery: the items its lines need (optional ones left out), in this week or (`next`) in next week. */
export interface RecipeUse {
  slug: string;
  items: string[];
  made?: true;
  next?: true;
}

/**
 * The items only needed by recipes that are made already, so there is nothing left to use them first for. An item that a recipe still to cook
 * uses, or that no recipe uses, isn't one. Next week's recipes only count when the delivery was for them (`nextCounts`): otherwise theirs is still to come.
 */
export function madeItems(uses: readonly RecipeUse[], made: (slug: string) => boolean, nextCounts: boolean): Set<string> {
  const done = new Set<string>();
  const needed = new Set<string>();
  for (const u of uses) {
    if (u.next && !nextCounts) continue;
    for (const id of u.items) (!u.next && made(u.slug) ? done : needed).add(id);
  }
  return new Set([...done].filter((id) => !needed.has(id)));
}
