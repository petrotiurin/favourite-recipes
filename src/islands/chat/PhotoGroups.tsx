// The photo groups card (docs/parallel-photo-reading.md 2.8) and its enlarged view. The card: the pairs the grouping model wasn't sure about, one
// at a time, with both photos side by side and what the reader saw; then every recipe the photos made (title, photos outlined in its hue), a live preview
// of the answers; then one Done with fixed words and a quiet "Fix a grouping". A tap on any photo enlarges it (the group viewer): flick through
// the card's photos, and a quiet "Wrong recipe?" opens the "Belongs to" sheet. Once answered the card fades and stops (`old`).
import type { ChatApp } from "../../lib/chat/app.ts";
import type { PhotoGroups } from "../../lib/chat/clean.ts";
import {
  allAnswered, changedIds, clearPair, closeGroupViewer, doneText, hasMoves, hueOf, movePhoto, openGroupViewer, pendingCount, photoSrc, preview, sendAnswers,
  setPair, showPicker, stepGroupViewer, titleOf, titleOfPhoto, undoMoves, type GroupViewer,
} from "../../lib/chat/photo-groups.ts";
import { cardPhotos, pairKey, type PhotoQuestion } from "../../../shared/photo-groups.ts";
import { CloseIcon, ExpandIcon, NextIcon, PrevIcon } from "./icons.tsx";

const tf = (b: boolean): "true" | "false" => (b ? "true" : "false");

/** A recipe in the "Belongs to" sheet: a small thumbnail of one of its photos, outlined in its hue (design.md: the hue is only ever an outline). */
function GroupThumb({ app, id, n }: { app: ChatApp; id: number; n: number }) {
  const src = photoSrc(app.chat.messages, n);
  return src ? (
    <img class={`chat-group-thumb group-hue-${hueOf(id)}`} src={src} alt="" aria-hidden="true" decoding="async" />
  ) : (
    <span class={`chat-group-thumb group-hue-${hueOf(id)}`} aria-hidden="true" />
  );
}

/** One of the card's photos: a button that enlarges it, with its number and (when it's in a recipe) an outline in the recipe's hue. */
function Shot({ app, card, n, idOf, cls = "", zoom }: { app: ChatApp; card: PhotoGroups; n: number; idOf: Map<number, number>; cls?: string; zoom?: boolean }) {
  const src = photoSrc(app.chat.messages, n);
  const id = idOf.get(n);
  return (
    <button
      type="button"
      class={`chat-gshot${id === undefined ? "" : ` group-hue-${hueOf(id)} is-grouped`}${cls ? ` ${cls}` : ""}`}
      data-photo={n}
      aria-label={`Enlarge photo ${n}${id === undefined ? "" : `, ${titleOfPhoto(card, n)}`}`}
      onClick={() => openGroupViewer(app, card, n, app.fixingGroups === card || !!card.fix)}
    >
      {src ? <img class="chat-gshot-img" src={src} alt="" loading="lazy" decoding="async" /> : <span class="chat-gshot-img" />}
      {zoom && <span class="chat-gshot-zoom" aria-hidden="true"><ExpandIcon /></span>}
      <span class="chat-photo-num" aria-hidden="true">
        {String(n)}
      </span>
    </button>
  );
}

function QuestionBlock({ app, card, q, idOf, old }: { app: ChatApp; card: PhotoGroups; q: PhotoQuestion; idOf: Map<number, number>; old: boolean }) {
  const answer = card.answers.pairs[pairKey(q.a, q.b)];
  const titleFor = (n: number) => card.groups.find((g) => g.photos.indexOf(n) !== -1)?.title || "";
  return (
    <div class="chat-pair" role="group" aria-label={`Photos ${q.a} and ${q.b}`}>
      <div class="chat-pair-shots">
        {[q.a, q.b].map((n) => (
          <figure key={n} class="chat-pair-fig">
            <Shot app={app} card={card} n={n} idOf={idOf} cls="is-large" zoom />
            <figcaption class="chat-pair-cap">
              <strong>{`Photo ${n}`}</strong>
              {` · ${titleFor(n)}`}
            </figcaption>
          </figure>
        ))}
      </div>
      {q.why && <p class="chat-pair-why">{q.why}</p>}
      <div class="chat-pair-answers">
        <button type="button" class="chat-chip is-solid" aria-pressed={tf(answer === "same")} disabled={old} onClick={() => !old && setPair(app, card, q.a, q.b, "same")}>
          Same recipe
        </button>
        <button type="button" class="chat-chip is-solid" aria-pressed={tf(answer === "two")} disabled={old} onClick={() => !old && setPair(app, card, q.a, q.b, "two")}>
          Two recipes
        </button>
      </div>
    </div>
  );
}

export function PhotoGroupsView({ app, card, old }: { app: ChatApp; card: PhotoGroups; old: boolean }) {
  const { groups, skipped } = preview(card);
  const idOf = new Map<number, number>();
  groups.forEach((g) => g.photos.forEach((n) => idOf.set(n, g.id)));
  const changed = changedIds(card);
  const answered = card.questions.filter((q) => !!card.answers.pairs[pairKey(q.a, q.b)]).length;
  // the first unanswered question is open; answered ones fold to a line with Change
  const open = card.questions.find((q) => !card.answers.pairs[pairKey(q.a, q.b)]);
  const count = pendingCount(card);
  const ready = allAnswered(card);
  const somethingToSay = card.questions.length > 0 || hasMoves(card);
  const label = !somethingToSay ? "Looks right" : count ? `Done · read ${count} photo${count === 1 ? "" : "s"} again` : "Done";
  const editing = app.fixingGroups === card || !!card.fix; // the correction view (fix_photo_groups) is always in fixing mode
  return (
    <div class={`chat-groups${old ? " is-old" : ""}${editing ? " is-fixing" : ""}`} role="group" aria-label="Which photos go together">
      {card.questions.length > 0 && (
        <div class="chat-groups-sec">
          <div class="chat-groups-head">
            <span class="chat-groups-title">{ready ? "Thanks, that's all of them" : "Are these one recipe?"}</span>
            <span class="chat-groups-count">{`${answered} of ${card.questions.length} answered`}</span>
          </div>
          {card.questions.map((q) => {
            const a = card.answers.pairs[pairKey(q.a, q.b)];
            if (q === open) return <QuestionBlock key={pairKey(q.a, q.b)} app={app} card={card} q={q} idOf={idOf} old={old} />;
            if (!a) return null; // waits its turn
            return (
              <div key={pairKey(q.a, q.b)} class="chat-pair-done">
                <span class="chat-pair-done-text">
                  {`Photos ${q.a} and ${q.b}: `}
                  <strong>{a === "same" ? "same recipe" : "two recipes"}</strong>
                </span>
                <button type="button" class="text-button" disabled={old} onClick={() => !old && clearPair(app, card, q.a, q.b)}>
                  Change
                </button>
              </div>
            );
          })}
        </div>
      )}
      <div class="chat-groups-sec">
        <span class="chat-groups-title">{card.fix ? "Which photos go together" : `${groups.length} recipe${groups.length === 1 ? "" : "s"} from your photos`}</span>
        <ul class="chat-groups-list">
          {groups.map((g) => {
            const toCheck = card.questions.some((q) => !card.answers.pairs[pairKey(q.a, q.b)] && (g.photos.indexOf(q.a) !== -1 || g.photos.indexOf(q.b) !== -1));
            const staged = g.id < card.groups.length && card.groups[g.id].staged && !changed.has(g.id);
            return (
              <li key={g.id} class={`chat-group group-hue-${hueOf(g.id)}`}>
                <div class="chat-group-body">
                  <span class="chat-group-name">
                    {titleOf(card, g)}
                    {changed.has(g.id) ? <span class="chat-group-tag is-changed">changed</span> : toCheck ? <span class="chat-group-tag">to check</span> : staged ? <span class="chat-group-tag">in the plan</span> : null}
                  </span>
                  <div class="chat-group-shots">
                    {g.photos.map((n) => <Shot key={n} app={app} card={card} n={n} idOf={idOf} />)}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
        {skipped.length > 0 && <p class="chat-groups-note">{`Left out: photo ${skipped.join(", ")}`}</p>}
        {editing && !old && <p class="chat-groups-note">Tap the photo that's in the wrong recipe.</p>}
      </div>
      <div class="chat-groups-sec chat-groups-foot">
        {somethingToSay && (ready || hasMoves(card)) && <p class="chat-groups-will">{doneText(card)}</p>}
        <button type="button" class="chat-chip is-done chat-groups-done" disabled={old || !ready} onClick={() => !old && sendAnswers(app, card)}>
          {label}
        </button>
        <div class="chat-groups-quiet">
          {!card.fix && (
            <button
              type="button"
              class="text-button is-quiet"
              disabled={old}
              onClick={() => {
                if (old) return;
                app.fixingGroups = editing ? null : card;
                app.redraw();
              }}
            >
              {editing ? "Stop fixing" : "Fix a grouping"}
            </button>
          )}
          {hasMoves(card) && (
            <button type="button" class="text-button is-quiet" disabled={old} onClick={() => !old && undoMoves(app, card)}>
              Undo moves
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** "Belongs to": the recipes on the card (with the photos each holds), a recipe of its own, or left out. */
function BelongsSheet({ app, v }: { app: ChatApp; v: GroupViewer }) {
  const { card, n } = v;
  const { groups } = preview(card);
  const here = groups.find((g) => g.photos.indexOf(n) !== -1);
  const others = (photos: number[]) => photos.filter((x) => x !== n);
  return (
    <div class="chat-belongs" role="radiogroup" aria-label={`Photo ${n} belongs to`}>
      <h3 class="chat-belongs-title">{`Photo ${n} belongs to`}</h3>
      {groups.map((g) => {
        const rest = others(g.photos);
        if (g !== here && !rest.length) return null;
        const sub = g === here ? (rest.length ? `Now, with photo ${rest.join(", ")}` : "Now, on its own") : `With photo ${rest.join(", ")}`;
        const staged = g !== here && g.id < card.groups.length && card.groups[g.id].staged;
        return (
          <button key={g.id} type="button" role="radio" class="chat-belongs-opt" aria-checked={tf(g === here)} onClick={() => movePhoto(app, card, n, rest[0] ?? n)}>
            <GroupThumb app={app} id={g.id} n={rest[0] ?? n} />
            <span class="chat-belongs-words">
              <strong>{titleOf(card, g)}</strong>
              <small>{staged ? `${sub}. Already in the plan: it will be updated.` : sub}</small>
            </span>
          </button>
        );
      })}
      <p class="chat-belongs-sep">Or</p>
      {here && here.photos.length > 1 && (
        <button type="button" role="radio" class="chat-belongs-opt" aria-checked="false" onClick={() => movePhoto(app, card, n, "new")}>
          <span class="chat-belongs-mark" aria-hidden="true">+</span>
          <span class="chat-belongs-words">
            <strong>A recipe of its own</strong>
            <small>Read again on its own</small>
          </span>
        </button>
      )}
      <button type="button" role="radio" class="chat-belongs-opt" aria-checked={tf(!here)} onClick={() => movePhoto(app, card, n, "skip")}>
        <span class="chat-belongs-mark" aria-hidden="true">×</span>
        <span class="chat-belongs-words">
          <strong>Not a recipe</strong>
          <small>Leave this photo out</small>
        </span>
      </button>
      <button type="button" class="text-button" onClick={() => showPicker(app, false)}>
        Cancel
      </button>
    </div>
  );
}

/** One of the card's photos, enlarged over the panel: its recipe, flick through the card's photos, and the quiet move. */
export function GroupViewerView({ app, v }: { app: ChatApp; v: GroupViewer }) {
  const { card, n } = v;
  const all = cardPhotos(card);
  const { groups } = preview(card);
  const g = groups.find((x) => x.photos.indexOf(n) !== -1);
  const idOf = new Map<number, number>();
  groups.forEach((x) => x.photos.forEach((m) => idOf.set(m, x.id)));
  const src = photoSrc(app.chat.messages, n);
  const i = all.indexOf(n);
  return (
    <div
      class="chat-gview"
      role="dialog"
      aria-label={`Photo ${n}`}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") stepGroupViewer(app, 1);
        else if (e.key === "ArrowLeft") stepGroupViewer(app, -1);
      }}
    >
      <div class="chat-gview-top">
        <p class="chat-gview-cap">
          <span class="chat-gview-title">{`Photo ${n} · ${g ? titleOf(card, g) : "left out"}`}</span>
        </p>
        <button type="button" class="chat-gview-close" aria-label="Back to the chat" onClick={() => closeGroupViewer(app, true)}>
          <CloseIcon />
        </button>
      </div>
      <div class={`chat-gview-stage${g ? ` group-hue-${hueOf(g.id)} is-grouped` : ""}`}>
        {src ? <img class="chat-viewer-img" src={src} alt={`Photo ${n} you sent`} decoding="async" /> : <span class="chat-gview-missing">{`Photo ${n}`}</span>}
        <button type="button" class="chat-gview-nav is-prev" aria-label="Previous photo" disabled={i <= 0} onClick={() => stepGroupViewer(app, -1)}>
          <PrevIcon />
        </button>
        <button type="button" class="chat-gview-nav is-next" aria-label="Next photo" disabled={i >= all.length - 1} onClick={() => stepGroupViewer(app, 1)}>
          <NextIcon />
        </button>
      </div>
      <div class="chat-gview-dots" role="group" aria-label="The card's photos">
        {all.map((m) => {
          const id = idOf.get(m);
          return (
            <button
              key={m}
              type="button"
              class={`chat-gview-dot${id === undefined ? "" : ` group-hue-${hueOf(id)} is-grouped`}`}
              aria-label={`Photo ${m}`}
              aria-current={m === n ? "true" : undefined}
              onClick={() => {
                v.n = m;
                v.picker = false;
                app.redraw();
              }}
            >
              {String(m)}
            </button>
          );
        })}
      </div>
      {!v.old && (
        <div class="chat-gview-bottom">
          <button type="button" class="chat-gview-wrong" onClick={() => showPicker(app, true)}>
            Wrong recipe? Move this photo
          </button>
        </div>
      )}
      {v.picker && !v.old && <BelongsSheet app={app} v={v} />}
    </div>
  );
}
