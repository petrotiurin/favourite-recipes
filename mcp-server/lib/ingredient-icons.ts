// The ingredients' icons (images/ingredients/<catalogue id>.webp; the kitchen check and the shopping list show them). When a commit changes the
// catalogue, the icons of its new items are made just before it and go in the same commit (= one site deploy), and a removed item's icon goes with it.
// Dry runs never commit, so they never pay for one. A failed icon never stops the commit: the page shows the item's first letter, and the next commit
// that changes the catalogue tries again.
import { CATALOGUE_PATH, parseCatalogue } from "./catalogue.ts";
import { config } from "./config.ts";
import { errorMessage } from "./errors.ts";
import { generateIngredientIcon } from "./image-generation.ts";
import { normalizeIcon } from "./images.ts";
import type { ChangeSet } from "./github.ts";

const DIR = "images/ingredients";
/** At most this many a commit: each costs a little under a cent, and a commit waits for them. */
export const MAX_ICONS = 8;

/** Stages the icons a catalogue change needs. Never throws. */
export async function stageIcons(cs: ChangeSet): Promise<void> {
  if (!cs.staged.get(CATALOGUE_PATH)) return;
  try {
    const catalogue = parseCatalogue((await cs.read(CATALOGUE_PATH))?.toString("utf8"));
    const before = parseCatalogue((await cs.readBranch(CATALOGUE_PATH))?.toString("utf8"));
    const have = new Set((await cs.list(DIR)).map((f) => f.replace(/\.webp$/, "")));
    for (const id of Object.keys(before)) if (!catalogue[id] && have.has(id)) cs.remove(`${DIR}/${id}.webp`);
    if (!config.openrouterKey) return;
    const missing = Object.keys(catalogue).filter((id) => !catalogue[id].skip && !have.has(id));
    const fresh = missing.filter((id) => !before[id]);
    // what an earlier commit couldn't make; with no icons at all there is no set to complete
    const retry = have.size ? missing.filter((id) => before[id]) : [];
    await Promise.all(
      [...fresh, ...retry].slice(0, MAX_ICONS).map(async (id) => {
        try {
          cs.write(`${DIR}/${id}.webp`, await normalizeIcon(await generateIngredientIcon(catalogue[id])));
        } catch (err) {
          console.warn(`No icon for ${id}:`, errorMessage(err));
        }
      })
    );
  } catch (err) {
    console.warn("Ingredient icons skipped:", errorMessage(err));
  }
}
