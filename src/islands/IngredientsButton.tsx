// "Ingredients" in the cook bar on a phone (`client:load`): shows the page's own ingredient list under the bar, over the step being cooked, at the
// servings picked. The list stays one element (src/components/IngredientList.astro), so its amounts, marks and date buttons are right; it only
// changes place (`.is-over` in style.css), and its room on the page is kept so the steps don't move. Wide screens have the list beside the steps.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { openLayer } from "../lib/back.ts";

export default function IngredientsButton() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const list = document.getElementById("ingredients");
    const bar = button.current?.closest<HTMLElement>(".cook-bar");
    if (!open || !list || !bar) return;
    const body = list.parentElement!;
    const steps = list.nextElementSibling!;
    const r = bar.getBoundingClientRect();
    list.style.setProperty("--over-top", `${Math.max(0, r.bottom)}px`);
    list.style.setProperty("--over-left", `${r.left}px`);
    list.style.setProperty("--over-width", `${r.width}px`);
    const before = steps.getBoundingClientRect().top;
    list.classList.add("is-over");
    body.style.paddingTop = `${before - steps.getBoundingClientRect().top}px`;
    // Margins that fell together apart: whatever is still off.
    body.style.paddingTop = `${parseFloat(body.style.paddingTop) + before - steps.getBoundingClientRect().top}px`;
    list.scrollTop = 0;
    return () => {
      list.classList.remove("is-over");
      ["--over-top", "--over-left", "--over-width"].forEach((p) => list.style.removeProperty(p));
      body.style.paddingTop = "";
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const release = openLayer(close);
    const list = document.getElementById("ingredients")!;
    const onDown = (e: Event) => {
      const t = e.target as Element;
      // The bar's own controls (servings) and the sheet an ingredient's date opens leave it open.
      if (!list.contains(t) && !t.closest(".cook-bar, .sheet-backdrop, .chat-bubble, .chat-panel")) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.body.classList.contains("sheet-open")) return;
      close();
      button.current?.focus();
    };
    const width = window.innerWidth;
    const onResize = () => window.innerWidth !== width && close(); // turned on its side; not the browser's own bars coming and going
    document.addEventListener("click", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      release();
      document.removeEventListener("click", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);
  const onTap = () => {
    const list = document.getElementById("ingredients")!;
    const bar = button.current!.closest(".cook-bar")!;
    // At the top of the recipe the list is right there, under the bar: go to it.
    if (!open && list.getBoundingClientRect().top >= bar.getBoundingClientRect().bottom - 1) {
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.scrollBy({ top: bar.getBoundingClientRect().top, behavior: still ? "auto" : "smooth" });
      return;
    }
    setOpen(!open);
  };
  return (
    <button ref={button} type="button" class="pill ingredients-button" aria-expanded={open ? "true" : "false"} aria-controls="ingredients" onClick={onTap}>
      Ingredients
    </button>
  );
}
