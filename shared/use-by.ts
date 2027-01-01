// use-by.json (docs/use-by.md): the use-by date of everything the last delivery brought, by catalogue item id, and which of those went into
// the freezer. A snapshot of the last delivery, not of the fridge: the next delivery replaces the whole file. The zod schema is the source of
// truth for the file (the site's build and the backend both read it with loadUseBy). The date logic the browser needs is in use-by-state.ts
// (no zod), re-exported here.
import { z } from "zod";
import { ITEM_ID } from "./catalogue.ts";
import { isDate, type RecipeUse, type UseByEntry } from "./use-by-state.ts";

export * from "./use-by-state.ts";

const dateSchema = z.string().refine(isDate, "a date is YYYY-MM-DD");

export const useByEntrySchema = z.strictObject({
  use_by: dateSchema.describe("The use-by date printed on the pack"),
  frozen: z.literal(true).optional().describe("In the freezer: the date stops counting"),
});

export const useByFileSchema = z.strictObject({
  delivered: dateSchema.describe("The day the delivery arrived"),
  items: z.record(z.string().regex(ITEM_ID, "an item id is kebab-case"), useByEntrySchema),
});
export type UseByFile = z.infer<typeof useByFileSchema>;

/** Reads use-by.json: null for no file or an invalid one (`warn` says why), so a bad file never blocks a deploy. */
export function loadUseBy(text: string | null | undefined, warn?: (message: string) => void): UseByFile | null {
  if (!text) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    warn?.(`Ignoring use-by.json: ${(err as Error).message}`);
    return null;
  }
  const parsed = useByFileSchema.safeParse(raw);
  if (!parsed.success) {
    warn?.(`Ignoring use-by.json: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(file)"}: ${i.message}`).join("; ")}`);
    return null;
  }
  return parsed.data;
}

/** The file as it is written: keys sorted, `use_by` before `frozen`, so a commit's diff shows only what changed. */
export function serializeUseBy(file: UseByFile): string {
  const items: Record<string, UseByEntry> = {};
  for (const id of Object.keys(file.items).sort()) {
    const e = file.items[id];
    items[id] = { use_by: e.use_by, ...(e.frozen ? { frozen: true as const } : {}) };
  }
  return `${JSON.stringify({ delivered: file.delivered, items }, null, 2)}\n`;
}

/** The fields of an ingredient line recipeUseBy reads. */
export interface UseByLine {
  item?: string;
  optional?: unknown;
}

/**
 * For one recipe: each ingredient line's entry in use-by.json, or null (not delivered, or an optional line). Same order as `ingredients`.
 * It doesn't know what day it is: "use soon" and "past its date" are decided in the browser (useByState).
 */
export function recipeUseBy(ingredients: readonly UseByLine[], useBy: UseByFile | null | undefined): (UseByEntry | null)[] {
  return ingredients.map((i) => (useBy && i.item && i.optional !== true && Object.hasOwn(useBy.items, i.item) ? useBy.items[i.item] : null));
}

/** What madeItems works from: every recipe of this week, and those of next week the shopping list covers (a recipe in both is there twice). */
export function recipeUses(recipes: readonly { slug: string; current?: boolean; next?: boolean; made?: boolean; ingredients: readonly UseByLine[] }[], listed: readonly string[]): RecipeUse[] {
  return recipes.flatMap((r) => {
    const items = [...new Set(r.ingredients.flatMap((i) => (i.item && i.optional !== true ? [i.item] : [])))];
    return [
      ...(r.current === true ? [{ slug: r.slug, items, ...(r.made === true ? { made: true as const } : {}) }] : []),
      ...(r.next === true && listed.includes(r.slug) ? [{ slug: r.slug, items, next: true as const }] : []),
    ];
  });
}
