// The household plan tray (docs/chatbot-design.md 7.1): what the chat stages instead of committing. Items collect in one shared tray
// (lib/tray-store.ts) until a person taps Save (lib/plan-apply.ts), which commits them in ONE commit.
//
// Validation is a dry run of the REAL write logic: every item is an operation in the batch_changes shape ({ action, ...args }), and
// replay() runs the whole tray, in Save order, through lib/operations.ts against a throwaway ChangeSet on top of the current repo. Nothing
// is ever committed here: this module never calls ChangeSet.commit, and a ChangeSet only reads from the branch. The tray's earlier items
// are therefore visible to later ones (a recipe staged as new can be read, put in next week and listed), and any problem shows on the
// item's card straight away.
import { createHash, randomBytes } from "node:crypto";
import { config } from "./config.ts";
import { ChangeSet, assertAllowedPath, headSha, warmReads } from "./github.ts";
import type { ReadCache } from "./github.ts";
import { errorMessage } from "./errors.ts";
import { slugify, tidyTitle, parseRecipe, ingredientsOf } from "./recipe-format.ts";
import { ingredientText } from "../../shared/ingredient-line.ts";
import { DEFAULT_SERVINGS } from "../../shared/servings.ts";
import { listRecipes, isNextWeek, isDraft, recipeSummaries, removeDraft, startNextWeek, UserError } from "./recipes.ts";
import { ShoppingListError, sameEdit, editLabel } from "./shopping-list.ts";
import { runOperation } from "./operations.ts";
import { readTray, createTray, patchTray, deleteTrayRow, removeTrayPhotos, removePhotos, uploadPhoto, saveTrayView, signedPhotoUrl, TRAY_TTL_MS } from "./tray-store.ts";
import type { TrayPatch } from "./tray-store.ts";
import { makePhoto } from "./tray-photos.ts";
import { background } from "./background.ts";
import { clock } from "./chat-store.ts";
import { startTrace } from "./langfuse.ts";
import { siteUrl } from "./chat-ui.ts";
import type { Caller } from "./types/common.ts";
import type { TraceLink } from "./types/chat.ts";
import type { CatalogueChange } from "./types/catalogue.ts";
import { loadCatalogue, resolveItem } from "./catalogue.ts";
import type { Catalogue } from "../../shared/catalogue.ts";
import type { Ingredient, ListRow, RecipeFrontmatter, RecipeSummary, UpdateRecipeInput } from "./types/recipe.ts";
import type { ListEdit } from "./types/shopping.ts";
import type {
  CreateRecipeOp,
  ListState,
  OpAction,
  RecipeDetail,
  ReplayResult,
  StepOutcome,
  StartNextWeekOp,
  StocktakeOp,
  TrayBase,
  TrayCard,
  TrayClash,
  TrayItem,
  TrayItemOf,
  TrayKind,
  TrayOp,
  TrayPhoto,
  TrayRow,
  TrayStatus,
  TrayView,
  UpdateRecipeOp,
  WeekBalance,
} from "./types/tray.ts";

export const MAX_ITEMS = 40;
const PHOTO_STALE_MS = 4 * 60 * 1000; // a photo still "pending" after this is treated as failed (the job died)
const PLACEHOLDER_PHOTO = Buffer.from("staged photo"); // stands in for the real bytes while validating

/** Who may change the tray: an editor (in the chat) or the agent. Checked by every write below, whatever called it (design 4.1 layer 3). */
export function assertCanStage(caller: Caller | null | undefined) {
  if (!caller || (caller.role !== "editor" && caller.role !== "agent")) {
    console.warn(`Refused a tray change: caller role "${caller?.role ?? "none"}" may not stage`);
    throw new Error("Refusing to change the tray: only an editor may do that");
  }
}

// --- items -----------------------------------------------------------------------------------------------------------------

/** The card kinds, in Save order (design Q16): switch, this week's drafts, new recipes, added to next week, edits, the list, servings. */
const KIND_GROUP: Record<TrayKind, number> = { switch: 0, promote: 1, remove: 1, new: 2, next: 3, edit: 4, catalogue: 4.5, list: 5, servings: 6, stocktake: 7, useby: 8 };
const ACTION_KIND: Record<string, TrayKind> = { start_next_week: "switch", promote_recipe: "promote", remove_draft: "remove", create_recipe: "new", set_week_recipes: "next", update_recipe: "edit", update_catalogue: "catalogue", update_shopping_list: "list", set_shopping_servings: "servings", update_stocktake: "stocktake", set_use_by: "useby" };
export const kindOf = (op: { action?: string } | null | undefined): TrayKind | undefined => ACTION_KIND[op?.action as string];

const byCreated = (a: { created_at: string }, b: { created_at: string }): number => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0);
/** The order Save applies items in: by group, oldest first within a group. */
export const saveOrder = (items: TrayItem[]): TrayItem[] => [...items].sort((a, b) => KIND_GROUP[a.kind] - KIND_GROUP[b.kind] || byCreated(a, b));
/** The order cards are shown in: the same groups, newest first within a group. */
export const displayOrder = (items: TrayItem[]): TrayItem[] => [...items].sort((a, b) => KIND_GROUP[a.kind] - KIND_GROUP[b.kind] || byCreated(b, a));

export const nameFromEmail = (email: unknown): string =>
  String(email || "").split("@")[0].split(/[._+-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || "Someone";

const oneLine = (s: unknown, max: number): string => String(s ?? "").replace(/\p{Extended_Pictographic}/gu, "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const newItemId = () => randomBytes(4).toString("hex");
/** The recipe an item is about; undefined for the ones that aren't about a single recipe (the list, the catalogue, the switch...). */
const slugOf = (item: TrayItem): string | undefined => {
  if (item.kind === "new") return slugify(item.op.title);
  const op = item.op as { slug?: string; slugs?: string[] };
  return op.slug ?? op.slugs?.[0];
};

function makeItem(op: TrayOp, { caller, reason, extra = {} }: { caller: Caller; reason: unknown; extra?: object }): TrayItem {
  const kind = kindOf(op);
  return {
    id: newItemId(),
    kind,
    op,
    added_by: { email: caller.email || null, name: nameFromEmail(caller.email) },
    reason: oneLine(reason, 100),
    created_at: new Date(clock.now()).toISOString(),
    error: null,
    photo: null,
    base: null,
    clash: null,
    ...extra,
  } as TrayItem; // `kind` is the operation's own (ACTION_KIND), so op and kind go together
}

// --- reading the repo as it is now -----------------------------------------------------------------------------------------

const hashOf = (text: string): string => createHash("sha1").update(text).digest("hex");
const PICK = ["title", "course", "tags", "total_mins", "serves", "calories", "scalable", "draft", "current", "next"] as const;

/** { hash, data } of a recipe as it is on the branch right now (not through any ChangeSet), or null. */
export async function repoSnapshot(slug: string, { warm = false }: { warm?: boolean } = {}): Promise<{ hash: string; data: Partial<RecipeFrontmatter> } | null> {
  const raw = await (warm ? new ChangeSet(await warmReads()) : new ChangeSet()).read(`recipes/${slug}.md`);
  if (!raw) return null;
  const text = raw.toString("utf8");
  const { data } = parseRecipe(text);
  return { hash: hashOf(text), data: Object.fromEntries(PICK.filter((k) => k in data).map((k) => [k, data[k]])) as Partial<RecipeFrontmatter> };
}

// --- the dry run -----------------------------------------------------------------------------------------------------------

const expectedError = (err: unknown): boolean => err instanceof UserError || err instanceof ShoppingListError;
/** A refused write's message as one line. Long enough for every problem of a recipe: cut short, the model fixes a card one round per hidden problem and
 * runs out of rounds (MAX_TOOL_ROUNDS). The panel's card shows only the start of it (src/lib/chat/tray-data.ts). */
const MAX_PROBLEM_CHARS = 4000;
export const tidyError = (err: unknown): string => oneLine(String(errorMessage(err)).replace(/^[^\n]*rejected:\n- /, "").replace(/\n- /g, "; ").replace(/\n/g, " "), MAX_PROBLEM_CHARS);
const photoPath = (slug: string): string => `images/recipes/${slug}.jpg`;

/** The operation to run for an item: a staged photo stands in as an already-uploaded image (its bytes are written to the set first). */
export function applicableOp(item: TrayItem, cs: ChangeSet, photoBytes: Buffer, { listInTray = false }: { listInTray?: boolean } = {}): TrayOp {
  let op: TrayOp = { ...item.op };
  // With a list in the tray the stocktake is checked against the rebuilt list (items by name), not the one it was staged against.
  if (item.kind === "stocktake" && listInTray) {
    const { list_sig: _sig, ...rest } = item.op;
    op = rest;
  }
  if (item.photo && (item.kind === "new" || item.kind === "edit")) {
    const slug = slugOf(item)!;
    cs.write(photoPath(slug), photoBytes);
    op = { ...item.op, image: { uploaded: true } };
  }
  return op;
}

/** What a replay reads from: the branch snapshot's reads and ref (warmReads), and the bytes a staged photo stands in with. */
export interface ReplayOptions {
  reads?: ReadCache;
  ref?: string;
  photoBytes?: (item: TrayItem) => Buffer;
}

/**
 * Runs the given items in Save order against the repo as it is now (plus the items before them). Returns { cs, results: Map(id -> { error }
 * | { warnings, result }), nextSlugs } where an item that fails is skipped (its half-done edits undone) and later items go on without it.
 * Never commits. Unexpected failures (GitHub down) throw: those aren't a problem with the item.
 */
export async function replay(items: TrayItem[], caller: Caller | null | undefined, { reads = new Map(), ref, photoBytes = () => PLACEHOLDER_PHOTO }: ReplayOptions = {}): Promise<{ cs: ChangeSet; results: Map<string, ReplayResult>; nextSlugs: string[] }> {
  assertCanStage(caller);
  const cs = new ChangeSet({ reads, ref });
  const results = new Map<string, ReplayResult>();
  const listInTray = items.some((i) => i.kind === "list");
  for (const item of saveOrder(items)) {
    const snapshot = cs.snapshot();
    try {
      const op = applicableOp(item, cs, photoBytes(item), { listInTray });
      const result = (await runOperation(op, cs, caller)) as StepOutcome;
      results.set(item.id, { ok: true, result, warnings: result.warnings || [] });
    } catch (err) {
      cs.restore(snapshot);
      if (!expectedError(err) && !/^Refusing to write/.test(errorMessage(err))) throw err;
      results.set(item.id, { error: tidyError(err) });
    }
  }
  const nextSlugs = (await listRecipes(cs)).filter(isNextWeek).map((r) => r.slug);
  return { cs, results, nextSlugs };
}

/**
 * Does next week need its shopping list rebuilt (docs/structured-ingredients.md section 6, S5)? Yes when the tray changes next week's recipes
 * and next week won't be empty afterwards. A switch alone, a promotion, a typo fix or a new recipe kept out of next week need none; planned
 * servings and what's at home apply to whichever list there is.
 */
export function needsList(items: TrayItem[], nextSlugs: string[]): boolean {
  if (!nextSlugs.length) return false;
  return items.some(
    (i) =>
      (i.kind === "new" && i.op.week === "next") ||
      i.kind === "next" ||
      i.kind === "catalogue" ||
      (i.kind === "edit" && (i.op.ingredients !== undefined || i.op.serves !== undefined || i.op.catalogue !== undefined) && nextSlugs.includes(i.op.slug))
  );
}

/** Does the tray put recipes into next week (new ones or existing ones)? Only then can it be the start of another week's plan, so only then does Finalise ask about the switch. */
export const plansNextWeek = (items: TrayItem[]): boolean => items.some((i) => (i.kind === "new" && i.op.week === "next") || (i.kind === "next" && i.op.add !== false));

const VERDICT_LABEL: Record<string, string> = { liked: "Liked", remove: "Not for us", keep: "Not tried yet, stays this week", book: "Not tried, back to the book" };

/** The switch card's line: the family's answers, grouped ("Liked: A · Not for us: B"), then any other recipe carried over. */
export function switchSub(op: StartNextWeekOp, title: (slug: string) => string): string {
  const groups = new Map<string, string[]>();
  for (const [slug, a] of Object.entries(op.drafts || {})) groups.set(VERDICT_LABEL[a] || a, [...(groups.get(VERDICT_LABEL[a] || a) || []), title(slug)]);
  const carried = (op.carry_over || []).filter((slug) => !op.drafts?.[slug]);
  if (carried.length) groups.set("Carried over in this week", carried.map(title));
  return [...groups].map(([label, titles]) => `${label}: ${titles.join(", ")}`).join(" · ");
}

export const LIST_REASON = "built from next week's recipes";

/** The list card follows next week: added (built by the server, no model) when the tray changes it, taken out when it no longer does. */
export function withList(items: TrayItem[], nextSlugs: string[], caller: Caller): TrayItem[] {
  const list = items.find((i) => i.kind === "list");
  const needs = needsList(items, nextSlugs);
  if (needs && !list) return [...items, makeItem({ action: "update_shopping_list", build: true, edits: [], optional: {} }, { caller, reason: LIST_REASON, extra: { reviewed: null } })];
  if (!needs && list) return items.filter((i) => i !== list);
  return items;
}

/**
 * Where the list stands (section 6): { needs, list, built, error, reviewed, flagsOpen, optionalOpen }. `results` come from replay. Reviewed
 * means Finalise list has run since and nothing the user hasn't seen came in: no flag the model hasn't looked at, no optional item without an
 * answer. A change that brings neither keeps Save.
 */
export function listState(items: TrayItem[], results: Map<string, ReplayResult> | undefined): ListState {
  const list = items.find((i): i is TrayItemOf<"list"> => i.kind === "list");
  if (!list) return { needs: false, list: null, built: null, error: null, reviewed: true, flagsOpen: [], optionalOpen: [] };
  const r = results?.get(list.id);
  const built = r?.result?.built || null;
  const rev = list.reviewed || null;
  const flagsOpen = built ? built.flags.filter((f) => !rev?.flags?.includes(f.key)) : [];
  const optionalOpen = built ? built.optional.filter((o) => !rev?.optional?.includes(o.item) && !built.answers[o.item]) : []; // answered here, or when this week's list was saved
  const error = r?.error || null;
  return { needs: true, list, built, error, reviewed: !!rev && !error && !flagsOpen.length && !optionalOpen.length, flagsOpen, optionalOpen };
}

/** slug -> the servings next week's recipes are planned for after Save: the tray's list, with a staged servings card on top. Empty without a list in the tray. */
export function plannedServings(items: TrayItem[], results: Map<string, ReplayResult> | undefined): Record<string, number> {
  const list = items.find((i) => i.kind === "list");
  const stored = list && results?.get(list.id)?.result?.list;
  if (!stored) return {};
  const staged = items.find((i): i is TrayItemOf<"servings"> => i.kind === "servings")?.op.servings || {};
  return Object.fromEntries((stored.recipes || []).map((slug) => [slug, staged[slug] ?? stored.servings?.[slug] ?? DEFAULT_SERVINGS]));
}

/** "recipe serves 1, scaled to 4", or "" when it's planned for what the recipe serves (or not planned). */
export const servingsWords = (serves: number | undefined, planned: number | undefined): string => (serves && planned && serves !== planned ? `recipe serves ${serves}, scaled to ${planned}` : "");

// A Finalise turn sets "finalising" and settles it when it ends. One that never ended (its function was killed) must not leave the tray without
// its button for good: past any turn's lifetime (Vercel's maxDuration is 300s) the flag no longer counts.
export const FINALISE_STALE_MS = 6 * 60 * 1000;
const finalising = (tray: Pick<TrayRow, "status" | "updated_at"> | null | undefined): boolean => tray?.status === "finalising" && !(Date.parse(tray.updated_at) <= clock.now() - FINALISE_STALE_MS);
const statusFor = (tray: Pick<TrayRow, "status" | "updated_at"> | null | undefined, state: { reviewed: boolean }): TrayStatus => (state.reviewed ? "ready" : finalising(tray) ? "finalising" : "collecting");

/**
 * The tray's items after a change, checked: the list card added or taken out as next week needs, every item dry-run (problems on the cards).
 * Resolves { items, results, nextSlugs, state }.
 */
export async function checkItems(items: TrayItem[], caller: Caller, reads: ReplayOptions) {
  let run = await replay(items, caller, reads);
  const settled = withList(items, run.nextSlugs, caller);
  if (settled !== items) run = await replay(settled, caller, reads);
  const checked = settled.map((i) => ({ ...i, error: errorOf(run.results.get(i.id)) }));
  return { items: checked, results: run.results, nextSlugs: run.nextSlugs, cs: run.cs, state: listState(checked, run.results) };
}

const errorOf = (r: ReplayResult | undefined): string | null => r?.error || null;

// --- storage with retries --------------------------------------------------------------------------------------------------

/** The active tray, or null. An expired one (7 days after its first item) is purged first: its items and staged photos are deleted. */
export async function loadTray(): Promise<TrayRow | null> {
  const row = await readTray();
  if (!row) return null;
  if (Date.parse(row.expires_at) <= clock.now()) {
    await purgeTray(row, "expired");
    return null;
  }
  return row;
}

export async function purgeTray(row: TrayRow, why = "emptied") {
  try {
    await removeTrayPhotos(row.id);
  } catch (err) {
    console.error("Deleting staged photos failed:", errorMessage(err));
  }
  await deleteTrayRow(row.id);
  trayEvent("tray-" + why, { items: row.items?.length ?? 0 });
}

/** What a mutate callback answers: the items to write (an empty list empties the tray), their status, and a result for the caller; no `items` leaves the tray as it is. */
export interface MutateOut {
  items?: TrayItem[];
  status?: TrayStatus;
  result?: unknown;
}

/**
 * Read-modify-write the tray. `fn(tray | null)` returns { items, listHash?, status?, result } to write (an empty `items` empties the tray) or
 * { result } to leave it. A version clash with another writer re-reads and runs fn again.
 */
export async function mutate(caller: Caller | null | undefined, fn: (tray: TrayRow | null) => Promise<MutateOut>): Promise<{ result: unknown; tray: TrayRow | null }> {
  assertCanStage(caller);
  for (let attempt = 0; attempt < 6; attempt++) {
    const tray = await loadTray();
    const out = await fn(tray);
    if (!out.items) return { result: out.result, tray };
    if (!out.items.length) {
      if (tray) await purgeTray(tray, "emptied");
      return { result: out.result, tray: null };
    }
    const patch: TrayPatch = { items: out.items, list_hash: null, status: out.status || "collecting" };
    if (!tray) {
      const row = await createTray({ items: patch.items, listHash: patch.list_hash, status: patch.status, updatedBy: caller!.userId });
      if (!row) continue;
      return { result: out.result, tray: row };
    }
    const row = await patchTray(tray.id, tray.version, patch, caller!.userId);
    if (row) return { result: out.result, tray: row };
  }
  throw new UserError("The tray is being changed by someone else right now. Try again in a moment.");
}

// --- staging ---------------------------------------------------------------------------------------------------------------

const isEditField = (k: string): boolean => (EDIT_FIELDS as readonly string[]).includes(k);
const EDIT_FIELDS = ["title", "course", "tags", "total_mins", "serves", "calories", "scalable", "ingredients", "catalogue", "instructions", "notes"] as const;

/** Folds a new change into the existing items: { items, item (the card it ended up on, or null), message }. Pure apart from the clock. */
function planChange(items: TrayItem[], op: TrayOp, { caller, reason, base, photo }: { caller: Caller; reason: unknown; base: TrayBase | null; photo: TrayPhoto | null }): { items: TrayItem[]; item: TrayItem | null; message: string } {
  const make = (o: TrayOp, extra?: object) => makeItem(o, { caller, reason, extra });
  const find = <K extends TrayKind>(kind: K, slug: string | undefined) => items.find((i) => i.kind === kind && slugOf(i) === slug) as TrayItemOf<K> | undefined;
  const without = (...drop: TrayItem[]) => items.filter((i) => !drop.includes(i));
  switch (op.action) {
    case "create_recipe": {
      const slug = slugify(op.title);
      if (!slug) throw new UserError("Title must contain letters or numbers");
      const old = find("new", slug);
      const item = make(op, { photo: photo || old?.photo || null });
      if (old) {
        const merged = { ...old, op, reason: item.reason || old.reason, photo: item.photo, error: null };
        return { items: items.map((i) => (i === old ? merged : i)), item: merged, message: `Updated the staged new recipe "${op.title}"` };
      }
      return { items: [...items, item], item, message: `Staged the new recipe "${op.title}"` };
    }
    case "update_recipe": {
      const staged = find("new", op.slug);
      const fields = Object.fromEntries(EDIT_FIELDS.filter((k) => op[k] !== undefined).map((k) => [k, op[k]])) as Partial<UpdateRecipeInput>;
      if (staged) {
        if (fields.title !== undefined && slugify(fields.title) !== op.slug) throw new UserError(`"${op.slug}" is a new recipe in the tray: to give it a different title (which changes its address) drop it and stage it again.`);
        const merged = { ...staged, op: { ...staged.op, ...fields }, error: null, photo: photo || staged.photo };
        return { items: items.map((i) => (i === staged ? merged : i)), item: merged, message: `Edited the staged new recipe "${merged.op.title}"` };
      }
      const old = find("edit", op.slug);
      if (old) {
        const merged = { ...old, op: { ...old.op, ...fields }, error: null, photo: photo || old.photo, reason: oneLine(reason, 100) || old.reason };
        return { items: items.map((i) => (i === old ? merged : i)), item: merged, message: `Added to the staged edit of "${op.slug}"` };
      }
      const item = make({ action: "update_recipe", slug: op.slug, ...fields }, { base, photo: photo || null });
      return { items: [...items, item], item, message: `Staged an edit of "${op.slug}"` };
    }
    case "promote_recipe": {
      const staged = find("new", op.slug);
      if (staged) {
        const merged = { ...staged, op: { ...staged.op, draft: false }, error: null };
        return { items: items.map((i) => (i === staged ? merged : i)), item: merged, message: `"${op.slug}" is a new recipe in the tray: it will be added as a regular recipe, not a draft` };
      }
      const dup = find("promote", op.slug);
      if (dup) return { items, item: dup, message: `"${op.slug}" is already staged for promotion` };
      const gone = items.filter((i) => i.kind === "remove" && slugOf(i) === op.slug);
      const item = make(op, { base });
      return { items: [...without(...gone), item], item, message: `Staged promoting "${op.slug}" to a regular recipe` };
    }
    case "remove_draft": {
      const staged = find("new", op.slug);
      if (staged) {
        const kept = items.filter((i) => i !== staged && !(["edit", "next"].includes(i.kind) && slugOf(i) === op.slug));
        return { items: kept, item: null, message: `"${op.slug}" was only staged in the tray, so it was dropped from it` };
      }
      const dup = find("remove", op.slug);
      if (dup) return { items, item: dup, message: `"${op.slug}" is already staged for removal` };
      const stale = items.filter((i) => ["promote", "edit", "next"].includes(i.kind) && slugOf(i) === op.slug);
      const item = make(op, { base });
      return { items: [...without(...stale), item], item, message: `Staged removing the draft "${op.slug}" (deletes the recipe and its photo)` };
    }
    case "set_week_recipes": {
      const slug = op.slugs[0];
      const staged = find("new", slug);
      if (staged) {
        const merged = { ...staged, op: { ...staged.op, week: op.add ? ("next" as const) : undefined }, error: null };
        return { items: items.map((i) => (i === staged ? merged : i)), item: merged, message: op.add ? `"${slug}" will be in next week` : `"${slug}" will not be in next week` };
      }
      const staging = items.filter((i): i is TrayItemOf<"next"> => i.kind === "next" && slugOf(i) === slug);
      const same = staging.find((i) => i.op.add === op.add);
      if (same) return { items, item: same, message: `"${slug}" is already staged to ${op.add ? "go into" : "come out of"} next week` };
      const opposite = staging.find((i) => i.op.add !== op.add);
      if (opposite) return { items: without(opposite), item: null, message: `That cancels the staged ${opposite.op.add ? "adding" : "removing"} of "${slug}" to next week` };
      const item = make(op);
      return { items: [...items, item], item, message: `Staged ${op.add ? "adding" : "taking out"} "${slug}" ${op.add ? "to" : "from"} next week` };
    }
    case "start_next_week": {
      // the switch carries the answer for every draft of this week and does their promoting / removing itself: a separate card for one of
      // them would run twice, so it goes
      const answered = new Set(Object.keys(op.drafts || {}));
      const rest = items.filter((i) => !((i.kind === "promote" || i.kind === "remove") && answered.has(i.op.slug)));
      const old = rest.find((i) => i.kind === "switch");
      const item = make(op);
      if (old) return { items: rest.map((i) => (i === old ? { ...old, op, error: null } : i)), item: { ...old, op } as TrayItem, message: "Updated the staged switch to a new week" };
      return { items: [...rest, item], item, message: "Staged the switch: next week becomes this week" };
    }
    case "update_shopping_list": {
      // the list is built by the server; what is staged here is review patches (a newer patch for the same item and kind replaces the older)
      const old = find("list", undefined);
      const edits = op.edits || [];
      if (old) {
        const kept = (old.op.edits || []).filter((e) => !edits.some((n) => sameEdit(e, n)));
        const merged = { ...old, op: { ...old.op, edits: [...kept, ...edits] }, error: null };
        return { items: items.map((i) => (i === old ? merged : i)), item: merged, message: edits.length ? `Staged ${edits.length} change${edits.length === 1 ? "" : "s"} to the shopping list` : "The shopping list is in the tray" };
      }
      const item = make({ action: "update_shopping_list", build: true, edits, optional: {} }, { reviewed: null });
      return { items: [...items, item], item, message: "Staged the shopping list" };
    }
    case "update_catalogue": {
      // one Catalogue card for review fixes that are generally true (remember: true); a newer change to the same item replaces the older
      const old = find("catalogue", undefined);
      const key = (c: CatalogueChange) => JSON.stringify([Object.keys(c)[0], c.set?.item || c.merge?.from || c.alias?.name || c.add?.id]);
      if (old) {
        const kept = old.op.changes.filter((c) => !op.changes.some((n) => key(n) === key(c)));
        const merged = { ...old, op: { ...old.op, changes: [...kept, ...op.changes] }, error: null };
        return { items: items.map((i) => (i === old ? merged : i)), item: merged, message: "Added to the catalogue changes in the tray" };
      }
      const item = make(op);
      return { items: [...items, item], item, message: "Staged a catalogue change" };
    }
    case "update_stocktake": {
      // one "At home" card: later updates merge into it (the newest word on an item wins)
      const old = find("stocktake", undefined);
      if (old) {
        const byName = new Map(old.op.items.map((u) => [u.name.toLowerCase(), u]));
        for (const u of op.items) byName.set(u.name.toLowerCase(), u);
        const merged = { ...old, op: { ...op, items: [...byName.values()] }, error: null };
        return { items: items.map((i) => (i === old ? merged : i)), item: merged, message: "Updated what's at home in the tray" };
      }
      const item = make(op);
      return { items: [...items, item], item, message: "Staged what's at home" };
    }
    case "set_use_by": {
      // one "Use by" card for patches: later ones merge into it (the newest word on an item wins). A new delivery (replace) is its own card.
      const old = op.replace ? undefined : items.find((i): i is TrayItemOf<"useby"> => i.kind === "useby" && !i.op.replace);
      if (old) {
        const byItem = new Map(old.op.items.map((u) => [u.item.trim().toLowerCase(), u]));
        for (const u of op.items) byItem.set(u.item.trim().toLowerCase(), { ...byItem.get(u.item.trim().toLowerCase()), ...u });
        const merged = { ...old, op: { ...old.op, items: [...byItem.values()] }, error: null };
        return { items: items.map((i) => (i === old ? merged : i)), item: merged, message: "Updated the use-by changes in the tray" };
      }
      const item = make(op);
      return { items: [...items, item], item, message: "Staged the use-by changes" };
    }
    case "set_shopping_servings": {
      const old = find("servings", undefined);
      if (old) {
        const merged = { ...old, op: { ...op, servings: { ...old.op.servings, ...op.servings } }, error: null };
        return { items: items.map((i) => (i === old ? merged : i)), item: merged, message: "Updated the staged servings" };
      }
      const item = make(op);
      return { items: [...items, item], item, message: "Staged the planned servings" };
    }
    default:
      throw new UserError(`Unknown change "${(op as { action: string }).action}"`);
  }
}

/** What to look at in the repo before staging, to know later whether the recipe changed under us (clash detection). */
async function baseFor(op: TrayOp): Promise<TrayBase | null> {
  if (op.action !== "update_recipe" && op.action !== "promote_recipe" && op.action !== "remove_draft") return null;
  const snap = await repoSnapshot(op.slug, { warm: true });
  return snap ? { slug: op.slug, ...snap } : null;
}

/** What stageOp is asked to stage: the operation, why, and where its photo comes from. */
export interface StageSpec {
  op: TrayOp;
  reason?: string;
  imageUrl?: string;
  newPhoto?: boolean;
  /** How a generated photo should look, in the user's words (stage_*_recipe's photo_description); kept on the photo so "New photo" remakes it the same way. */
  photoDescription?: string;
  /** A chat upload the photo is made from (a path in the uploads bucket). */
  uploadPath?: string;
}
/** What stageOp is told about the turn it is in. */
export interface StageContext {
  conversationTitle?: string;
  trace?: Trace;
}
type Trace = ReturnType<typeof startTrace>;

/**
 * Stages one change. `spec`: { op (batch_changes shape), reason?, imageUrl?, newPhoto?, conversation? }. Validates by dry run, stores the item
 * (with its error, if the dry run found one) and starts the photo job for a new recipe. Resolves { item, message, error, warnings, tray, view }.
 * Never commits to the repo.
 */
/**
 * The switch's own rules, against the repo as it is, before it goes in the tray: an answer for every draft of this week, a next week to start.
 * A switch without them is refused outright (no card): there is no way to stage it with an answer filled in for the family.
 */
async function checkSwitch(op: StartNextWeekOp, caller: Caller) {
  await startNextWeek({ drafts: op.drafts, carry_over: op.carry_over, allow_empty: op.allow_empty }, new ChangeSet(await warmReads()), caller);
}

export async function stageOp(spec: StageSpec, caller: Caller, ctx: StageContext = {}) {
  assertCanStage(caller);
  // the card shows the title as it will be saved (createRecipe / updateRecipe tidy it the same way)
  const op = (spec.op.action === "create_recipe" || spec.op.action === "update_recipe") && typeof spec.op.title === "string" ? { ...spec.op, title: tidyTitle(spec.op.title) } : spec.op;
  if (!kindOf(op)) throw new UserError(`Unknown change "${op?.action}"`);
  if (op.action === "remove_draft") await removeDraft(op.slug, new ChangeSet(await warmReads()), caller); // the real rule, against the repo as it is (a draft planned for next week stays)
  if (op.action === "start_next_week") await checkSwitch(op, caller);
  if (op.action === "update_recipe" && !Object.keys(op).some(isEditField) && !spec.imageUrl && !spec.newPhoto && !spec.uploadPath) throw new UserError("Nothing to change: pass at least one field");
  const base = await baseFor(op);
  if (base === null && ["update_recipe", "promote_recipe", "remove_draft"].includes(op.action)) {
    // not on the site: fine if it is a recipe staged in this tray (planChange folds into it), else the dry run reports "No recipe with slug"
  }
  const reason = spec.reason || (ctx.conversationTitle ? `from the chat "${oneLine(ctx.conversationTitle, 40)}"` : "");
  const photoSpec: TrayPhoto = {
    status: "pending",
    image_url: spec.imageUrl || null,
    ...(spec.uploadPath ? { upload: spec.uploadPath } : {}),
    ...(spec.photoDescription ? { description: spec.photoDescription } : {}),
    started: clock.now(),
  };
  const wantsPhoto = op.action === "create_recipe" || spec.imageUrl || spec.newPhoto || spec.uploadPath ? photoSpec : null;
  const reads = await warmReads();
  let outcome = null as { item: TrayItem | null; message: string; warnings: string[]; needs: boolean; state: ListState; plan: Record<string, number> } | null;
  const { tray } = await mutate(caller, async (tray) => {
    const items = tray?.items || [];
    if (items.length >= MAX_ITEMS && !(op.action === "update_recipe" || op.action === "create_recipe")) throw new UserError(`The tray is full (${MAX_ITEMS} changes). Save or drop some first.`);
    const planned = planChange(items, op, { caller, reason, base, photo: wantsPhoto });
    if (planned.items.length > MAX_ITEMS) throw new UserError(`The tray is full (${MAX_ITEMS} changes). Save or drop some first.`);
    const { items: checked, results, state } = await checkItems(planned.items, caller, reads);
    const item = planned.item ? checked.find((i) => i.id === planned.item!.id) || null : null;
    outcome = { item, message: planned.message, warnings: item ? okWarnings(results.get(item.id)) : [], needs: state.needs, state, plan: plannedServings(checked, results) };
    return { items: checked, status: statusFor(tray, state), result: null };
  });
  const done = outcome!; // mutate ran the callback at least once
  if (done.item && wantsPhoto && tray) startPhotoJob(tray.id, done.item.id, caller, { link: ctx.trace?.enabled ? ctx.trace.link : { userId: caller.userId } });
  trayEvent(`tray-staged`, { kind: done.item?.kind || kindOf(op), action: op.action, error: !!done.item?.error, trace: ctx.trace });
  return { ...done, error: done.item?.error || null, tray };
}

const okWarnings = (r: ReplayResult | undefined): string[] => r?.warnings || [];

/**
 * Stages several changes in ONE read-modify-write and ONE dry run (the drafts review card, lib/draft-review.ts), instead of a stageOp per
 * change. `clear(item)` drops existing items first (an earlier answer that changed). Only ops without photos. Same checks as stageOp: the
 * real remove rule up front, a clash base per recipe, the dry run's problems on the cards. Resolves { items (the staged ones), needs, tray }.
 */
export async function stageMany(ops: TrayOp[], caller: Caller, { clear, reason = "", trace }: { clear?: (item: TrayItem) => boolean; reason?: string; trace?: Trace } = {}) {
  assertCanStage(caller);
  for (const op of ops) {
    if (!kindOf(op) || ["create_recipe", "update_recipe"].includes(op.action)) throw new UserError(`Can't stage "${op?.action}" together`);
    if (op.action === "remove_draft") await removeDraft(op.slug, new ChangeSet(await warmReads()), caller);
    if (op.action === "start_next_week") await checkSwitch(op, caller);
  }
  const bases = await Promise.all(ops.map(baseFor));
  const reads = await warmReads();
  let outcome: { items: TrayItem[]; needs: boolean; state?: ListState } = { items: [], needs: false };
  const { tray } = await mutate(caller, async (tray) => {
    let items = (tray?.items || []).filter((i) => !clear?.(i));
    const ids = new Set<string>();
    ops.forEach((op, k) => {
      const planned = planChange(items, op, { caller, reason, base: bases[k], photo: null });
      items = planned.items;
      if (planned.item) ids.add(planned.item.id);
    });
    if (items.length > MAX_ITEMS) throw new UserError(`The tray is full (${MAX_ITEMS} changes). Save or drop some first.`);
    if (!items.length) {
      outcome = { items: [], needs: false };
      return { items: [], result: null };
    }
    const { items: checked, state } = await checkItems(items, caller, reads);
    outcome = { items: checked.filter((i) => ids.has(i.id)), needs: state.needs, state };
    return { items: checked, status: statusFor(tray, state), result: null };
  });
  trayEvent("tray-staged-many", { count: ops.length, kinds: outcome.items.map((i) => i.kind).join(","), error: outcome.items.some((i) => i.error), trace });
  return { ...outcome, tray };
}

/** Drops an item (and its staged photo). Returns the dropped item, or null if it isn't there. */
export async function dropItem(id: string, caller: Caller, ctx: { trace?: Trace; userId?: string } = {}): Promise<TrayItem | null> {
  assertCanStage(caller);
  let dropped = null as TrayItem | null;
  const reads = await warmReads();
  const { tray } = await mutate(caller, async (tray) => {
    dropped = tray?.items.find((i) => i.id === id) || null;
    if (!dropped) return { result: null };
    if (dropped.kind === "list") throw new UserError("The shopping list follows next week: it's rebuilt from the recipes in the tray. Drop those instead, or ask to leave an item off.");
    const items = tray!.items.filter((i) => i.id !== id);
    if (!items.length) return { items: [], result: null };
    const { items: checked, state } = await checkItems(items, caller, reads);
    // only the list card left (nothing else changes next week any more): the tray is empty
    if (!checked.length || checked.every((i) => i.kind === "list")) return { items: [], result: null };
    return { items: checked, status: statusFor(tray, state), result: null };
  });
  const gone = dropped as TrayItem | null; // set by the callback above
  if (gone?.photo?.path) await removePhotos([gone.photo.path]).catch((err) => console.error("Deleting a staged photo failed:", errorMessage(err)));
  if (gone) trayEvent("tray-dropped", { kind: gone.kind, trace: ctx.trace });
  return gone;
}

/** Settles a clash: keep_mine rebases the item onto the recipe as it is now; keep_theirs and drop remove it. */
export async function resolveClash(id: string, resolution: unknown, caller: Caller, ctx: { trace?: Trace } = {}) {
  assertCanStage(caller);
  if (!["keep_mine", "keep_theirs", "drop"].includes(resolution as string)) throw new UserError('resolution must be "keep_mine", "keep_theirs" or "drop"');
  const item = (await loadTray())?.items.find((i) => i.id === id);
  if (!item) throw new UserError("That item isn't in the tray any more.");
  if (resolution !== "keep_mine") {
    await dropItem(id, caller, ctx);
    return { item, message: `Dropped it from the tray (kept the site's version)` };
  }
  const base = item.base;
  const snap = base ? await repoSnapshot(base.slug) : null;
  await mutate(caller, async (tray) => {
    const items = (tray?.items || []).map((i): TrayItem => (i.id === id ? { ...i, clash: null, base: snap ? { slug: base!.slug, ...snap } : i.base } : i));
    return { items, status: tray!.status, result: null };
  });
  trayEvent("tray-clash-resolved", { resolution, trace: ctx.trace });
  return { item, message: "Kept yours: it will overwrite what changed on the site when you save" };
}

// --- clashes ---------------------------------------------------------------------------------------------------------------

const CLASH_FIELDS = ["title", "course", "tags", "total_mins", "serves", "calories", "scalable"] as const;
const show = (v: unknown): string => (Array.isArray(v) ? v.join(", ") : v === undefined ? "none" : String(v));

/** For each item staged against an existing recipe: has that recipe changed on the site since? Map(id -> { reason, details }). */
export async function findClashes(items: TrayItem[]): Promise<Map<string, TrayClash>> {
  const clashes = new Map<string, TrayClash>();
  for (const item of items) {
    if (!item.base) continue;
    const now = await repoSnapshot(item.base.slug);
    const title = item.base.data?.title || item.base.slug;
    if (!now) {
      clashes.set(item.id, { reason: `"${title}" was removed on the site since this was staged`, details: [] });
    } else if (now.hash !== item.base.hash) {
      const was: Partial<RecipeFrontmatter> = item.base.data || {};
      let reason = `"${title}" changed on the site since this was staged`;
      if (was.draft === true && now.data.draft !== true) reason = `"${title}" was promoted on the site since this was staged`;
      else if (was.title !== undefined && now.data.title !== was.title) reason = `"${title}" was renamed on the site (now "${now.data.title}")`;
      const details = item.kind === "edit" ? CLASH_FIELDS.filter((f) => item.op[f] !== undefined && JSON.stringify(now.data[f]) !== JSON.stringify(was[f])).map((f) => `${f}: you set ${show(item.op[f])}, the site now has ${show(now.data[f])} (was ${show(was[f])})`) : [];
      clashes.set(item.id, { reason, details });
    }
  }
  return clashes;
}

// --- photos ----------------------------------------------------------------------------------------------------------------

async function photoSubject(item: TrayItem) {
  if (item.kind === "new") return { title: item.op.title, ingredients: item.op.ingredients || [], slug: slugOf(item) };
  const op = item.op as UpdateRecipeOp; // only new recipes and edits have photos
  const { data } = parseRecipe((await new ChangeSet(await warmReads()).read(`recipes/${op.slug}.md`))!.toString("utf8"));
  return { title: op.title || data.title, ingredients: op.ingredients || ingredientsOf(data), slug: op.slug };
}

/** Changes one item inside the tray (retrying on a version clash); does nothing if the item or the tray is gone. Returns the item. */
async function updateItem(trayId: string, itemId: string, change: (item: TrayItem) => TrayItem): Promise<TrayItem | null> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const tray = await readTray();
    const item = tray?.items.find((i) => i.id === itemId);
    if (!tray || tray.id !== trayId || !item) return null;
    const row = await patchTray(tray.id, tray.version, { items: tray.items.map((i) => (i.id === itemId ? change(i) : i)), list_hash: null, status: tray.status });
    if (row) return row.items.find((i) => i.id === itemId) || null;
  }
  return null;
}

/** Makes (or remakes) a staged item's photo in the background: "Making the photo…" on the card until it's ready or has failed. */
export function startPhotoJob(trayId: string, itemId: string, caller: Caller, { regenerate = false, link }: { regenerate?: boolean; link?: TraceLink } = {}) {
  return background(async () => {
    const tray = await readTray();
    const item = tray?.items.find((i) => i.id === itemId);
    if (!tray || tray.id !== trayId || !item?.photo) return;
    const path = `${trayId}/${slugOf(item)}.jpg`;
    try {
      const subject = await photoSubject(item);
      const made = await makePhoto({ title: subject.title, ingredients: subject.ingredients, description: item.photo.description, imageUrl: item.photo.image_url, uploadPath: item.photo.upload, regenerate, link });
      await uploadPhoto(path, made.buffer);
      const after = await updateItem(trayId, itemId, (i) => ({ ...i, photo: { ...i.photo!, status: "ready", path, source: made.source, note: made.note || null, error: null } }));
      if (!after) await removePhotos([path]).catch(() => {}); // dropped (or saved) while we were making it
    } catch (err) {
      console.error(`Photo for a staged item failed: ${errorMessage(err)}`);
      await updateItem(trayId, itemId, (i) => ({ ...i, photo: { ...i.photo!, status: "failed", error: oneLine(errorMessage(err), 160) } }));
    }
    keepTrayView(caller); // the tray wasn't kept while the photo was being made
  });
}

/** "New photo" on a card: remakes it (generated, whatever the first source was). Returns the item, or null. */
export async function regeneratePhoto(id: string, caller: Caller): Promise<TrayItem | null> {
  assertCanStage(caller);
  let found = null as TrayItem | null;
  const { tray } = await mutate(caller, async (tray) => {
    found = tray?.items.find((i) => i.id === id && i.photo) || null;
    if (!found) return { result: null };
    const items = tray!.items.map((i): TrayItem => (i.id === id ? { ...i, photo: { ...i.photo!, status: "pending", error: null, started: clock.now() } } : i));
    return { items, status: tray!.status, result: null };
  });
  const regenerating = found as TrayItem | null; // set by the callback above
  if (regenerating) startPhotoJob(tray!.id, id, caller, { regenerate: true, link: { userId: caller.userId } });
  return regenerating;
}

// --- Save now ------------------------------------------------------------------------------------------------------------

/**
 * Can this item be saved on its own (design 7.1 "Quick fixes")? title, steps, notes, time, calories, tags, course, photo, promoting a draft,
 * and ingredient edits to a recipe that isn't in next week. New recipes, removals, anything about next week, the switch, servings and
 * ingredient edits to a next-week recipe wait for Finalise. `inNext`: slugs that are (or will be, through the tray) in next week.
 */
export function saveNowRule(item: TrayItem, inNext: Set<string>): boolean {
  if (item.kind === "promote" || item.kind === "stocktake" || item.kind === "useby") return true; // none of them changes next week
  if (item.kind !== "edit") return false;
  if (item.op.catalogue !== undefined) return false; // a catalogue change can reach any recipe of next week
  const changesIngredients = item.op.ingredients !== undefined || item.op.serves !== undefined;
  return !(changesIngredients && inNext.has(item.op.slug));
}

// --- what the panel and the model are told --------------------------------------------------------------------------------

const lineOfIngredient = (i: Ingredient): string => ingredientText(i);
// A recipe card's detail: its ingredient lines with each line's section (null for none: the panel heads each section), steps, notes.
const recipeDetail = (op: CreateRecipeOp | UpdateRecipeOp): RecipeDetail => ({
  ingredients: (op.ingredients || []).map(lineOfIngredient),
  sections: (op.ingredients || []).map((i) => String(i.section || "").trim() || null),
  steps: op.instructions || [],
  notes: op.notes || "",
});
const EDIT_LABEL: Record<string, string> = { total_mins: "time", instructions: "steps", course: "course", catalogue: "ingredient catalogue" };
const WEEKDAY = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });

/**
 * Next week as it will be after Save, in numbers (design 11.6; no model): how many recipes, how many are dinners, the average kcal per serving
 * and the total cooking time. `rows` are list rows (course, calories, total_mins). null when there are no recipes.
 */
export function weekBalance(rows: Pick<ListRow, "course" | "calories" | "total_mins">[]): WeekBalance | null {
  if (!rows.length) return null;
  const kcal = rows.map((r) => Number(r.calories)).filter((n) => Number.isFinite(n) && n > 0);
  return {
    recipes: rows.length,
    dinners: rows.filter((r) => (r.course || []).includes("Dinner")).length,
    avg_kcal: kcal.length ? Math.round(kcal.reduce((a, b) => a + b, 0) / kcal.length) : null,
    total_mins: rows.reduce((n, r) => n + (Number(r.total_mins) || 0), 0),
  };
}

/** The backend release: a saved view from another one may be in an old format, or worked out by old rules. */
const RELEASE = process.env.VERCEL_DEPLOYMENT_ID || process.env.VERCEL_GIT_COMMIT_SHA || "local";

/**
 * Everything the panel needs to draw the tray. null when there's no tray. Working it out is a dry run over the whole book, so the result is
 * kept on the tray's row with a label of what it was worked out from (the tray's version, the head commit, the release) and used again while
 * all three still match: opening an unchanged tray asks GitHub only for the head commit. Save never uses it (lib/plan-apply.ts).
 */
export async function trayView(tray: TrayRow | null, caller: Caller): Promise<TrayView | null> {
  if (!tray) return null;
  assertCanStage(caller);
  const sha = await headSha();
  const label = `${RELEASE}:${tray.version}:${tray.status}:${sha}`;
  if (tray.view?.label === label) return withPhotoUrls(tray.view.view, tray.items);
  const view = await buildView(tray, caller, await warmReads(sha));
  // A photo being made and a running Finalise turn into something else as time passes, without a write: those views are never kept.
  const settles = tray.status === "finalising" || tray.items.some((i) => i.photo?.status === "pending");
  if (!settles) background(saveTrayView(tray.id, tray.version, { label, view }));
  return withPhotoUrls(view, tray.items);
}

/** After a turn that may have changed the tray: works its view out now, in the background, so the next open finds it. */
export function keepTrayView(caller: Caller) {
  return background(async () => void (await trayView(await loadTray(), caller)));
}

/** The view with a fresh link to each staged photo (they expire, so they are never kept). */
async function withPhotoUrls(view: TrayView, items: TrayItem[]): Promise<TrayView> {
  const paths = new Map(items.map((i) => [i.id, i.photo?.status === "ready" ? i.photo.path : undefined]));
  const cards = await Promise.all(
    view.items.map(async (card) => {
      const path = paths.get(card.id);
      return path && card.photo ? { ...card, photo: { ...card.photo, url: await signedPhotoUrl(path) } } : card;
    })
  );
  return { ...view, items: cards };
}

/** Works the tray out: a dry run of every item against the book as it is at `reads`' commit. */
async function buildView(tray: TrayRow, caller: Caller, reads: { reads: ReadCache; ref: string }): Promise<TrayView> {
  const items = tray.items || [];
  const summaries = await recipeSummaries(new ChangeSet(reads));
  const book = new Map(summaries.map((r) => [r.slug, r]));
  const { results, cs: afterSave } = await replay(items, caller, reads);
  const after = await listRecipes(afterSave);
  const balance = weekBalance(after.filter(isNextWeek));
  const serves = new Map(after.map((r) => [r.slug, r.serves]));
  const planned = plannedServings(items, results);
  const list = listState(items, results);
  // A Use by card names its items as the catalogue does (staged by id or by name)
  const catalogue = items.some((i) => i.kind === "useby") ? await loadCatalogue(afterSave).catch((): Catalogue => ({})) : {};
  const itemName = (item: string) => catalogue[Object.hasOwn(catalogue, item) ? item : (resolveItem(item, catalogue) ?? "")]?.name ?? item;
  const needs = list.needs;
  const current = list.reviewed;
  const inNext = new Set([...summaries.filter((r) => r.next).map((r) => r.slug), ...items.filter((i) => i.kind === "next" && i.op.add).map((i) => slugOf(i)!)]);
  // "Save now" eligibility comes from the one full replay above (plus the quick-fix rule): no replay per item. Save re-checks the item on its own.
  const saveNow = new Map(items.map((item) => [item.id, !item.error && !item.clash && saveNowRule(item, inNext) && (!item.photo || item.photo.status === "ready") && !errorOf(results.get(item.id))]));
  const photoState = (item: TrayItem) => {
    if (!item.photo) return null;
    const stale = item.photo.status === "pending" && clock.now() - (item.photo.started || 0) > PHOTO_STALE_MS;
    return { status: stale ? "failed" : item.photo.status, error: stale ? "The photo took too long" : item.photo.error || item.photo.note || null };
  };
  const newTitles = new Map(items.filter((i): i is TrayItemOf<"new"> => i.kind === "new").map((i) => [slugOf(i), i.op.title]));
  const afterSaveTitle = (slug: string) => newTitles.get(slug) || slug;
  const cards: TrayCard[] = [];
  for (const item of displayOrder(items)) {
    const slug = slugOf(item) as string; // undefined for the items that aren't about one recipe, which only the cases that use it read
    const recipe = book.get(slug);
    const card: TrayCard = {
      id: item.id,
      kind: item.kind,
      added_by: item.added_by?.name || "Someone",
      reason: item.reason || "",
      error: item.error || null,
      clash: item.clash || null,
      save_now: !!saveNow.get(item.id),
      photo: photoState(item),
    };
    switch (item.kind) {
      case "switch":
        card.title = "Next week becomes this week";
        card.sub = switchSub(item.op, (slug) => book.get(slug)?.title || slug);
        break;
      case "new":
        card.title = item.op.title;
        card.sub = [item.op.draft === false ? "Regular recipe" : "Draft", (item.op.course || []).join("/"), item.op.week === "next" ? "next week" : "", servingsWords(item.op.serves, planned[slug]), `${item.op.total_mins} min`, `${item.op.calories} kcal`].filter(Boolean).join(" · ");
        card.draft = item.op.draft !== false;
        card.next = item.op.week === "next";
        card.detail = recipeDetail(item.op);
        break;
      case "promote":
        card.title = recipe?.title || slug;
        card.sub = "Draft becomes a regular recipe";
        break;
      case "remove":
        card.title = recipe?.title || slug;
        card.sub = "Deletes the draft and its photo";
        break;
      case "next":
        card.title = recipe?.title || slug;
        card.sub = item.op.add ? ["Goes into next week", servingsWords(serves.get(slug), planned[slug])].filter(Boolean).join(" · ") : "Comes out of next week";
        card.add = item.op.add;
        break;
      case "edit":
        card.title = recipe?.title || item.op.title || slug;
        card.sub = `Changes ${Object.keys(item.op).filter(isEditField).map((k) => EDIT_LABEL[k] || k.replace(/_/g, " ")).concat(item.photo ? ["photo"] : []).join(", ")}`;
        // an edit of the ingredients or steps opens to the new list, in its sections
        if (item.op.ingredients || item.op.instructions) card.detail = recipeDetail(item.op);
        break;
      case "list": {
        // live: rebuilt from next week as it will be after Save on every change (docs/structured-ingredients.md 6)
        const result = results.get(item.id);
        const stored = result?.result?.list;
        const sections = stored?.sections || [];
        const n = sections.reduce((t, s) => t + s.items.length, 0);
        const recipes = stored?.recipes?.length || 0;
        card.title = stored ? `${n} items for ${recipes} recipe${recipes === 1 ? "" : "s"}` : "Shopping list";
        card.sub = current ? "Reviewed" : item.reviewed ? "Changed since the review: Finalise list" : "Built from next week; Finalise list to review it";
        card.current = current;
        const edits = item.op.edits || [];
        const stale = list.built?.stale || [];
        card.edits = edits.filter((e) => !stale.some((x) => x.edit === e || JSON.stringify(x.edit) === JSON.stringify(e))).map((e) => editLabel(e));
        const off = (list.built?.droppedOptional || []).filter((o) => !item.op.optional?.[o.item] && !edits.some((e) => e.drop === o.item)); // left off by the answers saved with the list
        card.notes = [...(off.length ? [`Left off, as you chose before: ${off.map((o) => o.name.toLowerCase()).join(", ")}`] : []), ...(stale.length ? [`${stale.length} edit${stale.length === 1 ? "" : "s"} no longer appl${stale.length === 1 ? "ies" : "y"}: ${stale.map((x) => x.why.replace(/ no longer applies: .*$/, "")).join("; ")}`] : [])];
        card.preview = sections.map((s) => ({ name: s.name, items: s.items.map((i) => (i.quantity ? `${i.name} (${i.quantity})` : i.name) + (i.note ? `, ${i.note}` : "")) }));
        card.optional = (list.built?.optional || []).length;
        break;
      }
      case "catalogue":
        card.title = "Ingredient catalogue";
        const catalogueResult = results.get(item.id);
        card.sub = (catalogueResult?.result?.lines || item.op.changes.map((c) => Object.keys(c)[0])).join("; ");
        break;
      case "stocktake": {
        const ups = item.op.items || [];
        card.title = `At home: ${ups.length} item${ups.length === 1 ? "" : "s"}`;
        card.sub = ups.slice(0, 3).map((u) => `${u.name}${u.have === true ? "" : u.have ? ` ${u.have}` : ": none"}`).join(", ") + (ups.length > 3 ? ", …" : "");
        card.preview = [{ name: "At home", items: ups.map((u) => (u.have === true ? `${u.name}: enough` : u.have ? `${u.name}: ${u.have}` : `${u.name}: none`)) }];
        break;
      }
      case "useby": {
        const ups = item.op.items || [];
        const word = (u: (typeof ups)[number]) => [u.use_by ? `use-by ${u.use_by}` : "", u.frozen === true ? "frozen" : u.frozen === false ? "unfrozen" : ""].filter(Boolean).join(", ");
        card.title = item.op.replace ? `Delivery of ${item.op.delivered}: ${ups.length} use-by date${ups.length === 1 ? "" : "s"}` : `Use by: ${ups.length} item${ups.length === 1 ? "" : "s"}`;
        card.sub = ups.slice(0, 3).map((u) => `${itemName(u.item)} ${word(u)}`).join("; ") + (ups.length > 3 ? "; …" : "");
        card.preview = [{ name: "Use by", items: ups.map((u) => `${itemName(u.item)}: ${word(u)}`) }];
        break;
      }
      case "servings":
        card.title = "Planned servings";
        card.sub = Object.entries(item.op.servings).map(([s, n]) => `${book.get(s)?.title || afterSaveTitle(s)}: ${n}`).join(", ");
        break;
    }
    if (recipe && !["new", "list", "switch", "servings", "stocktake", "catalogue", "useby"].includes(item.kind)) {
      card.recipe = { url: siteUrl(`recipes/${slug}.html`), image: typeof recipe.image === "string" && recipe.image.startsWith("/images/") ? new URL(`${config.siteUrl}${recipe.image}`).href : "" };
    }
    cards.push(card);
  }
  const problems = items.filter((i) => i.error || i.clash).length;
  const photosPending = items.some((i) => i.photo && photoState(i)!.status === "pending");
  const photosFailed = items.some((i) => i.photo && photoState(i)!.status === "failed");
  const ready = !needs || current;
  return {
    id: tray.id,
    state: statusFor(tray, list),
    count: items.length,
    needs_list: needs,
    balance,
    list_current: current,
    review: needs ? { flags: list.flagsOpen.length, optional: list.optionalOpen.length } : null,
    can_save: ready && !problems && !photosPending && !photosFailed && items.length > 0,
    blocked: problems ? "Some changes have a problem" : photosPending ? "Photos are still being made" : photosFailed ? "A photo failed: tap New photo" : "",
    expires_at: tray.expires_at,
    expires_day: WEEKDAY.format(new Date(tray.expires_at)),
    items: cards,
  };
}

/** Which button the tray offers right now, as the panel decides it: "apply_plan" (Save to site), "finalise_plan" (Finalise list) or null (building, blocked, empty). */
export function trayAction(view: TrayView | null | undefined): "apply_plan" | "finalise_plan" | null {
  if (!view?.count) return null;
  if (view.can_save) return "apply_plan";
  if (view.state === "finalising") return null;
  if (view.needs_list && !view.list_current && !view.items.some((i) => i.error || i.clash)) return "finalise_plan";
  return null;
}

/** A few lines for the model about the tray and next week on the site, added to its note each turn. */
export async function trayNote(tray: TrayRow | null, caller: Caller): Promise<string> {
  const book = await recipeSummaries().catch((): RecipeSummary[] => []);
  const next = book.filter((r) => r.next);
  const drafts = book.filter((r) => r.current && r.draft);
  const lines: string[] = [];
  if (!tray || !tray.items?.length) lines.push("Plan tray (shared by the household): empty. Nothing is saved to the site until a person taps Save.");
  else {
    const view = (await trayView(tray, caller))!;
    lines.push(`Plan tray (shared by the household; nothing in it is on the site until a person taps Save): ${view.count} change${view.count === 1 ? "" : "s"}, state ${view.state}${view.needs_list ? (view.list_current ? ", shopping list up to date" : ", the shopping list is needed and is not up to date (Finalise list builds it)") : ", no shopping list needed"}.`);
    for (const card of view.items) {
      const bits = [card.kind, card.title, card.sub, `added by ${card.added_by}`, card.photo ? `photo ${card.photo.status}` : "", card.error ? `PROBLEM: ${card.error}` : "", card.clash ? `CLASH: ${card.clash.reason}${card.clash.details?.length ? ` (${card.clash.details.join("; ")})` : ""}` : ""].filter(Boolean);
      lines.push(`- [${card.id}] ${bits.join(" | ")}`);
    }
  }
  lines.push(`Next week on the site now: ${next.length ? `${next.length} recipe${next.length === 1 ? "" : "s"}: ${next.map((r) => `${r.title} (${r.slug})`).join(", ")}` : "no recipes"}.`);
  lines.push(`This week's drafts on the site: ${drafts.length ? drafts.map((r) => `${r.title} (${r.slug})${r.next ? " [also in next week]" : ""}`).join(", ") : "none"}.`);
  // Finalise progress from the tray itself (the chat history the model sees is capped, so old answers can scroll out): which of this week's drafts
  // already have an answer staged. "Back to the book" leaves no item, so it is only in the conversation.
  const items = tray?.items || [];
  const switchItem = items.find((i): i is TrayItemOf<"switch"> => i.kind === "switch");
  if (switchItem) {
    const answers = switchItem.op.drafts || {};
    const left = drafts.filter((r) => !answers[r.slug] && !(switchItem.op.carry_over || []).includes(r.slug));
    lines.push(`The switch is staged, with the family's answers for this week's drafts: ${Object.keys(answers).length ? Object.entries(answers).map(([slug, a]) => `${slug}: ${a}`).join(", ") : "none needed"}. Don't ask about them again.${left.length ? ` Drafts added to this week since (the switch is refused until they're answered: call review_drafts): ${left.map((r) => `${r.title} (${r.slug})`).join(", ")}.` : ""}`);
  }
  return lines.join("\n");
}

/** After a Finalise turn: unless the list was reviewed, the tray goes back to collecting. */
export async function settleFinalise(caller: Caller) {
  await mutate(caller, async (tray) => {
    if (!tray || tray.status !== "finalising") return { result: null };
    const { results } = await replay(tray.items, caller, await warmReads());
    return { items: tray.items, status: listState(tray.items, results).reviewed ? "ready" : "collecting", result: null };
  }).catch((err) => console.error("Settling the tray failed:", errorMessage(err)));
}

export async function startFinalise(caller: Caller): Promise<TrayRow | null> {
  const { tray } = await mutate(caller, async (tray) => (tray ? { items: tray.items, status: "finalising", result: null } : { result: null }));
  return tray;
}

/**
 * Where Finalise list stands, for the server's own steps: { list, built, flagsOpen, optionalOpen, reviewed, problems } from a fresh dry run.
 * null when there's no tray.
 */
export async function finaliseState(caller: Caller) {
  const tray = await loadTray();
  if (!tray) return null;
  const { results } = await replay(tray.items, caller, await warmReads());
  const state = listState(tray.items, results);
  return { ...state, items: tray.items, problems: tray.items.filter((i) => i.error || i.clash).length };
}

/**
 * Records what Finalise list has gone through (section 6): `flags` (keys the model reviewed) and/or `optional` ({ item: "keep" | "drop" }, the
 * card's answers: drops become this-week-only `drop` patches on the list, never catalogue changes). An answer stays with its item, so a rebuild
 * re-applies it. Resolves the new listState.
 */
export async function markReviewed(caller: Caller, { flags = [], optional = {} }: { flags?: string[]; optional?: Record<string, "keep" | "drop"> } = {}): Promise<ListState | null> {
  assertCanStage(caller);
  const reads = await warmReads();
  let out = null as ListState | null;
  await mutate(caller, async (tray) => {
    const list = tray?.items.find((i): i is TrayItemOf<"list"> => i.kind === "list");
    if (!list) return { result: null };
    const rev = list.reviewed || { flags: [], optional: [] };
    const drops = Object.entries(optional).filter(([, a]) => a === "drop").map(([item]) => ({ drop: item }));
    const keeps = new Set(Object.entries(optional).filter(([, a]) => a === "keep").map(([item]) => item));
    const edits: ListEdit[] = [...(list.op.edits || []).filter((e) => !(e.drop && (keeps.has(e.drop) || drops.some((d) => d.drop === e.drop)))), ...drops];
    const next: TrayItem = { ...list, op: { ...list.op, edits, optional: { ...list.op.optional, ...optional } }, reviewed: { flags: [...new Set([...rev.flags, ...flags])], optional: [...new Set([...rev.optional, ...Object.keys(optional)])] } };
    const items = tray!.items.map((i) => (i === list ? next : i));
    const { items: checked, state } = await checkItems(items, caller, reads);
    out = state;
    return { items: checked, status: statusFor(tray, state), result: null };
  });
  return out as ListState | null; // set by the callback above
}

// --- Langfuse (design 8.1): tray events, never with emails or tokens ----------------------------------------------------------------

/** Records a tray event: on the turn's trace when there is one, else as a tiny trace of its own. */
export function trayEvent(name: string, { trace, userId, sessionId, level = "DEFAULT", ...metadata }: { trace?: Trace; userId?: string; sessionId?: string; level?: string; [key: string]: unknown } = {}) {
  try {
    if (trace?.enabled) return trace.event({ name, metadata, level });
    const t = startTrace({ name: "tray", sessionId, userId, tags: ["editor", "tray"], metadata: {}, input: name });
    t.event({ name, metadata, level });
    t.finish(name);
  } catch {
    // tracing never gets in the way
  }
}

export { assertAllowedPath, warmReads };
