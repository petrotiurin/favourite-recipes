// The two review cards the chat can show (drawn by the server from the book or the tray's list; answered by the server, no model call):
// - the week switch card: what moves up from next week, the regular recipes going back to the book, then one row per draft of this week
//   with Liked / Not for us / Not tried yet. Nothing is picked to start with, and "Start the week" stays off until every draft has an answer;
// - the optional items: one row per item only garnishes and extras need, every row ticked (kept) to start, one Done that sends every answer.
// Each draft's photo enlarges (DraftViewer): the whole panel on a phone, a large window over the page from 720px, with the answers under it
// and the next or previous draft a swipe or an arrow away; an answer there moves on to the next draft without one.
// Answers are kept on the message too, so a redraw of the panel keeps them, and for the tab (app.keepCardAnswers), so a page change keeps them.
// Once answered the card fades and its buttons stop (`old`).
import { useEffect, useRef, useState } from "preact/hooks";
import type { ChatApp } from "../../lib/chat/app.ts";
import { optionalText, reviewComplete, reviewText, REVIEW_ANSWERS, REVIEW_LABELS, type OptionalCard, type Review, type ReviewAnswer } from "../../lib/chat/clean.ts";
import { send } from "../../lib/chat/turn.ts";
import { useChatLayer } from "../../lib/use-layer.ts";
import { CloseIcon, ExpandIcon, NextIcon, PrevIcon, TickIcon } from "./icons.tsx";

const tf = (b: boolean): "true" | "false" => (b ? "true" : "false");
const names = (ts: string[]) => (ts.length > 4 ? `${ts.slice(0, 4).join(", ")} and ${ts.length - 4} more` : ts.join(", "));

export function ReviewView({ app, review, old }: { app: ChatApp; review: Review; old: boolean }) {
  const [answers, setAnswers] = useState<Record<string, string>>(() => {
    const a: Record<string, string> = {};
    review.drafts.forEach((d) => d.answer && (a[d.slug] = d.answer));
    return a;
  });
  const [viewing, setViewing] = useState(-1);
  const card = useRef<HTMLDivElement>(null);
  const pick = (slug: string, a: ReviewAnswer): Record<string, string> => {
    if (old) return answers;
    const next = { ...answers, [slug]: a };
    review.drafts.find((x) => x.slug === slug)!.answer = a; // kept on the message, so a redraw of the panel keeps the picks
    setAnswers(next);
    app.keepCardAnswers("review", next);
    return next;
  };
  /** Back to the card, focus on the photo that was open (or on Start the week once every draft has an answer). */
  const closeViewer = (i: number, toDone = false) => {
    setViewing(-1);
    setTimeout(() => {
      const el = card.current?.querySelector<HTMLElement>(toDone ? ".chat-review-done" : `[data-draft="${i}"]`);
      el?.focus({ preventScroll: !toDone });
    });
  };
  /** An answer in the enlarged view moves on to the next draft without one, or back to the card when there's none. */
  const pickAndMove = (i: number, a: ReviewAnswer) => {
    const next = pick(review.drafts[i].slug, a);
    const n = review.drafts.length;
    for (let k = 1; k < n; k++) {
      const j = (i + k) % n;
      if (!next[review.drafts[j].slug]) return setViewing(j);
    }
    closeViewer(i, true);
  };
  const answered = review.drafts.filter((d) => answers[d.slug]).length;
  const ready = reviewComplete(review, answers);
  const left = review.drafts.length - answered;
  return (
    <div ref={card} class={`chat-review chat-switch${old ? " is-old" : ""}`} role="group" aria-label="Start next week">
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
        {review.drafts.length > 0 && !old && <p class="chat-switch-tip">Tap a photo to see it bigger.</p>}
      </div>
      {review.drafts.map((d, i) => {
        const sub = d.alsoNext ? "Also planned for next week" : d.meta;
        const words = (
          <>
            <span class="chat-review-title">{d.title}</span>
            {sub && <span class="chat-review-sub">{sub}</span>}
          </>
        );
        return (
          <div key={d.slug} class={`chat-review-row chat-switch-row${answers[d.slug] ? "" : " is-open"}`}>
            <div class="chat-review-head">
              <button type="button" class="chat-switch-photo" data-draft={i} aria-label={`See ${d.title} bigger`} disabled={old} onClick={() => setViewing(i)}>
                {d.image ? <img class="chat-review-img" src={d.image} alt="" loading="lazy" /> : <span class="chat-review-img" aria-hidden="true" />}
                <span class="chat-switch-zoom" aria-hidden="true"><ExpandIcon /></span>
              </button>
              {d.url ? <a class="chat-review-words" href={d.url}>{words}</a> : <span class="chat-review-words">{words}</span>}
            </div>
            <Answers title={d.title} answer={answers[d.slug]} old={old} onPick={(a) => pick(d.slug, a)} />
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
      {!old && viewing >= 0 && viewing < review.drafts.length && (
        <DraftViewer
          review={review}
          i={viewing}
          answers={answers}
          old={old}
          onStep={(j) => setViewing(j)}
          onPick={(a) => pickAndMove(viewing, a)}
          onClose={() => closeViewer(viewing)}
        />
      )}
    </div>
  );
}

/** The three answers for one draft, none picked to start with. */
function Answers({ title, answer, old, onPick, big }: { title: string; answer?: string; old: boolean; onPick: (a: ReviewAnswer) => void; big?: boolean }) {
  return (
    <div class={`seg chat-switch-seg${big ? " is-big" : ""}`} role="group" aria-label={`How was ${title}?`}>
      {REVIEW_ANSWERS.map((a) => (
        <button key={a} type="button" aria-pressed={tf(answer === a)} disabled={old} onClick={() => onPick(a)}>
          {REVIEW_LABELS[a]}
        </button>
      ))}
    </div>
  );
}

/** A draft's photo enlarged, its name and the three answers under it; a swipe, an arrow (or the arrow keys) for the next or previous draft. */
function DraftViewer(props: {
  review: Review;
  i: number;
  answers: Record<string, string>;
  old: boolean;
  onStep: (i: number) => void;
  onPick: (a: ReviewAnswer) => void;
  onClose: () => void;
}) {
  const { review, i, answers, old, onStep, onPick, onClose } = props;
  const d = review.drafts[i];
  const n = review.drafts.length;
  const box = useRef<HTMLDivElement>(null);
  useChatLayer(true, onClose, () => box.current);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => box.current?.querySelector<HTMLElement>(".chat-dview-close")?.focus({ preventScroll: true }), []);
  const step = (delta: number) => {
    const j = i + delta;
    if (j >= 0 && j < n) onStep(j);
  };
  const sub = d.alsoNext ? `${d.meta ? `${d.meta} · ` : ""}Also planned for next week` : d.meta;
  return (
    <>
      <div class="chat-dview-backdrop" aria-hidden="true" onClick={onClose} />
      <div
        ref={box}
        class="chat-dview"
        role="dialog"
        aria-modal="true"
        aria-label={d.title}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation(); // back to the card, not the whole chat closed
            onClose();
          } else if (e.key === "ArrowRight") step(1);
          else if (e.key === "ArrowLeft") step(-1);
        }}
      >
        <div class="chat-dview-top">
          <p class="chat-dview-count">{`Draft ${i + 1} of ${n}`}</p>
          <button type="button" class="icon-button chat-dview-close" aria-label="Back to the card" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        <div
          class="chat-dview-stage"
          onPointerDown={(e) => (swipe.current = { x: e.clientX, y: e.clientY })}
          onPointerUp={(e) => {
            const s = swipe.current;
            swipe.current = null;
            if (!s) return;
            const dx = e.clientX - s.x;
            if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(e.clientY - s.y)) step(dx < 0 ? 1 : -1);
          }}
          onPointerCancel={() => (swipe.current = null)}
        >
          {d.image ? <img class="chat-dview-img" src={d.image} alt={d.title} decoding="async" draggable={false} /> : <span class="chat-dview-img" aria-hidden="true" />}
          <button type="button" class="chat-dview-nav is-prev" aria-label="Previous draft" disabled={i <= 0} onClick={() => step(-1)}>
            <PrevIcon />
          </button>
          <button type="button" class="chat-dview-nav is-next" aria-label="Next draft" disabled={i >= n - 1} onClick={() => step(1)}>
            <NextIcon />
          </button>
        </div>
        <div class="chat-dview-foot">
          <p class="chat-dview-title">{d.title}</p>
          {sub && <p class="chat-dview-sub">{sub}</p>}
          <Answers title={d.title} answer={answers[d.slug]} old={old} onPick={onPick} big />
          {n > 1 && <p class="chat-dview-hint">Swipe for the next draft.</p>}
        </div>
      </div>
    </>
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
