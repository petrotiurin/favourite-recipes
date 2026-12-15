// Starts sign-in on a page of a build that has the Supabase values (the layout writes `#auth-config`, JSON, only then, and this script only then).
// A module script in the head, not an island: it starts the store before any island wakes (the chat island and the shopping page's account
// button read the session as they do), and mounts the one sign-in sheet, and nothing else. It runs once per tab: pages swapped in by the
// ClientRouter keep the sheet's root (`#auth-sheet-root`, `transition:persist` in the layout) and the store.
import { h, render } from "preact";
import { SignInSheet } from "../islands/SignIn.tsx";
import { auth, userIdFromJwt, type Session } from "./auth.ts";

// PostHog (src/components/PostHog.astro) puts `posthog` on window; absent when the build has no PostHog values.
type PostHogLike = {
  identify: (id: string, props?: Record<string, unknown>) => void;
  reset: () => void;
  capture: (event: string, props?: Record<string, unknown>) => void;
  // Structured logs (posthog-js >= 1.368); only the lines written here are sent, nothing is taken from the console. Absent until the SDK has loaded.
  logger?: { info: (body: string, attributes?: Record<string, unknown>) => void; warn: (body: string, attributes?: Record<string, unknown>) => void };
};
const posthog = (): PostHogLike | undefined => (window as unknown as { posthog?: PostHogLike }).posthog;
// The id this tab last identified, so a refresh or another sign-in event for the same user doesn't repeat it, and reset only follows an identify.
let identifiedId = "";
/** Tie everything the user does from here on to their Supabase user id (never the email: that goes on the person as a property). */
function identify(session: Session | null): void {
  const id = session ? userIdFromJwt(session.access_token) : "";
  if (!session || !id || id === identifiedId) return;
  identifiedId = id;
  posthog()?.identify(id, session.email ? { email: session.email } : undefined);
}
function reset(): void {
  if (!identifiedId) return;
  identifiedId = "";
  posthog()?.reset();
}

const config = (() => {
  try {
    return JSON.parse(document.getElementById("auth-config")?.textContent || "null") as { supabaseUrl?: unknown; supabaseKey?: unknown } | null;
  } catch {
    return null;
  }
})();
if (config && typeof config.supabaseUrl === "string" && config.supabaseUrl && typeof config.supabaseKey === "string" && config.supabaseKey) {
  auth.init({ supabaseUrl: config.supabaseUrl, supabaseKey: config.supabaseKey });
  let root = document.getElementById("auth-sheet-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "auth-sheet-root";
    document.body.appendChild(root);
  }
  render(h(SignInSheet, { store: auth }), root);
  // Already signed in when the page loads (the session is kept in localStorage), signed in later, or signed out.
  identify(auth.getSession());
  auth.onChange((session, info) => {
    if (info.type === "sign-in") {
      identify(session);
      // Another tab's sign-in was already counted there.
      if (info.via !== "other-tab") {
        posthog()?.capture("user_signed_in", { via: info.via ?? "form" });
        posthog()?.logger?.info("user signed in", { via: info.via ?? "form" });
      }
    } else if (info.type === "sign-out") {
      // Captured before reset(), while the event still belongs to the user.
      if (info.reason === "user" && identifiedId) {
        posthog()?.capture("user_signed_out");
        posthog()?.logger?.info("user signed out", { reason: info.reason });
      } else if (info.reason === "expired") {
        posthog()?.logger?.warn("session expired", { reason: info.reason });
      }
      reset();
    }
  });
  // A swapped-in page brings its own <body>: an open sheet still stops it from scrolling.
  document.addEventListener("astro:after-swap", () => document.body.classList.toggle("sheet-open", !!auth.sheet.value));
}
