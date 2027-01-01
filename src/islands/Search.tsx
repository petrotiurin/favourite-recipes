// The home page's search box (`client:load`): what is typed narrows the recipe tiles by name, or by ingredient (src/lib/tile-filter.ts). The box is
// written at build time; the tiles are the page's own (Tile.astro). What the list is narrowed to, the course filter included, is the store
// src/lib/recipe-list.ts, which this island starts. The chat reads the box by its id (#recipe-search).
import { useLayoutEffect } from "preact/hooks";
import { setList, startList } from "../lib/recipe-list.ts";
import Icon from "./Icon.tsx";

export default function Search() {
  // The box isn't controlled, so text typed before this loaded (or put back by the browser on Back) stays; the store picks it up.
  useLayoutEffect(startList, []);
  return (
    <label class="search">
      <Icon name="search" />
      <span class="sr-only">Search recipes</span>
      <input
        type="search"
        id="recipe-search"
        class="search-input"
        placeholder="Search recipes"
        autocomplete="off"
        onInput={(e) => setList({ q: e.currentTarget.value })}
      />
    </label>
  );
}
