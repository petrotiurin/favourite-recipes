import { config, COURSES, CARD_ASPECT, SHOPPING_LIST_PATH } from "./config.ts";
import { cached } from "./cache.ts";
import { ChangeSet, isAllowedPath, assertCanCommit, warmReads } from "./github.ts";
import type { FileChange } from "./github.ts";
import { errorMessage } from "./errors.ts";
import { normalizeImage, downloadImage, decodeBase64Image } from "./images.ts";
import { generateDishImage } from "./image-generation.ts";
import {
  tidyTitle,
  slugify,
  parseRecipe,
  serializeRecipe,
  setSection,
  renderInstructions,
  instructionWarnings,
  unusedIngredientWarnings,
  trailingText,
  ingredientsOf,
} from "./recipe-format.ts";
import { loadCatalogue, writeCatalogue, checkIngredients, applyCatalogueChanges, CatalogueError } from "./catalogue.ts";
import type { Catalogue } from "../../shared/catalogue.ts";
import { loadShoppingList } from "../../shared/shopping-list.ts";
import type { CatalogueChange, CatalogueChangesResult } from "./types/catalogue.ts";
import type { Caller, Week } from "./types/common.ts";
import type {
  BookCatalogueRow,
  BookRecipe,
  CreateRecipeInput,
  CreateRecipeResult,
  DishSubject,
  Ingredient,
  ImageInput,
  IndexEntry,
  IngredientRow,
  ListRow,
  PromoteRecipeResult,
  RecipeData,
  RecipeSection,
  RecipeSummary,
  RemoveDraftResult,
  SearchFilters,
  SearchRow,
  SetMadeResult,
  SetWeekResult,
  StartNextWeekResult,
  StoredIngredient,
  SwitchReport,
  UpdateRecipeInput,
  UpdateRecipeResult,
} from "./types/recipe.ts";
import type { TrayOp } from "./types/tray.ts";

const recipePath = (slug: string) => `recipes/${slug}.md`;
const imagePathFor = (slug: string, ext = "jpg") => `images/recipes/${slug}.${ext}`;
export const pageUrl = (slug: string) => `${config.siteUrl}/recipes/${slug}.html`;

export class UserError extends Error {}
/** Ticks the home page can't save: bad JSON (400), or a page from before this week changed (409). */
export class MadeError extends UserError {
  declare status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

// Keep in sync with src/lib/status.ts. Two weeks, both independent of `draft`:
//   `current: true` = this week (what's being cooked now), `next: true` = next week (what the shopping list is for).
// A recipe can be in both (cooked two weeks running). Order: this week (drafts first), next week, the rest.
export const isDraft = (r: { draft?: unknown }): boolean => r.draft === true;
export const isThisWeek = (r: { current?: unknown }): boolean => r.current === true;
export const isNextWeek = (r: { next?: unknown }): boolean => r.next === true;
const rank = (r: { draft?: unknown; current?: unknown; next?: unknown }): number => (isThisWeek(r) ? (isDraft(r) ? 0 : 1) : isNextWeek(r) ? 2 : 3);
export const WEEKS = ["this", "next"] as const;
const WEEK_KEY = { this: "current", next: "next" } as const satisfies Record<Week, "current" | "next">;
const WEEK_NAME: Record<Week, string> = { this: "this week", next: "next week" };

function assertSlug(slug: string) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new UserError(`"${slug}" is not a valid recipe slug`);
}

// Every function that reads or writes takes an optional ChangeSet: reads see what it has staged,
// writes are staged into it. Without one, the function commits its own changes straight away;
// with one (batch_changes), the caller commits everything together.
const via = (verb: string): string => `\n\n${verb} via the recipes MCP server.`;

const listRow = (data: RecipeData): ListRow => ({
  slug: data.slug,
  title: data.title,
  course: data.course || [],
  tags: data.tags || [],
  total_mins: data.total_mins,
  serves: data.serves,
  calories: data.calories,
  ...(data.scalable === false ? { scalable: false } : {}),
  ...(data.draft === true ? { draft: true } : {}),
  ...(isThisWeek(data) ? { current: true } : {}),
  ...(isThisWeek(data) && data.made === true ? { made: true } : {}),
  ...(isNextWeek(data) ? { next: true } : {}),
});

/**
 * Every recipe's list row. Without a ChangeSet this is a READ: served from the shared, cached recipe index (one load per minute per
 * instance, however many calls ask), so a flood of list_recipes calls can't turn into a flood of GitHub requests. With a ChangeSet (the
 * write paths: batch_changes, the plan tray) it reads fresh from the branch, plus whatever the set has staged.
 */
export async function listRecipes(cs?: ChangeSet): Promise<ListRow[]> {
  if (!cs) return (await recipeIndex()).map((r) => listRow(r.data));
  const files = (await cs.list("recipes")).filter((f) => f.endsWith(".md"));
  const recipes = await Promise.all(
    files.map(async (f) => {
      const { data } = parseRecipe((await cs.read(`recipes/${f}`))!.toString("utf8"));
      return listRow(data);
    })
  );
  // Same order as the site: this week (drafts first), then next week, then the rest; alphabetical within each.
  return recipes.sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
}

// --- search and catalogue (read-only, shared by the search_recipes tool and the chat prompt) ---------------

// Everything search needs about each recipe, from the branch snapshot the dry runs use (lib/github.ts) and cached for a minute
// (cleared on our own commits), so the bot knows a recipe minutes before the site redeploys. When the minute is up and nothing was
// committed, loading it again is one small request.
async function loadRecipeIndex(from?: ChangeSet): Promise<IndexEntry[]> {
  const cs = from ?? new ChangeSet(await warmReads());
  const files = (await cs.list("recipes")).filter((f) => f.endsWith(".md"));
  const rows = await Promise.all(
    files.map(async (f): Promise<IndexEntry> => {
      const raw = (await cs.read(`recipes/${f}`))!.toString("utf8");
      const { data, sections } = parseRecipe(raw);
      const ingredients = ingredientsOf(data).map((i) => String(i.name).trim());
      return {
        data,
        markdown: raw,
        slug: data.slug,
        title: data.title,
        course: data.course || [],
        tags: data.tags || [],
        total_mins: data.total_mins,
        calories: data.calories,
        image: typeof data.image === "string" ? data.image : "",
        draft: data.draft === true,
        current: isThisWeek(data),
        next: isNextWeek(data),
        ingredients,
        items: ingredientsOf(data),
        text: `${data.title}\n${sections.map((s) => s.content).join("\n")}`.toLowerCase(),
      };
    })
  );
  return rows.sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
}

const recipeIndex = () => cached(`recipe-index:${config.repo}@${config.branch}`, () => loadRecipeIndex());

const norm = (x: unknown): string => String(x).trim().toLowerCase();

/**
 * Filters the book. All filters are optional and combine with AND:
 * text (every word in the title or body), include_ingredients / exclude_ingredients (substring of an ingredient name from the frontmatter),
 * course, tags (all of them), max_calories, max_minutes, draft, week ("this" | "next" | "none").
 * Returns compact rows in the list_recipes order (this week, next week, the rest).
 */
export async function searchRecipes({ text, include_ingredients = [], exclude_ingredients = [], course, tags = [], max_calories, max_minutes, draft, week }: SearchFilters = {}): Promise<SearchRow[]> {
  const words = norm(text || "").split(/\s+/).filter(Boolean);
  const has = (r: IndexEntry, term: string) => r.ingredients.some((name) => name.toLowerCase().includes(norm(term)));
  const matches = (r: IndexEntry) =>
    words.every((w) => r.text.includes(w)) &&
    include_ingredients.every((t) => has(r, t)) &&
    !exclude_ingredients.some((t) => has(r, t)) &&
    (!course || r.course.some((c) => norm(c) === norm(course))) &&
    tags.every((t) => r.tags.some((x) => norm(x) === norm(t))) &&
    (max_calories === undefined || (r.calories !== undefined && r.calories <= max_calories)) &&
    (max_minutes === undefined || (r.total_mins !== undefined && r.total_mins <= max_minutes)) &&
    (draft === undefined || r.draft === draft) &&
    (week === undefined || (week === "this" ? r.current : week === "next" ? r.next : !r.current && !r.next));
  return (await recipeIndex()).filter(matches).map(({ ingredients, items, text, image, data, markdown, ...row }) => ({ ...row, url: pageUrl(row.slug) }));
}

// Pantry staples say little about what a dish is, so the catalogue leaves them out of its key ingredients.
export const STAPLES = /^(salt|pepper|black pepper|sea salt|water|olive oil|oil|vegetable oil|sunflower oil|cooking spray|butter|sugar|flour|garlic powder|paprika|cumin|soy sauce)\b|\b(salt|pepper)( and (black )?pepper)?$/i;

/** What the chat's UI tools need about each recipe (title, photo path, status, week, numbers), from the same cache as search. */
/** Every recipe's ingredient names with its list row, from the cached index (for matching against what's at home). */
export async function recipeIngredients(): Promise<IngredientRow[]> {
  return (await recipeIndex()).map((r) => ({ ...listRow(r.data), ingredients: r.ingredients.map((n) => n.trim()), items: r.items }));
}

/** The book in short. With a ChangeSet, as that set sees it (the tray's view: the exact commit it is worked out from), else the cached index. */
export async function recipeSummaries(cs?: ChangeSet): Promise<RecipeSummary[]> {
  return (await (cs ? loadRecipeIndex(cs) : recipeIndex())).map(({ ingredients, items, text, data, markdown, ...row }) => row);
}

/**
 * Every recipe's structured ingredients: [{ slug, title, serves, next, current, draft, ingredients }]. Without a ChangeSet from the cached
 * index; with one, fresh from the branch plus what the set has staged (what buildShoppingList and the catalogue checks work from).
 */
export async function bookIngredients(cs?: ChangeSet | null): Promise<BookRecipe[]> {
  if (!cs) return (await recipeIndex()).map((r) => ({ ...listRow(r.data), ingredients: r.items }));
  const files = (await cs.list("recipes")).filter((f) => f.endsWith(".md"));
  return Promise.all(
    files.map(async (f) => {
      const { data } = parseRecipe((await cs.read(`recipes/${f}`))!.toString("utf8"));
      return { ...listRow(data), ingredients: ingredientsOf(data) };
    })
  );
}

/**
 * Applies a write's catalogue changes (docs/structured-ingredients.md section 5) to the ChangeSet: checked against the book as it is in the set
 * (minus `slug`, the recipe being written, whose ingredients are checked after), the file written, merged items re-pointed in the recipes that
 * used them. Resolves { catalogue, lines }. Throws a UserError saying what to fix.
 */
export async function stageCatalogueChanges(changes: CatalogueChange[] | null | undefined, cs: ChangeSet, { exceptSlug }: { exceptSlug?: string } = {}): Promise<{ catalogue: Catalogue; lines: string[] }> {
  const before = await loadCatalogue(cs);
  if (!changes?.length) return { catalogue: before, lines: [] };
  const book = (await bookIngredients(cs)).filter((r) => r.slug !== exceptSlug);
  let out: CatalogueChangesResult;
  try {
    out = applyCatalogueChanges(before, changes, book);
  } catch (err) {
    if (err instanceof CatalogueError) throw new UserError(`Catalogue change rejected: ${err.message}`);
    throw err;
  }
  writeCatalogue(cs, out.catalogue);
  for (const { from, into } of out.repoints) {
    for (const r of book) {
      if (!r.ingredients.some((i) => i.item === from)) continue;
      const { data, sections } = parseRecipe((await cs.read(recipePath(r.slug)))!.toString("utf8"));
      data.ingredients = ingredientsOf(data).map((i) => (i.item === from ? { ...i, item: into } : i));
      cs.write(recipePath(r.slug), Buffer.from(serializeRecipe(data, sections)));
    }
  }
  return { catalogue: out.catalogue, lines: out.lines };
}

/** Checks a recipe's ingredients against the catalogue and fills each `item` (section 4). Throws one UserError listing every problem. */
function checkedIngredients(ingredients: Ingredient[], catalogue: Catalogue): StoredIngredient[] {
  const { ingredients: out, errors } = checkIngredients(ingredients, catalogue);
  if (errors.length) throw new UserError(`Recipe rejected:\n- ${errors.join("\n- ")}`);
  return out as StoredIngredient[]; // no problems means every `item` was filled
}

/**
 * A compact catalogue of the whole book for the chat prompt: one row per recipe with its key ingredients.
 * Same cache as search_recipes. status: "draft" | "regular"; week: "this" | "next" | "both" | "none".
 */
export async function catalogue({ keyIngredients = 6 }: { keyIngredients?: number } = {}): Promise<BookCatalogueRow[]> {
  return (await recipeIndex()).map((r) => ({
    slug: r.slug,
    title: r.title,
    course: r.course,
    tags: r.tags,
    mins: r.total_mins,
    kcal: r.calories,
    status: r.draft ? "draft" : "regular",
    week: r.current && r.next ? "both" : r.current ? "this" : r.next ? "next" : "none",
    ingredients: [...new Set(r.ingredients.filter((n) => !STAPLES.test(n.trim())).map((n) => n.toLowerCase()))].slice(0, keyIngredients),
  }));
}

/** One line per recipe: "slug | Title | Dinner | High Protein | 30 min | 620 kcal | draft, this week | salmon, rice, ...". */
export function catalogueText(rows: BookCatalogueRow[]): string {
  const weeks: Record<BookCatalogueRow["week"], string> = { this: "this week", next: "next week", both: "this week + next week", none: "" };
  return rows
    .map((r) =>
      [r.slug, r.title, r.course.join("/"), r.tags.join("/"), `${r.mins} min`, `${r.kcal} kcal`, [r.status === "draft" ? "draft" : "", weeks[r.week]].filter(Boolean).join(", "), r.ingredients.join(", ")].join(" | ")
    )
    .join("\n");
}

/** One recipe's data and Markdown. Without a ChangeSet: a read, from the cached recipe index. With one: fresh from the branch (and its staged edits). */
export async function getRecipe(slug: string, cs?: ChangeSet | null): Promise<{ data: RecipeData; markdown: string }> {
  assertSlug(slug);
  let markdown: string | undefined;
  if (cs) {
    const raw = await cs.read(recipePath(slug));
    if (raw) markdown = raw.toString("utf8");
  } else {
    markdown = (await recipeIndex()).find((r) => r.slug === slug)?.markdown;
  }
  if (!markdown) throw new UserError(`No recipe with slug "${slug}". Use list_recipes to see slugs.`);
  const { data } = parseRecipe(markdown);
  return { data, markdown };
}

export async function readRecipeImage(imageFrontmatter: unknown): Promise<Buffer | null> {
  const path = String(imageFrontmatter || "").replace(/^\//, "");
  return path ? new ChangeSet().read(path) : null;
}

/** Starts generating a dish photo; the error is left for whoever awaits it, so an unused failure isn't an unhandled rejection. */
function startGeneration(recipe: DishSubject): Promise<Buffer> {
  const pending = generateDishImage(recipe, { source: "mcp" });
  pending.catch(() => {});
  return pending;
}

/**
 * Generation takes 10-20s, so batch_changes starts every create_recipe's generation up front and they run in parallel.
 * Each operation then awaits its own in resolveImageInput. (update_recipe generates when it runs: it needs the stored recipe.)
 * A dry run generates nothing: those operations are checked without writing a photo.
 */
export function startImageGenerations(operations: TrayOp[], { dryRun = false }: { dryRun?: boolean } = {}): TrayOp[] {
  return operations.map((op) => {
    const image = "image" in op ? op.image : undefined;
    if (!image?.generate) return op;
    if (dryRun) return { ...op, image: { ...image, skip: true } } as TrayOp;
    if (op.action !== "create_recipe") return op;
    return { ...op, image: { ...image, pending: startGeneration({ title: op.title, ingredients: op.ingredients, description: image.description }) } };
  });
}

/**
 * Turns the tool's image input into a normalised JPEG buffer (or null for "already uploaded").
 * `recipe` ({ title, ingredients }) is what a generated photo is drawn from.
 */
async function resolveImageInput(input: ImageInput | undefined, slug: string, cs: ChangeSet, recipe: DishSubject): Promise<Buffer | null> {
  const provided = (["url", "base64", "uploaded", "generate"] as const).filter((k) => input?.[k]);
  if (provided.length !== 1) {
    throw new UserError("image must have exactly one of: generate: true, url, base64, uploaded: true");
  }
  const image = input!; // exactly one of its keys is set
  if (image.uploaded) {
    const existing = await cs.read(imagePathFor(slug));
    if (!existing) {
      throw new UserError(
        `No uploaded image found at ${imagePathFor(slug)} yet. Ask the user to finish uploading via the link from create_image_upload_link, then try again.`
      );
    }
    return null;
  }
  if (image.generate) {
    if (image.skip) return null;
    try {
      const generated = await (image.pending || startGeneration({ ...recipe, description: image.description }));
      return (await normalizeImage(generated, { aspect: CARD_ASPECT })).buffer;
    } catch (err) {
      throw new UserError(
        `Generating the photo for "${slug}" failed (${errorMessage(err)}). Try again, or fall back to create_image_upload_link and image: { uploaded: true }.`
      );
    }
  }
  const source = image.url ? await downloadImage(image.url) : decodeBase64Image(image.base64);
  try {
    return (await normalizeImage(source)).buffer;
  } catch (err) {
    throw new UserError(errorMessage(err));
  }
}

function validateCommon({ course, total_mins, serves, calories, ingredients, instructions }: Partial<Pick<CreateRecipeInput, "course" | "total_mins" | "serves" | "calories" | "ingredients" | "instructions">>) {
  const errors: string[] = [];
  if (course) {
    const bad = course.filter((c) => !(COURSES as readonly string[]).includes(c));
    if (bad.length) errors.push(`course: ${bad.join(", ")} not allowed (use ${COURSES.join(", ")})`);
    if (!course.length) errors.push("course: pick at least one");
  }
  if (total_mins !== undefined && !(Number.isInteger(total_mins) && total_mins > 0)) errors.push("total_mins must be a positive whole number");
  if (serves !== undefined && !(Number.isInteger(serves) && serves > 0)) errors.push("serves must be a positive whole number");
  if (calories !== undefined && !(Number.isInteger(calories) && calories > 0)) errors.push("calories must be a positive whole number (kcal per serving)");
  if (ingredients && !ingredients.length) errors.push("ingredients: at least one is required");
  if (instructions) {
    if (!instructions.length) errors.push("instructions: at least one step is required");
    instructions.forEach((s, i) => {
      if (!s.trim()) errors.push(`instructions[${i}] is empty`);
      if (/\n/.test(s.trim())) errors.push(`instructions[${i}]: one step per array item, no line breaks`);
    });
  }
  if (errors.length) throw new UserError(`Recipe rejected:\n- ${errors.join("\n- ")}`);
}

function tidyTags(tags: string[] | undefined): string[] {
  return [...new Set((tags || []).map((t) => t.trim()).filter(Boolean))];
}

export async function createRecipe(input: CreateRecipeInput, batch: ChangeSet | null | undefined, caller: Caller | null | undefined): Promise<CreateRecipeResult> {
  assertCanCommit(caller); // defence in depth: callers must say who they are, see lib/tools.ts
  const cs = batch || new ChangeSet();
  const title = tidyTitle(input.title);
  const slug = slugify(title);
  if (!slug) throw new UserError("Title must contain letters or numbers");
  validateCommon(input);

  if (await cs.read(recipePath(slug))) {
    throw new UserError(`A recipe with slug "${slug}" already exists. Use update_recipe to change it, or pick a different title.`);
  }

  const { catalogue, lines: catalogueLines } = await stageCatalogueChanges(input.catalogue, cs, { exceptSlug: slug });
  const ingredients = checkedIngredients(input.ingredients, catalogue);
  const imageBuffer = await resolveImageInput(input.image, slug, cs, { title, ingredients: input.ingredients });
  const data: RecipeData = {
    title,
    slug,
    image: `/${imagePathFor(slug)}`,
    course: input.course,
    tags: tidyTags(input.tags),
    total_mins: input.total_mins,
    serves: input.serves,
    calories: input.calories,
    ...(input.scalable === false ? { scalable: false } : {}),
    ...(input.draft !== false ? { draft: true } : {}), // new recipes start as drafts unless told otherwise
    ...(input.week ? { [WEEK_KEY[input.week]]: true } : {}),
    ingredients,
  };
  const sections: RecipeSection[] = [{ heading: "Instructions", content: renderInstructions(input.instructions) }];
  if (input.notes?.trim()) sections.push({ heading: "Notes", content: input.notes.trim() });

  const markdown = serializeRecipe(data, sections);
  cs.write(recipePath(slug), Buffer.from(markdown));
  if (imageBuffer) cs.write(imagePathFor(slug), imageBuffer);

  const subject = `${data.draft ? "Add draft recipe" : "Add recipe"}: ${title}${input.week ? ` (${WEEK_NAME[input.week]})` : ""}`;
  const commit = batch ? null : await cs.commit(subject + via("Added"), caller);
  return { slug, markdown, commit, subject, draft: !!data.draft, week: input.week || null, catalogueLines, warnings: instructionWarnings(ingredients, input.instructions) };
}

/** Turns a draft into a regular recipe by dropping `draft: true` from its frontmatter. Its weeks are unchanged. */
export async function promoteRecipe(slug: string, batch: ChangeSet | null | undefined, caller: Caller | null | undefined, { tried = false }: { tried?: boolean } = {}): Promise<PromoteRecipeResult> {
  assertCanCommit(caller); // defence in depth: callers must say who they are, see lib/tools.ts
  const cs = batch || new ChangeSet();
  const { markdown: before } = await getRecipe(slug, cs);
  const { data, sections } = parseRecipe(before);
  const toSwitch = "If the user meant moving next week into this week, that's the week switch: preview_next_week, ask about this week's drafts, then start_next_week.";
  if (data.draft !== true) throw new UserError(`PROMOTE_NOT_DRAFT: "${slug}" is not a draft, it's already a regular recipe. ${toSwitch}`);
  // "Promote next week" is the switch, not promoting next week's drafts: a draft that is only planned hasn't been cooked yet.
  if (isNextWeek(data) && !isThisWeek(data) && !tried) {
    throw new UserError(
      `PROMOTE_NOT_TRIED: "${slug}" is only planned for next week, so nobody has cooked it yet. Promote it only if the user said they tried it and liked it ` +
        `(then pass tried: true). ${toSwitch}`
    );
  }
  delete data.draft;
  const markdown = serializeRecipe(data, sections);
  cs.write(recipePath(slug), Buffer.from(markdown));
  const subject = `Promote recipe: ${data.title} (draft -> regular)`;
  const commit = batch ? null : await cs.commit(subject + via("Promoted"), caller);
  return { slug, markdown, commit, subject };
}

/**
 * Adds recipes to / takes them out of this week (`current: true`) or next week (`next: true`), all in one commit.
 * Drafts and regular recipes alike. A recipe can be in both weeks.
 */
export async function setWeekRecipes(slugs: string[], week: Week, add: boolean, batch: ChangeSet | null | undefined, caller: Caller | null | undefined): Promise<SetWeekResult> {
  assertCanCommit(caller); // defence in depth: callers must say who they are, see lib/tools.ts
  if (!(WEEKS as readonly string[]).includes(week)) throw new UserError(`week must be one of: ${WEEKS.join(", ")}`);
  const key = WEEK_KEY[week];
  const cs = batch || new ChangeSet();
  const unique = [...new Set(slugs)];
  const updates: [string, Buffer][] = [];
  const changed: string[] = [];
  const unchanged: string[] = [];
  const titles: string[] = [];
  for (const slug of unique) {
    const { markdown: before } = await getRecipe(slug, cs);
    const { data, sections } = parseRecipe(before);
    if ((data[key] === true) === add) {
      unchanged.push(slug);
      continue;
    }
    if (add) data[key] = true;
    else delete data[key];
    if (week === "this") delete data.made; // made is about one week's cooking
    updates.push([recipePath(slug), Buffer.from(serializeRecipe(data, sections))]);
    changed.push(slug);
    titles.push(data.title);
  }
  // Stage only once every slug checked out, so a refused call leaves a batch untouched.
  for (const [path, content] of updates) cs.write(path, content);
  if (!changed.length) return { changed, unchanged, week, add, commit: null, subject: null };

  const verb = `${add ? "Add to" : "Take out of"} ${WEEK_NAME[week]}`;
  const subject = `${verb}: ${titles.length > 3 ? `${titles.length} recipes` : titles.join(", ")}`;
  const commit = batch ? null : await cs.commit(subject + via("Updated"), caller);
  return { changed, unchanged, week, add, commit, subject };
}

/**
 * The ticks on the home page (api/made.ts): which of this week's recipes have been cooked ({ slug: true | false }), in one commit. All or nothing: a slug
 * that isn't in this week (any more) refuses the lot with a 409.
 */
export async function setMadeFromPage(input: unknown, caller: Caller | null | undefined): Promise<SetMadeResult> {
  assertCanCommit(caller);
  const entries = input && typeof input === "object" && !Array.isArray(input) ? Object.entries(input as Record<string, unknown>) : [];
  if (!entries.length || entries.some(([, v]) => typeof v !== "boolean")) throw new MadeError("Send JSON: { made: { slug: true | false } }", 400);
  const cs = new ChangeSet();
  const week = new Map((await listRecipes(cs)).filter((r) => r.current).map((r) => [r.slug, r]));
  const gone = entries.filter(([slug]) => !week.has(slug)).map(([slug]) => slug);
  if (gone.length) throw new MadeError(`${gone.join(", ")} ${gone.length === 1 ? "isn't" : "aren't"} in this week any more. Reload the page and tick again.`, 409);
  const changed: string[] = [];
  for (const [slug, made] of entries) {
    if (!!week.get(slug)!.made === made) continue;
    const { data, sections } = parseRecipe((await getRecipe(slug, cs)).markdown);
    if (made) data.made = true;
    else delete data.made;
    cs.write(recipePath(slug), Buffer.from(serializeRecipe(data, sections)));
    changed.push(slug);
  }
  const words = changed.map((slug) => `${week.get(slug)!.title} (${(input as Record<string, boolean>)[slug] ? "made" : "not made"})`);
  const commit = changed.length ? await cs.commit(`This week: ${changed.length > 2 ? `${changed.length} recipes ticked or unticked` : words.join(", ")}\n\nSaved from the home page.\n\n${words.join("\n")}`, caller) : null;
  return { changed, made: Object.fromEntries(entries) as Record<string, boolean>, commit };
}

/** What the family said about one of this week's drafts when the week ends (the switch). */
export const DRAFT_VERDICTS = ["liked", "remove", "keep", "book"] as const;
export type DraftVerdict = (typeof DRAFT_VERDICTS)[number];
/** The options to ask with, in this order: what each answer does. "book" is accepted but not offered by default. */
export const VERDICT_WORDS: Record<DraftVerdict, string> = {
  liked: "Liked it: becomes a regular recipe",
  remove: "Not for us: removed from the site (recipe and photo)",
  keep: "Not tried yet: stays a draft, in this week",
  book: "Not tried, back to the book: stays a draft, in no week",
};

export interface StartNextWeekOptions {
  /** An answer for EVERY draft in this week: liked (promoted), remove (deleted), keep (stays in this week), book (leaves, still a draft). */
  drafts?: Record<string, DraftVerdict>;
  /** Recipes in this week that stay in it (a draft listed here counts as "keep"). */
  carry_over?: string[];
  /** Start an EMPTY next week (this week ends up empty too). Refused without it. */
  allow_empty?: boolean;
}

/** The switch as it would happen now: the read behind preview_next_week, and the checks start_next_week runs first. */
export async function switchPreview(cs?: ChangeSet) {
  const recipes = await listRecipes(cs);
  const thisWeek = recipes.filter((r) => r.current);
  return {
    movingUp: recipes.filter((r) => r.next),
    backToBook: thisWeek.filter((r) => !r.draft && !r.next),
    drafts: thisWeek.filter((r) => r.draft),
    recipes,
  };
}

const quoted = (rows: { slug: string; title?: string }[]) => rows.map((r) => `${r.title || r.slug} ("${r.slug}")`).join(", ");

/**
 * The switch: next week becomes this week, in one go. Every draft in this week must have an answer in `drafts` (none is assumed: an
 * unanswered draft refuses the whole switch, with the drafts and the question to ask); liked ones are promoted, "remove" ones deleted
 * (one also planned for next week is kept and reported), "keep" ones stay in this week, "book" ones leave it. Regular recipes in this week
 * leave it unless carried over. Every recipe's `current` becomes what its `next` was, and next week is emptied. The shopping list isn't
 * touched: it was built for next week, so it now covers this week and the page keeps showing it until a new list is saved.
 */
export async function startNextWeek(options: StartNextWeekOptions | string[] = {}, batch: ChangeSet | null | undefined, caller: Caller | null | undefined): Promise<StartNextWeekResult> {
  assertCanCommit(caller); // defence in depth: callers must say who they are, see lib/tools.ts
  const opts: StartNextWeekOptions = Array.isArray(options) ? { carry_over: options } : options;
  const cs = batch || new ChangeSet();
  const { movingUp, drafts, recipes } = await switchPreview(cs);
  const bySlug = new Map(recipes.map((r) => [r.slug, r]));
  const carry = new Set(opts.carry_over || []);
  const answers: Record<string, DraftVerdict> = { ...(opts.drafts || {}) };

  // Every check first, so a refused switch leaves a batch untouched.
  const bad = [...carry].filter((slug) => !bySlug.get(slug)?.current);
  if (bad.length) {
    throw new UserError(`SWITCH_NOT_THIS_WEEK: carry_over ${bad.map((s) => `"${s}"`).join(", ")} ${bad.length === 1 ? "is" : "are"} not in this week, so there's nothing to carry over.`);
  }
  if (!movingUp.length && !opts.allow_empty) {
    throw new UserError(
      "SWITCH_NEXT_EMPTY: next week has no recipes, so starting it would leave this week empty. Plan next week first (the plan-recipes workflow), " +
        "or pass allow_empty: true only if the user said they want an empty week."
    );
  }
  const draftSlugs = new Set(drafts.map((r) => r.slug));
  const unknown = Object.keys(answers).filter((slug) => !draftSlugs.has(slug));
  if (unknown.length) {
    throw new UserError(
      `SWITCH_UNKNOWN_DRAFT: ${unknown.map((s) => `"${s}"`).join(", ")} ${unknown.length === 1 ? "isn't" : "aren't"} one of this week's drafts. ` +
        (drafts.length ? `This week's drafts are: ${quoted(drafts)}.` : "This week has no drafts: leave drafts out.")
    );
  }
  for (const [slug, a] of Object.entries(answers)) {
    if (!(DRAFT_VERDICTS as readonly string[]).includes(a)) throw new UserError(`SWITCH_BAD_ANSWER: "${a}" for "${slug}" isn't an answer. Use one of: ${DRAFT_VERDICTS.join(", ")}.`);
  }
  for (const slug of carry) if (draftSlugs.has(slug) && !answers[slug]) answers[slug] = "keep";
  const missing = drafts.filter((r) => !answers[r.slug]);
  if (missing.length) {
    throw new UserError(
      `SWITCH_DRAFTS_UNANSWERED: this week has ${missing.length} draft${missing.length === 1 ? "" : "s"} without an answer: ${quoted(missing)}. Nothing was changed. ` +
        `Ask the user about EACH one ("Did you like <title>?") with the options ${["liked", "remove", "keep"].map((k) => `"${VERDICT_WORDS[k as DraftVerdict]}"`).join(", ")}, ` +
        `never assume an answer, then call start_next_week again with drafts: { ${missing.map((r) => `"${r.slug}": "liked" | "remove" | "keep"`).join(", ")} }.`
    );
  }

  // The drafts first: promote, remove (one planned for next week is kept), carry.
  const promoted: string[] = [];
  const removed: string[] = [];
  const keptDisliked: string[] = [];
  for (const r of drafts) {
    const a = answers[r.slug];
    if (a === "liked") {
      await promoteRecipe(r.slug, cs, caller);
      promoted.push(r.slug);
    } else if (a === "remove") {
      if (r.next) keptDisliked.push(r.slug);
      else {
        await removeDraft(r.slug, cs, caller);
        removed.push(r.slug);
      }
    } else if (a === "keep") carry.add(r.slug);
    else carry.delete(r.slug);
  }

  const report: SwitchReport = { started: [], stayed: [], carried: [], left: [], droppedDrafts: [], promoted, removed, keptDisliked };
  let writes = promoted.length + removed.length;
  for (const r of await listRecipes(cs)) {
    const nowThis = r.next === true || carry.has(r.slug);
    if (r.next && r.current) report.stayed.push(r.slug);
    else if (r.next) report.started.push(r.slug);
    else if (carry.has(r.slug)) report.carried.push(r.slug);
    else if (r.current) (r.draft ? report.droppedDrafts : report.left).push(r.slug);
    if (nowThis === !!r.current && !r.next && !r.made) continue;
    const { markdown } = await getRecipe(r.slug, cs);
    const { data, sections } = parseRecipe(markdown);
    if (nowThis) data.current = true;
    else delete data.current;
    delete data.next;
    delete data.made; // a new week: nothing is made yet
    cs.write(recipePath(r.slug), Buffer.from(serializeRecipe(data, sections)));
    writes++;
  }
  const thisWeek = [...report.started, ...report.stayed, ...report.carried];
  const subject = `Start next week (${thisWeek.length} recipe${thisWeek.length === 1 ? "" : "s"} this week)`;
  if (!writes) return { ...report, thisWeek, commit: null, subject: null };
  // the optional items' answers saved with the list were for the week that just moved up: next week's list asks afresh
  const list = loadShoppingList((await cs.read(SHOPPING_LIST_PATH))?.toString("utf8"));
  if (list?.optional) {
    const { optional: _answers, ...rest } = list;
    cs.write(SHOPPING_LIST_PATH, Buffer.from(`${JSON.stringify(rest, null, 2)}\n`));
  }
  const commit = batch ? null : await cs.commit(subject + via("Switched"), caller);
  return { ...report, thisWeek, commit, subject };
}

/**
 * Deletes a draft the family didn't like: recipes/<slug>.md and its photo, in one commit. Only drafts can be
 * removed (a safety net: regular recipes are the family's keepers and can't be deleted through the server).
 */
export async function removeDraft(slug: string, batch: ChangeSet | null | undefined, caller: Caller | null | undefined): Promise<RemoveDraftResult> {
  assertCanCommit(caller); // defence in depth: callers must say who they are, see lib/tools.ts
  const cs = batch || new ChangeSet();
  const { markdown } = await getRecipe(slug, cs);
  const { data } = parseRecipe(markdown);
  if (data.draft !== true) {
    throw new UserError(`"${slug}" is not a draft, so it can't be removed. Only drafts (recipes nobody has tried yet) can be removed through the server.`);
  }
  if (isNextWeek(data)) {
    // The family's rule: a disliked draft that's already planned for next week is kept, and the user is told.
    throw new UserError(
      `"${slug}" is planned for next week, so it isn't removed. Tell the user it's still on next week's plan; if they want it gone, take it out of next week first (set_week_recipes with week: "next", add: false), refresh the shopping list, then remove it.`
    );
  }

  cs.remove(recipePath(slug));
  const removedImages: string[] = [];
  for (const path of new Set([String(data.image || "").replace(/^\//, ""), imagePathFor(slug)])) {
    if (path && isAllowedPath(path) && path.startsWith("images/recipes/") && (await cs.read(path))) {
      cs.remove(path);
      removedImages.push(path);
    }
  }

  const subject = `Remove draft recipe: ${data.title}`;
  const commit = batch ? null : await cs.commit(subject + via("Removed"), caller);
  return { slug, title: data.title, removedImages, commit, subject };
}

export async function updateRecipe(input: UpdateRecipeInput, batch: ChangeSet | null | undefined, caller: Caller | null | undefined): Promise<UpdateRecipeResult> {
  assertCanCommit(caller); // defence in depth: callers must say who they are, see lib/tools.ts
  const cs = batch || new ChangeSet();
  const { slug } = input;
  const { markdown: before } = await getRecipe(slug, cs);
  validateCommon(input);

  const { data, sections } = parseRecipe(before);
  const changes: FileChange[] = [];
  const summary: string[] = [];

  if (input.title !== undefined) { data.title = tidyTitle(input.title); summary.push("title"); }
  if (input.course !== undefined) { data.course = input.course; summary.push("course"); }
  if (input.tags !== undefined) { data.tags = tidyTags(input.tags); summary.push("tags"); }
  if (input.total_mins !== undefined) { data.total_mins = input.total_mins; summary.push("time"); }
  if (input.serves !== undefined) { data.serves = input.serves; summary.push("serves"); }
  if (input.calories !== undefined) { data.calories = input.calories; summary.push("calories"); }
  if (input.scalable !== undefined) {
    if (input.scalable === false) data.scalable = false;
    else delete data.scalable; // scaling is the default, so drop the key
    summary.push("scalable");
  }

  const { catalogue, lines: catalogueLines } = await stageCatalogueChanges(input.catalogue, cs, { exceptSlug: slug });
  if (input.catalogue?.length) summary.push("catalogue");
  if (input.ingredients !== undefined) {
    data.ingredients = checkedIngredients(input.ingredients, catalogue);
    setSection(sections, "Ingredients", null); // a recipe from before structured ingredients
    summary.push("ingredients");
  }
  if (input.instructions !== undefined) {
    const existing = sections.find((s) => s.heading?.toLowerCase() === "instructions");
    const tail = existing ? trailingText(existing.content) : "";
    const content = renderInstructions(input.instructions) + (tail ? `\n\n${tail}` : "");
    setSection(sections, "Instructions", content);
    summary.push("instructions");
  }
  if (input.notes !== undefined) {
    setSection(sections, "Notes", input.notes?.trim() ? input.notes.trim() : null, { after: "Instructions" });
    summary.push("notes");
  }

  if (input.image !== undefined) {
    const ingredients = ingredientsOf(data);
    const imageBuffer = await resolveImageInput(input.image, slug, cs, { title: data.title, ingredients });
    const newPath = imagePathFor(slug);
    if (imageBuffer) changes.push({ path: newPath, content: imageBuffer });
    const oldPath = String(data.image || "").replace(/^\//, "");
    if (oldPath && oldPath !== newPath && oldPath.startsWith("images/recipes/")) changes.push({ path: oldPath, delete: true });
    data.image = `/${newPath}`;
    summary.push("image");
  }

  if (!summary.length) throw new UserError("Nothing to update: pass at least one field to change");

  const markdown = serializeRecipe(data, sections);
  if (markdown !== before) changes.unshift({ path: recipePath(slug), content: Buffer.from(markdown) });
  if (!changes.length && !catalogueLines.length) return { slug, markdown, commit: null, subject: null, warnings: ["No changes: the recipe already matches"] };

  for (const c of changes) ("delete" in c ? cs.remove(c.path) : cs.write(c.path, c.content));
  const subject = `Update recipe: ${data.title} (${summary.join(", ")})`;
  const commit = batch ? null : await cs.commit(subject + via("Updated"), caller);

  const storedSteps = () => (sections.find((s) => s.heading?.toLowerCase() === "instructions")?.content || "").split("\n").filter((l) => /^\s*\d+[.)]\s/.test(l));
  const warnings = input.instructions
    ? instructionWarnings(ingredientsOf(data), input.instructions)
    : input.ingredients !== undefined
      ? unusedIngredientWarnings(ingredientsOf(data), storedSteps()) // new ingredients the steps never use
      : [];
  return { slug, markdown, commit, subject, catalogueLines, warnings };
}

/**
 * Called by the phone upload page. Commits images/recipes/<slug>.jpg and, if
 * the recipe already exists with a different image path (e.g. an old .webp),
 * repoints its frontmatter and removes the old file in the same commit.
 */
export async function saveUploadedImage(slug: string, rawBuffer: Buffer, caller: Caller | null | undefined) {
  assertCanCommit(caller); // defence in depth: callers must say who they are, see lib/tools.ts
  assertSlug(slug);
  const { buffer } = await normalizeImage(rawBuffer);
  const newPath = imagePathFor(slug);
  const cs = new ChangeSet();
  cs.write(newPath, buffer);

  const existing = await cs.read(recipePath(slug));
  let title = slug;
  if (existing) {
    const { data, sections } = parseRecipe(existing.toString("utf8"));
    title = data.title;
    const oldPath = String(data.image || "").replace(/^\//, "");
    if (oldPath !== newPath) {
      data.image = `/${newPath}`;
      cs.write(recipePath(slug), Buffer.from(serializeRecipe(data, sections)));
      if (oldPath.startsWith("images/recipes/")) cs.remove(oldPath);
    }
  }
  // A photo for a recipe that doesn't exist yet isn't on any page, so don't spend a site deploy on it:
  // [skip ci] stops the Pages workflow, and the create_recipe commit that follows deploys it.
  const subject = existing ? `Update photo: ${title}` : `Add photo: ${title} [skip ci]`;
  return cs.commit(subject + via("Uploaded"), caller);
}
