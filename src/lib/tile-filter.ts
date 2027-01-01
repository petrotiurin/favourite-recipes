// The home page's search: every word typed has to be in a tile's title, or in the recipe's ingredients (`data-uses`, written by the build:
// Tile.astro). This only hides the tiles that don't match, and marks the grid so the CSS hides its dividers while searching; the course filter is the
// CSS's, and is only counted here.

/** The words of a search box: lower case, split on whitespace. */
export const keywords = (query: string): string[] => query.toLowerCase().trim().split(/\s+/).filter(Boolean);

/**
 * What a search came to. `by`: how the recipes shown matched: their names; an ingredient (`uses`), when no name does; or every word found somewhere in
 * the recipe (`mix`), when no one ingredient has them all.
 */
export interface Found {
  shown: number;
  by: "name" | "uses" | "mix";
  /** Recipes that only use it, not shown while there are names that match. */
  more: number;
  /** With nothing in this course: how many there are in all of them. */
  elsewhere: number;
}

/** Hides the tiles that don't match; no words shows them all. `course`: the filter picked ("lunch"), or "all". `all`: with the names, those that only use it. */
export function filterTiles(root: ParentNode, query: string, course = "all", all = false): Found {
  const words = keywords(query);
  const grid = root.querySelector(".tile-grid");
  if (!grid) return { shown: 0, by: "name", more: 0, elsewhere: 0 };
  const tiles = [...grid.querySelectorAll<HTMLElement>(".tile")].map((el) => {
    const title = (el.querySelector(".tile-title")?.textContent ?? "").toLowerCase();
    const uses = (el.dataset.uses ?? "").toLowerCase();
    return {
      el,
      inCourse: course === "all" || el.classList.contains(`course-${course}`),
      name: words.every((w) => title.includes(w)),
      uses: !!uses && uses.split("|").some((u) => words.every((w) => u.includes(w))),
      mix: !!uses && words.every((w) => title.includes(w) || uses.includes(w)),
    };
  });
  const pick = (list: typeof tiles): { by: Found["by"]; hits: Set<HTMLElement>; more: number } => {
    const names = list.filter((t) => t.name);
    const uses = list.filter((t) => t.uses && !t.name);
    if (names.length) return { by: "name", hits: new Set((all ? [...names, ...uses] : names).map((t) => t.el)), more: words.length ? uses.length : 0 };
    if (uses.length) return { by: "uses", hits: new Set(uses.map((t) => t.el)), more: 0 };
    return { by: "mix", hits: new Set(list.filter((t) => t.mix).map((t) => t.el)), more: 0 };
  };
  const { by, hits, more } = pick(tiles.filter((t) => t.inCourse));
  // The tiles of other courses are hidden by the CSS; they follow the words as well, so this is right whichever goes first.
  tiles.forEach((t) => (t.el.style.display = hits.has(t.el) || (!t.inCourse && !words.length) ? "" : "none"));
  grid.classList.toggle("is-searching", words.length > 0);
  return { shown: hits.size, by, more, elsewhere: hits.size || course === "all" ? 0 : pick(tiles).hits.size };
}
