// Where the week's shopping is (docs/guided-week.md), worked out from the marks on shopping-list.json and the delivery day in use-by.json, so the
// site's home card and the backend's get_shopping_list always agree. No zod here: a browser module may import it.

/** planned: the list is made. checked: someone went through the kitchen. ordered: the order is placed. dates: the use-by dates are in. */
export type WeekState = "planned" | "checked" | "ordered" | "dates";

/** The marks of shopping-list.json that say where the week is. A new list starts without `stocktake` and `ordered`. */
export interface WeekMarks {
  /** The day the list was made, YYYY-MM-DD. */
  updated?: string | null;
  /** When the kitchen check was saved (a timestamp). */
  stocktake?: string | null;
  /** When the order was placed (a timestamp). */
  ordered?: string | null;
}

/** The day of a timestamp in the family's time zone, "YYYY-MM-DD"; a plain date as it is; "" for neither. */
export function homeDay(iso: string | null | undefined): string {
  if (!iso) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

/**
 * Is a delivery of `delivered` the one this list was ordered for? It came after the kitchen check (or, without one, after the list was made),
 * or on or after the day of the order. So a mark that was forgotten, or set late, never keeps the week open.
 */
export function deliveredForList(marks: WeekMarks, delivered: string | null | undefined): boolean {
  if (!delivered) return false;
  const start = homeDay(marks.stocktake) || homeDay(marks.updated);
  const ordered = homeDay(marks.ordered);
  return (!!start && delivered > start) || (!!ordered && delivered >= ordered);
}

/** The first that fits: the dates are in, the order is placed, the kitchen is checked, else only planned. */
export function weekState(marks: WeekMarks, delivered: string | null | undefined): WeekState {
  if (deliveredForList(marks, delivered)) return "dates";
  if (marks.ordered) return "ordered";
  return marks.stocktake ? "checked" : "planned";
}
