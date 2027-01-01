// "We've made this", after the last step of a recipe of this week (`client:load`), for a signed-in editor. One tap is one save, one commit; Undo is in the
// same place. The first use-by beside the calories goes with it, as the build does.
import { useLayoutEffect, useState } from "preact/hooks";
import { auth } from "../lib/auth.ts";
import { useHydrated } from "../lib/hydrated.ts";
import { keepMade, madeNow } from "../lib/made.ts";
import { saveTo } from "../lib/save.ts";
import Icon from "./Icon.tsx";
import { StatusLine } from "./SaveBar.tsx";
import Toast from "./Toast.tsx";

export default function Made({ slug, built, api }: { slug: string; built: boolean; api: string }) {
  const editor = useHydrated() && !!auth.session.value;
  const [made, setMade] = useState(built);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  useLayoutEffect(() => setMade(madeNow(slug, built)), []);
  useLayoutEffect(() => {
    document.querySelector(".ub-fact")?.classList.toggle("is-made", editor && made);
  }, [editor, made]);
  if (!editor) return null;
  async function onTap() {
    setBusy(true);
    setNotice(null);
    const res = await saveTo(api, { made: { [slug]: !made } });
    setBusy(false);
    if (!res.ok) return res.error && setNotice({ text: res.error, error: true });
    keepMade(slug, !made);
    setMade(!made);
    setNotice({ text: made ? "Back on the list to cook" : "Saved as made" });
  }
  return (
    <div class="made">
      <button type="button" class="made-button" aria-pressed={made ? "true" : "false"} disabled={busy} onClick={() => void onTap()}>
        <Icon name="check" />
        {busy ? "Saving…" : made ? <>Made this week <small>Undo</small></> : "We've made this"}
      </button>
      {notice?.error && <StatusLine {...notice} />}
      <Toast text={notice && !notice.error ? notice.text : null} onDone={() => setNotice(null)} />
    </div>
  );
}
