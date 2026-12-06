import { beforeEach, expect, it } from "vitest";
import { afterSave, changedIds, loadUseByLocal, savePayload, saveUseByLocal, tabRows, urgentCount, useByKeys, withEdit, type UseByLocal, type UseByRow } from "./use-by-tab.ts";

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
  expect(urgentCount(rows, empty, TODAY)).toBe(2);
  expect(urgentCount(rows, empty, null)).toBe(0); // the build doesn't know what day it is
});

it("edits: a changed item moves to its place; back to the saved value is no change", () => {
  let local = withEdit(rows, empty, "milk", { use_by: "2026-12-06" });
  expect(changedIds(rows, local)).toEqual(["milk"]);
  expect(tabRows(rows, local, TODAY).map((r) => r.row.id)).toEqual(["coriander", "milk", "spinach", "chicken"]);
  local = withEdit(rows, local, "chicken", { use_by: "2026-12-07" }); // unfrozen
  local = withEdit(rows, local, "milk", { use_by: "2026-12-12" }); // back to how it was
  expect(changedIds(rows, local)).toEqual(["chicken"]);
  expect(urgentCount(rows, local, TODAY)).toBe(3);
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
