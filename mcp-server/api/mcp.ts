import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { assertConfigured } from "../lib/config.ts";
import { isAuthorized } from "../lib/auth.ts";
import { buildServer } from "../lib/server.ts";
import { errorMessage } from "../lib/errors.ts";
import { flushAnalytics } from "../lib/posthog.ts";

// Stateless Streamable HTTP: a fresh server + transport per request, which is
// what serverless functions want (no session affinity, no Redis).
async function handle(request: Request) {
  try {
    assertConfigured();
  } catch (err) {
    return Response.json({ error: errorMessage(err) }, { status: 500 });
  }
  if (!isAuthorized(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host");
  const origin = host ? `https://${host}` : new URL(request.url).origin;
  const server = buildServer({ origin });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    flushAnalytics(); // serverless: send the queued PostHog events before the function is frozen
  }
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
