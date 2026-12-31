// The build-time parts of the week's shopping (docs/guided-week.md): the plan, where the week is, the kitchen check's guess and the islands' props. The
// numbers are src/lib/shopping-state.ts, which the islands use too.
import crypto from "node:crypto";
import { DEFAULT_SERVINGS, type Plan, type ShoppingList } from "../../shared/shopping-list.ts";
import { SHELF, guessHave, idsByName, type AtHome } from "../../shared/at-home.ts";
import { weekState } from "../../shared/week-state.ts";
import { buildAisles, counts, listedHave, remaining, startingHave, type Have } from "./shopping-state.ts";
import type { WeekProps } from "./week-local.ts";
import type { Catalogue } from "../../shared/catalogue.ts";
import type { UseByFile } from "../../shared/use-by.ts";
import type { UseByProps } from "./use-by-tab.ts";

/** slug -> planned servings for every recipe the list covers. */
export function planOf(list: ShoppingList): Plan {
  const plan: Plan = {};
  for (const slug of [...(Array.isArray(list.recipes) ? list.recipes : [])].sort()) {
    const n = list.servings?.[slug];
    plan[slug] = Number.isInteger(n) && (n as number) > 0 ? (n as number) : DEFAULT_SERVINGS;
  }
  return plan;
}

/** Identifies this list by its items (not by what's at home), so nothing the browser keeps carries over to a new one. */
export const listVersion = (list: ShoppingList): string =>
  crypto.createHash("sha256").update(JSON.stringify(list.sections.map((s) => s.items.map((i) => [i.name, i.quantity || ""])))).digest("hex").slice(0, 12);

/** The kitchen check's guess for every item, by row id (docs/guided-week.md; the rule is shared/at-home.ts). */
export function guessFor(list: ShoppingList, memory: AtHome, catalogue: Catalogue, delivered: string | null): Have {
  const ids = idsByName(catalogue);
  const guess: Have = {};
  for (const { name, rows } of buildAisles(list.sections)) {
    for (const row of rows) {
      const have = guessHave(row.item, name, memory[ids.get(row.item.name.trim().toLowerCase()) ?? ""], { updated: list.updated, delivered });
      if (have !== undefined) guess[row.id] = have;
    }
  }
  return guess;
}

/** Row id -> the address of its ingredient's icon, for the rows that have one. `has`: whether there is an icon for a catalogue id. */
export function iconsFor(list: ShoppingList, catalogue: Catalogue, has: (id: string) => boolean): Record<string, string> {
  const ids = idsByName(catalogue);
  const icons: Record<string, string> = {};
  for (const row of buildAisles(list.sections).flatMap((a) => a.rows)) {
    const id = ids.get(row.item.name.trim().toLowerCase());
    if (id && has(id)) icons[row.id] = `images/ingredients/${id}.webp`;
  }
  return icons;
}

/** Where the week is, for the home card and the pages behind it (docs/guided-week.md). `nextSlugs`: the recipes planned for next week now. */
export function weekProps(list: ShoppingList, guess: Have, useBy: UseByProps | null, nextSlugs: readonly string[]): WeekProps {
  const plan = planOf(list);
  const aisles = buildAisles(list.sections);
  const rows = aisles.flatMap((a) => a.rows);
  const listed = listedHave(aisles);
  const delivered = useBy?.delivered ?? null;
  const covered = [...(list.recipes ?? [])].sort().join();
  return {
    version: listVersion(list),
    state: weekState(list, delivered),
    stocktake: list.stocktake ?? null,
    ordered: list.ordered ?? null,
    delivered,
    plan,
    total: rows.length,
    buy: counts(rows, listed, plan).buy,
    guessed: counts(rows, startingHave({ guess }, listed, false), plan).home,
    outdated: nextSlugs.length > 0 && covered !== [...nextSlugs].sort().join(),
    useByVersion: useBy?.version ?? "",
  };
}

/** The use-by props (docs/use-by.md): every item of the last delivery with its catalogue name; null without one. */
export function useByProps(file: UseByFile | null, catalogue: Catalogue): UseByProps | null {
  if (!file || !Object.keys(file.items).length) return null;
  const rows = Object.entries(file.items).map(([id, e]) => ({ id, name: catalogue[id]?.name ?? id.replace(/-/g, " "), use_by: e.use_by, ...(e.frozen ? { frozen: true as const } : {}) }));
  const version = crypto.createHash("sha256").update(JSON.stringify([file.delivered, rows])).digest("hex").slice(0, 12);
  return { delivered: file.delivered, rows, version };
}

/** The ordered items that go off, for "Add dates yourself": what was left to buy, minus what keeps (the shelf aisles, staples). */
export function datableItems(list: ShoppingList, catalogue: Catalogue): { id: string; name: string }[] {
  const ids = idsByName(catalogue);
  const plan = planOf(list);
  const aisles = buildAisles(list.sections);
  const have = listedHave(aisles);
  return aisles
    .filter((a) => !SHELF.includes(a.name))
    .flatMap((a) => a.rows.filter((r) => remaining(r, have, plan).status !== "home"))
    .flatMap((r) => {
      const id = ids.get(r.item.name.trim().toLowerCase());
      return id && !catalogue[id].staple && !catalogue[id].skip ? [{ id, name: r.item.name }] : [];
    });
}
