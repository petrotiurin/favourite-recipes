// What the home page's list is narrowed to: the words in the search box, the course and, with both, the recipes that only use it. A store shared by the
// islands around the list (Search, ListCount, ListEmpty). It is kept in the page's history entry (not in the address: what someone types stays out
// of analytics), so Back, a reload and "All recipes" bring the list back as it was left.
import { signal } from "@preact/signals";
import { filterTiles, keywords, type Found } from "./tile-filter.ts";

export interface ListState {
  q: string;
  course: string;
  all: boolean;
}
const EMPTY: ListState = { q: "", course: "all", all: false };

export const list = signal<ListState>(EMPTY);
export const found = signal<Found | null>(null);
export const isNarrowed = (s: ListState): boolean => s.course !== "all" || keywords(s.q).length > 0;

const input = (doc: Document) => doc.getElementById("recipe-search") as HTMLInputElement | null;
const radio = (doc: Document, course: string) => doc.getElementById(`filter-${course}`) as HTMLInputElement | null;

/** The list as the history entry has it, or null. */
function saved(): ListState | null {
  const s = (history.state as { list?: Partial<ListState> } | null)?.list;
  return s && typeof s.q === "string" && typeof s.course === "string" ? { q: s.q, course: s.course, all: s.all === true } : null;
}

/** Puts a state into a page's controls and tiles: the page on the screen, or one about to be swapped in. */
function apply(doc: Document, s: ListState): Found {
  const box = input(doc);
  if (box && box.value !== s.q) box.value = s.q;
  const pick = radio(doc, s.course);
  if (pick && !pick.checked) pick.checked = true;
  return filterTiles(doc, s.q, s.course, s.all);
}

export function setList(change: Partial<ListState>): void {
  const next = { ...list.value, ...change };
  if (next.q !== list.value.q && change.all === undefined) next.all = false; // another search
  list.value = next;
  found.value = apply(document, next);
  try {
    history.replaceState({ ...history.state, list: isNarrowed(next) ? next : undefined }, "");
  } catch {
    /* Safari refuses more than 100 in 30 seconds; the next change is kept again */
  }
}

/** The home page is on the screen: start from what its history entry has, else from what the controls hold (typed early, or put back by the browser). */
export function startList(): () => void {
  const checked = document.querySelector<HTMLInputElement>(".filter-input:checked");
  const s = saved() ?? { q: input(document)?.value ?? "", course: checked?.id.replace("filter-", "") ?? "all", all: false };
  list.value = s;
  found.value = apply(document, s);
  const onPick = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.classList?.contains("filter-input")) setList({ course: t.id.replace("filter-", "") });
  };
  document.addEventListener("change", onPick);
  return () => document.removeEventListener("change", onPick);
}

/** Going Back to the home page: the incoming page is narrowed before it is shown, so it never flashes the whole book (once per tab, Layout.astro). */
export function keepListOnBack(): void {
  document.addEventListener("astro:before-swap", (e) => {
    const ev = e as Event & { newDocument: Document; navigationType: string };
    const s = ev.navigationType === "traverse" ? saved() : null;
    if (s && input(ev.newDocument)) apply(ev.newDocument, s);
  });
}
