// The photo groups card (docs/parallel-photo-reading.md 2.8). After the turn that hands a photo report to the model (the follow-up, or the user's
// own next turn), the site adds ONE card built from the photo_reads rows, but only when there is something to ask: every recipe the report's
// photos went into (title, photo numbers, already in the tray or not) and the pairs the grouping model wasn't sure about, with what the reader
// saw. A sure grouping shows no card. When the user says a grouping is wrong, the model's UI tool fix_photo_groups shows the same card as the
// correction view (`fix`: every recipe of the chat's photos, a tap on a photo moves it). The panel draws the photos (it has
// them, by number), shows a live preview as the user answers, and sends everything with one Done.
//
// Done is answered here with no model call, like the drafts review card: the answers become read_recipe_photos corrections (join, split, skip,
// and "remember" for a "two recipes" answer about photos already apart) through applyCorrections, so the photos that changed are grouped with
// the user's word and read again, and the next report brings a fresh card. Everything on the card comes from our own rows, never the model; the
// client sends only { pairs, moves } back, checked against the card it answered.
import { readsOf, applyCorrections } from "./photo-queue.ts";
import { pairsToAsk } from "./photo-grouper.ts";
import { loadTray } from "./tray.ts";
import { uiOf, type UiRow } from "./draft-review.ts";
import { MAX_CARD_PHOTOS, cardPhotos, correctionsFor, groupsAfter, pairKey, photosLabel, rereadCount, changedGroups } from "../../shared/photo-groups.ts";
import type { MoveTarget, PairAnswer, PhotoGroupAnswers, PhotoGroupsCard, PhotoQuestion } from "../../shared/photo-groups.ts";
import type { Caller } from "./types/common.ts";
import type { PhotoRead } from "./types/photos.ts";
import type { MessageRow, PhotoReadRow } from "./types/rows.ts";

const TITLE_MAX = 80;

/** A read photo's recipe as the card names it. */
function titleOf(read: PhotoRead | null | undefined): string {
  if (!read) return "Not read";
  if (read.kind === "dish") return "A photo of a dish";
  if (read.kind !== "recipe") return "Not a recipe";
  const t = String(read.recipe?.title || "").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, TITLE_MAX) : "No title";
}

/** What the reader saw of one side of a pair, in words: "Photo 5 has no title or ingredients". */
function sideOf(read: PhotoRead | null | undefined, n: number, members: number[]): string {
  const label = members.length > 1 ? `${photosLabel(members)} (read together)` : `Photo ${n}`;
  const verb = members.length > 1 ? "have" : "has";
  if (!read) return `${label} couldn't be read`;
  if (read.kind === "dish") return `${label} ${members.length > 1 ? "are" : "is"} a photo of a dish`;
  if (read.kind !== "recipe") return `${label} ${members.length > 1 ? "aren't" : "isn't"} a recipe on ${members.length > 1 ? "their" : "its"} own`;
  const missing = [!read.has_title && "title", !read.has_ingredients && "ingredients", !read.has_method && "method"].filter((x): x is string => !!x);
  if (!missing.length) return `${label} ${members.length > 1 ? "look" : "looks"} like a whole recipe`;
  return `${label} ${verb} no ${missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(", ")} or ${missing[missing.length - 1]}`}`;
}

/**
 * The card for the photos a report covered: every recipe (group) with one of those photos in it, and the pairs to ask about among them. Null
 * when none of them was read into a recipe (all failed, or skipped since). `stagedIds` are the tray's item ids (a card staged from a group).
 */
export function buildCard(rows: readonly PhotoReadRow[], reported: readonly number[], stagedIds: ReadonlySet<string>): PhotoGroupsCard | null {
  const want = new Set(reported);
  const live = rows.filter((r) => r.status === "read" && r.result);
  const byGroup = new Map<string, PhotoReadRow[]>();
  for (const r of live) {
    const id = r.group_id || String(r.n);
    byGroup.set(id, [...(byGroup.get(id) || []), r]);
  }
  const groups = [...byGroup.values()]
    .filter((members) => members.some((r) => want.has(r.n)))
    .map((members) => members.sort((x, y) => x.n - y.n))
    .sort((x, y) => x[0].n - y[0].n);
  // over the cap, the newest recipes stay (a report covers at most the cap; the correction view can cover a long chat)
  let count = 0;
  const kept = [...groups].reverse().filter((g) => (count += g.length) <= MAX_CARD_PHOTOS).reverse();
  if (!kept.length) return null;
  const onCard = new Map<number, number[]>(); // photo -> its group's photos
  for (const g of kept) for (const r of g) onCard.set(r.n, g.map((x) => x.n));
  const readOf = new Map<number, PhotoRead | null>(live.map((r) => [r.n, r.result]));
  const asks = pairsToAsk(live.map((r) => ({ n: r.n, group_id: r.group_id, same: r.same, joined_to: r.joined_to, split_from: r.split_from, split_from_prev: r.split_from_prev, isNew: want.has(r.n) })));
  const questions: PhotoQuestion[] = asks
    .filter((x) => onCard.has(x.a) && onCard.has(x.b))
    .map((x) =>
      x.kind === "conflict"
        ? { a: x.a, b: x.b, kind: "check" as const, why: `These were read as one recipe, but they look like different recipes.` }
        : { a: x.a, b: x.b, kind: "unsure" as const, why: `${sideOf(readOf.get(x.a), x.a, onCard.get(x.a)!)}. ${sideOf(readOf.get(x.b), x.b, onCard.get(x.b)!)}.` }
    );
  return {
    groups: kept.map((g) => ({ photos: g.map((r) => r.n), title: titleOf(g[0].result), staged: g.some((r) => !!r.tray_item_id && stagedIds.has(r.tray_item_id)) })),
    questions,
  };
}

/** The photos the claimed notes reported (photo reports only), in order. */
export function reportedPhotos(claimed: readonly Pick<MessageRow, "content">[]): number[] {
  const out = new Set<number>();
  for (const e of claimed) {
    const c = e.content as { kind?: unknown; photos?: unknown } | null;
    if (c?.kind !== "photos" || !Array.isArray(c.photos)) continue;
    for (const n of c.photos) if (Number.isInteger(n) && n > 0) out.add(n);
  }
  return [...out].sort((x, y) => x - y);
}

/** The card for the notes a turn handed over, or null (no photo report among them, nothing read, or nothing to ask). Never throws. */
export async function cardForNotes(conversationId: string, claimed: readonly Pick<MessageRow, "content">[]): Promise<PhotoGroupsCard | null> {
  const reported = reportedPhotos(claimed);
  if (!reported.length) return null;
  try {
    const [rows, tray] = await Promise.all([readsOf(conversationId), loadTray().catch(() => null)]);
    const card = buildCard(rows, reported, new Set((tray?.items || []).map((i) => i.id)));
    return card && card.questions.length ? card : null; // a sure grouping isn't shown: the user opens it by saying something is wrong
  } catch (err) {
    console.error("Building the photo groups card failed:", err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** The correction view: every recipe the chat's read photos made (the newest, up to the cap), with any pair still to ask. Null when none is read. */
export async function correctionCard(conversationId: string): Promise<PhotoGroupsCard | null> {
  const [rows, tray] = await Promise.all([readsOf(conversationId), loadTray().catch(() => null)]);
  const read = rows.filter((r) => r.status === "read" && r.result).map((r) => r.n);
  const card = buildCard(rows, read, new Set((tray?.items || []).map((i) => i.id)));
  return card ? { ...card, fix: true } : null;
}

/** The newest photo groups card the editor was shown since their last message, or null (answered, or none). Stored rows. */
export function openPhotoGroups(rows: readonly UiRow[]): PhotoGroupsCard | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role === "user") return null;
    const card = row.role === "assistant" ? uiOf(row.content)?.photo_groups : undefined;
    if (card) return card;
  }
  return null;
}

/** The client's answers checked against the card: { answers } or { error }. Answers about pairs or photos that aren't on the card are ignored. */
export function parsePhotoAnswers(raw: unknown, card: PhotoGroupsCard): { answers: PhotoGroupAnswers; error?: undefined } | { error: string; answers?: undefined } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Send the answers as { pairs, moves }." };
  const pairsIn: unknown = Reflect.get(raw, "pairs") ?? {};
  const movesIn: unknown = Reflect.get(raw, "moves") ?? {};
  if (!pairsIn || typeof pairsIn !== "object" || Array.isArray(pairsIn) || !movesIn || typeof movesIn !== "object" || Array.isArray(movesIn)) return { error: "Send the answers as { pairs, moves }." };
  const pairs: Record<string, PairAnswer> = {};
  for (const q of card.questions) {
    const key = pairKey(q.a, q.b);
    const a: unknown = Object.hasOwn(pairsIn, key) ? Reflect.get(pairsIn, key) : undefined;
    if (a === undefined || a === null) continue;
    if (a !== "same" && a !== "two") return { error: `That isn't an answer for photos ${q.a} and ${q.b}.` };
    pairs[key] = a;
  }
  const photos = new Set(cardPhotos(card));
  const moves: Record<string, MoveTarget> = {};
  for (const n of photos) {
    const to: unknown = Object.hasOwn(movesIn, String(n)) ? Reflect.get(movesIn, String(n)) : undefined;
    if (to === undefined || to === null) continue;
    if (to === "new" || to === "skip") moves[String(n)] = to;
    else if (typeof to === "number" && photos.has(to) && to !== n) moves[String(n)] = to;
    else return { error: `That isn't somewhere photo ${n} can go.` };
  }
  return { answers: { pairs, moves } };
}

/**
 * Does what the answers ask: the corrections through applyCorrections (which takes the cards staged from changed recipes out of the tray and
 * puts their photos back on the queue). Resolves the line the user is told, in fixed words.
 */
export async function applyPhotoAnswers(conversationId: string, card: PhotoGroupsCard, answers: PhotoGroupAnswers, { caller, origin }: { caller: Caller; origin?: string }): Promise<{ line: string; reread: number }> {
  const c = correctionsFor(card, answers);
  const nothing = !c.join.length && !c.split.length && !c.skip.length && !c.remember.length;
  const lines = nothing ? [] : await applyCorrections(conversationId, c, { caller, origin });
  const changed = changedGroups(card, answers);
  const again = groupsAfter(card, answers).groups.filter((g) => changed.has(g.id)).flatMap((g) => g.photos).sort((x, y) => x - y);
  const reread = rereadCount(card, answers);
  const bits: string[] = [];
  if (again.length) bits.push(`Reading ${photosLabel(again).replace(/^P/, "p")} again: I'll come back when ${again.length === 1 ? "it's" : "they're"} read.`);
  if (c.skip.length) bits.push(`Left out ${photosLabel(c.skip).replace(/^P/, "p")}.`);
  if (lines.some((l) => l.startsWith("Took "))) bits.push("The cards already added from them came out of the plan; the new read replaces them.");
  if (!bits.length) bits.push("Thanks: the recipes stay as they are.");
  return { line: bits.join(" "), reread };
}
