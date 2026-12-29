import { describe, expect, it } from "vitest";
import { homeDay, weekState } from "../week-state.ts";
import { guessHave, idsByName, loadAtHome, serializeAtHome } from "../at-home.ts";

describe("weekState", () => {
  const list = { updated: "2026-12-22" };
  const checked = { ...list, stocktake: "2026-12-23T22:01:59.570Z" };
  const ordered = { ...checked, ordered: "2026-12-24T09:00:00.000Z" };
  it("goes from planned to checked, ordered and dates in", () => {
    expect(weekState(list, "2026-12-20")).toBe("planned");
    expect(weekState(checked, "2026-12-20")).toBe("checked");
    expect(weekState(ordered, "2026-12-20")).toBe("ordered");
    expect(weekState(ordered, "2026-12-27")).toBe("dates");
    expect(weekState(checked, null)).toBe("checked");
  });
  it("is ended by the dates whatever mark is missing or late", () => {
    expect(weekState(checked, "2026-12-27")).toBe("dates");
    expect(weekState(list, "2026-12-27")).toBe("dates");
    expect(weekState({ ...checked, ordered: "2026-12-28T09:00:00.000Z" }, "2026-12-27")).toBe("dates");
    expect(weekState({ ...ordered, ordered: "2026-12-27T09:00:00.000Z" }, "2026-12-27")).toBe("dates"); // delivered on the day it was ordered
  });
  it("isn't ended by the last delivery, even one on the day of the check", () => {
    expect(weekState(checked, "2026-12-23")).toBe("checked");
    expect(weekState(list, "2026-12-22")).toBe("planned");
  });
  it("reads a timestamp's day in the family's time zone", () => {
    expect(homeDay("2026-06-30T23:30:00.000Z")).toBe("2026-07-01");
    expect(homeDay("2026-12-23")).toBe("2026-12-23");
    expect(homeDay("nope")).toBe("");
  });
});

describe("the kitchen check's guess", () => {
  const round = { updated: "2026-12-22", delivered: "2026-12-13" };
  it("keeps shelf items as they were last time, at home when never asked, and buys the rest", () => {
    expect(guessHave({ quantity: "200g" }, "Pantry", undefined, round)).toBe(true);
    expect(guessHave({ quantity: "200g" }, "Pantry", { have: false, on: "2026-11-01" }, round)).toBeUndefined();
    expect(guessHave({ quantity: "200g" }, "Frozen", { have: 50, on: "2026-11-01" }, round)).toBe(50);
    expect(guessHave({}, "Tins & jars", { have: 50, on: "2026-11-01" }, round)).toBe(true);
    expect(guessHave({ quantity: "2" }, "Fresh produce", undefined, round)).toBeUndefined();
    expect(guessHave({ quantity: "2" }, "Fresh produce", { have: true, on: "2026-12-11" }, round)).toBeUndefined();
  });
  it("keeps a fresh item's answer when the list is rebuilt in the same week, not after a delivery", () => {
    expect(guessHave({ quantity: "2" }, "Fresh produce", { have: 1, on: "2026-12-21" }, round)).toBe(1);
    expect(guessHave({ quantity: "2" }, "Fresh produce", { have: true, on: "2026-12-21" }, { ...round, delivered: "2026-12-21" })).toBeUndefined();
  });
  it("reads and writes the file, and ignores a bad one", () => {
    const m = { b: { have: 2, on: "2026-12-01" }, a: { have: false, on: "2026-12-01" } };
    expect(Object.keys(JSON.parse(serializeAtHome(m)))).toEqual(["a", "b"]);
    expect(loadAtHome(serializeAtHome(m))).toEqual(m);
    const warnings: string[] = [];
    expect(loadAtHome('{"a":{"have":-1}}', (w) => warnings.push(w))).toEqual({});
    expect(warnings).toHaveLength(1);
    expect(loadAtHome(null)).toEqual({});
    expect(idsByName({ rice: { name: "Basmati rice" } }).get("basmati rice")).toBe("rice");
  });
});
