// The two review cards the chat can show (drawn by the server from the book or the tray's list; answered by the server, no model call):
// - the week switch card: what moves up from next week, the regular recipes going back to the book, then one row per draft of this week
//   with Liked / Not for us / Not tried yet. Nothing is picked to start with, and "Start the week" stays off until every draft has an answer;
// - the optional items: one row per item only garnishes and extras need, every row ticked (kept) to start, one Done that sends every answer.
// Answers are kept on the message too, so a redraw of the panel keeps them, and for the tab (app.keepCardAnswers), so a page change keeps them.
// Once answered the card fades and its buttons stop (`old`).
import { useState } from "preact/hooks";
import type { ChatApp } from "../../lib/chat/app.ts";
import { optionalText, reviewComplete, reviewText, REVIEW_ANSWERS, REVIEW_LABELS, type OptionalCard, type Review, type ReviewAnswer } from "../../lib/chat/clean.ts";
import { send } from "../../lib/chat/turn.ts";
import { TickIcon } from "./icons.tsx";

const tf = (b: boolean): "true" | "false" => (b ? "true" : "false");
const names = (ts: string[]) => (ts.length > 4 ? `${ts.slice(0, 4).join(", ")} and ${ts.length - 4} more` : ts.join(", "));

export function ReviewView({ app, review, old }: { app: ChatApp; review: Review; old: boolean }) {
  const [answers, setAnswers] = useState<Record<string, string>>(() => {
    const a: Record<string, string> = {};
    review.drafts.forEach((d) => d.answer && (a[d.slug] = d.answer));
    return a;
  });
  const pick = (slug: string, a: ReviewAnswer) => {
    if (old) return;
    const next = { ...answers, [slug]: a };
    review.drafts.find((x) => x.slug === slug)!.answer = a; // kept on the message, so a redraw of the panel keeps the picks
    setAnswers(next);
    app.keepCardAnswers("review", next);
  };
  const answered = review.drafts.filter((d) => answers[d.slug]).length;
  const ready = reviewComplete(review, answers);
  const left = review.drafts.length - answered;
  return (
    <div class={`chat-review chat-switch${old ? " is-old" : ""}`} role="group" aria-label="Start next week">
      <div class="chat-switch-top">
        <p class="chat-switch-line">
          <span class="chat-switch-label is-next">Moving up to this week · {review.moving.length}</span>
          {review.moving.length > 0 && <span class="chat-review-sub">{names(review.moving)}</span>}
        </p>
        {review.leaving.length > 0 && (
          <p class="chat-switch-line">
            <span class="chat-switch-label">Back to the book · {review.leaving.length}</span>
            <span class="chat-review-sub">{names(review.leaving)}</span>
          </p>
        )}
        {review.drafts.length > 0 && <p class="chat-switch-label is-draft">How were this week's drafts?</p>}
      </div>
      {review.drafts.map((d) => {
        const sub = d.alsoNext ? "Also planned for next week" : d.meta;
        const head = (
          <>
            {d.image ? <img class="chat-review-img" src={d.image} alt="" loading="lazy" /> : <span class="chat-review-img" aria-hidden="true" />}
            <span class="chat-review-words">
              <span class="chat-review-title">{d.title}</span>
              {sub && <span class="chat-review-sub">{sub}</span>}
            </span>
          </>
        );
        return (
          <div key={d.slug} class={`chat-review-row chat-switch-row${answers[d.slug] ? "" : " is-open"}`}>
            {d.url ? <a class="chat-review-head" href={d.url}>{head}</a> : <div class="chat-review-head">{head}</div>}
            <div class="seg chat-switch-seg" role="group" aria-label={`How was ${d.title}?`}>
              {REVIEW_ANSWERS.map((a) => (
                <button key={a} type="button" aria-pressed={tf(answers[d.slug] === a)} disabled={old} onClick={() => pick(d.slug, a)}>
                  {REVIEW_LABELS[a]}
                </button>
              ))}
            </div>
          </div>
        );
      })}
      <div class="chat-review-foot">
        <p class="chat-review-hint" aria-live="polite">
          {ready ? "Next week becomes this week when you save the tray." : `Pick an answer for every draft: ${left} to go.`}
        </p>
        <button
          type="button"
          class="chat-chip is-done chat-review-done"
          disabled={old || !ready}
          onClick={() => {
            if (old || !reviewComplete(review, answers)) return;
            const all: Record<string, string> = {};
            review.drafts.forEach((d) => (all[d.slug] = answers[d.slug]));
            app.keepCardAnswers("review", null);
            send(app, reviewText(review, all), { action: "review_drafts", answers: all });
          }}
        >
          Start the week
        </button>
      </div>
    </div>
  );
}

/** A recipe's round photo on an optional row; a staged photo's link expires after a while, and an older card falls back to the plain square. */
function OptionalPhoto({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <span class="chat-optional-photo" />;
  return <img class="chat-optional-photo" src={src} alt="" loading="lazy" onError={() => setFailed(true)} />;
}

export function OptionalView({ app, card, old }: { app: ChatApp; card: OptionalCard; old: boolean }) {
  const [answers, setAnswers] = useState<Record<string, string>>(() => {
    const a: Record<string, string> = {};
    card.items.forEach((it) => it.answer === "drop" && (a[it.item] = "drop"));
    return a;
  });
  const toggle = (item: string) => {
    if (old) return;
    const next = { ...answers };
    if (next[item] === "drop") delete next[item];
    else next[item] = "drop";
    card.items.find((x) => x.item === item)!.answer = next[item] === "drop" ? "drop" : ""; // kept on the message, so a redraw keeps the ticks
    setAnswers(next);
    app.keepCardAnswers("optional", next);
  };
  return (
    <div class={`chat-review chat-optional${old ? " is-old" : ""}`} role="group" aria-label="Optional items">
      <div class="chat-optional-top">
        <span class="chat-review-title">Optional this week</span>
        <span class="chat-review-sub">Only garnishes and extras. Everything else is on the list.</span>
      </div>
      {card.items.map((it) => {
        const keep = answers[it.item] !== "drop";
        return (
          <div key={it.item} class={`chat-review-row chat-optional-row${keep ? "" : " is-off"}`}>
            <span class="chat-optional-photos" aria-hidden="true">
              {it.recipes.slice(0, 3).map((r, i) => <OptionalPhoto key={i} src={r.image} />)}
            </span>
            <span class="chat-review-words chat-optional-words">
              <span class="chat-review-title">{it.name}</span>
              <span class="chat-review-sub">{`${it.quantity ? `${it.quantity} · ` : ""}for ${it.recipes.map((r) => r.title).join(", ")}`}</span>
            </span>
            <button type="button" class="chat-optional-tick" aria-label={`Keep ${it.name}`} aria-pressed={tf(keep)} disabled={old} onClick={() => toggle(it.item)}>
              <span class="chat-optional-box" aria-hidden="true"><TickIcon /></span>
            </button>
          </div>
        );
      })}
      <div class="chat-review-foot">
        <p class="chat-review-hint">Ticked items stay on the list.</p>
        <button
          type="button"
          class="chat-chip is-done chat-review-done"
          disabled={old}
          onClick={() => {
            if (old) return;
            const all: Record<string, string> = {};
            card.items.forEach((it) => (all[it.item] = answers[it.item] === "drop" ? "drop" : "keep"));
            app.keepCardAnswers("optional", null);
            send(app, optionalText(card, all), { action: "review_optional", answers: all });
          }}
        >
          Done
        </button>
      </div>
    </div>
  );
}
