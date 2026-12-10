import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { parseRecipe, serializeRecipe, slugify, tidyTitle, instructionWarnings, unusedIngredients, trailingText } from "../lib/recipe-format.ts";
import { dishPrompt } from "../lib/image-generation.ts";
import { isAllowedPath } from "../lib/github.ts";

const RECIPES = new URL("../../recipes/", import.meta.url);

test("every existing recipe round-trips byte-for-byte", () => {
  for (const f of readdirSync(RECIPES)) {
    const raw = readFileSync(new URL(f, RECIPES), "utf8");
    const { data, sections } = parseRecipe(raw);
    assert.equal(serializeRecipe(data, sections), raw, f);
  }
});

test("slugify matches existing slugs", () => {
  assert.equal(slugify("Harissa Tuna Pitta"), "harissa-tuna-pitta");
  assert.equal(slugify("Mac & Cheese!"), "mac-and-cheese");
  assert.equal(slugify("Crème Brûlée"), "creme-brulee");
  assert.equal(slugify("Mum's Pie"), "mums-pie");
});

test("tidyTitle: ALL-CAPS titles become Title Case, anything already cased is kept", () => {
  assert.equal(tidyTitle("HONEY STICKY FIG COTTAGE CHEESE TOASTS"), "Honey Sticky Fig Cottage Cheese Toasts");
  assert.equal(tidyTitle("FISH PIE EN CROÛTE"), "Fish Pie en Croûte");
  assert.equal(tidyTitle("AIR-FRIED SALMON WITH RICE AND A CURRY BROTH"), "Air-Fried Salmon with Rice and a Curry Broth");
  assert.equal(tidyTitle("CHEAT'S SHAKSHUKA: THE QUICK ONE"), "Cheat's Shakshuka: The Quick One");
  assert.equal(tidyTitle("WHAT TO DO WITH"), "What to Do With", "first and last words are always capitalised");
  assert.equal(tidyTitle("  Spaced   Out  "), "Spaced Out");
  assert.equal(tidyTitle("50G Protein Toasties: The BCT"), "50G Protein Toasties: The BCT");
  assert.equal(tidyTitle("Mac & Cheese"), "Mac & Cheese");
  assert.equal(tidyTitle("123"), "123");
});

test("dishPrompt: the user's description of the photo leads, over the house style", () => {
  const p = dishPrompt({ title: "Flatbreads", ingredients: [], description: "on a wooden chopping board" });
  assert.match(p, /How it looks \(follow this; where it differs from the style below, it wins\): on a wooden chopping board/);
  assert.doesNotMatch(dishPrompt({ title: "Flatbreads", ingredients: [] }), /How it looks/);
});

test("instruction warnings flag unbolded ingredients", () => {
  const w = instructionWarnings([{ name: "oats" }, { name: "honey" }], ["Mix the **oats** with honey"]);
  assert.deepEqual(w, ['Step 1 mentions "honey" without bolding it.']);
});

test("instruction warnings flag ingredients no step uses (a cut-off method), leniently", () => {
  const ings = [
    { name: "jumbo oats" }, { name: "oranges" }, { name: "egg whites" }, { name: "tahini (sesame paste)" }, { name: "honey" },
    { name: "salt" }, { name: "frozen sweetcorn" }, { name: "hot stock" }, { name: "chives", optional: true },
  ];
  const steps = ["Combine the **oats** and the **zest of oranges**.", "Char the **corn**, add the **stock** and season.", "Bake for 20 minutes."];
  assert.deepEqual(unusedIngredients(ings, steps), ["egg whites", "tahini (sesame paste)", "honey"]);
  const w = instructionWarnings(ings, steps).filter((x) => x.startsWith("INGREDIENTS_NOT_IN_STEPS"));
  assert.equal(w.length, 1);
  assert.match(w[0], /no step uses "egg whites", "tahini \(sesame paste\)", "honey"/);
  assert.match(w[0], /clearer or fuller photo/);
  assert.deepEqual(unusedIngredients([{ name: "цукру" }], ["Додайте **цукор**."]), [], "inflected words count");
  assert.deepEqual(unusedIngredients([{ name: "honey" }], []), [], "no method at all is reported elsewhere");
});

test("trailing text after the method is detected", () => {
  assert.equal(trailingText("1. a\n2. b\n\nApprox. 400 kcal"), "Approx. 400 kcal");
  assert.equal(trailingText("1. a\n2. b"), "");
});

test("path allowlist", () => {
  assert.ok(isAllowedPath("recipes/foo-bar.md"));
  assert.ok(isAllowedPath("images/recipes/foo.jpg"));
  for (const p of ["build.js", "mcp-server/lib/server.js", "recipes/../build.js", ".github/workflows/deploy.yml", "recipes/Foo.md", "images/recipes/x.svg", "recipes/sub/x.md"]) {
    assert.ok(!isAllowedPath(p), p);
  }
});

test("instruction warnings flag quantities repeated in the method", () => {
  const w = instructionWarnings([{ name: "sugar" }, { name: "olive oil" }], [
    "Add 37.5 g **sugar** and stir",
    "Heat 1 tablespoon of **olive oil**",
    "Add half the **sugar**, then the remaining **olive oil**",
    "Bake for 45 minutes at 180°C",
  ]);
  assert.equal(w.length, 2);
  assert.match(w[0], /^Step 1 repeats a quantity \("37\.5 g sugar"\)/);
  assert.match(w[1], /^Step 2 repeats a quantity \("1 tablespoon olive oil"\)/);
});

test("shopping-list.json is writable; other root files still aren't", () => {
  assert.equal(isAllowedPath("shopping-list.json"), true);
  assert.equal(isAllowedPath("build.js"), false);
  assert.equal(isAllowedPath("data/shopping-list.json"), false);
  assert.equal(isAllowedPath("data/ingredients.json"), true, "the ingredient catalogue");
  assert.equal(isAllowedPath("data/other.json"), false);
});

test("shopping list rejects kitchen measures and mixed sums", async () => {
  const { validateSections, ShoppingListError } = await import("../lib/shopping-list.ts");
  const list = (quantity: any) => [{ name: "Section", items: [{ name: "Rice vinegar", quantity }] }];
  assert.doesNotThrow(() => validateSections(list("145ml")));
  assert.doesNotThrow(() => validateSections(list("2 heads")));
  assert.throws(() => validateSections(list("3 tbsp")), ShoppingListError);
  assert.throws(() => validateSections(list("100ml + 3 tbsp")), ShoppingListError);
  assert.throws(() => validateSections(list("2 heaped tbsp")), ShoppingListError);
});
