// PostHog AI Observability for the chat's model calls (manual capture: the app calls OpenRouter with fetch, so there is no SDK to wrap).
//
// Every model call in this package already goes through a Trace (lib/langfuse.ts startTrace): trace.generation() for a model call and
// trace.span() for a tool run. withPostHog() wraps that Trace so the same calls are also sent to PostHog, as
//   $ai_trace       one per turn (a /chat request, a photo lot, a recipe photo...), sent when the trace finishes
//   $ai_generation  one per model call (chat rounds, the suggest-replies nudge, the photo reader, the dish image)
//   $ai_span        one per tool run
// all sharing the turn's $ai_trace_id, with the conversation as $ai_session_id and the signed-in user as the person.
//
// Prompt and completion content is captured ($ai_input, $ai_output_choices). Photos (base64 data URIs) are replaced by "[image]" so an event
// stays small, and emails, tokens and keys are masked the same way as in the Langfuse traces. To stop sending content (privacy mode), drop
// $ai_input / $ai_output_choices below: https://posthog.com/docs/ai-observability/privacy-mode
//
// Nothing here throws into a model call, and nothing waits on PostHog: events are queued, and finish() hands the flush to waitUntil.
import { randomUUID } from "node:crypto";
import { flushAnalytics, posthog } from "./posthog.ts";
import type { GenerationEnd, GenerationStart, Observation, SpanEnd, SpanStart, Trace, TraceOptions } from "./types/chat.ts";

const PROVIDER = "openrouter"; // every model call here goes through OpenRouter, whatever model it routes to
const IMAGE_URI = /data:[\w/+.-]+;base64,[A-Za-z0-9+/=]+/g;

const seconds = (ms: number) => Math.round(ms) / 1000;

/** A copy of `value` that is safe to send: photos swapped for a marker, then masked. undefined when it can't be serialised. */
function redact(value: unknown, maskText: (text: string) => string): unknown {
  if (value === undefined) return undefined;
  try {
    if (typeof value === "string") return maskText(value.replace(IMAGE_URI, "[image]"));
    const json = JSON.stringify(value);
    return json === undefined ? undefined : JSON.parse(maskText(json.replace(IMAGE_URI, "[image]")));
  } catch {
    return undefined;
  }
}

/**
 * `inner` (the Langfuse trace, or its no-op) with PostHog capture added. Returns `inner` untouched when PostHog isn't configured.
 * traceId and enabled stay the inner trace's (they are Langfuse's ids, stored with the messages and used for scores).
 */
export function withPostHog(inner: Trace, opts: TraceOptions, maskText: (text: string) => string): Trace {
  const client = posthog;
  if (!client) return inner;
  const traceId = inner.traceId ?? randomUUID(); // Langfuse's id when there is one, so the two tools show the same trace id
  const sessionId = opts.sessionId || null; // the conversation; a one-off job (a recipe photo) is a single trace with no session
  // The person: a signed-in editor's Supabase user id. A visitor ("public:<hash>") or a background job has no account, so no person profile.
  const distinctId = opts.userId || `trace:${traceId}`;
  const personless = !opts.userId || opts.userId.startsWith("public:");
  const base = { $ai_trace_id: traceId, $ai_session_id: sessionId, $ai_provider: PROVIDER, ...(personless ? { $process_person_profile: false } : {}) };
  const startedAt = Date.now();
  let finished = false;

  const send = (event: string, properties: Record<string, unknown>) => {
    try {
      client.captureAi({ distinctId, event, properties: { ...base, ...properties } });
    } catch (err) {
      console.warn("PostHog AI capture failed:", err instanceof Error ? err.message : err);
    }
  };

  return {
    ...inner,
    generation(args: GenerationStart): Observation<GenerationEnd> {
      const obs = inner.generation(args);
      const started = Date.now();
      return {
        end(end: GenerationEnd = {}) {
          obs.end(end);
          try {
            const { output, usage, finishReason, error, completionStartTime, metadata } = end;
            const choices = output === undefined || output === null ? undefined : [typeof output === "string" ? { role: "assistant", content: output } : output];
            const cached = usage?.prompt_tokens_details?.cached_tokens;
            const reasoning = usage?.completion_tokens_details?.reasoning_tokens;
            send("$ai_generation", {
              $ai_span_id: randomUUID(),
              $ai_span_name: args.name,
              $ai_parent_id: traceId,
              $ai_model: args.model,
              $ai_input: redact(args.input, maskText),
              $ai_output_choices: redact(choices, maskText),
              $ai_input_tokens: usage?.prompt_tokens,
              $ai_output_tokens: usage?.completion_tokens,
              // OpenAI usage: prompt_tokens already counts the cached ones
              $ai_cache_read_input_tokens: cached || undefined,
              $ai_cache_reporting_exclusive: false,
              $ai_reasoning_tokens: reasoning || undefined,
              // OpenRouter reports what it really charged
              $ai_total_cost_usd: typeof usage?.cost === "number" ? usage.cost : undefined,
              $ai_cost_passthrough: typeof usage?.cost === "number" ? true : undefined,
              $ai_latency: seconds(Date.now() - started),
              $ai_stream: completionStartTime ? true : undefined,
              $ai_time_to_first_token: completionStartTime ? seconds(completionStartTime.getTime() - started) : undefined,
              $ai_temperature: args.modelParameters?.temperature,
              $ai_max_tokens: args.modelParameters?.max_tokens,
              $ai_stop_reason: typeof finishReason === "string" ? finishReason : undefined,
              $ai_is_error: error ? true : undefined,
              $ai_error: error || undefined,
              $ai_routed_provider: typeof metadata?.provider === "string" ? metadata.provider : undefined, // who OpenRouter sent the call to
              $ai_served_model: typeof metadata?.servedModel === "string" ? metadata.servedModel : undefined,
            });
          } catch (err) {
            console.warn("PostHog AI capture failed:", err instanceof Error ? err.message : err);
          }
        },
      };
    },
    span(args: SpanStart): Observation<SpanEnd> {
      const obs = inner.span(args);
      const started = Date.now();
      return {
        end(end: SpanEnd = {}) {
          obs.end(end);
          send("$ai_span", {
            $ai_span_id: randomUUID(),
            $ai_span_name: args.name,
            $ai_parent_id: traceId,
            $ai_input_state: redact(args.input, maskText),
            $ai_output_state: redact(end.output, maskText),
            $ai_latency: seconds(Date.now() - started),
            $ai_is_error: end.error || end.refused ? true : undefined,
            $ai_error: end.refused ? "refused" : end.error ? "tool error" : undefined,
          });
        },
      };
    },
    finish(output?: unknown, metadata?: Record<string, unknown>) {
      inner.finish(output, metadata);
      if (finished) return;
      finished = true;
      send("$ai_trace", {
        $ai_span_name: opts.name || "chat",
        $ai_input_state: redact(opts.input, maskText),
        $ai_output_state: redact(output, maskText),
        $ai_latency: seconds(Date.now() - startedAt),
      });
      flushAnalytics(); // serverless: sent in the background (waitUntil), never awaited by the model call or the response
    },
  };
}
