import { describe, expect, it } from "vitest";
import type { ShoppingList } from "../../shared/shopping-list.ts";
import type { Catalogue } from "../../shared/catalogue.ts";
import { datableItems, guessFor, iconsFor, listVersion, planOf, useByProps, weekProps } from "./shopping.ts";

const list: ShoppingList = {
  updated: "2026-11-20T10:00:00Z",
  recipes: ["b", "a"],
  servings: { a: 2, b: 0 },
  stocktake: "2026-11-21T11:00:00Z",
  sections: [
    { name: "Veg", items: [{ name: "Garlic", quantity: "4", have: true }, { name: "Spinach", quantity: "200g", recipes: ["a"], have: 100 }, { name: "Salt" }] },
    { name: "Pantry", items: [{ name: "Rice", quantity: "400g", recipes: ["a", "b"], amounts: { a: 200, b: 200 } }, { name: "Oil", quantity: "1", have: true }] },
  ],
};

describe("the shopping page's numbers", () => {
  it("plans every covered recipe, 4 when none is set or it's no use", () => {
    expect(planOf(list)).toEqual({ a: 2, b: 4 });
  });

  it("changes the version with the items and quantities, not with the check or the plan", () => {
    expect(listVersion(list)).toMatch(/^[0-9a-f]{12}$/);
    expect(listVersion({ ...list, stocktake: undefined, servings: {} })).toBe(listVersion(list));
    expect(listVersion({ ...list, sections: [{ name: "Veg", items: [{ name: "Garlic", quantity: "5" }] }] })).not.toBe(listVersion(list));
  });
});

describe("the week", () => {
  const catalogue: Catalogue = { garlic: { name: "Garlic" }, spinach: { name: "Spinach" }, salt: { name: "Salt", staple: true }, rice: { name: "Rice" }, oil: { name: "Oil" } };
  const file = { delivered: "2026-11-25", items: { spinach: { use_by: "2026-11-28" } } };
  const planned: ShoppingList = { ...list, stocktake: undefined, sections: list.sections.map((s) => ({ ...s, items: s.items.map(({ have: _have, ...i }) => i) })) };

  it("knows where it is and what is left to buy", () => {
    expect(weekProps(list, {}, null, ["a", "b"])).toMatchObject({ state: "checked", total: 5, buy: 3, outdated: false, delivered: null, useByVersion: "" });
    expect(weekProps({ ...list, ordered: "2026-11-22T09:00:00Z" }, {}, null, []).state).toBe("ordered");
    const dates = useByProps(file, catalogue);
    expect(weekProps(list, {}, dates, ["a"])).toMatchObject({ state: "dates", outdated: true, delivered: "2026-11-25", useByVersion: dates!.version });
  });

  it("guesses what's at home by catalogue id, and says how much of the list that is", () => {
    const guess = guessFor(planned, { rice: { have: false, on: "2026-10-01" }, garlic: { have: true, on: "2026-10-01" } }, catalogue, null);
    expect(guess).toEqual({ "1-1": true }); // oil: never asked; rice: ran out last time; garlic is fresh, so last month's doesn't count
    expect(weekProps(planned, guess, null, [])).toMatchObject({ state: "planned", guessed: 1, buy: 5 });
  });

  it("finds each row's icon by catalogue id, and leaves out a row that has none", () => {
    expect(iconsFor(list, catalogue, (id) => id !== "rice")).toMatchObject({ "0-0": "images/ingredients/garlic.webp" });
    expect(iconsFor(list, catalogue, (id) => id !== "rice")).not.toHaveProperty("1-0");
    expect(iconsFor(list, catalogue, () => false)).toEqual({});
  });

  it("asks for dates of what was bought and goes off", () => {
    expect(datableItems(list, catalogue)).toEqual([{ id: "spinach", name: "Spinach" }]); // garlic was at home, salt is a staple, the pantry keeps
  });
});
