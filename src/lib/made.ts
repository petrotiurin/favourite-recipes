// "Done" on a recipe of this week (islands/Made.tsx). A made recipe is paler on the home page and no longer counts for what to use first
// (madeItems in shared/use-by-state.ts). What was saved from this browser shows at once, until the site has it (a deploy takes a minute or so).
import { madeItems, type RecipeUse } from "../../shared/use-by-state.ts";
import { load, save } from "./shopping-state.ts";
import { isFresh, localWeek, type WeekProps } from "./week-local.ts";

const KEY = "made-saved";
type Saved = Record<string, { saved: string; made: boolean }>;

const fresh = (): Saved => Object.fromEntries(Object.entries(load<Saved | null>(KEY, null) ?? {}).filter(([, s]) => typeof s?.made === "boolean" && isFresh(s.saved)));

/** Is the recipe made: as saved from here a moment ago, else as the build has it. */
export const madeNow = (slug: string, built: boolean): boolean => fresh()[slug]?.made ?? built;

export const keepMade = (slug: string, made: boolean): void => save(KEY, { ...fresh(), [slug]: { saved: new Date().toISOString(), made } });

/** The delivered items only recipes made already needed. */
export function itemsMade(uses: readonly RecipeUse[], week: WeekProps | null): Set<string> {
  const built = new Map(uses.filter((u) => !u.next).map((u) => [u.slug, !!u.made]));
  return madeItems(uses, (slug) => madeNow(slug, built.get(slug) ?? false), !!week && localWeek(week).state === "dates");
}

/** Shows what was saved from here on this week's tiles (Tile.astro writes the rest): paler, and after everything still to cook, as the build orders them (indexOrder). */
export function markMade(root: ParentNode, uses: readonly RecipeUse[]): void {
  for (const u of uses) {
    if (u.next) continue;
    const tile = root.querySelector<HTMLElement>(`.tile.is-current[data-slug="${u.slug}"]`);
    if (!tile) continue;
    const made = madeNow(u.slug, !!u.made);
    tile.classList.toggle("is-made", made);
    tile.querySelector<HTMLElement>(".tile-made")!.hidden = !made;
  }
  const tiles = [...root.querySelectorAll<HTMLElement>(".tile.is-current")];
  const isMade = (t: HTMLElement) => t.classList.contains("is-made");
  const ordered = [...tiles.filter((t) => !isMade(t)), ...tiles.filter(isMade)];
  if (ordered.every((t, i) => t === tiles[i])) return;
  tiles.at(-1)!.after(...ordered); // still before the rest of the book
}
