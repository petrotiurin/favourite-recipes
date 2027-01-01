// The last delivery's use-by dates for a signed-in editor to freeze, unfreeze or re-date (docs/use-by.md), as the use-by page (src/islands/UseBy.tsx), a
// recipe's sheet (RecipeDates.tsx) and the home page's "Use first" line show them. Edits stay in this browser (localStorage, per delivery) until Save
// sends them to the backend's /use-by in one request; until the site redeploys, the saving browser shows what it saved. No zod: a browser module.
import { dayLabel, useByOrder, useByState, type UseByEntry } from "../../shared/use-by-state.ts";
import { load, save } from "./shopping-state.ts";

/** One item of the delivery as the build wrote it: catalogue id and name, and its entry in use-by.json. */
export interface UseByRow {
  id: string;
  name: string;
  use_by: string;
  frozen?: true;
}
/** What the page hands the islands. */
export interface UseByProps {
  delivered: string;
  rows: UseByRow[];
  /** Identifies this build's dates: what the browser keeps belongs to one version. */
  version: string;
}
/** id -> what the item is now, where it differs from the build (saved from here, or not saved yet). */
export type UseByEntries = Record<string, UseByEntry>;

export interface UseByLocal {
  /** Saved from this browser, not deployed yet. */
  saved: UseByEntries;
  /** Not saved yet. */
  draft: UseByEntries;
}

export const useByKeys = (version: string) => ({ saved: `use-by-saved:${version}`, draft: `use-by-draft:${version}` });

const entryOf = (row: UseByRow): UseByEntry => ({ use_by: row.use_by, ...(row.frozen ? { frozen: true as const } : {}) });
export const sameEntry = (a: UseByEntry | undefined, b: UseByEntry | undefined): boolean => !!a && !!b && a.use_by === b.use_by && !!a.frozen === !!b.frozen;

/** The item as the server has it, as far as this browser knows: what it saved, else the build's. */
export const savedEntry = (row: UseByRow, local: UseByLocal): UseByEntry => local.saved[row.id] ?? entryOf(row);
/** The item as the page shows it: the unsaved edit, else the saved one. */
export const shownEntry = (row: UseByRow, local: UseByLocal): UseByEntry => local.draft[row.id] ?? savedEntry(row, local);

/** The ids with an unsaved change. */
export const changedIds = (rows: readonly UseByRow[], local: UseByLocal): string[] => rows.filter((r) => local.draft[r.id] && !sameEntry(local.draft[r.id], savedEntry(r, local))).map((r) => r.id);

/** The rows in order (soonest first, frozen last), each with what it shows and its state today. */
export function tabRows(rows: readonly UseByRow[], local: UseByLocal, today: string | null) {
  const changed = new Set(changedIds(rows, local));
  return useByOrder(rows.map((row) => ({ row, name: row.name, entry: shownEntry(row, local), changed: changed.has(row.id) }))).map((r) => ({
    ...r,
    state: today ? useByState(r.entry, today) : null,
  }));
}

/** The home page's "Use first" line, as saved, without what only recipes made already needed (`made`, madeItems): the three that go off soonest, then how many are past their date ("Milk today, Eggs Sat 2 Jan. 3 past their date"). */
export function useFirstWords(rows: readonly UseByRow[], local: UseByLocal, today: string, made: ReadonlySet<string> = new Set()): string {
  const fresh = useByOrder(rows.map((row) => ({ id: row.id, name: row.name, entry: savedEntry(row, local) }))).filter((r) => !r.entry.frozen);
  const dated = fresh.filter((r) => !made.has(r.id));
  if (!dated.length && fresh.length) return "Nothing left: it's all in recipes you've made";
  if (!dated.length) return "Everything with a date is in the freezer";
  const past = dated.filter((r) => r.entry.use_by < today).length;
  const next = dated.slice(past, past + 3).map((r) => `${r.name} ${dayLabel(r.entry.use_by, today).replace(/^(Today|Tomorrow)$/, (w) => w.toLowerCase())}`);
  return [next.join(", "), past ? `${past} past ${past === 1 ? "its" : "their"} date` : ""].filter(Boolean).join(". ");
}

/** A new edit: dropped again when it is back to what the server has. */
export function withEdit(rows: readonly UseByRow[], local: UseByLocal, id: string, entry: UseByEntry): UseByLocal {
  const row = rows.find((r) => r.id === id);
  if (!row) return local;
  const draft = { ...local.draft };
  if (sameEntry(entry, savedEntry(row, local))) delete draft[id];
  else draft[id] = entry.frozen ? { use_by: entry.use_by, frozen: true } : { use_by: entry.use_by };
  return { ...local, draft };
}

/** What Save sends: each changed item as it should be, with `base`, the use-by the server had as far as this page knows. */
export function savePayload(rows: readonly UseByRow[], local: UseByLocal): { item: string; use_by: string; frozen: boolean; base: string }[] {
  const ids = new Set(changedIds(rows, local));
  return rows.filter((r) => ids.has(r.id)).map((r) => ({ item: r.id, use_by: local.draft[r.id].use_by, frozen: !!local.draft[r.id].frozen, base: savedEntry(r, local).use_by }));
}

/** After a Save: the changes become saved (kept until the site redeploys with them), nothing is left unsaved. */
export function afterSave(rows: readonly UseByRow[], local: UseByLocal): UseByLocal {
  const saved = { ...local.saved };
  for (const id of changedIds(rows, local)) saved[id] = local.draft[id];
  return { saved, draft: {} };
}

/** What this browser kept for these dates (dropping what it kept for older builds). */
export function loadUseByLocal(props: UseByProps): UseByLocal {
  const keys = useByKeys(props.version);
  try {
    const mine = Object.values(keys);
    for (const k of Object.keys(localStorage)) if (/^use-by-(saved|draft):/.test(k) && !mine.includes(k)) localStorage.removeItem(k);
  } catch {
    /* nothing kept */
  }
  const ids = new Set(props.rows.map((r) => r.id));
  const clean = (e: UseByEntries | null): UseByEntries => Object.fromEntries(Object.entries(e && typeof e === "object" ? e : {}).filter(([id, v]) => ids.has(id) && typeof v?.use_by === "string"));
  return { saved: clean(load<UseByEntries | null>(keys.saved, null)), draft: clean(load<UseByEntries | null>(keys.draft, null)) };
}

/** Keeps the edits for this build (an empty part is removed). */
export function saveUseByLocal(version: string, local: UseByLocal): void {
  const keys = useByKeys(version);
  save(keys.saved, Object.keys(local.saved).length ? local.saved : undefined);
  save(keys.draft, Object.keys(local.draft).length ? local.draft : undefined);
}
