import { config } from "./config.ts";
import { startTrace } from "./langfuse.ts";
import { errorMessage } from "./errors.ts";
import { asRecord } from "./narrow.ts";
import type { DishPromptInput, ReaderUsage } from "./types/photos.ts";
import type { DishSubject } from "./types/recipe.ts";
import type { TraceLink } from "./types/chat.ts";
import type { CatalogueEntry } from "../../shared/catalogue.ts";

const GENERATION_TIMEOUT_MS = 120_000; // Muse usually answers in 10-20s; leave room for slow runs
const ICON_TIMEOUT_MS = 45_000; // Flare answers in about 10s, and a commit waits for it
const MAX_PROMPT_INGREDIENTS = 20;
const MAX_TRACED_IMAGE = 4 * 1024 * 1024; // a larger photo is described in the trace, not uploaded to it

/** The photo as a data URI for the trace (the Langfuse SDK uploads it as media, so it shows in the trace), or a line saying what it was. */
function tracedImage(bytes: Buffer): string {
  const type = bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg" : bytes.subarray(0, 4).toString("latin1") === "\x89PNG" ? "image/png" : bytes.subarray(8, 12).toString("latin1") === "WEBP" ? "image/webp" : null;
  return type && bytes.length <= MAX_TRACED_IMAGE ? `data:${type};base64,${bytes.toString("base64")}` : `[image, ${bytes.length} bytes]`;
}

/** Builds the image prompt from the recipe itself, in one fixed style so every generated photo on the site looks alike. */
export function dishPrompt({ title, ingredients = [], description }: DishPromptInput) {
  const names = [...new Set(ingredients.map((i) => i.name.trim()).filter(Boolean))].slice(0, MAX_PROMPT_INGREDIENTS);
  return [
    `A realistic, appetising food photograph of "${title}", a home-cooked dish, finished and ready to eat.`,
    description?.trim() ? `How it looks (follow this; where it differs from the style below, it wins): ${description.trim()}` : "",
    names.length ? `It is made with: ${names.join(", ")}. Only show ingredients from this list.` : "",
    "Style: natural daylight, shot from a 45-degree angle, plated on a simple plate or bowl on a plain wooden or stone table, " +
      "shallow depth of field, landscape 4:3 framing with the whole dish in the centre of the frame.",
    "No text, labels, watermarks, hands or people.",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Generates a dish photo with OpenRouter and returns the raw image bytes (normalise them before saving). `link`: the trace of the chat turn
 * (or the editor) that asked for it, so the photo's trace sits in the same Langfuse session, under the same user.
 */
export async function generateDishImage(recipe: DishSubject, { link, source }: { link?: TraceLink; source?: string } = {}) {
  if (!config.openrouterKey) throw new Error("image generation isn't set up on the server (OPENROUTER_API_KEY is missing)");
  const prompt = dishPrompt(recipe);
  // Its own small trace (Langfuse, design 8.1): the photo is made in the background, after the turn that asked for it has finished.
  const trace = startTrace({
    name: "generate-recipe-photo",
    model: config.imageModel,
    sessionId: link?.sessionId,
    userId: link?.userId,
    tags: ["image", ...(source ? [source] : [])],
    input: recipe.title,
    metadata: { ingredients: recipe.ingredients?.length || 0, ...(link?.traceId ? { requestedBy: link.traceId } : {}) },
  });
  const gen = trace.generation({ name: "generate-image", model: config.imageModel, input: prompt });
  try {
    const { bytes, usage, servedModel, provider } = await requestImage({ model: config.imageModel, prompt });
    gen.end({ output: tracedImage(bytes), usage, servedModel, metadata: { provider, bytes: bytes.length } });
    trace.finish(`photo generated (${bytes.length} bytes)`);
    return bytes;
  } catch (err) {
    gen.end({ error: errorMessage(err) });
    trace.finish(`failed: ${errorMessage(err)}`.slice(0, 200));
    throw err;
  }
}

/** The icon prompt: one fixed style for every ingredient, the one the first set was made with, so a new icon matches it. */
export function iconPrompt({ name, section }: Pick<CatalogueEntry, "name" | "section">) {
  return (
    `Realistic studio product photograph of ${name}, a cooking ingredient${section ? ` (${section})` : ""}, shown the way it is easiest to recognise: ` +
    "fresh food as it is bought, powders and grains heaped in a small plain bowl, sauces and liquids in a plain unlabelled bottle or jar. " +
    "One single subject, centred, filling about 85% of a square frame, seen from slightly above, soft even daylight, natural true-to-life colour, " +
    "crisp edges, recognisable at very small size. No text, no lettering, no brand, no labels, no props, no hands. " +
    "Isolated cut-out on a fully transparent background, no shadow."
  );
}

/** Generates an ingredient's icon (lib/ingredient-icons.ts) and returns the raw image bytes. */
export async function generateIngredientIcon(entry: Pick<CatalogueEntry, "name" | "section">): Promise<Buffer> {
  if (!config.openrouterKey) throw new Error("image generation isn't set up on the server (OPENROUTER_API_KEY is missing)");
  const prompt = iconPrompt(entry);
  const trace = startTrace({ name: "generate-ingredient-icon", model: config.iconModel, tags: ["image"], input: entry.name });
  const gen = trace.generation({ name: "generate-image", model: config.iconModel, input: prompt });
  try {
    const { bytes, usage, servedModel, provider } = await requestImage(
      { model: config.iconModel, prompt, background: "transparent", quality: "low", size: "1024x1024", output_format: "png" },
      ICON_TIMEOUT_MS
    );
    gen.end({ output: tracedImage(bytes), usage, servedModel, metadata: { provider, bytes: bytes.length } });
    trace.finish(`icon generated (${bytes.length} bytes)`);
    return bytes;
  } catch (err) {
    gen.end({ error: errorMessage(err) });
    trace.finish(`failed: ${errorMessage(err)}`.slice(0, 200));
    throw err;
  }
}

interface ImageRequest {
  model: string;
  prompt: string;
  background?: "transparent";
  quality?: "low";
  size?: string;
  output_format?: "png";
}

interface GeneratedImage {
  bytes: Buffer;
  usage: ReaderUsage | undefined;
  servedModel?: string;
  provider?: string;
}

async function requestImage(request: ImageRequest, timeoutMs = GENERATION_TIMEOUT_MS): Promise<GeneratedImage> {
  let res;
  try {
    res = await fetch("https://openrouter.ai/api/v1/images", {
      method: "POST",
      headers: { Authorization: `Bearer ${config.openrouterKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(asRecord(err)?.name === "TimeoutError" ? `${request.model} took longer than ${timeoutMs / 1000}s` : errorMessage(err));
  }
  const body = asRecord(await res.json().catch((): unknown => null));
  const message = asRecord(body?.error)?.message;
  if (!res.ok) throw new Error(`OpenRouter returned HTTP ${res.status}${message ? `: ${message}` : ""}`);
  const data = body?.data;
  const image = asRecord(Array.isArray(data) ? data[0] : undefined);
  const usage = asRecord(body?.usage);
  const about = { usage, servedModel: typeof body?.model === "string" ? body.model : undefined, provider: typeof body?.provider === "string" ? body.provider : undefined };
  if (typeof image?.b64_json === "string" && image.b64_json) return { bytes: Buffer.from(image.b64_json, "base64"), ...about };
  if (typeof image?.url === "string" && image.url) {
    const download = await fetch(image.url, { signal: AbortSignal.timeout(30_000) });
    if (!download.ok) throw new Error(`downloading the generated image failed: HTTP ${download.status}`);
    return { bytes: Buffer.from(await download.arrayBuffer()), ...about };
  }
  throw new Error("OpenRouter returned no image");
}
