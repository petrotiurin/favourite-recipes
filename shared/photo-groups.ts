// The photo groups card (docs/parallel-photo-reading.md 2.8): which recipe each read photo went into, the pairs the grouping model wasn't sure
// about, and the user's answers. Pure logic shared by the panel (the live preview as the user answers) and the server (what the answers do to the
// photos), so the two can never disagree. No zod here: the browser imports this file.

/** One recipe on the card: its photos (picked order), its title as read, and whether a card staged from it is in the tray. */
export interface PhotoGroup {
  photos: number[];
  title: string;
  staged: boolean;
}

/**
 * A pair to ask about: "unsure" = in different recipes, the model wasn't sure they're apart; "check" = read as one recipe although the model
 * thought them different (joined through other photos). `why` is what the reader saw, in plain words.
 */
export interface PhotoQuestion {
  a: number;
  b: number;
  kind: "unsure" | "check";
  why: string;
}

export interface PhotoGroupsCard {
  groups: PhotoGroup[];
  questions: PhotoQuestion[];
  /** The correction view (the model's fix_photo_groups, when the user says a grouping is wrong), not a question after a report. */
  fix?: boolean;
}

export type PairAnswer = "same" | "two";
/** Where a photo goes: with the recipe that holds this photo, a recipe of its own, or left out. */
export type MoveTarget = number | "new" | "skip";
/** The user's answers: by pair ("3-5") and by moved photo ("5"). */
export interface PhotoGroupAnswers {
  pairs: Record<string, PairAnswer>;
  moves: Record<string, MoveTarget>;
}

export const pairKey = (a: number, b: number): string => `${a}-${b}`;
export const MAX_CARD_PHOTOS = 30; // a report covers at most this many photos (MAX_UNREPORTED)
export const GROUP_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** A recipe after the answers: `id` is the card group it grew from (an index into card.groups), or a number past them for a new one. */
export interface GroupAfter {
  id: number;
  photos: number[];
}

/** The card's photos in picked order. */
export const cardPhotos = (card: PhotoGroupsCard): number[] => card.groups.flatMap((g) => g.photos).sort((x, y) => x - y);

/**
 * The recipes the answers would make: "same" merges the two photos' recipes; "two" on a "check" pair takes the later photo out on its own; then
 * each move, in photo order. Groups come back in picked order of their first photo; ids are stable (a group keeps its card index, so it keeps
 * its letter while the user works).
 */
export function groupsAfter(card: PhotoGroupsCard, answers: PhotoGroupAnswers): { groups: GroupAfter[]; skipped: number[] } {
  const idOf = new Map<number, number>();
  card.groups.forEach((g, i) => g.photos.forEach((n) => idOf.set(n, i)));
  let next = card.groups.length;
  for (const q of card.questions) {
    const a = answers.pairs[pairKey(q.a, q.b)];
    if (!idOf.has(q.a) || !idOf.has(q.b)) continue;
    if (a === "same") {
      const from = idOf.get(q.b);
      const to = idOf.get(q.a)!;
      for (const [n, id] of idOf) if (id === from) idOf.set(n, to);
    } else if (a === "two" && idOf.get(q.a) === idOf.get(q.b)) {
      idOf.set(q.b, next++);
    }
  }
  const skipped: number[] = [];
  const moved = Object.keys(answers.moves).map(Number).filter((n) => idOf.has(n)).sort((x, y) => x - y);
  for (const n of moved) {
    const to = answers.moves[String(n)];
    if (to === "skip") {
      idOf.delete(n);
      skipped.push(n);
    } else if (to === "new") {
      const alone = [...idOf.values()].filter((id) => id === idOf.get(n)).length === 1;
      if (!alone) idOf.set(n, next++);
    } else if (typeof to === "number" && to !== n && idOf.has(to)) {
      idOf.set(n, idOf.get(to)!);
    }
  }
  const byId = new Map<number, number[]>();
  for (const [n, id] of [...idOf].sort((x, y) => x[0] - y[0])) byId.set(id, [...(byId.get(id) || []), n]);
  const groups = [...byId].map(([id, photos]) => ({ id, photos })).sort((x, y) => x.photos[0] - y.photos[0]);
  return { groups, skipped };
}

const sameSet = (a: number[], b: number[]) => a.length === b.length && a.every((n, i) => n === b[i]);

/** The recipes whose photos change (they are read again), as group ids after the answers. */
export function changedGroups(card: PhotoGroupsCard, answers: PhotoGroupAnswers): Set<number> {
  const { groups } = groupsAfter(card, answers);
  return new Set(groups.filter((g) => !card.groups.some((o) => sameSet(o.photos, g.photos))).map((g) => g.id));
}

/** How many photos are read again. */
export function rereadCount(card: PhotoGroupsCard, answers: PhotoGroupAnswers): number {
  const changed = changedGroups(card, answers);
  return groupsAfter(card, answers).groups.filter((g) => changed.has(g.id)).reduce((sum, g) => sum + g.photos.length, 0);
}

/**
 * What the answers ask of the photo queue: `join` the recipes that gained photos, `split` every pair of photos that was one recipe and no
 * longer is, `skip` the left-out photos, and `remember` the "two recipes" answers about photos that are already apart (stored so they're not
 * asked again, without reading anything again).
 */
export function correctionsFor(card: PhotoGroupsCard, answers: PhotoGroupAnswers): { join: number[][]; split: number[][]; skip: number[]; remember: number[][] } {
  const baseOf = new Map<number, number>();
  card.groups.forEach((g, i) => g.photos.forEach((n) => baseOf.set(n, i)));
  const { groups, skipped } = groupsAfter(card, answers);
  const finalOf = new Map<number, number>();
  for (const g of groups) for (const n of g.photos) finalOf.set(n, g.id);
  const join = groups.filter((g) => new Set(g.photos.map((n) => baseOf.get(n))).size > 1).map((g) => g.photos);
  const split: number[][] = [];
  const all = [...finalOf.keys()].sort((x, y) => x - y);
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const [x, y] = [all[i], all[j]];
      if (baseOf.get(x) === baseOf.get(y) && finalOf.get(x) !== finalOf.get(y)) split.push([x, y]);
    }
  }
  const remember: number[][] = [];
  for (const q of card.questions) {
    if (answers.pairs[pairKey(q.a, q.b)] !== "two" || !finalOf.has(q.a) || !finalOf.has(q.b)) continue;
    if (finalOf.get(q.a) === finalOf.get(q.b)) continue; // moved together after all: the join wins
    if (!split.some(([x, y]) => x === q.a && y === q.b)) remember.push([q.a, q.b]);
  }
  return { join, split, skip: skipped, remember };
}

const and = (ns: (number | string)[]): string => (ns.length <= 1 ? ns.join("") : `${ns.slice(0, -1).join(", ")} and ${ns[ns.length - 1]}`);

/** The answers as the user's message in the chat (fixed words, what the model sees in the history). */
export function answersText(card: PhotoGroupsCard, answers: PhotoGroupAnswers): string {
  const out: string[] = [];
  for (const q of card.questions) {
    const a = answers.pairs[pairKey(q.a, q.b)];
    if (a === "same") out.push(`Photos ${q.a} and ${q.b}: same recipe.`);
    else if (a === "two") out.push(`Photos ${q.a} and ${q.b}: two recipes.`);
  }
  const photos = new Set(cardPhotos(card));
  for (const key of Object.keys(answers.moves).sort((x, y) => Number(x) - Number(y))) {
    const n = Number(key);
    const to = answers.moves[key];
    if (!photos.has(n)) continue;
    if (to === "skip") out.push(`Leave out photo ${n}.`);
    else if (to === "new") out.push(`Photo ${n} is a recipe of its own.`);
    else if (typeof to === "number" && photos.has(to)) out.push(`Photo ${n} goes with photo ${to}.`);
  }
  return out.length ? out.join(" ") : "The photos are grouped right.";
}

/** "Photos 3 and 5", "Photo 4". */
export const photosLabel = (ns: number[]): string => (ns.length === 1 ? `Photo ${ns[0]}` : `Photos ${and(ns)}`);
