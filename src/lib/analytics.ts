// PostHog analytics and session replay, on builds with POSTHOG_KEY (src/lib/env.ts). The Layout writes the public config into `#posthog-config`
// and imports this module, which Astro bundles: it runs once per tab, and the ClientRouter's page swaps are history changes, which
// `capture_pageview: "history_change"` records as page views. Replays mask every input and the visitor's own chat messages.
import posthog from "posthog-js";

const el = document.getElementById("posthog-config");
const config = el ? (JSON.parse(el.textContent || "null") as { key: string; host: string } | null) : null;

if (config) {
  posthog.init(config.key, {
    api_host: config.host,
    defaults: "2026-08-30",
    capture_pageview: "history_change",
    person_profiles: "identified_only",
    session_recording: { maskAllInputs: true, maskTextSelector: ".chat-msg.is-user" },
  });
}
