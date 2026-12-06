import { config } from "./config.ts";

// CORS for the site's own origin only, for the page-facing POST endpoints (/stocktake, /use-by).
// It lives in lib/ because api/*.ts files are compiled one by one on Vercel and only lib/**,
// workflows/** and ../shared/** ship as .ts (vercel.json includeFiles): an api file can't import another.

export function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  if (origin !== new URL(config.siteUrl).origin) return { Vary: "Origin" };
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}
