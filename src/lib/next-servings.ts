// The servings steppers on the Next week page: one per tile (NextServings.tsx), one Save for all of them. The store belongs to the page: it is emptied when
// another page is swapped in (as src/lib/servings.ts is).
import { signal } from "@preact/signals";
import type { Plan } from "../../shared/shopping-quantity.ts";

export const MAX_SERVINGS = 12;
/** slug -> servings picked but not saved yet. */
export const picked = signal<Plan>({});
/** The plan as saved, once the page has read what this browser knows. */
export const savedPlan = signal<Plan | null>(null);

export const resetServings = (): void => {
  picked.value = {};
  savedPlan.value = null;
};
if (typeof document !== "undefined") document.addEventListener("astro:before-swap", resetServings);

/** One tap: a pick back on the saved number is no change. */
export function pick(plan: Plan, slug: string, delta: number): void {
  const next = (picked.value[slug] ?? plan[slug]) + delta;
  if (next < 1 || next > MAX_SERVINGS) return;
  const { [slug]: _old, ...rest } = picked.value;
  picked.value = next === plan[slug] ? rest : { ...rest, [slug]: next };
}
