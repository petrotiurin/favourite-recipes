import { beforeEach, expect, it } from "vitest";
import { afterSave, changedIds, loadUseByLocal, savePayload, saveUseByLocal, tabRows, useByKeys, useFirstWords, withEdit, type UseByLocal, type UseByRow } from "./use-by-tab.ts";

const rows: UseByRow[] = [
  { id: "milk", name: "Milk", use_by: "2026-12-12" },
  { id: "coriander", name: "Coriander", use_by: "2026-12-05" },
  { id: "chicken", name: "Chicken", use_by: "2026-12-07", frozen: true },
  { id: "spinach", name: "Spinach", use_by: "2026-12-07" },
];
const empty: UseByLocal = { saved: {}, draft: {} };
const TODAY = "2026-12-06";
beforeEach(() => localStorage.clear());

it("lists soonest first and frozen last, each with its state today", () => {
  expect(tabRows(rows, empty, TODAY).map((r) => [r.row.id, r.state])).toEqual([["coriander", "expired"], ["spinach", "soon"], ["milk", null], ["chicken", "frozen"]]);
  expect(tabRows(rows, empty, null).every((r) => r.state === null)).toBe(true); // the build doesn't know what day it is
});

it("edits: a changed item moves to its place; back to the saved value is no change", () => {
  let local = withEdit(rows, empty, "milk", { use_by: "2026-12-06" });
  expect(changedIds(rows, local)).toEqual(["milk"]);
  expect(tabRows(rows, local, TODAY).map((r) => r.row.id)).toEqual(["coriander", "milk", "spinach", "chicken"]);
  local = withEdit(rows, local, "chicken", { use_by: "2026-12-07" }); // unfrozen
  local = withEdit(rows, local, "milk", { use_by: "2026-12-12" }); // back to how it was
  expect(changedIds(rows, local)).toEqual(["chicken"]);
  expect(savePayload(rows, local)).toEqual([{ item: "chicken", use_by: "2026-12-07", frozen: false, base: "2026-12-07" }]);
});

it("after Save the changes count as saved (and are the base of the next one) until the site redeploys", () => {
  let local = withEdit(rows, empty, "coriander", { use_by: "2026-12-10", frozen: true });
  local = afterSave(rows, local);
  expect(local).toEqual({ saved: { coriander: { use_by: "2026-12-10", frozen: true } }, draft: {} });
  expect(changedIds(rows, local)).toEqual([]);
  local = withEdit(rows, local, "coriander", { use_by: "2026-12-11" });
  expect(savePayload(rows, local)).toEqual([{ item: "coriander", use_by: "2026-12-11", frozen: false, base: "2026-12-10" }]);
});

it("keeps its state per build, forgetting other builds' and items it doesn't know", () => {
  const props = { delivered: "2026-12-05", rows, version: "v2" };
  localStorage.setItem("use-by-draft:v1", JSON.stringify({ milk: { use_by: "2026-12-01" } }));
  saveUseByLocal("v2", { saved: { milk: { use_by: "2026-12-13" } }, draft: { spinach: { use_by: "2026-12-09" }, caviar: { use_by: "2026-12-09" } } });
  expect(loadUseByLocal(props)).toEqual({ saved: { milk: { use_by: "2026-12-13" } }, draft: { spinach: { use_by: "2026-12-09" } } });
  expect(localStorage.getItem("use-by-draft:v1")).toBeNull();
  saveUseByLocal("v2", empty);
  expect(Object.values(useByKeys("v2")).map((k) => localStorage.getItem(k))).toEqual([null, null]);
});

it("says what to use first on the home page: the soonest three, then what is past its date", () => {
  expect(useFirstWords(rows, empty, TODAY)).toBe("Spinach tomorrow, Milk Sat 12 Dec. 1 past its date");
  expect(useFirstWords(rows, empty, "2026-12-05")).toBe("Coriander today, Spinach Mon 7 Dec, Milk Sat 12 Dec");
  expect(useFirstWords(rows, empty, "2026-12-20")).toBe("3 past their date");
  expect(useFirstWords([rows[2]], empty, TODAY)).toBe("Everything with a date is in the freezer");
  expect(useFirstWords(rows, { saved: { spinach: { use_by: "2026-12-07", frozen: true } }, draft: { milk: { use_by: "2026-12-06" } } }, TODAY)).toBe("Milk Sat 12 Dec. 1 past its date"); // saved counts, unsaved doesn't
});
