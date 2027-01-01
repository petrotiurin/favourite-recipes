// Back undoes the last thing (design.md): with a sheet, an enlarged photo or (on a phone) the chat open, Back closes it and the page stays.
// Each open layer has a history entry of its own on top of the page's, for the same address, whose state lists the open layers (`layers`). Opening
// or closing a layer only changes `open`; `sync` then makes the history match, so closing with a button takes its entry away too, and the next
// Back leaves the page as it should. The ClientRouter would answer a Back between two entries of one page by loading that page again, so a popstate
// that is only about layers is kept from it (this listener is added first: Layout.astro).
// Also here: "All recipes" on a recipe opened from the home page is that same Back, so the list is as it was left (`from` in the history state).

interface Layer {
  id: string;
  close: () => void;
}
type State = { index?: number; layers?: string[]; from?: string } & Record<string, unknown>;

const open: Layer[] = [];
let counter = 0;
/** A Back of our own is on its way (it takes away the entries of layers that were closed on the page). */
let going = false;
let queued = false;
let shown = ""; // the page on the screen: at a popstate `location` is already the next one

const state = (): State => (history.state as State | null) ?? {};
const layersOf = (s: State | null): string[] => (Array.isArray(s?.layers) ? s.layers : []);
/** How many layers two lists share from the bottom. */
function shared(a: string[], b: string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

function sync(): void {
  queued = false;
  if (going) return;
  const have = layersOf(state());
  const want = open.map((l) => l.id);
  const keep = shared(have, want);
  if (have.length > keep) {
    going = true;
    history.go(keep - have.length);
    // No popstate came (the entry was not there to go back to): carry on without it.
    setTimeout(() => (going = false), 1000);
    return;
  }
  for (let n = keep + 1; n <= want.length; n++) {
    const s = state();
    history.pushState({ ...s, index: (s.index ?? 0) + 1, layers: want.slice(0, n) }, "");
  }
}
function queueSync(): void {
  if (queued) return;
  queued = true;
  queueMicrotask(sync);
}

/** Something opened over the page: Back calls `close` and stays. Returns what to call when it has closed, however it was closed. */
export function openLayer(close: () => void): () => void {
  startBack();
  const layer: Layer = { id: `${Date.now().toString(36)}-${++counter}`, close };
  open.push(layer);
  queueSync();
  return () => {
    const i = open.indexOf(layer);
    if (i === -1) return;
    open.splice(i, 1);
    queueSync();
  };
}

// A browser may take focus away after going between two entries of one page: what had it last gets it back, unless a tap took it.
let lastFocus: HTMLElement | null = null;
function keepFocus(): void {
  requestAnimationFrame(() => {
    if (document.activeElement === document.body && lastFocus?.isConnected) lastFocus.focus({ preventScroll: true });
  });
}

function onPopState(ev: PopStateEvent): void {
  const layers = layersOf(ev.state as State | null);
  const samePage = location.pathname === shown;
  if (going && samePage) {
    going = false;
    ev.stopImmediatePropagation();
    keepFocus();
    queueSync(); // what opened or closed meanwhile
    return;
  }
  const keep = shared(layers, open.map((l) => l.id));
  const closing = open.splice(keep).reverse();
  closing.forEach((l) => l.close());
  if (!samePage) return; // another page: the ClientRouter's
  if (closing.length || layers.length) {
    ev.stopImmediatePropagation();
    keepFocus();
    queueSync(); // Forward to a layer that is closed comes straight back
  }
}

const isPlainClick = (e: MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.defaultPrevented;
/** "/x/" and "/x/index.html" are one page. */
export const pagePath = (path: string): string => path.replace(/\/index\.html$/, "/");

function onClick(e: MouseEvent): void {
  const link = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
  if (!link || !isPlainClick(e) || link.target === "_blank" || link.origin !== location.origin) return;
  const s = state();
  if (link.classList.contains("back-link") && s.from && !layersOf(s).length && pagePath(link.pathname) === s.from) {
    e.preventDefault(); // the ClientRouter leaves it alone then
    history.back();
    return;
  }
  // A link in an open layer (the chat): the new page takes the place of the layer's entry, or Back would have to go through it.
  if (layersOf(s).length) link.dataset.astroHistory = "replace";
  else if (link.dataset.astroHistory) delete link.dataset.astroHistory;
}

let started = false;
/** Listens once per tab (src/components/Layout.astro). */
export function startBack(): void {
  if (started) return;
  started = true;
  shown = location.pathname;
  window.addEventListener("popstate", onPopState, { capture: true });
  document.addEventListener("click", onClick, { capture: true });
  document.addEventListener("focusin", (e) => (lastFocus = e.target as HTMLElement));
  document.addEventListener("pointerdown", () => (lastFocus = null), { capture: true });
  let from: string | null = null;
  document.addEventListener("astro:before-swap", (e) => {
    const ev = e as Event & { from: URL; navigationType: string };
    from = ev.navigationType === "traverse" ? null : pagePath(ev.from.pathname);
  });
  document.addEventListener("astro:after-swap", () => {
    shown = location.pathname;
    if (from) history.replaceState({ ...state(), from }, "");
    from = null;
    queueSync(); // a layer that stayed open (the chat) gets its entry on the new page
  });
  queueSync(); // reloaded on a layer's entry: the layer is gone, so is its entry
}
