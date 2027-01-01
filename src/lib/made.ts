// The "Made" ticks under this week's tiles (islands/Made.tsx): one per recipe, one Save for all of them. A recipe that is made no longer counts for what to
// use first (madeItems in shared/use-by-state.ts). The store belongs to the page: it is emptied when another page is swapped in (as next-servings.ts is).
import { signal } from "@preact/signals";
import { madeItems, type RecipeUse } from "../../shared/use-by-state.ts";
import { load, save } from "./shopping-state.ts";
import { isFresh, localWeek, type WeekProps } from "./week-local.ts";

/** slug -> made, for every recipe of this week. */
export type Made = Record<string, boolean>;

const KEY = "made-saved";
/** Ticked or unticked, not saved yet. */
export const ticked = signal<Made>({});
/** The ticks as saved, once saved from this page. */
export const savedMade = signal<Made | null>(null);

export const resetMade = (): void => {
  ticked.value = {};
  savedMade.value = null;
};
if (typeof document !== "undefined") document.addEventListener("astro:before-swap", resetMade);

/** What the build knows: this week's recipes. */
export const builtMade = (uses: readonly RecipeUse[]): Made => Object.fromEntries(uses.filter((u) => !u.next).map((u) => [u.slug, !!u.made]));

/** The ticks as saved: from this browser until the site has them (or this week changed since), else the build's. */
export function currentMade(built: Made): Made {
  if (savedMade.value) return savedMade.value;
  const s = load<{ saved: string; base: Made; made: Made } | null>(KEY, null);
  if (s && isFresh(s.saved) && s.made && JSON.stringify(s.base) === JSON.stringify(built)) return s.made;
  save(KEY, undefined);
  return built;
}

export function keepMade(built: Made, made: Made): void {
  save(KEY, { saved: new Date().toISOString(), base: built, made });
  savedMade.value = made;
}

/** One tap: back to what is saved is no change. */
export function tick(saved: Made, slug: string): void {
  const next = !(ticked.value[slug] ?? saved[slug]);
  const { [slug]: _old, ...rest } = ticked.value;
  ticked.value = next === saved[slug] ? rest : { ...rest, [slug]: next };
}

/** The delivered items only recipes made already needed, as saved. */
export function itemsMade(uses: readonly RecipeUse[], week: WeekProps | null): Set<string> {
  const made = currentMade(builtMade(uses));
  return madeItems(uses, (slug) => made[slug] === true, !!week && localWeek(week).state === "dates");
}
