// The recipe page's use-by marks (docs/use-by.md): IngredientList.astro writes `data-use-by` on each line of this delivery that isn't frozen,
// with an empty `.ub-mark` slot in the left column (a frozen line's snowflake is drawn at build time). The page only rebuilds on a commit, so
// whether a date is "use soon" or "past its date" is decided here, against today in the reader's own browser, and again when the tab comes
// back (a page left open overnight). No zod here: a browser module.
import { localToday, useByLabel, useByState } from "../../shared/use-by-state.ts";
import { ICONS, type IconName } from "./icons.ts";

const SVG = "http://www.w3.org/2000/svg";

/** An icon from the house set as an <svg> element (the paths are constants from icons.ts, never user or model text). */
export function iconElement(name: IconName, doc: Document = document): SVGSVGElement {
  const { stroke, paths, filled } = ICONS[name];
  const svg = doc.createElementNS(SVG, "svg");
  for (const [k, v] of Object.entries({ class: "icon", viewBox: "0 0 24 24", fill: filled ? "currentColor" : "none", stroke: "currentColor", "stroke-width": String(stroke), "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(k, v);
  svg.innerHTML = paths;
  return svg;
}

const ICON: Record<"soon" | "expired", IconName> = { soon: "clock", expired: "expired" };

/** Draws the clock or the past-its-date dot on every dated line under `root` that isn't frozen, for `today`. */
export function markUseBy(root: ParentNode, today: string = localToday()): void {
  root.querySelectorAll<HTMLElement>("li[data-use-by]:not([data-frozen])").forEach((li) => {
    const mark = li.querySelector<HTMLElement>(".ub-mark");
    if (!mark) return;
    const entry = { use_by: li.getAttribute("data-use-by") ?? "" };
    const state = useByState(entry, today);
    mark.replaceChildren();
    mark.classList.remove("is-soon", "is-expired");
    if (state !== "soon" && state !== "expired") {
      for (const a of ["role", "aria-label", "title"]) mark.removeAttribute(a);
      return;
    }
    const label = useByLabel(entry, today)!;
    mark.classList.add(`is-${state}`);
    mark.setAttribute("role", "img");
    mark.setAttribute("aria-label", label);
    mark.setAttribute("title", label);
    mark.append(iconElement(ICON[state], li.ownerDocument));
  });
}

/** Marks the page now, and again whenever the tab is shown (the day may have changed). */
export function startUseByMarks(doc: Document = document): void {
  if (!doc.querySelector("li[data-use-by]")) return;
  markUseBy(doc);
  doc.addEventListener("visibilitychange", () => doc.visibilityState === "visible" && markUseBy(doc));
  doc.defaultView?.addEventListener("pageshow", () => markUseBy(doc));
}
