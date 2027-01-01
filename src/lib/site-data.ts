// What the pages need from the repo's data files: the recipes (from the collection, checked by its schema) and the shopping list.
import fs from "node:fs";
import path from "node:path";
import { getCollection, type CollectionEntry } from "astro:content";
import type { RecipeFrontmatter } from "../../shared/recipe.ts";
import { loadShoppingList, type ShoppingList } from "../../shared/shopping-list.ts";
import { firstUseBy, loadUseBy, recipeUseBy, recipeUses, type UseByFile } from "../../shared/use-by.ts";
import { loadAtHome } from "../../shared/at-home.ts";
import { guessFor, iconsFor, useByProps, weekProps } from "./shopping.ts";
import type { Catalogue } from "../../shared/catalogue.ts";
import { byStatusThenTitle, isMade, isNextWeek, isThisWeek } from "./status.ts";

const ROOT = process.cwd();
const SHOPPING_LIST_FILE = path.join(ROOT, "shopping-list.json");
const USE_BY_FILE = path.join(ROOT, "use-by.json");
const AT_HOME_FILE = path.join(ROOT, "data", "at-home.json");
const CATALOGUE_FILE = path.join(ROOT, "data", "ingredients.json");
const ICONS_DIR = path.join(ROOT, "images", "ingredients");

/** A recipe as the pages read it: its frontmatter (validated by the recipes collection, src/content.config.ts) plus `body` (the Markdown), `file` and the collection `entry` (what Astro renders the Markdown from). */
export type Recipe = RecipeFrontmatter & { body: string; file: string; entry: CollectionEntry<"recipes"> };

let cached: Recipe[] | undefined;

/**
 * All recipes, this week first (drafts first), then the rest; alphabetical within each group. Their frontmatter was checked by the
 * collection's schema and the catalogue when it loaded (a recipe that breaks either fails the build); the body is checked here: the
 * ingredients live in the frontmatter, so no "## Ingredients" section may be left in it.
 */
export async function getRecipes(): Promise<Recipe[]> {
  if (!cached) {
    const entries = await getCollection("recipes");
    const errors: string[] = [];
    const recipes = entries.map((entry) => {
      const file = path.basename(entry.filePath ?? `${entry.id}.md`);
      const body = entry.body ?? "";
      if (/^##\s+Ingredients\b/im.test(body)) errors.push(`${file}: the ingredients live in the frontmatter now; remove the "## Ingredients" section`);
      return { ...entry.data, body, file, entry } as Recipe;
    });
    if (errors.length) throw new Error(`Recipe bodies don't check out:\n- ${errors.join("\n- ")}`);
    cached = recipes.sort(byStatusThenTitle);
  }
  return cached;
}

/**
 * The shopping list is written by the agent (via the MCP server's update_shopping_list tool) for next week's recipes, and shown as-is
 * until the agent writes a new one: switching weeks doesn't touch it, so after the switch it still shows the list made for what is now
 * this week. It is blank only when there is no list. The recipes it links to are the ones it was built from that still exist.
 */
export function getShoppingList(allRecipes: Recipe[]): { list: ShoppingList; recipes: Recipe[] } | null {
  if (!fs.existsSync(SHOPPING_LIST_FILE)) return null;
  const list = loadShoppingList(fs.readFileSync(SHOPPING_LIST_FILE, "utf8"), (message) => console.warn(message));
  if (!list) return null;
  const covered = new Set(Array.isArray(list.recipes) ? list.recipes : []);
  return { list, recipes: allRecipes.filter((r) => covered.has(r.slug)) };
}

let useBy: UseByFile | null | undefined;

/**
 * The use-by dates of the last delivery (use-by.json, docs/use-by.md), written by the agent and the site's use-by page through the
 * backend. A missing file means no dates; an invalid one is warned about and ignored, like the shopping list, so a bad file never blocks a deploy.
 */
export function getUseBy(): UseByFile | null {
  if (useBy === undefined) useBy = fs.existsSync(USE_BY_FILE) ? loadUseBy(fs.readFileSync(USE_BY_FILE, "utf8"), (message) => console.warn(message)) : null;
  return useBy;
}

/**
 * A recipe's first use-by (docs/use-by.md): the soonest date of its lines from the last delivery, frozen and optional lines left out. Only for
 * recipes in this week or next week, like the line marks; null otherwise, for one that is made already, or when no line counts. Shown on its tile and beside its calories.
 */
export function recipeFirstUseBy(recipe: Pick<RecipeFrontmatter, "ingredients" | "current" | "next" | "draft" | "made">): string | null {
  if (isMade(recipe)) return null;
  if (!isThisWeek(recipe) && !isNextWeek(recipe)) return null;
  return firstUseBy(recipeUseBy(recipe.ingredients, getUseBy()));
}

/** The ingredient catalogue (data/ingredients.json; the recipes collection already checked it against its schema), for item names. */
export function getCatalogue(): Catalogue {
  return fs.existsSync(CATALOGUE_FILE) ? (JSON.parse(fs.readFileSync(CATALOGUE_FILE, "utf8")) as Catalogue) : {};
}

/** The week's shopping for the pages (docs/guided-week.md): the list, where the week is, the kitchen check's guess, the last delivery's dates and which recipes use them. */
export function getWeek(allRecipes: Recipe[]) {
  const useBy = useByProps(getUseBy(), getCatalogue());
  const shopping = getShoppingList(allRecipes);
  const uses = recipeUses(allRecipes, shopping?.list.recipes ?? []);
  if (!shopping) return { useBy, uses, shopping: null, week: null, guess: {}, icons: {} };
  const memory = loadAtHome(fs.existsSync(AT_HOME_FILE) ? fs.readFileSync(AT_HOME_FILE, "utf8") : null, (message) => console.warn(message));
  const guess = guessFor(shopping.list, memory, getCatalogue(), useBy?.delivered ?? null);
  const icons = iconsFor(shopping.list, getCatalogue(), (id) => fs.existsSync(path.join(ICONS_DIR, `${id}.webp`)));
  return { useBy, uses, shopping, guess, icons, week: weekProps(shopping.list, guess, useBy, allRecipes.filter(isNextWeek).map((r) => r.slug)) };
}

/** What a recipe uses, for the home page's search: each ingredient as the recipe says it and as it is bought, lower case, each once. */
export function ingredientNames(recipe: Pick<RecipeFrontmatter, "ingredients">): string[] {
  const catalogue = (catalogueNames ??= getCatalogue());
  return [...new Set((recipe.ingredients ?? []).flatMap((i) => [i.name, catalogue[i.item ?? ""]?.name ?? i.name].map((n) => n.toLowerCase().replaceAll("|", " "))))];
}
let catalogueNames: Catalogue | undefined;
