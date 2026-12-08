// A tiny in-memory cache for reads from GitHub (the recipe index behind search_recipes and the chat catalogue).
// Per serverless instance, short-lived, and cleared whenever this instance commits, so it never hides our own writes.
export const CACHE_TTL_MS = 60_000;

const entries = new Map<string, { at: number; value: Promise<unknown> }>(); // key -> { at, value }

/** Returns the cached value for key if it is younger than ttl, else runs load() (concurrent callers share one load). */
export async function cached<T>(key: string, load: () => Promise<T>, { ttl = CACHE_TTL_MS, now = Date.now }: { ttl?: number; now?: () => number } = {}): Promise<T> {
  const hit = entries.get(key);
  if (hit && now() - hit.at < ttl) return hit.value as Promise<T>;
  const value = load();
  entries.set(key, { at: now(), value });
  try {
    return await value;
  } catch (err) {
    if (entries.get(key)?.value === value) entries.delete(key); // never cache a failure
    throw err;
  }
}

/** Drops one key (a writer on this instance knows its cached read is now wrong). */
export const forget = (key: string) => entries.delete(key);

const onClear: (() => void)[] = [];
/** Other short-lived read caches (the branch snapshot in lib/github.ts) register here so one clearCache() drops them all. */
export const registerClear = (fn: () => void) => onClear.push(fn);

export function clearCache() {
  entries.clear();
  for (const fn of onClear) fn();
}
