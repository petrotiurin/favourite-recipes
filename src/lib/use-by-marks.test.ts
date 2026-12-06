import { beforeEach, expect, it } from "vitest";
import { markUseBy, startUseByMarks } from "./use-by-marks.ts";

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
    ["ub-mark", null, ""], // frozen: the build drew it, the script leaves it alone
  ]);
  expect(document.querySelector(".ub-mark.is-soon")!.getAttribute("title")).toBe("Use soon: use-by today (Sun 6 Dec)");
});

it("redraws for a new day: yesterday's clock becomes the dot", () => {
  markUseBy(document, "2026-12-04");
  expect(marks().slice(0, 3).map((m) => m[0])).toEqual(["ub-mark is-soon", "ub-mark", "ub-mark"]);
  markUseBy(document, "2026-12-07");
  expect(marks().slice(0, 3).map((m) => m[0])).toEqual(["ub-mark is-expired", "ub-mark is-expired", "ub-mark is-soon"]);
  expect(document.querySelectorAll(".ub-mark svg").length).toBe(3);
});

it("does nothing on a page without dated lines", () => {
  document.body.innerHTML = "<ul><li>plain</li></ul>";
  startUseByMarks(document);
  expect(document.body.innerHTML).toBe("<ul><li>plain</li></ul>");
});
