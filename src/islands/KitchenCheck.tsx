// The kitchen check (docs/guided-week.md): what's at home, opening already filled in. One list in the order you walk the kitchen (fridge, cupboard,
// freezer), by aisle, a row per ingredient with its icon: in colour when it's at home, faded when it's to buy. A tap switches a row where it stands; the
// last one tapped, if the list gives it an amount, has a − / + for "some" in place of its words, so nothing moves. Nothing is used until Done.
import { useEffect, useRef, useState } from "preact/hooks";
import type { Plan } from "../../shared/shopping-quantity.ts";
import { amountText, counts, need, needText, placesOf, remaining, stepHave, type Aisle, type Have, type Row } from "../lib/shopping-state.ts";
import FoodIcon from "./FoodIcon.tsx";
import Icon from "./Icon.tsx";
import SaveBar from "./SaveBar.tsx";

interface Props {
  aisles: Aisle[];
  plan: Plan;
  /** What it opened with: decides the order inside an aisle, so a tap never moves a row. */
  start: Have;
  have: Have;
  /** Row id -> its icon. */
  icons: Record<string, string>;
  /** Nobody has checked this list yet: the answers are a guess. */
  guessing: boolean;
  changed: boolean;
  busy: boolean;
  onChange: (id: string, value: true | number | undefined) => void;
  onUndo: () => void;
  onDone: () => void;
}

const HOUSE = { home: "house-all", partial: "house-some", buy: "house-none" } as const;
const ORDER = { home: 0, partial: 1, buy: 2 } as const;

/** Whether the end of the list is still below the Done bar: only then does the list fade out above it. */
function useMoreBelow() {
  const end = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    if (!end.current || typeof IntersectionObserver === "undefined") return;
    // the bottom margin is about the bar's own height
    const seen = new IntersectionObserver(([e]) => setMore(!e.isIntersecting && e.boundingClientRect.top > 0), { rootMargin: "0px 0px -72px 0px" });
    seen.observe(end.current);
    return () => seen.disconnect();
  }, []);
  return { end, more };
}

export default function KitchenCheck({ aisles, plan, start, have, icons, guessing, changed, busy, onChange, onUndo, onDone }: Props) {
  const [last, setLast] = useState<string | null>(null);
  const { end, more } = useMoreBelow();
  const root = useRef<HTMLDivElement>(null);
  const places = placesOf(aisles);
  const buy = counts(aisles.flatMap((a) => a.rows), have, plan).buy;
  const order = (row: Row) => ORDER[remaining(row, start, plan).status];

  const tap = (row: Row) => {
    onChange(row.id, remaining(row, have, plan).status === "buy" ? true : undefined);
    setLast(row.id);
  };
  const item = (row: Row) => {
    const status = remaining(row, have, plan).status;
    const open = last === row.id && need(row, plan) !== null;
    const words = status === "home" ? "At home" : status === "partial" ? `Have ${amountText(row, have[row.id] as number)}` : "To buy";
    const needs = needText(row, plan);
    return (
      <li key={row.id} class="kc-row" data-status={status}>
        <button type="button" class="kc-item" data-row={row.id} aria-pressed={status === "home" ? "true" : status === "partial" ? "mixed" : "false"} onClick={() => tap(row)}>
          <FoodIcon name={row.item.name} src={icons[row.id]} />
          <span class="kc-name"><span>{row.item.name}</span><small>{needs ? `Need ${needs}` : "To taste"}</small></span>
          {!open && <span class="kc-status">{words}<Icon name={HOUSE[status]} /></span>}
        </button>
        {open && stepper(row)}
      </li>
    );
  };
  const stepper = (row: Row) => {
    const n = need(row, plan)!;
    const h = have[row.id];
    const now = h === true ? n : typeof h === "number" ? Math.min(h, n) : 0;
    const button = (direction: 1 | -1) => (
      <button type="button" class="step" data-step={direction} disabled={direction > 0 ? now >= n - 1e-9 : now <= 0} aria-label={`${direction > 0 ? "More" : "Less"} ${row.item.name} at home`} onClick={() => onChange(row.id, stepHave(row, have, plan, direction))}>
        <Icon name={direction > 0 ? "plus" : "minus"} />
      </button>
    );
    return (
      <span class="stepper" role="group" aria-label={`${row.item.name} at home`}>
        {button(-1)}
        <span class="step-count" aria-live="polite">{now > 0 ? amountText(row, now) : "0"}</span>
        {button(1)}
      </span>
    );
  };

  return (
    <div class="kitchen-check" ref={root}>
      <p class="kc-lede">{guessing ? "Our guess from last time. Tap what’s wrong." : "Tap anything that has changed."}</p>
      {places.length > 1 && (
        <div class="kc-jump" role="group" aria-label="Jump to">
          {places.map((p) => <button type="button" key={p.name} onClick={() => root.current?.querySelector(`[data-place="${p.short}"]`)?.scrollIntoView()}>{p.short}</button>)}
        </div>
      )}
      {places.map((p) => {
        const all = p.aisles.flatMap((a) => a.rows);
        return (
          <section class="plain-group" key={p.name} data-place={p.short}>
            <h2>{p.name}<small>{`${counts(all, have, plan).home} of ${all.length} at home`}</small></h2>
            {p.aisles.map((aisle) => (
              <div key={aisle.name}>
                {p.aisles.length > 1 && <h3>{aisle.name}</h3>}
                <ul class="plain-rows">{[...aisle.rows].sort((a, b) => order(a) - order(b)).map(item)}</ul>
              </div>
            ))}
          </section>
        );
      })}
      <div ref={end} class="kc-end" />
      <SaveBar busy={busy} more={more} onSave={onDone} onUndo={changed ? onUndo : undefined} undoLabel="Undo my changes">
        {buy ? `Done, ${buy} to buy` : "Done, nothing to buy"}
      </SaveBar>
    </div>
  );
}
