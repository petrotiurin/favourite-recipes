// The photo groups card (docs/parallel-photo-reading.md 2.8): each recipe the read photos made gets a hue, drawn only as an outline round its
// photos, on the card, on the photos in the user's own message, and in the enlarged view. Answers and moves are kept on the card (so a redraw
// keeps them) and previewed at once with the same logic the server applies (shared/photo-groups.ts); nothing is sent until Done, as one
// message with fixed words.
//
// The enlarged view (the group viewer) shows one of the card's photos at a time, flicks through them, and has a quiet "Wrong recipe?" that opens
// the "Belongs to" sheet: another recipe, a recipe of its own, or left out.
import type { ChatApp } from "./app.ts";
import type { Message, PhotoGroups } from "./clean.ts";
import { answersText, cardPhotos, changedGroups, groupsAfter, pairKey, rereadCount, type GroupAfter, type MoveTarget, type PairAnswer } from "../../../shared/photo-groups.ts";
import { send } from "./turn.ts";

/** How many hues the groups cycle through (design.md: --group-1 … --group-6, drawn only as outlines). */
export const GROUP_HUES = 6;
export const hueOf = (id: number): number => (id % GROUP_HUES) + 1;

export interface GroupViewer {
  card: PhotoGroups;
  /** The photo shown. */
  n: number;
  /** The "Belongs to" sheet is open. */
  picker: boolean;
  /** The card is answered: no moving from here. */
  old: boolean;
}

/** The newest photo groups card in the chat, and whether it can still be answered (it's on the last message). */
export function latestCard(app: ChatApp): { card: PhotoGroups; live: boolean } | null {
  const msgs = app.chat.messages;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const card = msgs[i].photoGroups;
    if (card) return { card, live: app.entries.some((e) => e.kind === "photo_groups" && e.card === card && !e.old) };
  }
  return null;
}

/** The recipes as the answers so far would make them. */
export const preview = (card: PhotoGroups): { groups: GroupAfter[]; skipped: number[] } => groupsAfter(card, card.answers);

/** A photo's recipe on the newest card (with the answers so far): its group id, or null (not on it, or left out). */
export function groupOfPhoto(app: ChatApp, n: number): number | null {
  const latest = latestCard(app);
  if (!latest) return null;
  const g = preview(latest.card).groups.find((x) => x.photos.indexOf(n) !== -1);
  return g ? g.id : null;
}

/** A recipe's name on the card: its title as read, or "Photo 5 on its own" for one the user made. */
export function titleOf(card: PhotoGroups, g: GroupAfter): string {
  return g.id < card.groups.length ? card.groups[g.id].title : `Photo ${g.photos[0]} on its own`;
}

/** The name of photo n's recipe with the answers so far ("Miso Aubergine"), or "left out": what a screen reader hears instead of the hue. */
export function titleOfPhoto(card: PhotoGroups, n: number): string {
  const g = preview(card).groups.find((x) => x.photos.indexOf(n) !== -1);
  return g ? titleOf(card, g) : "left out";
}

/** The address of photo n in this chat (from the user's messages), or "". */
export function photoSrc(messages: Message[], n: number): string {
  for (const m of messages) {
    if (m.role !== "user" || !m.images || !m.numbers) continue;
    const i = m.numbers.indexOf(n);
    if (i !== -1 && m.images[i]) return m.images[i];
  }
  return "";
}

export function setPair(app: ChatApp, card: PhotoGroups, a: number, b: number, answer: PairAnswer): void {
  card.answers.pairs[pairKey(a, b)] = answer;
  app.redraw();
}
export function clearPair(app: ChatApp, card: PhotoGroups, a: number, b: number): void {
  delete card.answers.pairs[pairKey(a, b)];
  app.redraw();
}

/** Moves photo n (`to`: a photo of the recipe it goes with, "new" or "skip"). Moving it back where it was takes the move off. */
export function movePhoto(app: ChatApp, card: PhotoGroups, n: number, to: MoveTarget): void {
  const key = String(n);
  delete card.answers.moves[key];
  const before = groupsAfter(card, card.answers);
  const at = before.groups.find((g) => g.photos.indexOf(n) !== -1);
  const stays =
    (to === "skip" && !at) ||
    (to === "new" && !!at && at.photos.length === 1) ||
    (typeof to === "number" && !!at && at.photos.indexOf(to) !== -1);
  if (!stays) card.answers.moves[key] = to;
  if (app.groupViewer) app.groupViewer.picker = false;
  app.redraw();
}
export function undoMoves(app: ChatApp, card: PhotoGroups): void {
  card.answers.moves = {};
  app.redraw();
}

/** All the card's questions have an answer (Done is enabled). */
export const allAnswered = (card: PhotoGroups): boolean => card.questions.every((q) => !!card.answers.pairs[pairKey(q.a, q.b)]);
/** Something will change: a move, or an answer that regroups (the button then says how many photos are read again). */
export const pendingCount = (card: PhotoGroups): number => rereadCount(card, card.answers);
export const changedIds = (card: PhotoGroups): Set<number> => changedGroups(card, card.answers);
/** The words of the user's message for these answers (fixed words, never the model's). */
export const doneText = (card: PhotoGroups): string => answersText(card, card.answers);
export function hasMoves(card: PhotoGroups): boolean {
  return Object.keys(card.answers.moves).length > 0;
}

/** Done: the answers go as one message; the server regroups and reads the changed photos again (no model call). */
export function sendAnswers(app: ChatApp, card: PhotoGroups): void {
  if (!allAnswered(card)) return;
  closeGroupViewer(app);
  send(app, doneText(card), { action: "photo_groups", answers: { pairs: { ...card.answers.pairs }, moves: { ...card.answers.moves } } });
}

// --- the group viewer ---

export function openGroupViewer(app: ChatApp, card: PhotoGroups, n: number, picker = false): void {
  const latest = latestCard(app);
  const old = !latest || latest.card !== card || !latest.live;
  app.groupViewer = { card, n, picker: picker && !old, old };
  app.redraw();
  app.after(() => app.els.panel?.querySelector<HTMLElement>(picker ? ".chat-belongs .chat-belongs-opt" : ".chat-gview-close")?.focus({ preventScroll: true }));
}
export function closeGroupViewer(app: ChatApp, refocus?: boolean): void {
  const v = app.groupViewer;
  if (!v) return;
  app.groupViewer = null;
  app.redraw();
  if (refocus) app.after(() => app.els.log?.querySelector<HTMLElement>(`[data-photo="${v.n}"]`)?.focus({ preventScroll: true }));
}
/** The next or previous photo of the card (picked order). */
export function stepGroupViewer(app: ChatApp, delta: number): void {
  const v = app.groupViewer;
  if (!v) return;
  const all = cardPhotos(v.card);
  const i = all.indexOf(v.n) + delta;
  if (i < 0 || i >= all.length) return;
  v.n = all[i];
  v.picker = false;
  app.redraw();
}
export function showPicker(app: ChatApp, open: boolean): void {
  const v = app.groupViewer;
  if (!v || v.old) return;
  v.picker = open;
  app.redraw();
  if (open) app.after(() => app.els.panel?.querySelector<HTMLElement>(".chat-belongs .chat-belongs-opt")?.focus({ preventScroll: true }));
}
