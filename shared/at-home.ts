// data/at-home.json (docs/guided-week.md): the last answer to "is it at home?" for every item a kitchen check has asked about, by catalogue id.
// The next check opens filled in from it. It is a memory for that guess, not a record of what is in the kitchen: nothing is bought or left out
// because of it until an editor presses Done.
import { z } from "zod";
import { ITEM_ID, type Catalogue } from "./catalogue.ts";
import { addDays, isDate } from "./use-by-state.ts";
import { parseQuantity } from "./shopping-quantity.ts";

export const atHomeSchema = z.record(
  z.string().regex(ITEM_ID, "an item id is kebab-case"),
  z.strictObject({
    have: z.union([z.boolean(), z.number().positive()]).describe("true: enough, false: none, a number: that much, in the item's shopping unit"),
    on: z.string().refine(isDate, "a date is YYYY-MM-DD").describe("The day of the answer"),
  })
);
export type AtHome = z.infer<typeof atHomeSchema>;

/** Reads the file: empty for no file or an invalid one (`warn` says why), so a bad file only costs the guess. */
export function loadAtHome(text: string | null | undefined, warn?: (message: string) => void): AtHome {
  if (!text) return {};
  try {
    return atHomeSchema.parse(JSON.parse(text));
  } catch (err) {
    warn?.(`Ignoring data/at-home.json: ${(err as Error).message}`);
    return {};
  }
}

/** The file as it is written: keys sorted, one item a line, so a commit's diff shows only what changed. */
export const serializeAtHome = (memory: AtHome): string =>
  `{\n${Object.keys(memory).sort().map((id) => `  ${JSON.stringify(id)}: ${JSON.stringify({ have: memory[id].have, on: memory[id].on })}`).join(",\n")}\n}\n`;

/** List item name (lower case) -> catalogue id. The list's items carry only names, which the server takes from the catalogue. */
export function idsByName(catalogue: Catalogue): Map<string, string> {
  return new Map(Object.entries(catalogue).map(([id, e]) => [e.name.trim().toLowerCase(), id]));
}

/** Aisles whose food keeps: what was at home last time probably still is. */
export const SHELF: readonly string[] = ["Pantry", "Tins & jars", "Frozen"];
/** A fresh item's answer holds this long: a list rebuilt in the same week keeps it. */
const SAME_WEEK_DAYS = 5;

/**
 * What the kitchen check opens with for one item: undefined (needs buying), true (enough at home) or an amount. Shelf items are as they were last
 * time, or at home if nobody was ever asked; anything else needs buying, unless it was answered in this same round (since the last delivery and
 * within a few days of the list being made).
 */
export function guessHave(
  item: { quantity?: string },
  section: string,
  answer: AtHome[string] | undefined,
  { updated, delivered }: { updated?: string; delivered?: string | null }
): true | number | undefined {
  const sameWeek = !!answer && !!updated && isDate(updated) && answer.on >= addDays(updated, -SAME_WEEK_DAYS) && (!delivered || answer.on > delivered);
  if (!sameWeek && !SHELF.includes(section)) return undefined;
  if (!answer) return true;
  if (answer.have === false) return undefined;
  // an amount only means something for an item the list gives an amount for
  return answer.have === true || !parseQuantity(item.quantity) ? true : answer.have;
}
