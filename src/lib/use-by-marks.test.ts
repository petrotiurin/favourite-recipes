import { beforeEach, expect, it } from "vitest";
import { markFirstUseBy, markUseBy, startUseByMarks } from "./use-by-marks.ts";

const line = (date: string | null, frozen = false) =>
  `<li${date ? ` data-use-by="${date}"` : ""}${frozen ? " data-frozen" : ""}><span class="ub-mark"></span><span class="ub-text">x</span></li>`;
beforeEach(() => {
  document.body.innerHTML = `<ul class="use-by-list">${line("2026-12-05")}${line("2026-12-06")}${line("2026-12-07")}${line("2026-12-20")}${line(null)}${line("2026-12-01", true)}</ul>`;
});
const marks = () => [...document.querySelectorAll(".ub-mark")].map((m) => [m.className, m.getAttribute("aria-label"), m.querySelector("svg") ? "svg" : ""]);

it("draws the past-its-date dot, the clock for today and tomorrow, and nothing for later dates, against the day it is given", () => {
  markUseBy(document, "2026-12-06");
  expect(marks()).toEqual([
    ["ub-mark is-expired", "Past its use-by (Sat 5 Dec)", "svg"],
    ["ub-mark is-soon", "Use soon: use-by today (Sun 6 Dec)", "svg"],
    ["ub-mark is-soon", "Use soon: use-by tomorrow (Mon 7 Dec)", "svg"],
    ["ub-mark", null, ""],
    ["ub-mark", null, ""],
    ["ub-mark is-frozen", "Frozen (use-by was Tue 1 Dec)", "svg"], // as the build draws it
  ]);
  expect(document.querySelector(".ub-mark.is-soon")!.getAttribute("title")).toBe("Use soon: use-by today (Sun 6 Dec)");
});

it("redraws for a new day: yesterday's clock becomes the dot", () => {
  markUseBy(document, "2026-12-04");
  expect(marks().slice(0, 3).map((m) => m[0])).toEqual(["ub-mark is-soon", "ub-mark", "ub-mark"]);
  markUseBy(document, "2026-12-07");
  expect(marks().slice(0, 3).map((m) => m[0])).toEqual(["ub-mark is-expired", "ub-mark is-expired", "ub-mark is-soon"]);
  expect(document.querySelectorAll(".ub-mark svg").length).toBe(4);
});

it("does nothing on a page without dated lines", () => {
  document.body.innerHTML = "<ul><li>plain</li></ul>";
  startUseByMarks(document);
  expect(document.body.innerHTML).toBe("<ul><li>plain</li></ul>");
});

const first = (variant: "tab" | "fact", date: string) =>
  `<span class="ub-first ub-${variant}" data-first-use-by="${date}"><span class="ub-first-icon"><svg></svg></span><span class="ub-first-text"><b>x</b></span></span>`;

it("a recipe's first use-by: the clock, the dot or the calendar, its label, and the words beside the calories", () => {
  document.body.innerHTML = `${first("fact", "2026-12-07")}${first("fact", "2026-12-05")}${first("fact", "2026-12-09")}${first("tab", "2026-12-06")}`;
  markFirstUseBy(document, "2026-12-06");
  const els = [...document.querySelectorAll<HTMLElement>("[data-first-use-by]")];
  expect(els.map((e) => e.className)).toEqual(["ub-first ub-fact is-soon", "ub-first ub-fact is-expired", "ub-first ub-fact", "ub-first ub-tab is-soon"]);
  expect(els.map((e) => e.getAttribute("aria-label"))).toEqual(["Use by tomorrow (Mon 7 Dec)", "Past its use-by (Sat 5 Dec)", "Use by Wed 9 Dec", "Use by today (Sun 6 Dec)"]);
  expect(els.slice(0, 3).map((e) => e.querySelector(".ub-first-text")!.innerHTML)).toEqual(["<b>tomorrow</b> · 7 Dec", "<b>past</b> · 5 Dec", "<b>Wed 9 Dec</b>"]);
  // the tab keeps the date the build wrote
  expect(els[3].querySelector(".ub-first-text")!.innerHTML).toBe("<b>x</b>");
  expect(els.every((e) => e.querySelector(".ub-first-icon svg.icon"))).toBe(true);
});

it("starts on a page with only first use-bys (the home page), once", () => {
  document.body.innerHTML = first("tab", "2026-12-01");
  startUseByMarks(document);
  startUseByMarks(document);
  expect(document.querySelector(".ub-tab")!.classList.contains("is-expired")).toBe(true);
});

it("marks every page the ClientRouter swaps in (the page's script runs once per tab)", () => {
  document.body.innerHTML = "<ul><li>plain</li></ul>";
  startUseByMarks(document); // the first page has no dates
  document.body.innerHTML = first("tab", "2026-12-01"); // the next page is swapped in; its script doesn't run again
  document.dispatchEvent(new Event("astro:page-load"));
  expect(document.querySelector(".ub-tab")!.classList.contains("is-expired")).toBe(true);
});
