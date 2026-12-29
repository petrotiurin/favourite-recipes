// "Copy message for Muse" and the like: copies fixed words and says where to paste them. When the browser won't let a page copy (no permission, an
// old browser), the words appear selected in a box instead, ready to copy by hand.
import { useEffect, useRef, useState } from "preact/hooks";
import Toast from "./Toast.tsx";

interface Props {
  text: string;
  label: string;
  /** Who it's for: "Copied. Paste it to Muse." */
  to: string;
  class?: string;
}

export default function CopyButton({ text, label, to, class: cls = "save-button" }: Props) {
  const [state, setState] = useState<"" | "copied" | "manual">("");
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (state === "manual") box.current?.select();
  }, [state]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("manual");
    }
  };
  return (
    <>
      <button type="button" class={cls} data-act="copy" onClick={() => void copy()}>{label}</button>
      <Toast text={state === "copied" ? `Copied. Paste it to ${to}.` : null} onDone={() => setState("")} />
      {state === "manual" && <textarea ref={box} class="copy-box" readOnly rows={5} aria-label={`Copy this message and send it to ${to}`} value={text} />}
    </>
  );
}
