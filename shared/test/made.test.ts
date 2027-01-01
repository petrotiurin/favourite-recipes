import { expect, it } from "vitest";
import { madeItems, recipeUses } from "../use-by.ts";

const recipe = (slug: string, items: string[], over: object = {}) => ({ slug, ingredients: items.map((item) => ({ item })), ...over });
const done = (recipes: Parameters<typeof recipeUses>[0], nextCounts = false, listed: string[] = []) => [...madeItems(recipeUses(recipes, listed), (slug) => !!recipes.find((r) => r.slug === slug)?.made, nextCounts)];

it("an item is done with once every recipe of this week that uses it is made", () => {
  const salad = recipe("salad", ["chicken", "coriander"], { current: true, made: true });
  expect(done([salad])).toEqual(["chicken", "coriander"]);
  expect(done([salad, recipe("tacos", ["coriander"], { current: true })])).toEqual(["chicken"]);
  expect(done([salad, recipe("book", ["chicken"])])).toEqual(["chicken", "coriander"]);
});
it("an optional line neither needs an item nor uses it up", () => {
  const optional = (slug: string, over: object) => ({ slug, ingredients: [{ item: "chives", optional: true }], current: true, ...over });
  expect(done([optional("a", { made: true })])).toEqual([]);
  expect(done([recipe("b", ["chives"], { current: true, made: true }), optional("a", {})])).toEqual(["chives"]);
});
it("next week only keeps an item when this delivery was for it, in both weeks too", () => {
  const both = recipe("salad", ["chicken"], { current: true, next: true, made: true });
  expect(done([both], false, ["salad"])).toEqual(["chicken"]);
  expect(done([both], true, ["salad"])).toEqual([]);
  expect(done([both], true, [])).toEqual(["chicken"]); // planned after the list: nothing was bought for it
});
