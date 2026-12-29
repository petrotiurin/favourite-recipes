import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keysFor, save } from "./shopping-state.ts";
import { currentPlan, currentUseBy, keepPlan, localWeek, savedCheck, type WeekProps } from "./week-local.ts";

const week = (over: Partial<WeekProps> = {}): WeekProps => ({ version: "v1", state: "planned", stocktake: null, ordered: null, delivered: null, plan: { a: 4 }, total: 5, buy: 5, guessed: 2, outdated: false, useByVersion: "d1", ...over });
const keys = keysFor("v1");
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: new Date("2027-01-02T10:00:00Z") });
});
afterEach(() => vi.useRealTimers());

describe("what this browser saved a moment ago", () => {
  it("shows the kitchen as checked until the site says so itself", () => {
    save(keys.pending, { saved: "2027-01-02T09:59:00.000Z", have: { "0-0": true }, buy: 3 });
    expect(localWeek(week())).toEqual({ state: "checked", buy: 3, stocktake: "2027-01-02T09:59:00.000Z" });
    expect(localWeek(week({ state: "ordered" })).state).toBe("ordered"); // Muse was quicker
    expect(savedCheck(week({ stocktake: "2027-01-02T09:59:30.000Z" }))).toBeNull();
    expect(localStorage.getItem(keys.pending)).toBeNull();
  });
  it("is forgotten after half an hour, so a rebuilt list isn't hidden", () => {
    save(keys.pending, { saved: "2027-01-02T09:00:00.000Z", have: {}, buy: 3 });
    expect(localWeek(week()).state).toBe("planned");
  });
  it("shows typed-in dates, and the order as done, until a build has other dates", () => {
    const typed = { saved: "2027-01-02T09:59:00.000Z", delivered: "2027-01-02", base: "d1", rows: [{ id: "milk", name: "Milk", use_by: "2027-01-05" }] };
    save(keys.delivery, typed);
    expect(localWeek(week({ state: "ordered" })).state).toBe("dates");
    expect(currentUseBy(null, week())).toMatchObject({ delivered: "2027-01-02", rows: typed.rows });
    const built = { delivered: "2027-01-02", rows: [], version: "d2" };
    expect(currentUseBy(built, week({ useByVersion: "d2" }))).toBe(built);
    expect(currentUseBy(built, null)).toBe(built);
  });
  it("keeps saved servings until the plan on the site changes", () => {
    keepPlan(week(), { a: 2 });
    expect(currentPlan(week())).toEqual({ a: 2 });
    expect(currentPlan(week({ plan: { a: 6 } }))).toEqual({ a: 6 });
    expect(currentPlan(week())).toEqual({ a: 4 });
  });
});
