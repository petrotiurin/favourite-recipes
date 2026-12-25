// Reading recipe photos in the background (docs/parallel-photo-reading.md 2.5, 2.6): a lightweight queue in Postgres (`photo_reads`, one row per
// photo, supabase/migrations/*_photo_reads.sql) drained by short-lived "drainers" started with background() (Vercel waitUntil). No new service
// and no long-running worker:
//   enqueue      one row per photo, then a drainer
//   drain        once the quiet period has passed, claims every queued photo of the conversation as one lot (claim_photo_reads) and processes it:
//                the decision model groups the lot's photos (with the conversation's recent earlier photos, for continuations) into recipes
//                (lib/photo-grouper.ts), then the reader reads each changed group ONCE, at most CHAT_VISION_CONCURRENCY at a time, and every
//                photo stores its group's read. When the conversation is idle (nothing queued or reading) it claims the report
//                (claim_photo_report: exactly one drainer gets it) and reports
//   report       runs the checks (a dry run of create_recipe, duplicates in the household tray and the book), lists the pairs to ask the user
//                about, stores a note from the site (an `event` message) and starts the follow-up turn
//   kick         from the panel's polling: restarts work an instance left behind (an expired lease, a report never made, a follow-up never run)
// Everything here is server-side; the main chat model only ever sees the text report.
import { randomUUID, timingSafeEqual } from "node:crypto";
import { config } from "./config.ts";
import { rest, q, clock, appendEvent, unhandledEvents, conversationById, lockHeld } from "./chat-store.ts";
import { downloadUpload, dataUrl } from "./chat-uploads.ts";
import { readPhotos, fieldsFromRead, findDuplicate, photoLabel, lacks, ReaderError, readerConfigured } from "./photo-reader.ts";
import { unusedIngredients } from "./recipe-format.ts";
import { askSame, groupingImage, groupPhotos, pairsToAsk, GroupingError, ASK_FROM } from "./photo-grouper.ts";
import type { ReaderErrorKind } from "./types/photos.ts";
import { PHOTO_READER_PROMPT_VERSION } from "./photo-reader-prompt.ts";
import { background } from "./background.ts";
import { startTrace } from "./langfuse.ts";
import { userEmail } from "./auth.ts";
import { errorMessage } from "./errors.ts";
import type { Caller } from "./types/common.ts";
import type { PhotoReadRow, PhotoNumber } from "./types/rows.ts";
import type { TrayItemOf } from "./types/tray.ts";
import type { Corrections, DryRun, EnqueueInput, OriginOption, PhotoGroup, PhotoPair, PhotoRead, PhotoStatus, ReadFields, ReadingEntry, ReportMeta, TrayRecipe, BookRecipeNames } from "./types/photos.ts";

export const MAX_UNREPORTED = 30; // photos per conversation not reported yet
export const MAX_ATTEMPTS = 2;
export const DRAIN_BUDGET_MS = 200_000; // a drainer stops claiming after this and hands over to a fresh one (Vercel stops a function at 300s)
const SLOT_WAIT_MS = 1500; // queued photos another drainer is about to take: look again after this
/** Earlier photos (already read) sent to the grouping model with a lot, so a new photo can carry on an older recipe. Their groups come whole. */
export const CONTEXT_PHOTOS = 8;
const CLAIM_CAP = 10_000; // a lot is every queued photo of the conversation; reads are limited per drainer instead (CHAT_VISION_CONCURRENCY)
const KICK_THROTTLE_MS = 10_000;
// A lease must outlast the work it covers, or a kick hands the same work to a second drainer (double spend, a second note): a lot is one
// grouping call plus reads of up to two calls each (no structured output -> forced tool), in rounds of CHAT_VISION_CONCURRENCY; a report runs
// the checks.
const lotLeaseMs = () => Math.max(config.chatVisionLeaseMs, config.chatGroupingTimeoutMs + 4 * config.chatVisionTimeoutMs + 30_000);
const reportLeaseMs = () => Math.max(config.chatVisionLeaseMs, 120_000);
export const deps = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) }; // tests can make waiting instant

// --- the table ----------------------------------------------------------------------------------------------------------------------

export async function readsOf(conversationId: string): Promise<PhotoReadRow[]> {
  return (await rest<PhotoReadRow[]>("photo_reads", { query: q({ select: "*", conversation_id: `eq.${conversationId}`, order: "n.asc" }) })) || [];
}

async function patchRead(id: string, patch: Partial<PhotoReadRow>, extra: Record<string, string> = {}) {
  return rest<PhotoReadRow[]>("photo_reads", { method: "PATCH", prefer: "return=representation", query: q({ id: `eq.${id}`, ...extra }), body: patch });
}

/** Photos being read or waiting, across the household: [{ user_id, name, conversation_id }]. For the tray's "Reading 3 photos · Sam". */
export async function householdReading() {
  return (await rest<Pick<PhotoReadRow, "user_id" | "name" | "conversation_id">[]>("photo_reads", { query: q({ select: "user_id,name,conversation_id", status: "in.(queued,reading)" }) })) || [];
}

/** The tray strip's entries: [{ name, count, mine }], one per editor with photos still being read. */
export async function readingEntries(userId: string | undefined): Promise<ReadingEntry[]> {
  const by = new Map<string, ReadingEntry>();
  for (const r of await householdReading().catch(() => [])) {
    const e = by.get(r.user_id) || { name: r.name || "Someone", count: 0, mine: r.user_id === userId };
    e.count++;
    by.set(r.user_id, e);
  }
  return [...by.values()].sort((a, b) => Number(b.mine) - Number(a.mine));
}

/** Counts for one conversation: { total, queued, reading, read, failed, skipped, unreported, newestAt, active }. */
export function statusOf(rows: Pick<PhotoReadRow, "status" | "reported_at" | "created_at">[]): PhotoStatus {
  const count = (s: PhotoReadRow["status"]) => rows.filter((r) => r.status === s).length;
  const st = { total: rows.length, queued: count("queued"), reading: count("reading"), read: count("read"), failed: count("failed"), skipped: count("skipped") };
  const unreported = rows.filter((r) => (r.status === "read" || r.status === "failed") && !r.reported_at).length;
  const newestAt = rows.reduce((t, r) => Math.max(t, Date.parse(r.created_at) || 0), 0);
  return { ...st, unreported, newestAt, active: st.queued + st.reading > 0 || unreported > 0 };
}

export async function photoStatus(conversationId: string): Promise<PhotoStatus> {
  return statusOf(await readsOf(conversationId));
}

/** "[photos still being read: 4 of 6]" for the turn's note while reading, plus photos that were attached but never handed to the reader. */
export function progressNote(rows: Pick<PhotoReadRow, "path" | "status" | "reported_at">[], photos: PhotoNumber[] = []): string {
  const lines: string[] = [];
  const pending = rows.filter((r) => r.status === "queued" || r.status === "reading").length;
  const batch = rows.filter((r) => r.status !== "skipped" && (!r.reported_at || r.status === "queued" || r.status === "reading"));
  if (pending) lines.push(`[photos still being read: ${batch.length - pending} of ${batch.length} done. The result arrives as a note from the site: don't say they are read, and don't call read_recipe_photos for them again.]`);
  const queued = new Set(rows.map((r) => r.path));
  const never = photos.filter((p) => !queued.has(p.path));
  if (never.length) lines.push(`Photos the user attached that haven't been sent to the photo reader yet: ${never.map((p) => `photo-${p.n}`).join(", ")}. Call read_recipe_photos to read them.`);
  return lines.join("\n");
}

// --- enqueue ------------------------------------------------------------------------------------------------------------------------

/**
 * Queues photos ([{ n, path }]) of a conversation for reading and starts a drainer. Photos already queued are skipped (unique per conversation
 * and path). Returns { queued: rows, refused: n (over the 30-unreported limit), status }.
 */
export async function enqueuePhotos({ conversationId, caller, photos, origin }: EnqueueInput) {
  if (caller?.role !== "editor" || !caller.userId) throw new Error("Refusing to queue photos: only an editor may");
  const rows = await readsOf(conversationId);
  const have = new Set(rows.map((r) => r.path));
  const fresh = photos.filter((p) => !have.has(p.path) && /^[0-9a-f-]{36}\/[0-9a-f-]{36}\.jpg$/i.test(p.path) && p.path.startsWith(`${conversationId}/`));
  const room = Math.max(0, MAX_UNREPORTED - rows.filter((r) => r.status !== "skipped" && !r.reported_at).length);
  const take = fresh.slice(0, room);
  let queued: PhotoReadRow[] = [];
  if (take.length) {
    queued = (await rest<PhotoReadRow[]>("photo_reads", {
      method: "POST",
      prefer: "return=representation,resolution=ignore-duplicates",
      query: q({ on_conflict: "conversation_id,path" }),
      body: take.map((p) => ({ conversation_id: conversationId, user_id: caller.userId, name: nameOf(caller.email), n: p.n, path: p.path, created_at: new Date(clock.now()).toISOString() })),
    })) || [];
    startDrainer(conversationId, { origin });
  }
  return { queued, refused: fresh.length - take.length, status: statusOf([...rows, ...queued]) };
}

const nameOf = (email: string | null | undefined): string => String(email || "").split("@")[0].split(/[._+-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || "Someone";

// --- draining -----------------------------------------------------------------------------------------------------------------------

/** Starts a drainer for the conversation: in a fresh function run through the internal route when it can, else here in the background. */
export function startDrainer(conversationId: string, { origin, fresh = false }: OriginOption & { fresh?: boolean } = {}) {
  if (fresh && internalReachable(origin)) {
    return background(async () => {
      if (!(await internalCall("internal/drain", { conversation_id: conversationId }, origin))) await drain(conversationId, { origin });
    });
  }
  return background(() => drain(conversationId, { origin }));
}

/** Claims, reads and reports until the conversation's queue is empty (see the top of this file). Never throws. */
export async function drain(conversationId: string, { origin, startedAt = clock.now() }: OriginOption & { startedAt?: number } = {}) {
  try {
    for (;;) {
      if (clock.now() - startedAt > DRAIN_BUDGET_MS) {
        startDrainer(conversationId, { origin, fresh: true });
        return;
      }
      const st = await photoStatus(conversationId);
      if (st.queued) {
        // the quiet period: photos sent a few seconds apart, in one message or several, are grouped together
        const settle = st.newestAt + config.chatVisionSettleMs - clock.now();
        if (settle > 0) {
          await deps.sleep(Math.min(settle, 5000));
          continue;
        }
        const lot = (await rest<PhotoReadRow[]>("rpc/claim_photo_reads", { method: "POST", body: { p_conversation: conversationId, p_max: MAX_UNREPORTED, p_cap: CLAIM_CAP, p_lease_ms: lotLeaseMs(), p_max_attempts: MAX_ATTEMPTS } })) || [];
        if (lot.length) await processLot(conversationId, lot);
        else await deps.sleep(SLOT_WAIT_MS);
        continue;
      }
      if (st.reading) {
        // a lot is being processed, or its drainer died: a claim of nothing puts expired leases back on the queue (or fails them)
        await rest("rpc/claim_photo_reads", { method: "POST", body: { p_conversation: conversationId, p_max: 0, p_cap: CLAIM_CAP, p_lease_ms: lotLeaseMs(), p_max_attempts: MAX_ATTEMPTS } });
        const after = await photoStatus(conversationId);
        if (after.queued) continue;
        if (after.reading) return; // another drainer is working on it (it reports)
        st.unreported = after.unreported;
      }
      if (!st.unreported) return; // nothing to report
      const wait = st.newestAt + config.chatVisionSettleMs - clock.now();
      // a turn of this chat is running (usually the one that sent the photos): report after it, so the note comes after its reply and the
      // follow-up isn't refused by the lock
      const convo = await conversationById(conversationId);
      if (lockHeld(convo)) {
        await deps.sleep(2000);
        continue;
      }
      if (wait > 0) {
        await deps.sleep(Math.min(wait, 5000)); // the quiet period: photos sent a few seconds apart go into one report
        continue;
      }
      const lot = (await rest<PhotoReadRow[]>("rpc/claim_photo_report", { method: "POST", body: { p_conversation: conversationId, p_lease_ms: reportLeaseMs() } })) || [];
      if (!lot.length) return; // someone else is reporting
      await report(conversationId, lot, { origin });
      // photos queued while the report was being built wait for the next one
      const after = await photoStatus(conversationId);
      if (!(after.queued || after.reading || after.unreported)) return;
    }
  } catch (err) {
    console.error(`Photo drainer for a conversation failed: ${errorMessage(err)}`);
  }
}

const FRIENDLY: Partial<Record<ReaderErrorKind, string>> = { timeout: "it took too long to read", unparseable: "the reader's answer didn't make sense", refused: "the reader refused it", missing: "the photo is gone", "out-of-credit": "the photo reader is out of credit", "not-configured": "photo reading isn't set up" };
const friendly = (err: unknown): string => (err instanceof ReaderError ? FRIENDLY[err.kind] || "the reader failed" : "something went wrong reading it");

const friendlyGrouping = (err: unknown): string =>
  err instanceof GroupingError ? (err.kind === "out-of-credit" ? "the photo grouping model is out of credit" : err.kind === "timeout" ? "grouping the photos took too long" : "the photo grouping model failed") : "something went wrong grouping it";

/** Runs fn over items with at most `limit` at a time; resolves the results in order (each a value or the error it threw). */
async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<({ ok: true; value: R } | { ok: false; error: unknown })[]> {
  const out: ({ ok: true; value: R } | { ok: false; error: unknown })[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { ok: true, value: await fn(items[i]) };
      } catch (error) {
        out[i] = { ok: false, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** Back on the queue for one more try (a transient failure, attempts left), else failed with a reason the report can give. */
async function failLot(rows: PhotoReadRow[], err: unknown, reason: string) {
  for (const row of rows) {
    const retry = (err instanceof ReaderError || err instanceof GroupingError ? err.transient : true) && row.attempts < MAX_ATTEMPTS;
    await patchRead(row.id, { status: retry ? "queued" : "failed", error: reason, lease_until: null }, { status: "eq.reading" }).catch((e: unknown) => console.error("Storing a failed read failed:", errorMessage(e)));
  }
}

/**
 * Processes a claimed lot (docs/parallel-photo-reading.md 2.2): the decision model groups the lot's photos, together with the conversation's
 * recent earlier photos, into recipes; each group with a photo of the lot is read once (all its photos in one call), and every member stores
 * the group's read. A photo the grouping or its read fails is retried once, then reported as unreadable. Never throws. Exported for tests.
 */
export async function processLot(conversationId: string, lot: PhotoReadRow[]) {
  const lotIds = new Set(lot.map((r) => r.id));
  const rows = await readsOf(conversationId);
  const fresh = rows.filter((r) => lotIds.has(r.id) && r.status === "reading");
  if (!fresh.length) return;
  const trace = startTrace({ name: "photo lot", model: config.chatVisionModel, sessionId: conversationId, userId: fresh[0].user_id, tags: ["editor", "photos"], version: PHOTO_READER_PROMPT_VERSION, metadata: { model: config.chatVisionModel, grouping: config.chatGroupingModel }, input: `photos ${fresh.map((r) => r.n).join(", ")}` });
  // earlier photos already read: the latest CONTEXT_PHOTOS of them, each with its whole group
  const earlier = rows.filter((r) => !lotIds.has(r.id) && r.status === "read" && r.result);
  const recent = new Set(earlier.slice(-CONTEXT_PHOTOS).map((r) => r.n));
  const keep = new Set<number>();
  for (const r of earlier) if (recent.has(r.n)) for (const m of r.group_id ? r.group_id.split("+").map(Number) : [r.n]) keep.add(m);
  let context = earlier.filter((r) => keep.has(r.n));
  // the photos themselves
  const bytes = new Map<number, Buffer>();
  const gone: PhotoReadRow[] = [];
  try {
    await Promise.all(
      [...context, ...fresh].map(async (r) => {
        const b = await downloadUpload(r.path);
        if (b) bytes.set(r.n, b);
        else if (lotIds.has(r.id)) gone.push(r);
      })
    );
  } catch (err) {
    console.warn(`Downloading photos failed: ${errorMessage(err)}`);
    await failLot(fresh, err, "something went wrong reading it");
    trace.finish("failed: download");
    return;
  }
  for (const r of gone) await patchRead(r.id, { status: "failed", error: FRIENDLY.missing, lease_until: null }, { status: "eq.reading" });
  context = context.filter((r) => bytes.has(r.n));
  // a context group missing a photo can't be re-read whole: leave such groups out
  context = context.filter((r) => (r.group_id ? r.group_id.split("+").map(Number) : [r.n]).every((m) => bytes.has(m)));
  const live = fresh.filter((r) => bytes.has(r.n));
  if (!live.length) return trace.finish("failed: photos gone");
  const all = [...context, ...live].sort((x, y) => x.n - y.n);
  const freshNs = new Set(live.map((r) => r.n));

  // 1. group: one decision call, a question for every pair with a photo of the lot in it
  const positions: [number, number][] = [];
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if (freshNs.has(all[i].n) || freshNs.has(all[j].n)) positions.push([i + 1, j + 1]);
  const same = new Map<number, Record<string, number>>(all.map((r) => [r.n, { ...(freshNs.has(r.n) ? {} : r.same || {}) }]));
  try {
    const images = await Promise.all(all.map((r) => groupingImage(bytes.get(r.n)!))); // every photo in `all` has its bytes
    const probs = await askSame(images, positions, { trace });
    for (const [i, j] of positions) same.get(all[j - 1].n)![String(all[i - 1].n)] = probs.get(`${i}_${j}`)!; // askSame answers every pair or throws
  } catch (err) {
    console.warn(`Grouping photos ${[...freshNs].join(", ")} failed (${err instanceof GroupingError ? err.kind : "error"}): ${errorMessage(err)}`);
    await failLot(live, err, friendlyGrouping(err));
    return trace.finish(`failed: ${friendlyGrouping(err)}`);
  }
  const { groups, pairs } = groupPhotos(all.map((r) => ({ n: r.n, fresh: freshNs.has(r.n), group_id: r.group_id, same: same.get(r.n) ?? null, joined_to: r.joined_to, split_from: r.split_from, split_from_prev: r.split_from_prev })));
  trace.event({ name: "photo-groups", metadata: { groups: groups.map((g) => g.id), pairs } });

  // 2. read each group that has a photo of the lot: once, all its photos in one call
  const changed = groups.filter((g) => g.members.some((n) => freshNs.has(n)));
  const byN = new Map(all.map((r) => [r.n, r]));
  const results = await pool(changed, config.chatVisionConcurrency, (g) =>
    readPhotos(g.members.map((n) => dataUrl(bytes.get(n)!)), { consecutive: g.members.length > 1, trace, name: `photo read ${g.id}` }) // members are photos of `all`
  );
  const now = new Date(clock.now()).toISOString();
  const done = new Set<number>();
  for (const [gi, g] of changed.entries()) {
    const out = results[gi];
    if (!out.ok) {
      const err = out.error;
      if (!(err instanceof ReaderError)) console.error(`Reading photos ${g.id} failed: ${errorMessage(err)}`);
      else console.warn(`Reading photos ${g.id} failed (${err.kind}): ${err.message}`);
      await failLot(g.members.flatMap((n) => (freshNs.has(n) ? (byN.get(n) ?? []) : [])), err, friendly(err));
      continue;
    }
    for (const n of g.members) {
      const r = byN.get(n);
      if (!r) continue;
      done.add(n);
      const patch: Partial<PhotoReadRow> = { result: out.value.read, group_id: g.id, recipe: null, same: same.get(n) ?? null };
      if (freshNs.has(n)) await patchRead(r.id, { ...patch, status: "read", lease_until: null, read_at: now, error: null }, { status: "eq.reading" });
      else await patchRead(r.id, patch); // an earlier recipe a new photo carries on: read again with it (the report says so)
    }
  }
  // earlier photos whose answers changed but whose group didn't (a fresh photo before them in picked order, after a correction)
  for (const r of context) if (!done.has(r.n) && JSON.stringify(same.get(r.n) || {}) !== JSON.stringify(r.same || {})) await patchRead(r.id, { same: same.get(r.n) ?? null });
  trace.finish(changed.map((g, i) => `${photoLabel(g.members)}: ${results[i].ok ? "read" : "failed"}`).join("; "));
}

// --- the report ---------------------------------------------------------------------------------------------------------------------

const quote = (s: unknown, max = 60): string => JSON.stringify(String(s || "").replace(/\s+/g, " ").trim().slice(0, max));
const ingNames = (fields: ReadFields): string[] => fields.ingredients.map((i) => i.name);

/** The household tray's new recipes, for the duplicate check: [{ id, title, ingredients, added_by }]. */
async function trayRecipes(): Promise<TrayRecipe[]> {
  const { loadTray } = await import("./tray.ts");
  const tray = await loadTray().catch(() => null);
  return (tray?.items || []).filter((i): i is TrayItemOf<"new"> => i.kind === "new").map((i) => ({ id: i.id, title: i.op.title, ingredients: (i.op.ingredients || []).map((x) => x.name), added_by: i.added_by?.name || "Someone" }));
}

async function bookRecipes(): Promise<BookRecipeNames[]> {
  const { recipeIngredients } = await import("./recipes.ts");
  return (await recipeIngredients().catch(() => [])).map((r) => ({ slug: r.slug, title: r.title, ingredients: r.ingredients }));
}

/** A dry run of create_recipe for a read recipe, against the repo as it is: null when it would pass, else the problem. */
export async function dryRunCheck(fields: ReadFields, caller: Caller): Promise<DryRun> {
  const { ChangeSet } = await import("./github.ts");
  const { slugify } = await import("./recipe-format.ts");
  const { runOperation } = await import("./operations.ts");
  const { warmReads } = await import("./tray.ts");
  const slug = slugify(fields.title);
  if (!slug) return "no title";
  try {
    const cs = new ChangeSet(await warmReads());
    cs.write(`images/recipes/${slug}.jpg`, Buffer.from("check"));
    const r = await runOperation({ action: "create_recipe", ...fields, image: { uploaded: true }, week: "next" }, cs, caller);
    return { warnings: r.warnings || [] };
  } catch (err) {
    return { error: errorMessage(err).replace(/^[^\n]*rejected:\n- /, "").replace(/\n- /g, "; ").replace(/\n/g, " ").slice(0, 240) };
  }
}

const hasRead = (r: PhotoReadRow | undefined): r is PhotoReadRow & { result: PhotoRead } => !!r?.result;

/**
 * Builds and stores the report for the claimed photos (`lot`, read already): each group with a photo of the lot (and the earlier photos it
 * carries on), the checks, the pairs to ask about, the note. Then sets reported_at and starts the follow-up turn. Exported for tests.
 */
export async function report(conversationId: string, lot: PhotoReadRow[], { origin }: OriginOption = {}) {
  const rows = await readsOf(conversationId);
  const byN = new Map<number, PhotoReadRow>(rows.map((r) => [r.n, r]));
  const newIds = new Set(lot.map((r) => r.id));
  const isNew = (n: number) => newIds.has(byN.get(n)?.id ?? "");
  const owner = rows[0]?.user_id;
  const convo = await conversationById(conversationId);
  const email = convo ? await userEmail(convo.user_id) : null;
  const editor = !!email && config.shoppingEditors.includes(email);
  const { makeCaller } = await import("./tools.ts");
  const caller = convo && editor ? makeCaller({ role: "editor", email, userId: convo.user_id, ip: "server" }) : null;
  const trace = startTrace({ name: "photo report", sessionId: conversationId, userId: owner, tags: ["editor", "photos"], version: PHOTO_READER_PROMPT_VERSION, input: `photos ${lot.map((r) => r.n).join(", ")}` });

  // the groups as they were read; only those with a photo of this lot are reported (the rest is unchanged and reported already)
  const live = rows.filter(hasRead).filter((r) => r.status === "read");
  const groupMap = new Map<string, number[]>();
  for (const r of live) {
    const id = r.group_id || String(r.n);
    groupMap.set(id, [...(groupMap.get(id) ?? []), r.n]);
  }
  const groups: PhotoGroup[] = [...groupMap.entries()].map(([id, members]) => ({ id, members: members.sort((x, y) => x - y) })).sort((x, y) => x.members[0] - y.members[0]);
  const groupLabel = (n: number) => photoLabel(groups.find((g) => g.members.includes(n))?.members ?? [n]);
  const asks = pairsToAsk(live.map((r) => ({ n: r.n, group_id: r.group_id, same: r.same, joined_to: r.joined_to, split_from: r.split_from, split_from_prev: r.split_from_prev, isNew: isNew(r.n) })));
  const pairs: PhotoPair[] = [];
  for (const r of live) {
    for (const [an, p] of Object.entries(r.same || {})) {
      const a = Number(an);
      if (!byN.has(a) || !(isNew(a) || isNew(r.n))) continue;
      const together = groupLabel(a) === groupLabel(r.n);
      pairs.push({ a, b: r.n, p, decision: together ? (p < ASK_FROM ? "conflict" : "joined") : p >= ASK_FROM ? "unsure" : "separate" });
    }
  }
  const [tray, book] = await Promise.all([trayRecipes(), bookRecipes()]);
  const lines: string[] = [];
  const meta: ReportMeta = { pairs, duplicates: [], groups: [] };
  const counts = { ok: 0, check: 0 };
  const why = { duplicate: 0, unsure: 0, unreadable: 0, incomplete: 0, mixed: 0, problem: 0 };
  const dupTitles: string[] = [];
  const newNs = lot.map((r) => r.n).sort((a, b) => a - b);
  lines.push(`new since last time: ${newNs.length === 1 ? `photo-${newNs[0]}` : `photo-${newNs[0]} to photo-${newNs[newNs.length - 1]}`}${newNs.length > 1 && newNs[newNs.length - 1] - newNs[0] + 1 !== newNs.length ? ` (${newNs.map((n) => `photo-${n}`).join(", ")})` : ""}`);
  const seenThisLot: { label: string; title: string; ingredients: string[] }[] = [];
  const changed = groups.filter((g) => g.members.some(isNew));
  for (const g of changed) {
    const members = g.members;
    const label = photoLabel(members);
    const read = byN.get(members[0])?.result as PhotoRead; // every member of a group is a read row
    const carries = members.length > 1 && members.some((n) => !isNew(n)) ? ` (${members.filter(isNew).map((n) => `photo-${n}`).join(", ")} carries on ${members.filter((n) => !isNew(n)).map((n) => `photo-${n}`).join(", ")})` : "";
    const together = members.length > 1 ? ": read together" : "";
    const stagedIds = [...new Set(members.map((n) => byN.get(n)?.tray_item_id).filter((id): id is string => !!id))];
    if (read.kind === "dish") {
      lines.push(`${label}: a photo of a dish, not a recipe${read.dish_description ? ` (${quote(read.dish_description, 120)})` : ""}. You can't see it, so don't guess which recipe it belongs to and don't offer that as a chip; mention it once, and use it as a recipe's photo (photo_from_attachment: ${members[0]}) only when the user names the recipe.`);
      continue;
    }
    if (read.kind === "other") {
      lines.push(`${label}: not a recipe${read.unreadable ? ` (${quote(read.unreadable, 80)})` : ""}.`);
      counts.check++;
      why.unreadable++;
      continue;
    }
    const { fields, estimated, missing } = fieldsFromRead(read);
    const bits = [`${quote(fields.title || "(no title)")}`, `serves ${fields.serves}${estimated.includes("serves") ? " (estimated)" : ""}`, `${fields.calories} kcal${estimated.includes("calories") ? " (estimated)" : ""}`, `${fields.total_mins} min${estimated.includes("total_mins") ? " (estimated)" : ""}`];
    let status = "ok";
    let unused: string[] = [];
    if (read.mixed_recipes) status = "may mix two recipes: ask the user which of these photos belong together (then join or split)";
    else if (missing.length) status = `incomplete: no ${missing.join(", no ")}`;
    else if ((unused = unusedIngredients(fields.ingredients, fields.instructions)).length)
      status = `incomplete: no step uses ${unused.map((n) => quote(n, 40)).join(", ")} (the method is probably cut off or a step is missing)`;
    else if (caller) {
      const check = await dryRunCheck(fields, caller);
      if (typeof check !== "string" && check.error) status = `problem: ${check.error}`;
    }
    const dup = findDuplicate({ title: fields.title, ingredients: ingNames(fields) }, { tray, book, skipIds: stagedIds });
    const inLot = seenThisLot.find((o) => findDuplicate({ title: fields.title, ingredients: ingNames(fields) }, { book: [{ slug: o.label, title: o.title, ingredients: o.ingredients }] }).match);
    meta.duplicates.push({ photos: label, checks: dup.checks.filter((c) => c.title > 0 || c.ingredients > 0).slice(0, 12), match: dup.match });
    if (dup.match?.kind === "tray") bits.push(`looks like ${quote(dup.match.title)} already in the tray (added by ${dup.match.added_by})`);
    else if (dup.match?.kind === "book") bits.push(`looks like ${quote(dup.match.title)} already in the book (${dup.match.slug})`);
    else if (inLot) bits.push(`looks like ${inLot.label} in this lot`);
    if (stagedIds.length) bits.push(members.length > 1 ? "replaces its card" : "already staged");
    lines.push(`${label}${carries}${together}: ${bits.join(" · ")} · ${status}`);
    if (status === "ok" && !dup.match && !inLot) counts.ok++;
    else {
      counts.check++;
      if (dup.match || inLot) {
        why.duplicate++;
        dupTitles.push(fields.title || label);
      }
      else if (status.startsWith("incomplete")) why.incomplete++;
      else if (status.startsWith("may mix")) why.mixed++;
      else why.problem++; // read fine, but the dry run found something to fix
    }
    seenThisLot.push({ label, title: fields.title, ingredients: ingNames(fields) });
    meta.groups.push({ photos: label, status, estimated });
  }
  for (const r of lot.filter((x) => x.status === "failed")) {
    lines.push(`photo-${r.n}: couldn't be read (${r.error || "the reader failed"}). Ask the user for a clearer photo or the text.`);
    counts.check++;
    why.unreadable++;
  }
  const unsure = asks.filter((x) => x.kind === "unsure");
  const conflicts = asks.filter((x) => x.kind === "conflict");
  const readOf = (n: number) => byN.get(n)?.result;
  lines.push(`unsure: ${unsure.length ? unsure.map((x) => `photo-${x.a} and photo-${x.b} may be one recipe (${lacks(readOf(x.a), groupLabel(x.a))}; ${lacks(readOf(x.b), groupLabel(x.b))})`).join("; ") : "none"}`);
  if (conflicts.length) lines.push(`check: ${conflicts.map((x) => `photo-${x.a} and photo-${x.b} were read as one recipe (${groupLabel(x.a)}) but may be different recipes`).join("; ")}`);
  counts.check += unsure.length + conflicts.length;
  why.unsure += unsure.length + conflicts.length;
  const earlier = rows.filter((r) => r.reported_at && !newIds.has(r.id) && r.status !== "skipped");
  if (earlier.length) {
    const staged = earlier.filter((r) => r.tray_item_id).length;
    const failed = earlier.filter((r) => r.status === "failed").map((r) => `photo-${r.n}`);
    lines.push(`earlier: ${earlier.length} photo${earlier.length === 1 ? "" : "s"} (photo-${earlier[0].n} to photo-${earlier[earlier.length - 1].n}), ${staged} staged${failed.length ? `, unreadable: ${failed.join(", ")}` : ""}`);
  }
  lines.push(
    "What to do now: stage every recipe marked ok straight away with stage_create_recipe({ from_photo: \"photo-N\", next_week: true }) (one call each; pass only fields the user changed; next_week: false instead when the user asked for these to go only into the book). Don't stage likely duplicates: say who already added them (stage with keep_both: true only if the user says to add theirs anyway). Don't ask about the unsure pairs or the ones to check: the site shows a card under your reply with those photos side by side and every recipe's photos, where the user answers and fixes the grouping (if there are any, say in a few words that a couple of photos need a look on the card below). Ask about the unreadable, incomplete or mixed photos with ask_user. For an incomplete one, say what is missing (e.g. which ingredients no step uses) and offer to fill the gaps yourself or to wait for a clearer or fuller photo (chips like \"I'll send a better photo\" / \"Fill in the gaps\"); never stage it with the gap unmentioned, and if you fill the gaps, stage it with your steps added (stage_create_recipe with from_photo and the full instructions) and say which steps you wrote. Then one short line on what was added."
  );
  const recipes = meta.groups.length;
  // the panel's status line says what "to check" is, in plain words
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const checks = [
    why.duplicate && `${dupTitles.slice(0, 2).join(", ")}${dupTitles.length > 2 ? ` and ${dupTitles.length - 2} more` : ""} already added`,
    why.unsure && plural(why.unsure, "pair that may be one recipe", "pairs that may be one recipe"),
    why.incomplete && plural(why.incomplete, "incomplete", "incomplete"),
    why.mixed && plural(why.mixed, "may mix two recipes", "may mix two recipes"),
    why.problem && plural(why.problem, "needs a fix", "need a fix"),
    why.unreadable && plural(why.unreadable, "unreadable", "unreadable"),
  ].filter(Boolean);
  const summary = `Photos read: ${plural(recipes, "recipe", "recipes")}${checks.length ? ` · ${checks.join(" · ")}` : ""}`;
  const content = `photos read.\n${lines.join("\n")}`;

  const eventId = await appendEvent(conversationId, { content, summary, kind: "photos", photos: newNs }); // the photos the groups card covers
  // only rows still holding this report's lease: a correction made meanwhile cleared it, and that photo comes back in the next report
  await rest("photo_reads", { method: "PATCH", query: q({ id: `in.(${[...newIds].join(",")})`, report_lease_until: "not.is.null" }), body: { reported_at: new Date(clock.now()).toISOString(), report_lease_until: null } });
  trace.event({ name: "photo-report", metadata: meta });
  trace.finish(summary, { report: content });
  if (caller) startFollowUp(eventId, { origin });
  else console.warn("Photo report stored as a note only: the conversation's owner isn't an editor (any more)");
  return { eventId, content, summary, meta };
}

// --- corrections: join, split, skip -------------------------------------------------------------------------------------------------

/**
 * The user's corrections ("3 and 4 are one recipe", "2 and 5 are different", "skip photo 4"): stored on the rows, and the photos of every group
 * they touch go back on the queue, so they are grouped (the user's word wins) and read again, and come back in the next report. Returns lines
 * for the model.
 */
export async function applyCorrections(conversationId: string, { join = [], split = [], skip = [], remember = [] }: Corrections, { caller, origin }: OriginOption & { caller?: Caller | null } = {}) {
  const rows = await readsOf(conversationId);
  const byN = new Map<number, PhotoReadRow>(rows.map((r) => [r.n, r]));
  const lines: string[] = [];
  const touched = new Map<string, Partial<PhotoReadRow>>(); // id -> patch
  const touch = (r: PhotoReadRow, patch: Partial<PhotoReadRow> = {}) => touched.set(r.id, { ...(touched.get(r.id) || {}), ...patch });
  const groupOf = (r: PhotoReadRow): number[] => (r.group_id ? r.group_id.split("+").map(Number) : [r.n]);
  const regrouped = new Set<PhotoReadRow>(); // rows whose grouping the user changed: their old cards no longer match what they are
  for (const g of join) {
    const ns = [...new Set(g)].sort((a, b) => a - b);
    const missing = ns.filter((n) => !byN.has(n) || byN.get(n)?.status === "skipped");
    if (ns.length < 2 || missing.length) {
      lines.push(`Can't join ${ns.map((n) => `photo-${n}`).join(" and ")}: ${missing.length ? `${missing.map((n) => `photo-${n}`).join(", ")} isn't a photo being read in this chat` : "give at least two photos"}.`);
      continue;
    }
    const joined = ns.flatMap((n) => byN.get(n) ?? []); // none is missing here
    joined.forEach((r, i) => touch(r, i ? { joined_to: ns[i - 1], split_from_prev: false, split_from: (touched.get(r.id)?.split_from ?? r.split_from ?? []).filter((m) => !ns.includes(m)) } : {}));
    for (const r of joined) {
      for (const m of groupOf(r)) {
        const x = byN.get(m);
        if (x) regrouped.add(x);
      }
    }
    lines.push(`Joining ${ns.map((n) => `photo-${n}`).join(" + ")}: they are read again together.`);
  }
  for (const pair of split) {
    const [a, b] = [...new Set(pair)].sort((x, y) => x - y);
    if (b === undefined) {
      lines.push(`Can't split photo-${a} from itself: give two different photos.`);
      continue;
    }
    const ra = byN.get(a);
    const rb = byN.get(b);
    if (!ra || !rb) {
      lines.push(`Can't split photo-${a} and photo-${b}: not photos in this chat.`);
      continue;
    }
    for (const n of [...groupOf(ra), ...groupOf(rb)]) {
      const r = byN.get(n);
      if (r) touch(r);
    }
    const splitFrom = touched.get(rb.id)?.split_from ?? rb.split_from ?? [];
    touch(rb, { ...(rb.joined_to === a ? { joined_to: null } : {}), split_from: [...new Set([...splitFrom, a])] });
    for (const n of [...groupOf(ra), ...groupOf(rb)]) {
      const r = byN.get(n);
      if (r) regrouped.add(r);
    }
    lines.push(`photo-${a} and photo-${b} are now separate recipes.`);
  }
  for (const r of regrouped) touch(r); // every photo of a group the user changed is grouped and read again
  const { dropItem, loadTray } = await import("./tray.ts");
  const trayIds = new Set(((await loadTray().catch(() => null))?.items || []).map((i) => i.id));
  // A join or split makes the cards staged from those photos wrong (two halves of one recipe, or one card for two): they come out of the tray now,
  // whatever the re-read finds, so the tray never keeps both the old cards and the new one.
  const oldCards = [...new Set([...regrouped].map((r) => r.tray_item_id).filter((id): id is string => !!id && trayIds.has(id)))];
  if (oldCards.length && caller) {
    for (const id of oldCards) await dropItem(id, caller).catch(() => null);
    for (const r of regrouped) if (r.tray_item_id) touch(r, { tray_item_id: null });
    lines.push(`Took ${oldCards.length === 1 ? "their earlier card" : `their ${oldCards.length} earlier cards`} out of the tray; the new read replaces ${oldCards.length === 1 ? "it" : "them"}.`);
  }
  for (const n of [...new Set(skip)]) {
    const r = byN.get(n);
    if (!r) {
      lines.push(`There is no photo-${n} in this chat.`);
      continue;
    }
    // the photos read together with it are grouped and read again without it
    for (const m of groupOf(r)) {
      const neighbour = byN.get(m);
      if (neighbour && m !== n) touch(neighbour);
    }
    touch(r, { status: "skipped", lease_until: null, group_id: null, reported_at: null });
    let dropped = "";
    if (r.tray_item_id && trayIds.has(r.tray_item_id) && caller) {
      await dropItem(r.tray_item_id, caller).catch(() => null);
      dropped = " Its card was taken out of the tray.";
    }
    lines.push(`Skipped photo-${n}.${dropped}`);
  }
  for (const [id, patch] of touched) {
    const r = rows.find((x) => x.id === id);
    // a read (or failed) photo goes back on the queue, to be grouped and read again; a queued or reading one keeps its status (it is being
    // grouped already: the corrections count from its next lot); a skipped one stays skipped
    const requeue = patch.status !== "skipped" && (r?.status === "read" || r?.status === "failed");
    await patchRead(id, { ...patch, ...(requeue ? { status: "queued", attempts: 0, lease_until: null, error: null, reported_at: null, report_lease_until: null } : {}) });
  }
  // "two recipes" about photos that are already apart: kept so they're never asked or joined again, with nothing read again
  for (const pair of remember) {
    const [a, b] = [...new Set(pair)].sort((x, y) => x - y);
    const rb = b === undefined ? undefined : byN.get(b);
    if (!rb || !byN.has(a) || touched.has(rb.id)) continue;
    const splitFrom = rb.split_from ?? [];
    if (!splitFrom.includes(a)) await patchRead(rb.id, { split_from: [...splitFrom, a] });
  }
  if (touched.size) startDrainer(conversationId, { origin });
  return lines;
}

// --- kicking, and the follow-up turn ------------------------------------------------------------------------------------------------

const lastKick = new Map<string, number>();
/**
 * Called by the panel's polling: restarts what a dead instance left behind. A drainer for photos queued a while ago, an expired lease or a report
 * that never came; the follow-up for a note no turn picked up. Throttled per conversation; never throws.
 */
export async function kick(conversationId: string, { origin, force = false }: OriginOption & { force?: boolean } = {}) {
  const now = clock.now();
  if (!force && now - (lastKick.get(conversationId) || 0) < KICK_THROTTLE_MS) return;
  lastKick.set(conversationId, now);
  try {
    const rows = await readsOf(conversationId);
    // Only work nobody is doing: a live lease (a read or a report in progress) means a drainer is alive, and a running turn means the drainer is
    // waiting for it on purpose. Photos waiting for a free slot while others are being read are normal, not stuck.
    const old = (r: PhotoReadRow, ms: number) => now - (Date.parse(r.created_at) || 0) > ms;
    const st = statusOf(rows);
    const convo = await conversationById(conversationId);
    const busyTurn = lockHeld(convo, now);
    const liveRead = rows.some((r) => r.status === "reading" && Date.parse(r.lease_until ?? "") > now);
    const liveReport = rows.some((r) => !r.reported_at && Date.parse(r.report_lease_until ?? "") > now);
    const stuck =
      rows.some((r) => r.status === "reading" && Date.parse(r.lease_until ?? "") < now) ||
      (!liveRead && rows.some((r) => r.status === "queued" && old(r, 30_000))) ||
      (!busyTurn && !liveReport && st.unreported && !st.queued && !st.reading && now - st.newestAt > config.chatVisionSettleMs + 20_000);
    if (stuck) startDrainer(conversationId, { origin });
    const events = await unhandledEvents(conversationId);
    if (events.length && now - Date.parse(events[0].created_at) > 30_000 && convo && !busyTurn) startFollowUp(events[0].id, { origin });
  } catch (err) {
    console.error("Kicking the photo queue failed:", errorMessage(err));
  }
}

/** Hands a note to a follow-up turn: through the internal route (its own function run and time limit) when it can, else in this function. */
export function startFollowUp(eventId: string, { origin }: OriginOption = {}) {
  return background(async () => {
    if (internalReachable(origin) && (await internalCall("internal/continue", { event_id: eventId }, origin))) return;
    const { runFollowUp } = await import("./follow-up.ts");
    await runFollowUp(eventId, { origin });
  });
}

// The secret only ever goes to CHAT_INTERNAL_URL, never to a host taken from a request's headers; without it the work runs in this function.
const internalBase = () => config.chatInternalUrl || "";
export const internalReachable = (_origin?: string) => !!config.chatInternalSecret && !!internalBase();

/** POSTs to one of the server's own internal routes; true when it was accepted. */
export async function internalCall(route: string, body: Record<string, unknown>, origin?: string): Promise<boolean> {
  try {
    const res = await fetch(`${internalBase()}/chat/${route}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Chat-Internal-Secret": config.chatInternalSecret }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    if (res.ok) return true;
    console.error(`The internal route ${route} answered ${res.status}`);
  } catch (err) {
    console.error(`The internal route ${route} couldn't be reached: ${errorMessage(err)}`);
  }
  return false;
}

/** Is this the server's own secret? (constant time; refuses everything when no secret is set) */
export function internalSecretOk(given: unknown): boolean {
  const want = config.chatInternalSecret;
  if (!want || typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export { readerConfigured, randomUUID };
