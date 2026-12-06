import { test, expect } from "vitest";
import { addDays, dayLabel, firstUseBy, firstUseByLabel, firstUseByState, firstUseByWords, isDate, tabDay, loadUseBy, localToday, recipeUseBy, serializeUseBy, shortDay, useByLabel, useByOrder, useByState, type UseByFile } from "../use-by.ts";

test("isDate: real calendar dates only", () => {
  expect(isDate("2026-12-05")).toBe(true);
  expect(isDate("2028-02-29")).toBe(true);
  expect(isDate("2026-02-30")).toBe(false);
  expect(isDate("2026-2-3")).toBe(false);
  expect(isDate("5 Dec")).toBe(false);
  expect(isDate(undefined)).toBe(false);
});

test("addDays and localToday", () => {
  expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  // the reader's own day, not UTC's
  expect(localToday(new Date(2026, 11, 6, 0, 30))).toBe("2026-12-06");
});

test("useByState: frozen beats the date; past it, today or tomorrow, else nothing", () => {
  const today = "2026-12-06";
  expect(useByState({ use_by: "2026-12-01", frozen: true }, today)).toBe("frozen");
  expect(useByState({ use_by: "2026-12-05" }, today)).toBe("expired");
  expect(useByState({ use_by: "2026-12-06" }, today)).toBe("soon");
  expect(useByState({ use_by: "2026-12-07" }, today)).toBe("soon");
  expect(useByState({ use_by: "2026-12-08" }, today)).toBeNull();
  expect(useByState(null, today)).toBeNull();
});

test("labels: the date only in words, never on the line", () => {
  const today = "2026-12-06";
  expect(shortDay("2026-12-05")).toBe("Sat 5 Dec");
  expect(dayLabel("2026-12-06", today)).toBe("Today");
  expect(dayLabel("2026-12-07", today)).toBe("Tomorrow");
  expect(dayLabel("2026-12-05", today)).toBe("Yesterday");
  expect(dayLabel("2026-12-14", today)).toBe("Mon 14 Dec");
  expect(useByLabel({ use_by: "2026-12-05" }, today)).toBe("Past its use-by (Sat 5 Dec)");
  expect(useByLabel({ use_by: "2026-12-06" }, today)).toBe("Use soon: use-by today (Sun 6 Dec)");
  expect(useByLabel({ use_by: "2026-12-07" }, today)).toBe("Use soon: use-by tomorrow (Mon 7 Dec)");
  expect(useByLabel({ use_by: "2026-12-09", frozen: true }, today)).toBe("Frozen (use-by was Wed 9 Dec)");
  expect(useByLabel({ use_by: "2026-12-20" }, today)).toBeNull();
});

test("useByOrder: soonest first, frozen last, then by name", () => {
  const rows = [
    { name: "Chicken", entry: { use_by: "2026-12-01", frozen: true as const } },
    { name: "Milk", entry: { use_by: "2026-12-10" } },
    { name: "Coriander", entry: { use_by: "2026-12-05" } },
    { name: "Basil", entry: { use_by: "2026-12-05" } },
  ];
  expect(useByOrder(rows).map((r) => r.name)).toEqual(["Basil", "Coriander", "Milk", "Chicken"]);
});

test("loadUseBy: the file, or null with a warning", () => {
  const file: UseByFile = { delivered: "2026-12-05", items: { coriander: { use_by: "2026-12-05" }, "chicken-thighs": { use_by: "2026-12-09", frozen: true } } };
  expect(loadUseBy(JSON.stringify(file))).toEqual(file);
  expect(loadUseBy(null)).toBeNull();
  const warnings: string[] = [];
  expect(loadUseBy("{ nope", (m) => warnings.push(m))).toBeNull();
  expect(loadUseBy(JSON.stringify({ ...file, items: { coriander: { use_by: "5 Dec" } } }), (m) => warnings.push(m))).toBeNull();
  expect(loadUseBy(JSON.stringify({ ...file, items: { coriander: { use_by: "2026-12-05", frozen: false } } }), (m) => warnings.push(m))).toBeNull();
  expect(loadUseBy(JSON.stringify({ ...file, items: { Coriander: { use_by: "2026-12-05" } } }), (m) => warnings.push(m))).toBeNull();
  expect(warnings).toHaveLength(4);
  expect(warnings[1]).toMatch(/items\.coriander\.use_by: a date is YYYY-MM-DD/);
});

test("serializeUseBy: keys sorted, use_by before frozen", () => {
  const text = serializeUseBy({ delivered: "2026-12-05", items: { zest: { frozen: true, use_by: "2026-12-09" } as never, apple: { use_by: "2026-12-08" } } });
  expect(text).toBe('{\n  "delivered": "2026-12-05",\n  "items": {\n    "apple": {\n      "use_by": "2026-12-08"\n    },\n    "zest": {\n      "use_by": "2026-12-09",\n      "frozen": true\n    }\n  }\n}\n');
});

test("recipeUseBy: the delivered lines, optional ones left out", () => {
  const useBy: UseByFile = { delivered: "2026-12-05", items: { coriander: { use_by: "2026-12-05" }, chicken: { use_by: "2026-12-09", frozen: true } } };
  const lines = [{ item: "chicken" }, { item: "rice" }, { item: "coriander", optional: true }, { item: "coriander" }, {}];
  expect(recipeUseBy(lines, useBy)).toEqual([{ use_by: "2026-12-09", frozen: true }, null, null, { use_by: "2026-12-05" }, null]);
  expect(recipeUseBy(lines, null)).toEqual([null, null, null, null, null]);
  // not fooled by object keys
  expect(recipeUseBy([{ item: "constructor" }], useBy)).toEqual([null]);
});

test("firstUseBy: the soonest date that counts; frozen and missing lines left out", () => {
  expect(firstUseBy([{ use_by: "2026-12-09" }, null, { use_by: "2026-12-07" }, { use_by: "2026-12-01", frozen: true }])).toBe("2026-12-07");
  expect(firstUseBy([{ use_by: "2026-12-01", frozen: true }, null])).toBeNull();
  expect(firstUseBy([])).toBeNull();
});

test("the first use-by's words, label and tab against today", () => {
  const today = "2026-12-06";
  expect(firstUseByState("2026-12-05", today)).toBe("expired");
  expect(firstUseByWords("2026-12-05", today)).toEqual({ strong: "past", rest: " · 5 Dec" });
  expect(firstUseByWords("2026-12-06", today)).toEqual({ strong: "today", rest: " · 6 Dec" });
  expect(firstUseByWords("2026-12-07", today)).toEqual({ strong: "tomorrow", rest: " · 7 Dec" });
  expect(firstUseByWords("2026-12-09", today)).toEqual({ strong: "Wed 9 Dec", rest: "" });
  expect(firstUseByLabel("2026-12-05", today)).toBe("Past its use-by (Sat 5 Dec)");
  expect(firstUseByLabel("2026-12-07", today)).toBe("Use by tomorrow (Mon 7 Dec)");
  expect(firstUseByLabel("2026-12-09", today)).toBe("Use by Wed 9 Dec");
  expect(tabDay("2026-12-07")).toBe("Mon 7");
});
