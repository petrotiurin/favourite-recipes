import { assertStocktakeConfigured } from "../lib/config.ts";
import { verifyEditor } from "../lib/auth.ts";
import { saveDatesByHand, saveUseByFromPage, UseByError } from "../lib/use-by.ts";
import { makeCaller } from "../lib/tools.ts";
import { errorMessage } from "../lib/errors.ts";
import { corsHeaders } from "../lib/cors.ts";

// The site (on GitHub Pages) posts here: items frozen, unfrozen or given a new use-by date (../docs/use-by.md), and, with `delivery: true`, the dates
// an editor typed in for a whole order (docs/guided-week.md). The editor
// is signed in with Supabase Auth on the page; only EDITORS may save. Saving commits use-by.json, so the site redeploys with the dates baked in.
// Each item carries `base`, the use-by its page was built with: an item the agent changed since is refused (409), so an old page can't
// overwrite a newer date.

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
    return reply({ error: "Send JSON: { items: [{ item, use_by?, frozen?, base }] }" }, 400);
  }
  try {
    const items = body && typeof body === "object" && "items" in body ? body.items : undefined;
    const byHand = !!body && typeof body === "object" && "delivery" in body && body.delivery === true;
    const { file, changed, commit } = await (byHand ? saveDatesByHand : saveUseByFromPage)(items, makeCaller({ role: "editor", email: editor.email, userId: editor.userId }));
    return reply({ ok: true, delivered: file.delivered, items: file.items, changed: changed.length, commit: commit?.url ?? null });
  } catch (err) {
    if (err instanceof UseByError) return reply({ error: err.message }, err.status);
    console.error(err);
    return reply({ error: "Saving failed. Try again in a minute." }, 500);
  }
}
