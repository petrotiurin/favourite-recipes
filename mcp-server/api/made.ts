import { assertStocktakeConfigured } from "../lib/config.ts";
import { corsHeaders } from "../lib/cors.ts";
import { verifyEditor } from "../lib/auth.ts";
import { MadeError, setMadeFromPage } from "../lib/recipes.ts";
import { makeCaller } from "../lib/tools.ts";
import { errorMessage } from "../lib/errors.ts";

// A recipe page of this week (on GitHub Pages) posts here: which of this week's recipes have been made ({ made: { slug: true | false } }). The editor is signed in
// with Supabase Auth on the page; only EDITORS may save. One commit of those recipes' files (`made: true`).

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
    return reply({ error: "Send JSON: { made: { slug: true | false } }" }, 400);
  }
  try {
    const made = body && typeof body === "object" && "made" in body ? body.made : undefined;
    const r = await setMadeFromPage(made, makeCaller({ role: "editor", email: editor.email, userId: editor.userId }));
    return reply({ ok: true, made: r.made, commit: r.commit?.url ?? null });
  } catch (err) {
    if (err instanceof MadeError) return reply({ error: err.message }, err.status);
    console.error(err);
    return reply({ error: "Saving failed. Try again in a minute." }, 500);
  }
}
