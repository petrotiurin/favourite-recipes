// One Save from a page to our backend (/stocktake, /servings, /use-by): the signed-in editor's token, JSON in and out, and the errors in plain words.
// An expired sign-in opens the sign-in sheet; whatever was being saved stays where it was.
import { auth } from "./auth.ts";

export type SaveResult<T> = { ok: true; body: T } | { ok: false; error: string | null };

export async function saveTo<T extends object>(api: string, body: unknown): Promise<SaveResult<T>> {
  try {
    const token = await auth.getAccessToken();
    if (!token) {
      auth.sessionExpired("Your sign-in has expired. Sign in again to save; your changes are kept.");
      return { ok: false, error: null };
    }
    const res = await fetch(api, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const answer = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (res.ok) return { ok: true, body: answer };
    if (res.status === 401) {
      auth.sessionExpired(answer.error || "Sign in again to save; your changes are kept.");
      return { ok: false, error: null };
    }
    return { ok: false, error: answer.error || "Saving failed. Try again." };
  } catch {
    return { ok: false, error: "Couldn't reach the server. Check your connection and try again." };
  }
}
