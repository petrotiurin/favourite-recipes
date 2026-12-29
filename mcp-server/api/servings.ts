import { assertStocktakeConfigured } from "../lib/config.ts";
import { corsHeaders } from "../lib/cors.ts";
import { verifyEditor } from "../lib/auth.ts";
import { setShoppingServings, ShoppingListError } from "../lib/shopping-list.ts";
import { makeCaller } from "../lib/tools.ts";
import { errorMessage } from "../lib/errors.ts";

// The Next week page (on GitHub Pages) posts here: how many people each planned recipe is cooked for ({ servings: { slug: n } }). The editor is
// signed in with Supabase Auth on the page; only EDITORS may save. One commit of shopping-list.json: the list and the kitchen check stay.

export function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

export async function POST(request: Request) {
  const headers = corsHeaders(request);
  const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { ...headers, "Cache-Control": "no-store" } });
  try {
    assertStocktakeConfigured();
  } catch (err) {
    return reply({ error: errorMessage(err) }, 503);
  }
  const editor = await verifyEditor(request);
  if (editor.error !== undefined) return reply({ error: editor.error }, editor.status);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return reply({ error: "Send JSON: { servings: { slug: n } }" }, 400);
  }
  try {
    const servings = body && typeof body === "object" && "servings" in body ? body.servings : undefined;
    if (!servings || typeof servings !== "object" || Array.isArray(servings)) return reply({ error: "Send JSON: { servings: { slug: n } }" }, 400);
    const caller = makeCaller({ role: "editor", email: editor.email, userId: editor.userId });
    // the values are checked there (whole numbers from 1, recipes on the list)
    const { list, commit } = await setShoppingServings(servings as Record<string, number>, undefined, caller, "Saved from the Next week page.");
    return reply({ ok: true, servings: list.servings, commit: commit?.url ?? null });
  } catch (err) {
    if (err instanceof ShoppingListError) return reply({ error: err.message }, 409);
    console.error(err);
    return reply({ error: "Saving failed. Try again in a minute." }, 500);
  }
}
