// The shopping page's Use by tab (docs/use-by.md), drawn inside the Shopping island for a signed-in editor: one list of the last delivery's items,
// no headings, soonest use-by first and frozen items last. Each row: the name with its clock or past-its-date mark, the date button (the same size
// on every row, opening the phone's own date picker) and the snowflake button. Edits stay in this browser until Save (src/lib/use-by-tab.ts).
import type { JSX } from "preact";
import { dayLabel, useByLabel } from "../../shared/use-by-state.ts";
import { tabRows, type UseByLocal, type UseByRow } from "../lib/use-by-tab.ts";
import Icon from "./Icon.tsx";

export interface UseByViewProps {
  rows: UseByRow[];
  local: UseByLocal;
  today: string | null;
  delivered: string;
  changed: number;
  busy: boolean;
  savedNow: boolean;
  message: JSX.Element | null | false;
  onDate: (id: string, date: string) => void;
  onFreeze: (id: string, frozen: boolean) => void;
  onSave: () => void;
  onUndo: () => void;
}

/** Opens the native date picker where the browser can (a tap on the input already does on phones). */
function openPicker(e: Event) {
  const input = e.currentTarget as HTMLInputElement & { showPicker?: () => void };
  try {
    input.showPicker?.();
  } catch {
    /* not allowed here: the browser's own behaviour stays */
  }
}

export default function UseByView(p: UseByViewProps) {
  const today = p.today;
  const rows = tabRows(p.rows, p.local, today);
  return (
    <>
      {p.message}
      <p class="ub-delivered">{`Delivered ${today ? dayLabel(p.delivered, today).replace(/^(Today|Yesterday|Tomorrow)$/, (w) => w.toLowerCase()) : p.delivered}`}</p>
      <ul class="ub-rows">
        {rows.map(({ row, entry, changed, state }) => {
          const frozen = !!entry.frozen;
          const label = today ? useByLabel(entry, today) : null;
          const day = today ? dayLabel(entry.use_by, today) : entry.use_by;
          return (
            <li class={`ub-row${frozen ? " is-frozen" : ""}${changed ? " is-changed" : ""}`} key={row.id} data-item={row.id}>
              <span class="ub-name">
                <span>{row.name}</span>
                {(state === "soon" || state === "expired") && (
                  <span class={`ub-mark is-${state}`} role="img" aria-label={label ?? ""} title={label ?? ""}>
                    <Icon name={state === "soon" ? "clock" : "expired"} />
                  </span>
                )}
              </span>
              <span class="ub-date">
                {frozen ? (
                  <span class="ub-date-face ub-frozen-word">Frozen</span>
                ) : (
                  <>
                    <span class="ub-date-face" aria-hidden="true">
                      <Icon name="calendar" />
                      <span>{day}</span>
                    </span>
                    <input
                      type="date"
                      class="ub-date-input"
                      data-date={row.id}
                      value={entry.use_by}
                      aria-label={`${row.name}, use-by date, ${day}`}
                      onClick={openPicker}
                      onChange={(e) => e.currentTarget.value && p.onDate(row.id, e.currentTarget.value)}
                    />
                  </>
                )}
                {changed && <span class="unsaved-dot" aria-hidden="true" />}
              </span>
              <button
                type="button"
                class="icon-button ub-freeze"
                data-freeze={row.id}
                aria-pressed={frozen ? "true" : "false"}
                aria-label={`${row.name}, frozen`}
                onClick={() => p.onFreeze(row.id, !frozen)}
              >
                <Icon name="snowflake" />
              </button>
            </li>
          );
        })}
      </ul>
      <div class="save-bar" id="save-bar">
        {p.busy ? (
          <button type="button" class="save-button" disabled>Saving…</button>
        ) : p.changed ? (
          <>
            <button type="button" class="icon-button" data-act="discard-use-by" aria-label="Undo unsaved changes" onClick={p.onUndo}>
              <Icon name="undo" />
            </button>
            <button type="button" class="save-button" data-act="save-use-by" aria-label={`Save ${p.changed} change${p.changed === 1 ? "" : "s"}`} onClick={p.onSave}>
              Save <span class="save-count">{p.changed}</span>
            </button>
          </>
        ) : (
          <div class="saved-state" role="status">
            <Icon name="check" />
            {p.savedNow ? "Saved just now" : "Everything saved"}
          </div>
        )}
      </div>
    </>
  );
}
