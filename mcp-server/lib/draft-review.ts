// The week switch card (docs/chatbot-design.md 7.1). Starting next week ("Start next week", "Promote it", "make next week current"…) shows
// ONE card: the recipes moving up from next week, the regular recipes going back to the book, and every draft of this week with three
// answers: Liked (promoted), Not for us (removed; one also planned for next week is kept) and Not tried yet (stays in this week). None is
// chosen for the family: "Start the week" stays off until every draft has an answer, and the server refuses a Done that leaves one out.
// Nothing is staged before Done; then the server stages the switch, with the answers on it, in one tray write (no model call). The switch
// operation itself (lib/recipes.ts startNextWeek) refuses to run without an answer per draft, so no other path can skip the question.
//
// Everything on the card is built here from the site's own data: which drafts there are comes from the book, never from the model or the
// client. The client sends only { slug: "liked" | "remove" | "keep" } back.
import { recipeSummaries } from "./recipes.ts";
import { cardFor } from "./chat-ui.ts";
import { stageMany, loadTray } from "./tray.ts";
import type { ChatEventDataMap } from "../../shared/chat-events.ts";
import type { Caller } from "./types/common.ts";
import type { RecipeSummary } from "./types/recipe.ts";
import type { MessageUi } from "./types/rows.ts";
import type { TrayItemOf } from "./types/tray.ts";
import type { StageContext } from "./tray.ts";

/** The family's answer for one draft: liked (promoted), remove (not for us), keep (not tried yet: stays in this week). */
export type DraftAnswer = "liked" | "remove" | "keep";
/** A stored chat row as these checks read it: only the role and the `ui` of the content. */
export type UiRow = { role: string; content?: unknown };

/** The `ui` a stored assistant message kept for the panel, if the content has one. */
export const uiOf = (content: unknown): MessageUi | undefined => (content && typeof content === "object" && "ui" in content ? (content.ui as MessageUi | undefined) : undefined);

export const ANSWERS: readonly DraftAnswer[] = ["liked", "remove", "keep"];
const LABELS: Record<DraftAnswer, string> = { liked: "Liked", remove: "Not for us", keep: "Not tried yet" };
export const MAX_REVIEW_DRAFTS = 20;

/** The switch as the card shows it, from the cached book: this week's drafts, next week's recipes, this week's regular recipes leaving. */
export async function switchParts() {
  const book = await recipeSummaries();
  return {
    drafts: book.filter((r) => r.current && r.draft).slice(0, MAX_REVIEW_DRAFTS),
    moving: book.filter((r) => r.next),
    leaving: book.filter((r) => r.current && !r.draft && !r.next),
  };
}

/** This week's drafts on the site, from the cached book. */
export async function thisWeeksDrafts(): Promise<RecipeSummary[]> {
  return (await switchParts()).drafts;
}

/** What the panel draws: { drafts: [{ slug, title, image, url, meta, also_next }], moving, leaving }. No answer is ever filled in. */
export function reviewCard(drafts: readonly RecipeSummary[], { moving = [], leaving = [] }: { moving?: readonly Pick<RecipeSummary, "title">[]; leaving?: readonly Pick<RecipeSummary, "title">[] } = {}): ChatEventDataMap["review"] {
  return {
    drafts: drafts.map((r) => {
      const card = cardFor(r);
      return { slug: r.slug, title: card.title, image: card.image, url: card.url, meta: card.meta, also_next: !!r.next };
    }),
    moving: moving.map((r) => r.title),
    leaving: leaving.map((r) => r.title),
  };
}

/** The card for the switch as it stands now. */
export async function switchCard(): Promise<ChatEventDataMap["review"]> {
  const { drafts, moving, leaving } = await switchParts();
  return reviewCard(drafts, { moving, leaving });
}

/**
 * The client's answers checked against this week's drafts: { answers } or { error }. EVERY draft needs one of liked / remove / keep: a
 * missing answer is an error, never a default. Slugs that aren't one of this week's drafts are ignored (the card may be older than the book).
 */
export function parseAnswers(raw: unknown, drafts: readonly Pick<RecipeSummary, "slug" | "title">[]): { answers: Map<string, DraftAnswer>; error?: undefined } | { error: string; answers?: undefined } {
  const given = raw ?? {};
  if (typeof given !== "object" || Array.isArray(given)) return { error: 'Send the answers as { slug: "liked" | "remove" | "keep" }.' };
  const answers = new Map<string, DraftAnswer>();
  const missing: string[] = [];
  for (const r of drafts) {
    const a: unknown = Object.hasOwn(given, r.slug) ? Reflect.get(given, r.slug) : undefined;
    if (a === undefined || a === null || a === "") missing.push(r.title);
    else if ((ANSWERS as readonly unknown[]).includes(a)) answers.set(r.slug, a as DraftAnswer);
    else return { error: `That isn't an answer for ${r.title}.` };
  }
  if (missing.length) return { error: `Pick an answer for every draft first: ${list(missing)} ${missing.length === 1 ? "has" : "have"} none.` };
  return { answers };
}

const list = (titles: string[]) => (titles.length <= 1 ? titles.join("") : `${titles.slice(0, -1).join(", ")} and ${titles.at(-1)}`);

/** The editor's answers as their message in the chat (what the model sees in the history): "Start the week. Liked: A, B. Not for us: C." */
export function answersText(drafts: readonly Pick<RecipeSummary, "slug" | "title">[], answers: ReadonlyMap<string, DraftAnswer>): string {
  const groups = new Map<string, string[]>();
  for (const r of drafts) {
    const a = answers.get(r.slug);
    if (!a) continue;
    groups.set(LABELS[a], [...(groups.get(LABELS[a]) || []), r.title]);
  }
  return ["Start the week.", ...[...groups].map(([label, titles]) => `${label}: ${titles.join(", ")}.`)].join(" ");
}

/**
 * Stages the switch with the answers on it, in ONE tray write: the switch operation promotes, removes and carries the drafts itself, and a
 * separate promote / remove card for one of them is dropped. Anything the tray's switch already carried over (a regular recipe) stays.
 * Resolves { line (what the user is told), kept (disliked but planned for next week), needs, items }.
 */
export async function stageReview(drafts: readonly RecipeSummary[], answers: ReadonlyMap<string, DraftAnswer>, caller: Caller, { trace }: { trace?: StageContext["trace"] } = {}) {
  const slugs = new Set(drafts.map((r) => r.slug));
  const pick = (a: DraftAnswer, { next }: { next?: boolean } = {}) => drafts.filter((r) => answers.get(r.slug) === a && (next === undefined || !!r.next === next));
  const liked = pick("liked");
  const removed = pick("remove", { next: false });
  const kept = pick("remove", { next: true });
  const staying = pick("keep");
  const before = (await loadTray())?.items || [];
  const otherCarry = (before.find((i): i is TrayItemOf<"switch"> => i.kind === "switch")?.op.carry_over || []).filter((s) => !slugs.has(s));
  const out = await stageMany(
    [{ action: "start_next_week", ...(answers.size ? { drafts: Object.fromEntries(answers) } : {}), ...(otherCarry.length ? { carry_over: otherCarry } : {}) }],
    caller,
    { clear: (i) => (i.kind === "promote" || i.kind === "remove") && slugs.has(i.op.slug), trace }
  );
  const bits = [
    liked.length ? `${list(liked.map((r) => r.title))} ${liked.length === 1 ? "becomes a regular recipe" : "become regular recipes"}` : "",
    removed.length ? `${list(removed.map((r) => r.title))} ${removed.length === 1 ? "is" : "are"} removed` : "",
    staying.length ? `${list(staying.map((r) => r.title))} ${staying.length === 1 ? "stays" : "stay"} in this week to try` : "",
  ].filter(Boolean);
  let line = `In the tray: next week becomes this week${bits.length ? `. ${bits.join("; ")}` : ""}.`;
  if (kept.length) line += ` ${list(kept.map((r) => r.title))} ${kept.length === 1 ? "stays" : "stay"}: ${kept.length === 1 ? "it's" : "they're"} on next week's plan.`;
  const problems = out.items.filter((i) => i.error);
  if (problems.length) line += ` ${problems.length === 1 ? "One card has a problem" : `${problems.length} cards have a problem`}: see the tray.`;
  return { line, kept: kept.map((r) => r.title), needs: out.needs, items: out.items };
}

/** Is the newest thing the editor was shown (since their last message) a drafts review card that hasn't been answered? Stored rows. */
export function reviewOpen(rows: readonly UiRow[]): boolean {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role === "user") return false;
    if (row.role === "assistant" && uiOf(row.content)?.review) return true;
  }
  return false;
}

const PROMOTE_IT = /^\s*(promote it|promote|promote it please|start next week|start it|start the week|yes|yes please|yep|yeah|go ahead|it's ready|its ready|ready|it is ready)\s*[.!]?\s*$/i;
/** "Promote it" / "Start next week" (or a plain yes) to the promote question. */
export const isPromoteIt = (text: unknown) => PROMOTE_IT.test(String(text || ""));

/**
 * Asking to start next week in so many words, at any time (the starter chip "Start next week (4)", "promote next week", "make next week
 * current", "move next week to this week", "next week has started"): the server shows the week switch card, no model call. A recipe's
 * name ("promote the pitta") or anything longer goes to the model.
 */
const START_WEEK = new RegExp(
  "^\\s*(?:(?:ok|okay|please|let's|lets|can you|could you)\\s*,?\\s*)?(?:" +
    [
      "start (?:the )?next week",
      "start (?:the |a )?new week",
      "promote (?:the )?next week(?:'s recipes)?(?: to (?:this|the current) week)?",
      "make (?:the )?next week (?:current|this week|the current week)",
      "move (?:the )?next week(?:'s recipes)? (?:up|to this week|into this week|to (?:the )?current(?: week)?)",
      "switch (?:to (?:the )?next week|(?:the )?weeks?|next week to this week)",
      "next week (?:has )?(?:started|begun)",
      "(?:the )?new week (?:has )?(?:started|begun)",
    ].join("|") +
    ")(?:\\s*\\(\\d+\\))?(?:\\s*,?\\s*please)?\\s*[.!]?\\s*$",
  "i"
);
export const isStartNextWeek = (text: unknown) => START_WEEK.test(String(text || ""));
