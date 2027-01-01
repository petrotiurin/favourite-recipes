// The use-by page (`client:load`, docs/guided-week.md, docs/use-by.md), for a signed-in editor: every date of the last delivery, what to use first on top
// and the freezer last, each with a freeze button that works all week; and "Add dates yourself", which ends the order when Muse hasn't. Changes stay in
// this browser until Save. The build only writes the sign-in line: who is signed in is known in the browser.
import { useLayoutEffect, useState } from "preact/hooks";
import { dayLabel, localToday, useByLabel, type RecipeUse, type UseByEntry } from "../../shared/use-by-state.ts";
import { auth } from "../lib/auth.ts";
import { itemsMade } from "../lib/made.ts";
import { saveTo } from "../lib/save.ts";
import { keysFor, load, save } from "../lib/shopping-state.ts";
import { afterSave, changedIds, loadUseByLocal, savePayload, saveUseByLocal, shownEntry, tabRows, withEdit, type UseByLocal, type UseByProps } from "../lib/use-by-tab.ts";
import { currentUseBy, localWeek, type SavedDelivery, type WeekProps } from "../lib/week-local.ts";
import DateSheet, { openPicker } from "./DateSheet.tsx";
import Icon from "./Icon.tsx";
import SaveBar, { StatusLine } from "./SaveBar.tsx";
import Toast from "./Toast.tsx";

export interface UseByPageProps {
  week: WeekProps | null;
  useBy: UseByProps | null;
  /** Which recipes use what: what only made ones needed has its own group. */
  uses?: RecipeUse[];
  /** The ordered items that go off (datableItems). */
  ordered: { id: string; name: string }[];
  api: string | null;
}

type Notice = { text: string; error?: boolean } | null;
const none: UseByLocal = { saved: {}, draft: {} };

export default function UseBy({ week, useBy: built, uses = [], ordered, api }: UseByPageProps) {
  const [ready, setReady] = useState(false);
  const [today, setToday] = useState("");
  const [useBy, setUseBy] = useState<UseByProps | null>(built);
  const [local, setLocal] = useState<UseByLocal>(none);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  useLayoutEffect(() => {
    const now = currentUseBy(built, week);
    setUseBy(now);
    if (now) setLocal(loadUseByLocal(now));
    setAdding(location.hash === "#add");
    setToday(localToday());
    setReady(true);
    const onShow = () => setToday(localToday()); // a page left open overnight
    document.addEventListener("visibilitychange", onShow);
    return () => document.removeEventListener("visibilitychange", onShow);
  }, []);

  if (!ready || !api || !auth.session.value) {
    return (
      <>
        <h1 class="shopping-title">Use-by dates</h1>
        <p class="shopping-empty">Sign in to see what to use first, freeze something or change a date.</p>
      </>
    );
  }
  const state = week ? localWeek(week).state : "dates";
  // The saved dates belong to this order once it is delivered; until then they are the last one's, and typing a date in starts a new delivery.
  const current = state === "dates" ? useBy : null;
  const missing = ordered.filter((i) => !current?.rows.some((r) => r.id === i.id));
  const canAdd = missing.length > 0 && (state === "ordered" || state === "dates");

  const showDates = (text: string) => {
    if (location.hash) history.replaceState(history.state, "", location.pathname + location.search);
    setAdding(false);
    setNotice({ text });
    window.scrollTo(0, 0);
  };
  if (adding && canAdd && week) {
    return (
      <AddDates
        items={missing} today={today} api={api} draftKey={`use-by-typed:${week.version}`} first={state !== "dates"}
        onCancel={useBy ? () => setAdding(false) : undefined}
        onSaved={(delivered, rows) => {
          const kept = current?.rows.map((r) => ({ id: r.id, name: r.name, ...shownEntry(r, { ...local, draft: {} }) })) ?? [];
          const typed: SavedDelivery = { saved: new Date().toISOString(), delivered, base: week.useByVersion, rows: [...kept, ...rows] };
          save(keysFor(week.version).delivery, typed);
          const now = currentUseBy(built, week);
          // unsaved changes to the other dates carry over
          const next: UseByLocal = { saved: {}, draft: current ? local.draft : {} };
          if (now) saveUseByLocal(now.version, next);
          setUseBy(now);
          setLocal(next);
          showDates("Saved");
        }}
      />
    );
  }
  return (
    <>
      <h1 class="shopping-title">Use-by dates</h1>
      {notice?.error && <StatusLine {...notice} />}
      <Toast text={notice && !notice.error ? notice.text : null} onDone={() => setNotice(null)} />
      {useBy ? (
        <Dates useBy={useBy} made={itemsMade(uses, week)} today={today} api={api} local={local} onLocal={(l) => { setLocal(l); saveUseByLocal(useBy.version, l); }} onNotice={setNotice} />
      ) : (
        <p class="shopping-empty">No dates yet. They appear here after a delivery.</p>
      )}
      {canAdd && (
        <p class="kc-back"><button type="button" class="text-button" data-act="add-dates" onClick={() => { setNotice(null); setAdding(true); window.scrollTo(0, 0); }}>{state === "dates" ? "Add another date" : "Add the new delivery's dates"}</button></p>
      )}
    </>
  );
}

interface DatesProps {
  useBy: UseByProps;
  made: ReadonlySet<string>;
  today: string;
  api: string;
  local: UseByLocal;
  onLocal: (local: UseByLocal) => void;
  onNotice: (notice: Notice) => void;
}
function Dates({ useBy, made, today, api, local, onLocal, onNotice }: DatesProps) {
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = tabRows(useBy.rows, local, today);
  const changed = changedIds(useBy.rows, local).length;
  const edit = (id: string, entry: UseByEntry) => {
    onNotice(null);
    onLocal(withEdit(useBy.rows, local, id, entry));
  };
  async function onSave() {
    setBusy(true);
    const res = await saveTo(api, { items: savePayload(useBy.rows, local) });
    setBusy(false);
    if (res.ok) {
      onLocal(afterSave(useBy.rows, local));
      onNotice({ text: "Saved" });
    } else if (res.error) onNotice({ text: res.error, error: true });
  }
  const groups = [
    { title: "Use first", list: rows.filter((r) => !made.has(r.row.id) && (r.state === "expired" || r.state === "soon")) },
    { title: "Later", list: rows.filter((r) => !made.has(r.row.id) && r.state === null) },
    { title: "In recipes you've made", list: rows.filter((r) => made.has(r.row.id) && r.state !== "frozen") },
    { title: "Frozen", list: rows.filter((r) => r.state === "frozen") },
  ].filter((g) => g.list.length);
  const opened = open ? rows.find((r) => r.row.id === open) : undefined;
  return (
    <>
      <p class="kc-lede">Tap the snowflake to freeze or unfreeze. Tap a name to change its date.</p>
      {groups.map((g) => (
        <section class="plain-group" key={g.title}>
          <h2>{g.title}<small>{g.list.length}</small></h2>
          <ul class="ub-rows">
            {g.list.map(({ row, entry, changed: dirty, state }) => (
              <li class={`ub-row${dirty ? " is-changed" : ""}`} key={row.id} data-item={row.id}>
                <button type="button" class="ub-open" onClick={() => setOpen(row.id)}>
                  <span class={`ub-mark${state === "soon" || state === "expired" ? ` is-${state}` : ""}`} title={useByLabel(entry, today) ?? undefined}>
                    <Icon name={state === "expired" ? "expired" : state === "soon" ? "clock" : state === "frozen" ? "snowflake" : "calendar"} />
                  </span>
                  <span class="ub-name">{row.name}</span>
                  <span class="ub-day">{state === "frozen" ? "" : dayLabel(entry.use_by, today)}</span>
                  {dirty && <span class="unsaved-dot" aria-label="not saved yet" role="img" />}
                </button>
                <button type="button" class="ub-freeze" data-freeze={row.id} aria-pressed={entry.frozen ? "true" : "false"} aria-label={`${row.name}, frozen`} onClick={() => edit(row.id, { use_by: entry.use_by, ...(entry.frozen ? {} : { frozen: true as const }) })}>
                  <Icon name="snowflake" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {(changed > 0 || busy) && (
        <SaveBar busy={busy} onSave={() => void onSave()} onUndo={() => onLocal({ ...local, draft: {} })}>{`Save ${changed} change${changed === 1 ? "" : "s"}`}</SaveBar>
      )}
      {opened && <DateSheet name={opened.row.name} entry={opened.entry} today={today} button="Done" onChange={(e) => edit(opened.row.id, e)} onButton={() => setOpen(null)} onClose={() => setOpen(null)} />}
    </>
  );
}

interface AddDatesProps {
  items: { id: string; name: string }[];
  today: string;
  api: string;
  draftKey: string;
  /** The first dates of this order: saving them ends it. */
  first: boolean;
  onCancel?: () => void;
  onSaved: (delivered: string, rows: UseByProps["rows"]) => void;
}
function AddDates({ items, today, api, draftKey, first, onCancel, onSaved }: AddDatesProps) {
  const [dates, setDates] = useState<Record<string, string>>(() => load(draftKey, {}));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rows = items.filter((i) => dates[i.id]).map((i) => ({ id: i.id, name: i.name, use_by: dates[i.id] }));
  const setDate = (id: string, value: string) => {
    const next = { ...dates };
    if (value) next[id] = value;
    else delete next[id];
    setDates(next);
    setError(null);
    save(draftKey, Object.keys(next).length ? next : undefined);
  };
  async function onSave() {
    setBusy(true);
    const res = await saveTo<{ delivered?: string }>(api, { delivery: true, items: rows.map((r) => ({ item: r.id, use_by: r.use_by })) });
    setBusy(false);
    if (!res.ok) return setError(res.error);
    save(draftKey, undefined);
    onSaved(res.body.delivered || today, rows);
  }
  return (
    <>
      <h1 class="shopping-title">Add the dates</h1>
      <p class="kc-lede">{first ? "Fill in as many as you like from the packs. Saving them ends the order." : "Fill in as many as you like from the packs."}</p>
      <StatusLine text={error} error />
      <ul class="ub-rows">
        {items.map((i) => (
          <li class="ub-row" key={i.id} data-item={i.id}>
            <span class="ub-name">{i.name}</span>
            <label class={`ub-date${dates[i.id] ? " is-set" : ""}`}>
              <span class="ub-date-face" aria-hidden="true"><Icon name="calendar" />{dates[i.id] ? dayLabel(dates[i.id], today) : "Add date"}</span>
              <input type="date" class="ub-date-input" data-date={i.id} value={dates[i.id] ?? ""} aria-label={`Use-by date, ${i.name}`} onClick={openPicker} onChange={(e) => setDate(i.id, e.currentTarget.value)} />
            </label>
          </li>
        ))}
      </ul>
      {onCancel && <p class="kc-back"><button type="button" class="text-button is-quiet" data-act="cancel-add" onClick={onCancel}>Back to the dates</button></p>}
      {(rows.length > 0 || busy) && <SaveBar busy={busy} onSave={() => void onSave()}>{`Save ${rows.length} date${rows.length === 1 ? "" : "s"}`}</SaveBar>}
    </>
  );
}
