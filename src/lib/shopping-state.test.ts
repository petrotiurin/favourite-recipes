import { describe, expect, it } from "vitest";
import { answerFor, buildAisles, counts, forgetOtherLists, keysFor, listedHave, need, needText, placesOf, remaining, startingHave, stepFor, stepHave, type Have } from "./shopping-state.ts";

const props = {
  plan: { a: 4, b: 2 },
  sections: [
    { name: "Veg", items: [{ name: "Garlic", quantity: "4", recipes: ["a"] }, { name: "Spinach", quantity: "200g", recipes: ["a"], have: 100 }, { name: "Salt" }] },
    { name: "Pantry", items: [{ name: "Rice", quantity: "400g", recipes: ["a", "b"], amounts: { a: 200, b: 200 } }, { name: "Oil", quantity: "1", have: true }, { name: "Lemons", quantity: "1.5" }] },
  ],
};
const aisles = buildAisles(props.sections);
const rows = aisles.flatMap((a) => a.rows);
const row = (name: string) => rows.find((r) => r.item.name === name)!;

describe("where things are kept", () => {
  it("groups the aisles by place, in walking order; an aisle nobody placed is in the cupboard", () => {
    const list = buildAisles(["Frozen", "Fresh produce", "Pantry", "Meat & fish", "Party", "Bakery"].map((name) => ({ name, items: name === "Bakery" ? [] : [{ name: `${name} thing` }] })));
    expect(placesOf(list).map((p) => [p.name, p.aisles.map((a) => a.name)])).toEqual([["Fridge & fresh", ["Fresh produce", "Meat & fish"]], ["Cupboard", ["Pantry", "Party"]], ["Freezer", ["Frozen"]]]);
  });
});

describe("the shopping page's numbers", () => {
  it("gives every item an id and splits its quantity", () => {
    expect(rows.map((r) => r.id)).toEqual(["0-0", "0-1", "0-2", "1-0", "1-1", "1-2"]);
    expect(row("Spinach")).toMatchObject({ amount: 200, unit: "g" });
    expect(row("Salt").amount).toBeUndefined();
  });

  it("scales each recipe's share by its servings (the plan, or the picked ones)", () => {
    const plan = props.plan;
    expect(need(row("Garlic"), plan)).toBe(8); // one recipe at 4: 4 x 4 / 2
    expect(need(row("Rice"), plan)).toBe(600);
    expect(need(row("Rice"), { a: 2, b: 2 })).toBe(400);
    expect(need(row("Salt"), plan)).toBeNull();
    expect(needText(row("Garlic"), plan)).toBe("8");
    expect(needText(row("Rice"), { a: 2, b: 2 })).toBe("400g"); // as written when it is the same
    expect(needText(row("Rice"), plan)).toBe("600g");
    expect(needText(row("Lemons"), { a: 1, b: 1 })).toBe("¾"); // 1.5 for 1 of 2 servings, the nearest ¼ ⅓ ½ ⅔ ¾
    expect(needText(row("Salt"), plan)).toBe("");
  });

  it("works out what's left to buy after the stocktake", () => {
    const plan = props.plan;
    const have: Have = { "0-1": 100, "1-1": true, "0-0": 20 };
    expect(remaining(row("Spinach"), have, plan)).toEqual({ status: "partial", left: 300 });
    expect(remaining(row("Oil"), have, plan)).toEqual({ status: "home", left: 0 });
    expect(remaining(row("Garlic"), have, plan)).toEqual({ status: "home", left: 0 }); // 20 of 8
    expect(remaining(row("Rice"), have, plan)).toEqual({ status: "buy", left: 600 });
    expect(remaining(row("Salt"), { "0-2": 5 }, plan)).toEqual({ status: "buy", left: null }); // nothing to measure
    expect(counts(rows, have, plan)).toEqual({ buy: 4, home: 2, partly: 1 });
  });

  it("picks a step that suits the amount", () => {
    const plan = props.plan;
    expect(stepFor(row("Garlic"), plan)).toBe(1);
    expect(stepFor(row("Garlic"), { a: 1 })).toBe(0.5);
    expect(stepFor(row("Rice"), plan)).toBe(50); // 600g
    expect(stepFor(row("Spinach"), { a: 1 })).toBe(25); // 100g
    expect(stepFor(row("Spinach"), { a: 0.25 })).toBe(5); // 25g
  });

  it("moves an amount at home by round steps, up to all of it and down to none", () => {
    const { plan } = props;
    const rice = row("Rice"); // needs 600g, in steps of 50
    expect(stepHave(rice, {}, plan, 1)).toBe(50);
    expect(stepHave(rice, { "1-0": true }, plan, -1)).toBe(550);
    expect(stepHave(rice, { "1-0": 550 }, plan, 1)).toBe(true);
    expect(stepHave(rice, { "1-0": 50 }, plan, -1)).toBeUndefined();
    expect(stepHave(rice, { "1-0": 130 }, plan, 1)).toBe(150); // an odd amount goes to the next round one
    expect(stepHave(rice, { "1-0": 130 }, plan, -1)).toBe(100);
    expect(stepHave(row("Lemons"), { "1-2": true }, { a: 4, b: 4 }, -1)).toBe(2.5);
    expect(stepHave(row("Salt"), {}, plan, 1)).toBe(true); // nothing to measure
    expect(answerFor(8, 8)).toBe(true);
    expect(answerFor(8, 0)).toBeUndefined();
  });

  it("opens the check from the guess with what the family mentioned on top, or from the saved answers", () => {
    const guess: Have = { "1-0": true, "0-1": true };
    expect(listedHave(aisles)).toEqual({ "0-1": 100, "1-1": true });
    expect(startingHave({ guess }, listedHave(aisles), false)).toEqual({ "1-0": true, "0-1": 100, "1-1": true });
    expect(startingHave({ guess }, listedHave(aisles), true)).toEqual({ "0-1": 100, "1-1": true });
  });
});

it("forgets what was kept for other lists and for the page as it was, and keeps other keys", () => {
  localStorage.clear();
  const mine = keysFor("v1").draft;
  for (const k of [mine, "shopping-check:old", "shopping-ticks:v1", "shopping-stocktake:old", "shopping-delivery:old", "shopping-editor-session", "shopping-collapsed"]) localStorage.setItem(k, "1");
  forgetOtherLists("v1");
  expect(Object.keys(localStorage).sort()).toEqual([mine, "shopping-editor-session"].sort());
});
