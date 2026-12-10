import matter from "gray-matter";
import { recipeFrontmatterSchema } from "../../shared/recipe.ts";
import type { RecipeData, RecipeSection, StoredIngredient } from "./types/recipe.ts";

// How a recipe file is written. The fields and their order are shared/recipe.ts's schema (the site's build validates with it); the prose
// rules of .claude/skills/add-recipe/SKILL.md are the one thing still kept in step by hand.

export function slugify(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const SMALL_WORDS = new Set(["a", "an", "and", "as", "at", "but", "by", "en", "for", "from", "in", "into", "of", "on", "or", "the", "to", "with"]);

/**
 * A title as the site shows it: an ALL-CAPS title (as screenshots often print them, "HONEY STICKY FIG TOASTS") becomes Title Case
 * ("Honey Sticky Fig Toasts"; small words lower case except first, last and after a colon; each part of "AIR-FRIED" capitalised).
 * Anything with a lower-case letter is left as written, so "50G Protein Toasties: The BCT" keeps its own capitals.
 */
export function tidyTitle(title: string): string {
  const t = title.trim().replace(/\s+/g, " ");
  if (!/\p{Lu}/u.test(t) || /\p{Ll}/u.test(t)) return t;
  const words = t.toLowerCase().split(" ");
  return words
    .map((word, i) => {
      const afterColon = i > 0 && /[:–—-]$/.test(words[i - 1]);
      const bare = word.replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, "");
      if (i > 0 && i < words.length - 1 && !afterColon && SMALL_WORDS.has(bare)) return word;
      return word.replace(/(^|[-/(\u201c"])(\p{L})/gu, (_m, before: string, letter: string) => before + letter.toUpperCase());
    })
    .join(" ");
}

// Plain YAML scalar when safe, otherwise a JSON (= YAML double-quoted) string.
function yamlScalar(value: unknown, { inFlow = false }: { inFlow?: boolean } = {}): string {
  const s = String(value);
  const unsafe =
    /^[\s\-?:,[\]{}#&*!|>'"%@`]|: | #|:$|\s$/.test(s) || (inFlow && /[,[\]{}]/.test(s)) || /^(true|false|null|yes|no|on|off|~|[-+]?[\d.][\d.eE+-]*)$/i.test(s);
  return unsafe || s === "" ? JSON.stringify(s) : s;
}

function yamlFlowList(items: unknown[]): string {
  return `[${items.map((i) => yamlFlowValue(i)).join(", ")}]`;
}

function yamlFlowValue(v: unknown): string {
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return yamlFlowList(v);
  return yamlScalar(v, { inFlow: true });
}

/** One flow mapping on one line: "{ amount: 200, unit: g, name: jasmine rice, item: jasmine-rice }". */
const yamlFlowMap = (obj: object): string => `{ ${Object.entries(obj).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}: ${yamlFlowValue(v)}`).join(", ")} }`;

// `ingredients` goes last: it is the long one (docs/structured-ingredients.md section 1).
const KEY_ORDER = Object.keys(recipeFrontmatterSchema.shape);

export function renderFrontmatter(data: Record<string, unknown>): string {
  const keys = [...KEY_ORDER.filter((k) => k in data && k !== "ingredients"), ...Object.keys(data).filter((k) => !KEY_ORDER.includes(k)), ...("ingredients" in data ? ["ingredients"] : [])];
  const lines: string[] = [];
  for (const key of keys) {
    const value = data[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      const list: unknown[] = value;
      if (key === "tags" && list.length === 0) continue; // omit the key entirely if no tags
      if (list.some((v) => v && typeof v === "object" && !Array.isArray(v))) {
        lines.push(`${key}:`, ...list.map((v) => `  - ${yamlFlowMap(v as object)}`));
      } else lines.push(`${key}: ${yamlFlowList(list)}`);
    } else if (typeof value === "number" || typeof value === "boolean") {
      lines.push(`${key}: ${value}`);
    } else {
      lines.push(`${key}: ${yamlScalar(value)}`);
    }
  }
  return `---\n${lines.join("\n")}\n---\n`;
}

/** A recipe's ingredients (frontmatter data), [] when it has none recorded. */
export const ingredientsOf = (data: { ingredients?: unknown } | null | undefined): StoredIngredient[] => (Array.isArray(data?.ingredients) ? (data.ingredients as StoredIngredient[]) : []);

const LIST_MARKER = /^\s*(?:\d+[.)]|[-*+])\s+/;

export function normalizeInstruction(step: string): string {
  return step.replace(LIST_MARKER, "").replace(/\s+/g, " ").trim();
}

/** Soft check: warn when an ingredient is mentioned in the method without being bolded. */
export function instructionWarnings(ingredients: { name: string }[], instructions: string[]): string[] {
  const warnings: string[] = [];
  const steps = instructions.map((s) => s.replace(/\*\*[^*]+\*\*/g, " "));
  const bolded = instructions.join(" ").match(/\*\*[^*]+\*\*/g) || [];
  if (instructions.length && !bolded.length) {
    warnings.push("No ingredient is bolded in the instructions. Bold every ingredient mention, e.g. 'stir in the **oats**'.");
    return warnings;
  }
  for (const ing of ingredients) {
    const name = ing.name.trim().toLowerCase();
    if (!name) continue;
    const re = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
    steps.forEach((s, idx) => {
      if (re.test(s)) warnings.push(`Step ${idx + 1} mentions "${ing.name}" without bolding it.`);
    });
  }
  return [...warnings, ...instructionQuantityWarnings(instructions), ...unusedIngredientWarnings(ingredients, instructions)];
}

// Words that say what kind or state an ingredient is in, not what it is: "fresh", "ground", "red". An ingredient counts as used when any of its
// other words (singular) appears in a step, bolded or not, so "**zest of oranges**" uses "oranges" and "heat the oil" uses "olive oil".
const DESCRIPTOR = new Set([
  "a", "an", "and", "of", "or", "the", "with", "for", "in", "to", "fresh", "freshly", "ground", "dried", "frozen", "tinned", "canned", "large", "small",
  "medium", "big", "baby", "red", "green", "white", "black", "yellow", "brown", "golden", "sweet", "light", "dark", "plain", "whole", "extra", "virgin",
  "fine", "finely", "coarse", "chopped", "sliced", "diced", "grated", "minced", "low", "fat", "free", "reduced", "organic", "ripe", "raw", "cooked",
  "unsalted", "salted", "smoked", "skinless", "boneless", "paste", "powder", "sauce", "juice", "zest", "leaf", "leaves", "hot", "cold", "cube",
  "tin", "can", "jar", "pack", "veg",
]);
const singularWord = (w: string): string => (w.length > 3 ? w.replace(/ies$/, "y").replace(/(ch|sh|ss|x|o)es$/, "$1").replace(/([^s])s$/, "$1") : w);
const wordsOf = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(singularWord);
/** One word of an ingredient found among a step's words: the same word, a compound ("sweetcorn" / "corn"), or the same stem in an inflected language ("цукру" / "цукор"). */
function wordUsed(w: string, used: Set<string>): boolean {
  if (used.has(w)) return true;
  for (const u of used) {
    if (u.length >= 4 && w.length >= 4 && (w.includes(u) || u.includes(w))) return true;
    if (/[^\x00-\x7f]/.test(w + u)) {
      let k = 0;
      while (k < w.length && w[k] === u[k]) k++;
      if (k >= Math.max(3, Math.min(w.length, u.length) - 2)) return true;
    }
  }
  return false;
}
/** Salt and pepper are often used as "season" without being named. */
const SEASONING = new Set(["salt", "pepper", "peppercorn", "seasoning"]);

/** The non-optional ingredients that no step uses: the method is likely cut off (a screenshot missing steps) or a step left out. */
export function unusedIngredients(ingredients: { name: string; optional?: boolean }[], instructions: string[]): string[] {
  if (!instructions.length) return [];
  const used = new Set(instructions.flatMap(wordsOf));
  const seasons = instructions.some((s) => /\bseason/i.test(s));
  return ingredients
    .filter((ing) => !ing.optional && ing.name?.trim())
    .filter((ing) => {
      const all = wordsOf(ing.name.replace(/\([^)]*\)/g, " ")); // "tahini (sesame paste)" is tahini
      const words = all.filter((w) => !DESCRIPTOR.has(w));
      const key = words.length ? words : all; // "red paste" alone still has to be found
      if (seasons && key.some((w) => SEASONING.has(w))) return false;
      return !key.some((w) => wordUsed(w, used));
    })
    .map((ing) => ing.name.trim());
}

/** Soft check: warn when listed ingredients never appear in the method, and say what to do about it. */
export function unusedIngredientWarnings(ingredients: { name: string; optional?: boolean }[], instructions: string[]): string[] {
  const unused = unusedIngredients(ingredients, instructions);
  if (!unused.length) return [];
  const list = unused.map((n) => `"${n}"`).join(", ");
  return [
    `INGREDIENTS_NOT_IN_STEPS: no step uses ${list}. The method is probably incomplete (a screenshot cut off before the last steps, or a step ` +
      `left out). Don't save it like this and don't guess silently: tell the user which ingredients the steps never use and ask whether they ` +
      `will send a clearer or fuller photo / the rest of the text, or want you to fill in the missing steps yourself (then say which steps you wrote).`,
  ];
}

// An amount with a unit (or a bare number) right before a bolded ingredient,
// e.g. "add 37.5 g **sugar**", "heat 1 tablespoon of **olive oil**", "3 ст. л. **цукру**".
const UNIT = "(?:g|kg|ml|l|tsp|tbsp|teaspoons?|tablespoons?|cups?|oz|lb|pinch(?:es)?|г|кг|мл|л|ст\\.\\s*л\\.|ч\\.\\s*л\\.)";
const QTY_BEFORE_INGREDIENT = new RegExp(
  `(\\d+(?:[.,]\\d+)?[¼½¾⅓⅔⅛]?|[¼½¾⅓⅔⅛])(?:\\s*[-–]\\s*\\d+(?:[.,]\\d+)?)?\\s*(?:${UNIT}(?![\\p{L}])\\s*(?:of\\s+)?)?(?:the\\s+)?\\*\\*`,
  "giu"
);

/** Soft check: warn when the method repeats an amount that belongs in the ingredient list. */
export function instructionQuantityWarnings(instructions: string[]): string[] {
  const warnings: string[] = [];
  instructions.forEach((s, idx) => {
    for (const m of s.matchAll(QTY_BEFORE_INGREDIENT)) {
      const amount = m[0].replace(/\s*(?:of\s+)?(?:the\s+)?\*\*$/i, "").trim();
      const name = s.slice(m.index! + m[0].length).match(/^[^*]+/)?.[0] || "ingredient";
      warnings.push(
        `Step ${idx + 1} repeats a quantity ("${amount} ${name}"). The servings selector only rescales the ingredient list, ` +
          `so refer to it instead: "the **${name}**", "half the **${name}**", "the remaining **${name}**".`
      );
    }
  });
  return warnings;
}

export function renderInstructions(steps: string[]): string {
  return steps.map((s, i) => `${i + 1}. ${normalizeInstruction(s)}`).join("\n");
}

/** Splits a recipe body into its "## " sections, keeping any preamble. */
export function parseSections(body: string): RecipeSection[] {
  const sections: { heading: string | null; content: string[] }[] = [];
  let current: { heading: string | null; content: string[] } = { heading: null, content: [] };
  for (const line of body.split("\n")) {
    const m = line.match(/^##\s+(.+?)\s*$/);
    if (m) {
      sections.push(current);
      current = { heading: m[1], content: [] };
    } else {
      current.content.push(line);
    }
  }
  sections.push(current);
  return sections
    .map((s) => ({ heading: s.heading, content: s.content.join("\n").trim() }))
    .filter((s) => s.heading !== null || s.content);
}

export function renderSections(sections: RecipeSection[]): string {
  return (
    sections
      .map((s) => (s.heading === null ? s.content : `## ${s.heading}\n\n${s.content}`.trimEnd()))
      .join("\n\n")
      .trim() + "\n"
  );
}

/** Free text after the numbered list in an Instructions section (e.g. a nutrition line). */
export function trailingText(instructionsContent: string): string {
  const lines = instructionsContent.split("\n");
  let lastListLine = -1;
  lines.forEach((l, i) => {
    if (/^\s*\d+[.)]\s+/.test(l) || (lastListLine === i - 1 && /^\s{2,}\S/.test(l))) lastListLine = i;
  });
  return lastListLine === -1 ? "" : lines.slice(lastListLine + 1).join("\n").trim();
}

export function parseRecipe(raw: string): { data: RecipeData; sections: RecipeSection[] } {
  // Passing options disables gray-matter's global cache, whose returned objects
  // would otherwise be shared (and mutated by us) across calls.
  const { data, content } = matter(raw, {});
  return { data: structuredClone(data) as RecipeData, sections: parseSections(content) };
}

export function serializeRecipe(data: Record<string, unknown>, sections: RecipeSection[]): string {
  return `${renderFrontmatter(data)}\n${renderSections(sections)}`;
}

/** Replace (or insert, or with content null remove) one "## heading" section. */
export function setSection(sections: RecipeSection[], heading: string, content: string | null, { after }: { after?: string } = {}): RecipeSection[] {
  const idx = sections.findIndex((s) => s.heading?.toLowerCase() === heading.toLowerCase());
  if (content === null) {
    if (idx !== -1) sections.splice(idx, 1);
    return sections;
  }
  if (idx !== -1) {
    sections[idx] = { heading: sections[idx].heading, content };
  } else {
    const afterIdx = after ? sections.findIndex((s) => s.heading?.toLowerCase() === after.toLowerCase()) : -1;
    sections.splice(afterIdx === -1 ? sections.length : afterIdx + 1, 0, { heading, content });
  }
  return sections;
}
