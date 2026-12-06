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
