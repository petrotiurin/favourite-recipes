// What every sheet and enlarged view does (design.md, "Overlays behave the same"): Back closes it, focus stays in it, the page behind can't be
// reached, and closing gives focus back to what opened it.
import { useLayoutEffect, useRef } from "preact/hooks";
import type { RefObject } from "preact";
import { openLayer } from "./back.ts";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([hidden]), select, textarea, [tabindex]:not([tabindex="-1"])';

/** Everything beside `el` and its parents is inert until the returned function is called. */
function hideRest(el: HTMLElement): () => void {
  const made: HTMLElement[] = [];
  for (let node: HTMLElement = el; node.parentElement && node !== document.body; node = node.parentElement) {
    for (const other of node.parentElement.children) {
      if (other === node || !(other instanceof HTMLElement) || other.inert || /^(SCRIPT|STYLE|TEMPLATE)$/.test(other.tagName)) continue;
      other.inert = true;
      made.push(other);
    }
  }
  return () => made.forEach((o) => (o.inert = false));
}

/** Tab at either end goes round to the other. */
export function keepTab(el: HTMLElement, e: KeyboardEvent): void {
  if (e.key !== "Tab") return;
  if (el.closest("[inert]")) return; // under another layer
  const all = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.checkVisibility?.() ?? true);
  if (!all.length) return;
  const first = all[0];
  const last = all[all.length - 1];
  const now = document.activeElement;
  const outside = !el.contains(now);
  if (e.shiftKey ? now === first || now === el || outside : now === last || outside) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  }
}

/**
 * While `open`, `ref` (the overlay's outermost element) is a modal layer that `close` closes. `fallback` finds what to focus when the opener is no longer
 * on the page (the Sign in button, once signed in).
 */
export function useLayer(ref: RefObject<HTMLElement | null>, open: boolean, close: () => void, fallback?: () => HTMLElement | null): void {
  const latest = useRef(close);
  latest.current = close;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!open || !el) return;
    const opener = document.activeElement as HTMLElement | null;
    const release = openLayer(() => latest.current());
    const showRest = hideRest(el);
    const onKey = (e: KeyboardEvent) => keepTab(el, e);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      showRest();
      release();
      if (opener && opener !== document.body && opener.isConnected) opener.focus({ preventScroll: true });
      // The opener may be drawn again as something else in the same go.
      requestAnimationFrame(() => {
        if (!document.activeElement || document.activeElement === document.body) fallback?.()?.focus({ preventScroll: true });
      });
    };
  }, [open]);
}

/** The chat's layers (its panel on a phone, an enlarged photo): Back closes them and Tab stays in. The chat moves focus and hears Escape itself. */
export function useChatLayer(open: boolean, close: () => void, find: () => HTMLElement | null | undefined): void {
  const latest = useRef(close);
  latest.current = close;
  useLayoutEffect(() => {
    if (!open) return;
    const release = openLayer(() => latest.current());
    const onKey = (e: KeyboardEvent) => {
      const el = find();
      if (el) keepTab(el, e);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      release();
    };
  }, [open]);
}
