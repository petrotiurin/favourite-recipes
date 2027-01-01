// On a recipe of this week or next week (`client:load`), for a signed-in editor: each ingredient with a use-by date gets a small button with its day, which
// opens the same sheet as the use-by page. Saving there is one change, one commit. The ingredient lines are the build's (IngredientList.astro, `data-item`);
// this island only adds the buttons, and shows this browser's saved changes on the lines until the site has them (src/lib/use-by-marks.ts).
import { useEffect, useRef, useState } from "preact/hooks";
import { localToday, tabDay, type UseByEntry } from "../../shared/use-by-state.ts";
import { auth } from "../lib/auth.ts";
import { useHydrated } from "../lib/hydrated.ts";
import { saveTo } from "../lib/save.ts";
import { overlayUseBy } from "../lib/use-by-marks.ts";
import { afterSave, loadUseByLocal, sameEntry, savePayload, saveUseByLocal, savedEntry, type UseByProps } from "../lib/use-by-tab.ts";
import DateSheet from "./DateSheet.tsx";

const day = (e: UseByEntry): string => (e.frozen ? "Frozen" : tabDay(e.use_by));

export default function RecipeDates({ useBy, api }: { useBy: UseByProps; api: string }) {
  const editor = useHydrated() && !!auth.session.value;
  const [open, setOpen] = useState<{ id: string; entry: UseByEntry } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saves, setSaves] = useState(0);
  const focused = useRef<string | null>(null);
  const rowOf = (id: string) => useBy.rows.find((r) => r.id === id)!;

  useEffect(() => {
    if (!editor) return;
    const local = loadUseByLocal(useBy);
    overlayUseBy(document, local.saved);
    const buttons = [...document.querySelectorAll<HTMLElement>(".recipe-ingredients li[data-item]")].flatMap((li) => {
      const row = useBy.rows.find((r) => r.id === li.dataset.item);
      if (!row) return [];
      const entry = savedEntry(row, local);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ub-line";
      button.textContent = day(entry);
      button.setAttribute("aria-label", `${row.name}: ${entry.frozen ? "frozen" : `use by ${day(entry)}`}. Change`);
      button.addEventListener("click", () => {
        setError(null);
        setOpen({ id: row.id, entry });
      });
      li.append(button);
      if (focused.current === row.id) button.focus({ preventScroll: true }); // drawn again under the one who pressed it
      return [button];
    });
    focused.current = null;
    return () => {
      focused.current = document.activeElement?.closest?.(".ub-line") ? document.activeElement.closest("li")!.dataset.item! : null;
      buttons.forEach((b) => b.remove());
    };
  }, [editor, saves]);

  if (!editor || !open) return null;
  const row = rowOf(open.id);
  async function onSave() {
    const local = loadUseByLocal(useBy);
    const edit = { saved: local.saved, draft: { [open!.id]: open!.entry } }; // this item only: the use-by page's unsaved changes stay unsaved
    if (sameEntry(open!.entry, savedEntry(row, local))) return setOpen(null);
    setBusy(true);
    const res = await saveTo(api, { items: savePayload(useBy.rows, edit) });
    setBusy(false);
    if (!res.ok) return setError(res.error);
    const { [open!.id]: _done, ...draft } = local.draft;
    saveUseByLocal(useBy.version, { saved: afterSave(useBy.rows, edit).saved, draft });
    setOpen(null);
    setSaves(saves + 1);
  }
  return <DateSheet name={row.name} entry={open.entry} today={localToday()} button="Save" busy={busy} error={error} onChange={(entry) => setOpen({ ...open, entry })} onButton={() => void onSave()} onClose={() => setOpen(null)} returnTo={() => document.querySelector(`.recipe-ingredients li[data-item="${row.id}"] .ub-line`)} />;
}
