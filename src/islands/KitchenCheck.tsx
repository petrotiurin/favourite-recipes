// The kitchen check (docs/guided-week.md): what's at home, opening already filled in. Two groups of chips that stay where they are while you tap: what
// is probably at home, then what is probably needed, by aisle. A tap switches a chip; the last one tapped, if the list gives it an amount, has a − / +
// under it for "some". Nothing is used until Done.
import { Fragment } from "preact";
import { useState } from "preact/hooks";
import type { Plan } from "../../shared/shopping-quantity.ts";
import { amountText, counts, need, needText, remaining, stepHave, type Aisle, type Have, type Row } from "../lib/shopping-state.ts";
import Icon from "./Icon.tsx";
import SaveBar from "./SaveBar.tsx";

interface Props {
  aisles: Aisle[];
  plan: Plan;
  /** What it opened with: decides which group a chip is in. */
  start: Have;
  have: Have;
  /** Nobody has checked this list yet: the answers are a guess. */
  guessing: boolean;
  changed: boolean;
  busy: boolean;
  onChange: (id: string, value: true | number | undefined) => void;
  onUndo: () => void;
  onDone: () => void;
}

export default function KitchenCheck({ aisles, plan, start, have, guessing, changed, busy, onChange, onUndo, onDone }: Props) {
  const [last, setLast] = useState<string | null>(null);
  const rows = aisles.flatMap((a) => a.rows);
  const atHome = (row: Row) => remaining(row, start, plan).status !== "buy";
  const homeRows = rows.filter(atHome);
  const buy = counts(rows, have, plan).buy;

  const tap = (row: Row) => {
    onChange(row.id, remaining(row, have, plan).status === "buy" ? true : undefined);
    setLast(row.id);
  };
  const chip = (row: Row) => {
    const status = remaining(row, have, plan).status;
    const h = have[row.id];
    return (
      <Fragment key={row.id}>
        <button type="button" class="kc-chip" data-row={row.id} data-status={status} aria-pressed={status === "home" ? "true" : status === "partial" ? "mixed" : "false"} onClick={() => tap(row)}>
          {status !== "buy" && <Icon name={status === "home" ? "house-all" : "house-some"} />}
          <span>{row.item.name}</span>
          {status === "partial" && <small>{amountText(row, h as number)}</small>}
        </button>
        {last === row.id && need(row, plan) !== null && stepper(row)}
      </Fragment>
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
      <div class="kc-some">
        <span>{`At home, of ${needText(row, plan)}`}</span>
        <span class="stepper">
          {button(-1)}
          <span class="step-count" aria-live="polite">{now > 0 ? amountText(row, now) : "0"}</span>
          {button(1)}
        </span>
      </div>
    );
  };

  return (
    <div class="kitchen-check">
      <p class="kc-lede">{guessing ? "This is our guess from last time. Tap anything that's wrong." : "Tap anything that has changed."}</p>
      {homeRows.length > 0 && (
        <section class="plain-group" data-group="home">
          <h2>{guessing ? "Probably at home" : "At home"}<small>{homeRows.length}</small></h2>
          <div class="kc-chips">{homeRows.map(chip)}</div>
        </section>
      )}
      {homeRows.length < rows.length && (
        <section class="plain-group" data-group="need">
          <h2>{guessing ? "Probably need" : "To buy"}<small>{rows.length - homeRows.length}</small></h2>
          {aisles.map((aisle) => {
            const list = aisle.rows.filter((r) => !atHome(r));
            return list.length > 0 && (
              <Fragment key={aisle.name}>
                <h3>{aisle.name}</h3>
                <div class="kc-chips">{list.map(chip)}</div>
              </Fragment>
            );
          })}
        </section>
      )}
      <SaveBar busy={busy} onSave={onDone} onUndo={changed ? onUndo : undefined} undoLabel="Undo my changes">
        {buy ? `Done, ${buy} to buy` : "Done, nothing to buy"}
      </SaveBar>
    </div>
  );
}
