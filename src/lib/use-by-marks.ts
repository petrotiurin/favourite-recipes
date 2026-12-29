// The recipe page's use-by marks (docs/use-by.md): IngredientList.astro writes `data-use-by` on each line of this delivery that isn't frozen,
// with an empty `.ub-mark` slot in the left column (a frozen line's snowflake is drawn at build time, and here when it changed in this browser). The page only rebuilds on a commit, so
// whether a date is "use soon" or "past its date" is decided here, against today in the reader's own browser, and again when the tab comes
// back (a page left open overnight). No zod here: a browser module.
import { firstUseByLabel, firstUseByState, firstUseByWords, isDate, localToday, useByLabel, useByState, type UseByEntry } from "../../shared/use-by-state.ts";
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

const ICON: Record<"soon" | "expired" | "frozen", IconName> = { soon: "clock", expired: "expired", frozen: "snowflake" };

/** Draws the clock, the past-its-date dot or the snowflake on every dated line under `root`, for `today`. */
export function markUseBy(root: ParentNode, today: string = localToday()): void {
  root.querySelectorAll<HTMLElement>("li[data-use-by]").forEach((li) => {
    const mark = li.querySelector<HTMLElement>(".ub-mark");
    if (!mark) return;
    const entry: UseByEntry = { use_by: li.getAttribute("data-use-by") ?? "", ...(li.hasAttribute("data-frozen") ? { frozen: true as const } : {}) };
    const state = useByState(entry, today);
    mark.replaceChildren();
    mark.classList.remove("is-soon", "is-expired", "is-frozen");
    if (!state) {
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

const FIRST_ICON: Record<ReturnType<typeof firstUseByState>, IconName> = { expired: "expired", today: "clock", tomorrow: "clock", later: "calendar" };

/**
 * A recipe's first use-by (FirstUseBy.astro: the tile's tab, `.ub-tab`, and the entry beside the calories, `.ub-fact`): the clock for today and
 * tomorrow, the past-its-date dot, else the calendar the build drew; its label; and, beside the calories, the words ("tomorrow · 7 Dec").
 */
export function markFirstUseBy(root: ParentNode, today: string = localToday()): void {
  root.querySelectorAll<HTMLElement>("[data-first-use-by]").forEach((el) => {
    const date = el.getAttribute("data-first-use-by") ?? "";
    if (!isDate(date)) return;
    const state = firstUseByState(date, today);
    const label = firstUseByLabel(date, today);
    el.classList.toggle("is-soon", state === "today" || state === "tomorrow");
    el.classList.toggle("is-expired", state === "expired");
    el.setAttribute("aria-label", label);
    el.setAttribute("title", label);
    el.querySelector(".ub-first-icon")?.replaceChildren(iconElement(FIRST_ICON[state], el.ownerDocument));
    const text = el.querySelector(".ub-first-text");
    if (text && el.classList.contains("ub-fact")) {
      const { strong, rest } = firstUseByWords(date, today);
      const b = el.ownerDocument.createElement("b");
      b.textContent = strong;
      text.replaceChildren(b, rest);
    }
  });
}

/**
 * Dates changed from this browser and not deployed yet, put on the recipe's lines (`data-item`) and on its first use-by, then drawn again. The first
 * use-by is worked out again from the lines, as the build does: the soonest one that isn't frozen.
 */
export function overlayUseBy(doc: Document, entries: Record<string, UseByEntry>, today: string = localToday()): void {
  const lines = [...doc.querySelectorAll<HTMLElement>("li[data-item]")];
  let changed = false;
  for (const li of lines) {
    const e = entries[li.dataset.item ?? ""];
    if (!e) continue;
    changed = true;
    li.setAttribute("data-use-by", e.use_by);
    li.toggleAttribute("data-frozen", !!e.frozen);
  }
  if (!changed) return;
  markUseBy(doc, today);
  const fact = doc.querySelector<HTMLElement>(".ub-fact[data-first-use-by]");
  if (!fact) return;
  const first = lines.filter((li) => !li.hasAttribute("data-frozen")).map((li) => li.getAttribute("data-use-by") ?? "").filter(isDate).sort()[0];
  fact.hidden = !first;
  if (first) fact.setAttribute("data-first-use-by", first);
  markFirstUseBy(doc, today);
}

// One set of listeners per tab, however many copies of this module the pages' scripts carry (a symbol on the document, not module state).
const STARTED = Symbol.for("recipes.use-by-marks");

/**
 * Marks the page now, again whenever the tab is shown (the day may have changed), and on every page the ClientRouter swaps in (a page's
 * script runs once per tab, not once per page). Once per tab, whichever component starts it; a page with no dates is left alone.
 */
export function startUseByMarks(doc: Document = document): void {
  const d = doc as Document & { [STARTED]?: boolean };
  const mark = () => {
    if (!doc.querySelector("li[data-use-by], [data-first-use-by]")) return;
    markUseBy(doc);
    markFirstUseBy(doc);
  };
  mark();
  if (d[STARTED]) return;
  d[STARTED] = true;
  doc.addEventListener("visibilitychange", () => doc.visibilityState === "visible" && mark());
  doc.addEventListener("astro:page-load", mark);
  doc.defaultView?.addEventListener("pageshow", mark);
}
