// "Made" under each of this week's tiles on the home page, for a signed-in editor (`client:load`), and one Save bar for all of them (the default export).
import { useState } from "preact/hooks";
import { auth } from "../lib/auth.ts";
import { useHydrated } from "../lib/hydrated.ts";
import { currentMade, keepMade, tick, ticked, type Made } from "../lib/made.ts";
import { saveTo } from "../lib/save.ts";
import Icon from "./Icon.tsx";
import SaveBar, { StatusLine } from "./SaveBar.tsx";
import Toast from "./Toast.tsx";

const useEditor = (): boolean => useHydrated() && !!auth.session.value;

export function TileMade({ slug, title, built }: { slug: string; title: string; built: Made }) {
  if (!useEditor()) return null;
  const saved = currentMade(built);
  const made = ticked.value[slug] ?? saved[slug];
  return (
    <button type="button" class="tile-made" data-made={slug} aria-pressed={made ? "true" : "false"} aria-label={`Made, ${title}`} onClick={() => tick(saved, slug)}>
      <span class="tile-tick">{made && <Icon name="check" />}</span>
      Made
      {ticked.value[slug] !== undefined && <span class="unsaved-dot" aria-label="not saved yet" role="img" />}
    </button>
  );
}

export default function MadeSave({ built, api }: { built: Made; api: string }) {
  const editor = useEditor();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  if (!editor) return null;
  const n = Object.keys(ticked.value).length;
  async function onSave() {
    setBusy(true);
    setNotice(null);
    const made = ticked.value;
    const res = await saveTo(api, { made });
    setBusy(false);
    if (!res.ok) return res.error && setNotice({ text: res.error, error: true });
    keepMade(built, { ...currentMade(built), ...made });
    // what was tapped while it was saving stays unsaved
    ticked.value = Object.fromEntries(Object.entries(ticked.value).filter(([slug, v]) => v !== made[slug]));
    setNotice({ text: "Saved" });
  }
  return (
    <>
      <Toast text={notice && !notice.error ? notice.text : null} onDone={() => setNotice(null)} />
      {(n > 0 || busy) && (
        // the error rides with the bar: the page under it is the whole book long
        <div class="made-bar">
          {notice?.error && <StatusLine {...notice} />}
          <SaveBar busy={busy} onSave={() => void onSave()} onUndo={() => { ticked.value = {}; setNotice(null); }}>{`Save ${n} change${n === 1 ? "" : "s"}`}</SaveBar>
        </div>
      )}
    </>
  );
}
