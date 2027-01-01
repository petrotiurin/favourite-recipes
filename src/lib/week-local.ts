// Where the week's shopping is, as this browser knows it (docs/guided-week.md): what the build wrote, plus what was saved from here and isn't
// deployed yet (a deploy takes a minute or so), so the page that saved shows the next step at once. The home card, the shopping page, the Next week
// page and the use-by page all read it. No zod here: a browser module.
import type { Plan } from "../../shared/shopping-quantity.ts";
import type { WeekState } from "../../shared/week-state.ts";
import { keysFor, load, save, type Have } from "./shopping-state.ts";
import type { UseByProps } from "./use-by-tab.ts";

/** What the build knows about the week (weekProps in src/lib/shopping.ts). */
export interface WeekProps {
  /** Identifies the list (its items, not the answers): what the browser keeps belongs to one list. */
  version: string;
  state: WeekState;
  /** When the kitchen check was saved, when the order was placed, and the last delivery's day; null for none. */
  stocktake: string | null;
  ordered: string | null;
  delivered: string | null;
  /** slug -> planned servings, for every recipe the list covers. */
  plan: Plan;
  /** Items on the list, how many of them are left to buy, and how many the guess says are at home. */
  total: number;
  buy: number;
  guessed: number;
  /** Next week's recipes changed after the list was made. */
  outdated: boolean;
  /** Which use-by dates the build had ("" for none). */
  useByVersion: string;
}

export interface SavedCheck {
  saved: string;
  have: Have;
  buy: number;
}
export interface SavedDelivery {
  saved: string;
  delivered: string;
  /** The build's dates it was saved over: a build with other dates has it. */
  base: string;
  rows: UseByProps["rows"];
}

const KEEP_MS = 30 * 60_000;
/** Saved from here a moment ago: long enough for a slow deploy, short enough that what others did since is never hidden for long. */
export const isFresh = (saved: unknown): boolean => typeof saved === "string" && Math.abs(Date.now() - Date.parse(saved)) < KEEP_MS;

/** The kitchen check saved from this browser, until the site has one that new. */
export function savedCheck(week: WeekProps): SavedCheck | null {
  const key = keysFor(week.version).pending;
  const s = load<SavedCheck | null>(key, null);
  if (s && isFresh(s.saved) && s.have && (!week.stocktake || s.saved > week.stocktake)) return s;
  save(key, undefined);
  return null;
}

/** The servings saved from this browser, until the site has them (or somebody changed the plan since). */
export function currentPlan(week: WeekProps): Plan {
  const key = keysFor(week.version).servings;
  const s = load<{ saved: string; base: Plan; plan: Plan } | null>(key, null);
  if (s && isFresh(s.saved) && s.plan && JSON.stringify(s.base) === JSON.stringify(week.plan)) return s.plan;
  save(key, undefined);
  return week.plan;
}
export const keepPlan = (week: WeekProps, plan: Plan): void => save(keysFor(week.version).servings, { saved: new Date().toISOString(), base: week.plan, plan });

/** The dates typed in from this browser, until the site has them. */
export function savedDelivery(week: WeekProps): SavedDelivery | null {
  const key = keysFor(week.version).delivery;
  const s = load<SavedDelivery | null>(key, null);
  if (s && isFresh(s.saved) && Array.isArray(s.rows) && s.base === week.useByVersion) return s;
  save(key, undefined);
  return null;
}

/** The last delivery's dates as this browser knows them. */
export function currentUseBy(useBy: UseByProps | null, week: WeekProps | null): UseByProps | null {
  const typed = week && savedDelivery(week);
  if (!typed) return useBy;
  return { delivered: typed.delivered, rows: typed.rows, version: `${typed.base || "none"}-${Date.parse(typed.saved)}` };
}

export interface LocalWeek {
  state: WeekState;
  buy: number;
  stocktake: string | null;
}
/** Where the week is, with what this browser saved. */
export function localWeek(week: WeekProps): LocalWeek {
  const check = savedCheck(week);
  const buy = check?.buy ?? week.buy;
  const stocktake = check?.saved ?? week.stocktake;
  if (week.state === "dates" || savedDelivery(week)) return { state: "dates", buy, stocktake };
  return { state: week.state === "planned" && check ? "checked" : week.state, buy, stocktake };
}
