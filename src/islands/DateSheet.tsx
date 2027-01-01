// One item of the delivery (docs/guided-week.md): freeze it or take it out, or change its date by a day or to any day. The use-by page and the recipe
// pages both open it. It only edits; the page decides what its button does.
import { useLayoutEffect, useRef } from "preact/hooks";
import { addDays, dayLabel, shortDay, type UseByEntry } from "../../shared/use-by-state.ts";
import { useLayer } from "../lib/use-layer.ts";
import Icon from "./Icon.tsx";
import { StatusLine } from "./SaveBar.tsx";

interface Props {
  name: string;
  entry: UseByEntry;
  today: string;
  button: string;
  busy?: boolean;
  error?: string | null;
  onChange: (entry: UseByEntry) => void;
  onButton: () => void;
  onClose: () => void;
  /** What to focus after closing when what opened it is gone (a save draws the button again). */
  returnTo?: () => HTMLElement | null;
}

/** Opens the browser's own date picker (a tap on the input already does on phones). */
export function openPicker(e: Event) {
  const input = e.currentTarget as HTMLInputElement & { showPicker?: () => void };
  try {
    input.showPicker?.();
  } catch {
    /* not allowed here: the browser's own behaviour stays */
  }
}

export default function DateSheet({ name, entry, today, button, busy = false, error, onChange, onButton, onClose, returnTo }: Props) {
  const backdrop = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  useLayer(backdrop, true, onClose, returnTo);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    document.body.classList.add("sheet-open");
    sheet.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("sheet-open");
    };
  }, []);
  const frozen = !!entry.frozen;
  const move = (days: number) => onChange({ use_by: addDays(entry.use_by, days) });
  return (
    <div class="sheet-backdrop" ref={backdrop} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="sheet date-sheet" role="dialog" aria-modal="true" aria-labelledby="date-sheet-title" tabIndex={-1} ref={sheet}>
        <span class="sheet-grip" aria-hidden="true" />
        <div class="sheet-head">
          <div>
            <h2 id="date-sheet-title">{name}</h2>
            <p>{frozen ? `In the freezer. Its use-by was ${shortDay(entry.use_by)}.` : `Use by ${dayLabel(entry.use_by, today).replace(/^(Today|Tomorrow|Yesterday)$/, (w) => w.toLowerCase())}`}</p>
          </div>
          <button type="button" class="icon-button" data-act="close" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
        </div>
        <StatusLine text={error ?? null} error />
        {!frozen && (
          <div class="date-steps">
            <button type="button" data-days="-1" onClick={() => move(-1)}>− 1 day</button>
            <label>
              <Icon name="calendar" />
              <span aria-hidden="true">{dayLabel(entry.use_by, today)}</span>
              <input type="date" class="ub-date-input" value={entry.use_by} aria-label={`Use-by date, ${name}`} onClick={openPicker} onChange={(e) => e.currentTarget.value && onChange({ use_by: e.currentTarget.value })} />
            </label>
            <button type="button" data-days="1" onClick={() => move(1)}>+ 1 day</button>
          </div>
        )}
        <button type="button" class="freeze-button" data-act="freeze" aria-pressed={frozen ? "true" : "false"} onClick={() => onChange({ use_by: entry.use_by, ...(frozen ? {} : { frozen: true as const }) })}>
          <Icon name="snowflake" />
          {frozen ? "Frozen. Tap when you take it out" : "Freeze it"}
        </button>
        <button type="button" class="save-button" data-act="sheet-done" disabled={busy} onClick={onButton}>{busy ? "Saving…" : button}</button>
      </div>
    </div>
  );
}
