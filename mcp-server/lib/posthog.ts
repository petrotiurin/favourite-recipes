// PostHog MCP analytics: one server-side client for this package, created once at module scope. Without POSTHOG_PROJECT_TOKEN there is
// no client and analytics is simply off (a warning on stderr, never a throw: analytics must not stop the server from answering).
import { PostHog } from "@posthog/mcp";
import { background } from "./background.ts";

function createClient(): PostHog | null {
  const token = process.env.POSTHOG_PROJECT_TOKEN;
  if (!token) {
    console.warn("POSTHOG_PROJECT_TOKEN isn't set; MCP analytics is off");
    return null;
  }
  return new PostHog(token, {
    host: process.env.POSTHOG_HOST,
    enableExceptionAutocapture: true,
  });
}

export const posthog = createClient();

/** Sends the events queued so far. The function is serverless, so this runs at the end of every request, kept alive with waitUntil. Never throws. */
export function flushAnalytics() {
  if (posthog) background(posthog.flush());
}
