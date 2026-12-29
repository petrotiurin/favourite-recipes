// A short word that something worked ("Saved", "Copied. Paste it to Muse."): it floats over the page and goes by itself, so the page doesn't move. What went
// wrong stays on the page instead (StatusLine in SaveBar.tsx).
import { useEffect } from "preact/hooks";

export default function Toast({ text, onDone }: { text: string | null; onDone: () => void }) {
  useEffect(() => {
    if (!text) return;
    const t = setTimeout(onDone, 4500);
    return () => clearTimeout(t);
  }, [text]);
  return <div class="toast" role="status" hidden={!text}>{text}</div>;
}
