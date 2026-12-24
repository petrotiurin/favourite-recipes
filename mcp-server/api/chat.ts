import { config, assertChatConfigured, warnSharedKeys } from "../lib/config.ts";
import { verifyUser } from "../lib/auth.ts";
import type { VerifiedUser } from "../lib/auth.ts";
import { makeCaller } from "../lib/tools.ts";
import { checkRateLimit, checkPanelLimit, clientIp, hashIp, authBlocked, recordAuthFailure } from "../lib/rate-limit.ts";
import { runChat, sanitizeMessages, ChatError, MAX_USER_CHARS } from "../lib/chat.ts";
import { UserError } from "../lib/recipes.ts";
import { PROMPT_VERSION } from "../lib/chat-prompt.ts";
import { startTrace, setScore, deleteScore } from "../lib/langfuse.ts";
import { loadTray, keepTrayView, trayView, trayAction, trayNote, dropItem, regeneratePhoto, startFinalise, settleFinalise, trayEvent, stageOp, finaliseState, markReviewed, plansNextWeek } from "../lib/tray.ts";
import { optionalCard, parseOptionalAnswers, optionalAnswersText, optionalOpen, optionalLine } from "../lib/optional-review.ts";
import { recipeSummaries } from "../lib/recipes.ts";
import { thisWeeksDrafts, switchCard, parseAnswers, answersText, stageReview, reviewOpen, isPromoteIt } from "../lib/draft-review.ts";
import { openPhotoGroups, parsePhotoAnswers, applyPhotoAnswers, cardForNotes } from "../lib/photo-groups.ts";
import { answersText as photoAnswersText, type PhotoGroupAnswers, type PhotoGroupsCard } from "../../shared/photo-groups.ts";
import { chatEnabled, publicChatEnabled, DISABLED_BODY, SIGNIN_BODY } from "../lib/chat-switch.ts";
import { errorName, isRecord } from "../lib/chat-ui.ts";
import { errorMessage } from "../lib/errors.ts";
import type { Caller } from "../lib/types/common.ts";
import type { OptionalItem } from "../lib/types/shopping.ts";
import type { Conversation, Feedback, MessageUi, ModelMessage, PhotoNumber, PhotoReadRow, StoredMessage, StoredRow, StoredUserMessage } from "../lib/types/rows.ts";
import type { Attachment, ChatEvent, ChatEventDataMap, ChatEventName, HistoryMessage, PageState, Refusal, Reply, RequestBody, Suggestion, TurnMessage } from "../lib/types/chat.ts";
import { isNotYet, isJustAdd, promoteQuestionOpen, NOT_YET_REPLY, JUST_ADD_REPLY } from "../lib/shortcuts.ts";
import { applyPlan, pagesLive, PlanError } from "../lib/plan-apply.ts";
import { unmeasuredLine } from "../lib/shopping-list.ts";
import { sanitizeUploads, storeUploads, signedUploadUrl, removeConversationUploads, sweepOrphans, isUploadPath, UploadError, MAX_IMAGES } from "../lib/chat-uploads.ts";
import { trayCount } from "../lib/tray-store.ts";
import { background } from "../lib/background.ts";
import { readsOf, statusOf, progressNote, enqueuePhotos, readingEntries, kick, drain, internalSecretOk } from "../lib/photo-queue.ts";
import { runFollowUp, afterTurn, TURN_LOCK_MS } from "../lib/follow-up.ts";
import {
  postAssistantMessage,
  storeConfigured,
  isUuid,
  newId,
  listConversations,
  getConversation,
  createConversation,
  deleteConversation,
  getMessages,
  appendMessages,
  lastAssistantRow,
  setFeedback,
  historyForModel,
  withPhotoNotes,
  photoList,
  setTitle,
  takeTurnLock,
  claimEvents,
  unhandledEvents,
  lockHeld,
  lastReply,
  messagesForPanel,
  endedTurns,
  titleFrom,
  expiresAt,
} from "../lib/chat-store.ts";

// The site's chat widget (templates/chat.js) talks to this function. Routes (all under /chat, see vercel.json):
//   POST   /chat                      one chat turn, streamed as Server-Sent Events (below). An editor may add `images` (up to 4 data URLs, re-encoded
//                                     and stored server-side); anyone else sending images gets a 403
//   GET    /chat/me                   who the server thinks the caller is: { role: "public" | "editor", signedIn, email?, last_reply?, tray?: { count } } (the last two for editors)
//   GET    /chat/conversations        an editor's own chats (title, last updated, when each expires)
//   GET    /chat/conversations/:id    one of them, as the panel shows it
//   DELETE /chat/conversations/:id    delete one
//   POST   /chat/feedback             an editor's thumbs up / down on a turn (a Langfuse score)
//   GET    /chat/plan                 the household's plan tray as the panel draws it (editors only, household-wide)
//   DELETE /chat/plan/items/:id       drop one tray item (and its staged photo)
//   POST   /chat/plan/items/:id/photo "New photo": remake a staged item's photo
//   POST   /chat/plan/apply           Save: commit the whole tray (or one item: { item_id }, "Save now") in ONE commit. A button a person taps,
//                                     never a model tool: the token and EDITORS are checked afresh on this request
//   GET    /chat/status?slugs=a,b     which of these recipe pages are live yet (a HEAD to the Pages URL, server-side), for "Publishing…"
//   POST   /chat { action: "finalise" } the Finalise list button: a fixed request to the agent (editors only)
//   POST   /chat { action: "review_drafts", answers: { slug: "liked" | "remove" | "keep" }, conversation_id }
//                                     "Start the week" on the week switch card (an answer for EVERY draft of this week, else 400): the server
//                                     stages the switch with the answers on it (no model), then the model
//                                     builds the shopping list if one is needed. Only while that card is the open question of the chat
//   POST   /chat { action: "photo_groups", answers: { pairs: { "3-5": "same" | "two" }, moves: { "5": 3 | "new" | "skip" } }, conversation_id }
//                                     Done on the photo groups card (lib/photo-groups.ts): the answers become join / split / skip corrections
//                                     (no model); the photos that changed are read again and reported. Only while that card is open
//   POST   /chat/uploads              one photo, uploaded as soon as it is picked ({ image: data URL, conversation_id? }): checked and re-encoded like
//                                     `images`, stored, answered with { path, conversation_id } (a new conversation is made for a first message).
//                                     The message then sends `image_paths` (picked order) instead of the photos themselves
//   POST   /chat/internal/continue    the server's own follow-up turn for a note from the site ({ event_id }); POST /chat/internal/drain a fresh
//                                     photo drainer ({ conversation_id }). Both need the X-Chat-Internal-Secret header (CHAT_INTERNAL_SECRET),
//                                     take nothing else from the request (no role, no user, no message) and answer 202 at once
// Photos (docs/parallel-photo-reading.md): the main model never sees them. read_recipe_photos queues them; a separate reader reads them in the
// background; the report arrives as an `event` message and a follow-up turn. Every turn holds the conversation's turn lock (409 { busy } while
// another turn of it runs).
// Who the caller is is decided once from a verified Supabase token (design 4.1), never from the body:
//   no Authorization header                       -> a visitor ("public")
//   valid token, email in EDITORS                 -> an editor
//   valid token, email not in EDITORS             -> a visitor (the panel says the account can't edit)
//   bad or expired token                          -> 401 (never downgraded to visitor: the client refreshes or signs in again)
// A visitor's turn sends { messages: [{ role, content }], page } (their history lives in their browser, so it is untrusted and
// reduced to plain text). An editor's turn sends { conversation_id?, message, page } and NEVER history: the server owns it
// (Supabase tables conversations / messages), so nobody can forge an earlier tool result. Another user's conversation is a 404.
//
// Turn events:
//   event: meta         data: { conversation_id, turn_id }   editors only, first: the ids the client needs
//   event: text         data: { delta }
//   event: status       data: { text }        what the bot is doing, in plain words
//   event: suggestions  data: { replies }     tappable suggested replies: strings, or { label, url } chips that open a site page
//   event: question     data: { question, options, multi }   ask_user: solid answer chips; the tapped answer is the next message
//   event: review       data: { drafts, moving, leaving }     the week switch card: an answer per draft of this week, then Start the week
//   event: tray         data: { added }                       the plan tray changed: the panel reloads it
//   event: cards        data: { cards }       recipe cards built from our own data (show_recipes)
//   event: navigation   data: { label, url }  a button that opens one site page (offer_navigation); never navigates by itself
//   event: title        data: { conversation_id, title }     editors only, when a new chat got its title
//   event: photos       data: { numbers }                     editors only: the numbers of the photos on this message (photo-7…), for the badges
//   event: done         data: { suggestions }
//   event: error        data: { message }     safe to show the visitor

export const STILL_WORKING_MS = 15_000;
const MAX_BODY_BYTES = 100_000;
const MAX_EDITOR_BODY_BYTES = 4_300_000; // an editor's message may carry photos (Vercel allows 4.5 MB bodies)
const MAX_UPLOAD_BODY_BYTES = 4_300_000; // one photo per /chat/uploads request
const originOf = (request: Request): string => {
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host");
  return config.chatInternalUrl || (host ? `https://${host}` : new URL(request.url).origin);
};
const FEEDBACK_REASONS = ["Wrong recipe", "Didn't do what I asked", "Wrong amounts", "Too slow", "Something else"];

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  if (origin !== new URL(config.siteUrl).origin) return { Vary: "Origin" };
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

export function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

/** The sub-path after /chat: "" | "me" | "conversations" | "conversations/<id>" | "feedback". Vercel's rewrite passes it as ?route=. */
function routeOf(request: Request): string {
  const url = new URL(request.url);
  const q = url.searchParams.get("route");
  if (q !== null) return q.replace(/^\/+|\/+$/g, "");
  return url.pathname.replace(/^\/(?:api\/)?chat\/?/, "").replace(/\/+$/, "");
}

/** The page context the client reports, reduced to plain values (the server re-resolves anything that matters). */
function pageFrom(raw: unknown): PageState {
  if (!isRecord(raw)) return {};
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);
  return {
    page: str(raw.page, 30),
    slug: str(raw.slug, 120),
    servings: typeof raw.servings === "number" && Number.isInteger(raw.servings) ? raw.servings : undefined,
    filter: str(raw.filter, 30),
    search: str(raw.search, 200),
    dismissed: raw.dismissed === true,
  };
}

/** A verified token's owner: Supabase always gives an id. */
type SignedIn = Omit<VerifiedUser, "userId" | "error"> & { userId: string };

/** { user } (null for a visitor with no token; { email, userId, isEditor } for a valid token) or { refusal: { status, error } }. */
type Who = { user: SignedIn | null; refusal?: undefined } | { user?: undefined; refusal: Refusal };

async function whoIs(request: Request): Promise<Who> {
  if (!request.headers.get("authorization")) return { user: null };
  const ip = clientIp(request);
  // A visitor that keeps presenting bad tokens is stopped before we ask Supabase again (it counts failures per address).
  if (authBlocked(ip)) return { refusal: { status: 429, error: "Too many failed sign-in attempts. Try again in a while." } };
  const user = await verifyUser(request);
  if (user.error !== undefined) {
    if (user.status === 401) await recordAuthFailure(ip);
    return { refusal: { status: user.status, error: user.error } };
  }
  if (user.userId === undefined) return { refusal: { status: 401, error: "Your sign-in has expired. Sign in again." } };
  return { user: { email: user.email, userId: user.userId, isEditor: user.isEditor } };
}

/** The request's body: JSON text read as a bag of unknowns (anything that isn't an object reads as empty). */
const bodyOf = (parsed: unknown): RequestBody => (isRecord(parsed) ? parsed : {});

export async function GET(request: Request) {
  const headers = { ...corsHeaders(request), "Cache-Control": "no-store" };
  const reply: Reply = (body, status = 200, extra = {}) => Response.json(body, { status, headers: { ...headers, ...extra } });
  const route = routeOf(request);
  if (!chatEnabled()) return reply(DISABLED_BODY, 503); // switched off: before any auth, model, GitHub or Supabase work

  if (route === "me") {
    const who = await whoIs(request);
    if (who.refusal) return reply({ error: who.refusal.error }, who.refusal.status);
    const user = who.user;
    let last: Awaited<ReturnType<typeof lastReply>> = null;
    let count: number | null = null;
    // Editors only: a visitor, or an account that can't edit, never makes us read the database here.
    if (user?.isEditor && storeConfigured()) {
      [last, count] = await Promise.all([
        lastReply(user.userId).catch(() => null), // the bubble's dot on a new page
        trayCount().catch(() => null), // the tray strip's loading state, while GET /chat/plan is on its way
      ]);
    }
    return reply({ role: user?.isEditor ? "editor" : "public", signedIn: !!user, public_enabled: publicChatEnabled(), ...(user ? { email: user.email } : {}), ...(last ? { last_reply: last } : {}), ...(count === null ? {} : { tray: { count } }) });
  }
  if (route === "conversations" || route.startsWith("conversations/")) {
    const editor = await requireEditor(request, reply);
    if (editor.response) return editor.response;
    const id = route.slice("conversations/".length);
    try {
      if (route === "conversations") {
        const conversations = await listConversations(editor.userId);
        background(() => sweepOrphans()); // photos of expired chats (throttled, never throws)
        return reply({ conversations });
      }
      const convo = await getConversation(id, editor.userId);
      if (!convo) return reply({ error: "That chat isn't available." }, 404);
      const rows = await getMessages(convo.id);
      const messages = messagesForPanel(rows);
      for (const m of messages) {
        if (m.role !== "user" || !m.images || !m.photo_numbers) continue;
        const urls = await Promise.all(m.images.map((p) => signedUploadUrl(p)));
        m.photo_numbers = m.photo_numbers.filter((_, i) => urls[i]); // a photo that's gone keeps its number for the others
        m.images = urls.filter((u): u is string => !!u);
      }
      const reads = await readsOf(convo.id).catch(() => []);
      const st = statusOf(reads);
      const pendingNotes = await unhandledEvents(convo.id).catch(() => []);
      // a note waiting for its follow-up counts for 10 minutes; one that can never be handed over (its owner left EDITORS) doesn't keep the panel polling
      const fresh = pendingNotes.filter((e) => Date.now() - Date.parse(e.created_at) < 10 * 60_000);
      const followUp = fresh.length > 0 || (lockHeld(convo) && String(convo.turn_lock_id || "").startsWith("f:"));
      if (st.active || pendingNotes.length) background(() => kick(convo.id, { origin: originOf(request) })); // restarts what a dead instance left behind
      return reply({
        id: convo.id,
        title: convo.title || "New chat",
        expires_at: expiresAt(convo.updated_at),
        messages,
        ended_turns: endedTurns(rows),
        last_reply_at: convo.last_reply_at || null,
        photos: { total: st.total, read: st.read + st.failed, reading: st.queued + st.reading, active: st.active, follow_up: followUp },
      });
    } catch (err) {
      console.error("Loading chats failed:", errorMessage(err));
      return reply({ error: "Couldn't load your chats. Try again in a moment." }, 502);
    }
  }
  if (route === "plan") {
    const editor = await requireEditor(request, reply, { limited: true });
    if (editor.response) return editor.response;
    try {
      const caller = editorCaller(editor, request);
      const tray = await loadTray();
      const [view, reading] = await Promise.all([trayView(tray, caller), readingEntries(editor.userId)]);
      return reply({ tray: view, reading });
    } catch (err) {
      console.error("Loading the tray failed:", errorMessage(err));
      return reply({ error: "Couldn't load the tray. Try again in a moment." }, 502);
    }
  }
  if (route === "status") {
    const editor = await requireEditor(request, reply, { limited: true });
    if (editor.response) return editor.response;
    const slugs = (new URL(request.url).searchParams.get("slugs") || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 8);
    return reply({ live: await pagesLive(slugs) });
  }
  return reply({ error: "Not found" }, 404);
}

const editorCaller = (editor: { email: string; userId: string }, request: Request): Caller => makeCaller({ role: "editor", email: editor.email, userId: editor.userId, ip: clientIp(request) });
const ITEM_ID = /^[a-f0-9]{8}$/;

export async function DELETE(request: Request) {
  const headers = { ...corsHeaders(request), "Cache-Control": "no-store" };
  const reply: Reply = (body, status = 200, extra = {}) => Response.json(body, { status, headers: { ...headers, ...extra } });
  const route = routeOf(request);
  if (!chatEnabled()) return reply(DISABLED_BODY, 503);
  const planItem = route.match(/^plan\/items\/([^/]+)$/);
  if (planItem) {
    const editor = await requireEditor(request, reply, { limited: true });
    if (editor.response) return editor.response;
    if (!ITEM_ID.test(planItem[1])) return reply({ error: "That item isn't in the tray." }, 404);
    try {
      const dropped = await dropItem(planItem[1], editorCaller(editor, request), { userId: editor.userId });
      return dropped ? reply({ ok: true }) : reply({ error: "That item isn't in the tray any more." }, 404);
    } catch (err) {
      console.error("Dropping a tray item failed:", errorMessage(err));
      return reply({ error: "Couldn't drop that. Try again in a moment." }, 502);
    }
  }
  if (!route.startsWith("conversations/")) return reply({ error: "Not found" }, 404);
  const editor = await requireEditor(request, reply);
  if (editor.response) return editor.response;
  try {
    const gone = await deleteConversation(route.slice("conversations/".length), editor.userId);
    if (gone) await removeConversationUploads(route.slice("conversations/".length));
    return gone ? reply({ ok: true }) : reply({ error: "That chat isn't available." }, 404);
  } catch (err) {
    console.error("Deleting a chat failed:", errorMessage(err));
    return reply({ error: "Couldn't delete that chat. Try again in a moment." }, 502);
  }
}

/** Editor-only endpoints: 401 without a (good) token, 403 for a signed-in non-editor, 503 if chats aren't set up. */
type EditorCheck = { response: Response; userId?: undefined; email?: undefined } | { response?: undefined; userId: string; email: string };

async function requireEditor(request: Request, reply: Reply, { limited = false }: { limited?: boolean } = {}): Promise<EditorCheck> {
  if (!storeConfigured()) return { response: reply({ error: "Saved chats aren't available right now." }, 503) };
  if (!request.headers.get("authorization")) return { response: reply({ error: "Sign in first." }, 401) };
  const who = await whoIs(request);
  if (who.refusal) return { response: reply({ error: who.refusal.error }, who.refusal.status) };
  const user = who.user;
  if (!user?.isEditor) {
    console.warn("A non-editor tried an editor-only chat endpoint");
    return { response: reply({ error: `${user?.email || "This account"} can't edit, so there are no saved chats.` }, 403) };
  }
  if (limited) {
    const limit = await checkPanelLimit(user.userId);
    if (!limit.ok) return { response: reply({ error: "Too many requests. Try again in a while." }, 429, { "Retry-After": String(limit.retryAfter) }) };
  }
  return { userId: user.userId, email: user.email };
}

async function feedback(request: Request, reply: Reply) {
  const editor = await requireEditor(request, reply);
  if (editor.response) return editor.response;
  let body: RequestBody;
  try {
    body = bodyOf(JSON.parse(await request.text()));
  } catch {
    return reply({ error: "Send JSON: { conversation_id, turn_id, value, reasons?, note? }" }, 400);
  }
  const value = body.value;
  if (!(value === 1 || value === 0 || value === null)) return reply({ error: "value must be 1 (good), 0 (bad) or null (clear)." }, 400);
  try {
    const convo = await getConversation(body.conversation_id, editor.userId);
    if (!convo) return reply({ error: "That chat isn't available." }, 404);
    const row = await lastAssistantRow(convo.id, body.turn_id);
    if (!row) return reply({ error: "That reply isn't available." }, 404);
    const scoreId = `user-feedback-${String(body.turn_id).replace(/[^\w-]/g, "")}`;
    if (value === null) {
      await setFeedback(row.id, null);
      if (row.trace_id) await deleteScore(scoreId);
      return reply({ ok: true });
    }
    const given: unknown[] = Array.isArray(body.reasons) ? body.reasons : [];
    const reasons = given.filter((r): r is string => typeof r === "string" && FEEDBACK_REASONS.includes(r)).slice(0, FEEDBACK_REASONS.length);
    const note = typeof body.note === "string" ? body.note.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300) : "";
    const record: Feedback = value === 0 ? { value: 0, reasons, note } : { value: 1 };
    await setFeedback(row.id, record);
    if (row.trace_id) {
      const comment = [reasons.length ? `Reasons: ${reasons.join(", ")}.` : "", note ? `Note: ${note}` : ""].filter(Boolean).join(" ");
      await setScore({ id: scoreId, traceId: row.trace_id, value, comment });
    }
    return reply({ ok: true });
  } catch (err) {
    console.error("Saving feedback failed:", errorMessage(err));
    return reply({ error: "Couldn't save that. Try again in a moment." }, 502);
  }
}

/** Save, or Save now ({ item_id }): the human tap. The token is verified on THIS request (requireEditor), so a removed editor is refused at once. */
async function planApply(request: Request, reply: Reply) {
  const editor = await requireEditor(request, reply);
  if (editor.response) return editor.response;
  let body: RequestBody = {};
  try {
    body = bodyOf(JSON.parse((await request.text()) || "{}"));
  } catch {
    return reply({ error: "Send JSON: { item_id?, conversation_id? }" }, 400);
  }
  if (body.item_id !== undefined && !(typeof body.item_id === "string" && ITEM_ID.test(body.item_id))) return reply({ error: "That item isn't in the tray." }, 404);
  const caller = editorCaller(editor, request);
  const trace = startTrace({ name: "tray-save", sessionId: isUuid(body.conversation_id) ? body.conversation_id : undefined, userId: caller.userId, tags: ["editor", "tray"], metadata: { mode: body.item_id ? "save-now" : "save" }, input: body.item_id ? "save now" : "save" });
  try {
    const out = await applyPlan({ caller, itemId: body.item_id, trace });
    let posted = false;
    if (isUuid(body.conversation_id)) {
      try {
        posted = !!(await postAssistantMessage(body.conversation_id, caller.userId, out.summary, out.cards.length ? { cards: out.cards } : undefined));
      } catch (err) {
        console.error("Posting the save summary failed:", errorMessage(err));
      }
    }
    trace.finish(`saved ${out.saved}`);
    return reply({ ok: true, saved: out.saved, left: out.left, commit: out.commit, summary: out.summary, cards: out.cards, posted });
  } catch (err) {
    trace.finish(`refused: ${errorMessage(err)}`.slice(0, 200));
    if (err instanceof PlanError) return reply({ error: err.message, ...err.extra }, err.status);
    console.error("Saving the tray failed:", errorMessage(err));
    return reply({ error: "Couldn't save just now, and nothing was committed. Try again in a moment." }, 502);
  }
}

async function planPhoto(request: Request, reply: Reply, id: string) {
  const editor = await requireEditor(request, reply, { limited: true });
  if (editor.response) return editor.response;
  if (!ITEM_ID.test(id)) return reply({ error: "That item isn't in the tray." }, 404);
  try {
    const item = await regeneratePhoto(id, editorCaller(editor, request));
    return item ? reply({ ok: true }) : reply({ error: "That item has no photo to remake." }, 404);
  } catch (err) {
    console.error("Remaking a photo failed:", errorMessage(err));
    return reply({ error: "Couldn't do that. Try again in a moment." }, 502);
  }
}

/** One photo, uploaded on pick (design P7): validated and re-encoded like a message's photos, stored under the conversation (made if needed). */
async function upload(request: Request, reply: Reply) {
  const editor = await requireEditor(request, reply, { limited: true });
  if (editor.response) return editor.response;
  if (Number(request.headers.get("content-length") || 0) > MAX_UPLOAD_BODY_BYTES) return reply({ error: "That photo is too big." }, 413);
  const raw = await request.text();
  if (raw.length > MAX_UPLOAD_BODY_BYTES) return reply({ error: "That photo is too big." }, 413);
  let body: RequestBody;
  try {
    body = bodyOf(JSON.parse(raw));
  } catch {
    return reply({ error: "Send JSON: { image, conversation_id? }" }, 400);
  }
  let images;
  try {
    images = await sanitizeUploads([body.image]);
  } catch (err) {
    if (err instanceof UploadError) return reply({ error: err.message }, err.status);
    return reply({ error: "Couldn't read that photo. Try again." }, 400);
  }
  try {
    let convo: Conversation | null;
    if (body.conversation_id !== undefined && body.conversation_id !== null) {
      convo = await getConversation(body.conversation_id, editor.userId);
      if (!convo) return reply({ error: "That chat isn't available." }, 404);
    } else convo = await createConversation({ userId: editor.userId, title: null }); // titled by its first message
    const [stored] = await storeUploads(convo.id, images);
    return reply({ path: stored.path, conversation_id: convo.id, width: stored.width, height: stored.height });
  } catch (err) {
    console.error("Storing an uploaded photo failed:", errorMessage(err));
    return reply({ error: "Couldn't keep that photo. Try again in a moment." }, 502);
  }
}

/** The server's own routes: the follow-up turn and a fresh drainer. Only with the secret; the work runs after the 202. */
async function internal(request: Request, reply: Reply, route: string) {
  if (!internalSecretOk(request.headers.get("x-chat-internal-secret"))) {
    console.warn(`Refused ${route}: bad or missing internal secret`);
    return reply({ error: "Not found" }, 404);
  }
  let body: RequestBody = {};
  try {
    body = bodyOf(JSON.parse((await request.text()) || "{}"));
  } catch {
    return reply({ error: "Send JSON." }, 400);
  }
  const origin = originOf(request);
  if (route === "internal/continue") {
    const eventId = body.event_id;
    if (!isUuid(eventId)) return reply({ error: "event_id" }, 400);
    background(() => runFollowUp(eventId, { origin }));
  } else {
    const conversationId = body.conversation_id;
    if (!isUuid(conversationId)) return reply({ error: "conversation_id" }, 400);
    background(() => drain(conversationId, { origin }));
  }
  return reply({ accepted: true }, 202);
}

export async function POST(request: Request) {
  const headers = { ...corsHeaders(request), "Cache-Control": "no-store" };
  const reply: Reply = (body, status = 200, extra = {}) => Response.json(body, { status, headers: { ...headers, ...extra } });

  const route = routeOf(request);
  if (!chatEnabled()) return reply(DISABLED_BODY, 503);
  if (route === "feedback") return feedback(request, reply);
  if (route === "plan/apply") return planApply(request, reply);
  if (route === "uploads") return upload(request, reply);
  if (route === "internal/continue" || route === "internal/drain") return internal(request, reply, route);
  const photo = route.match(/^plan\/items\/([^/]+)\/photo$/);
  if (photo) return planPhoto(request, reply, photo[1]);
  if (route) return reply({ error: "Not found" }, 404);

  warnSharedKeys();
  try {
    assertChatConfigured();
  } catch (err) {
    console.error(errorMessage(err));
    return reply({ error: "The chat isn't available right now." }, 503);
  }

  // Who is calling, decided once from the request (design 4.1): a verified token or nothing, never the body.
  const who = await whoIs(request);
  if (who.refusal) return reply({ error: who.refusal.error }, who.refusal.status);
  const editorUser = who.user?.isEditor ? who.user : null;
  const ip = clientIp(request);
  const isEditor = editorUser !== null;
  if (!isEditor && !publicChatEnabled()) return reply(SIGNIN_BODY, 403); // editors only: before the rate limit and any model call
  if (isEditor && (!config.chatEditorKey || !storeConfigured())) {
    console.error("Editor chat is not set up: OPENROUTER_CHAT_EDITOR_KEY (or OPENROUTER_API_KEY) and SUPABASE_SERVICE_ROLE_KEY are needed");
    return reply({ error: "The chat isn't available right now." }, 503);
  }
  const caller: Caller = editorUser ? makeCaller({ role: "editor", email: editorUser.email, userId: editorUser.userId, ip }) : makeCaller({ role: "public", ip });

  const limitBytes = isEditor ? MAX_EDITOR_BODY_BYTES : MAX_BODY_BYTES;
  if (Number(request.headers.get("content-length") || 0) > limitBytes) return reply({ error: isEditor ? "Those photos are too big." : "That message is too long." }, 413);
  const raw = await request.text();
  if (raw.length > limitBytes) return reply({ error: isEditor ? "Those photos are too big." : "That message is too long." }, 413);
  let body: RequestBody;
  try {
    body = bodyOf(JSON.parse(raw));
  } catch {
    return reply({ error: isEditor ? "Send JSON: { conversation_id?, message, page }" : "Send JSON: { messages: [{ role, content }], page }" }, 400);
  }

  // Photos are an editor feature (design 3 D3): a visitor, a non-editor account and an editor-looking request without an editor token all get a refusal.
  if (!isEditor && body.images !== undefined && body.images !== null) {
    console.warn("A non-editor sent photos to /chat");
    return reply({ error: "Sending photos needs a signed-in editor." }, 403);
  }
  const page = pageFrom(body.page);
  let messages: HistoryMessage[] = []; // what the loop starts from
  let convo: Conversation | null = null; // an editor's conversation (existing, or null until created below)
  let storedUser: StoredUserMessage = { role: "user", content: "" }; // the editor's new user message, as stored
  let finalise = false;
  let review = false; // Start the week on the week switch card
  let reviewDrafts: Awaited<ReturnType<typeof thisWeeksDrafts>> = [];
  let reviewAnswers = new Map<string, "liked" | "remove" | "keep">();
  let optionalReview = false; // Done on the optional items card
  let optionalItems: OptionalItem[] = [];
  let optionalAnswers: Record<string, "keep" | "drop"> = {};
  let photoGroups = false; // Done on the photo groups card
  let photoCard: PhotoGroupsCard | null = null;
  let photoAnswers: PhotoGroupAnswers = { pairs: {}, moves: {} };
  let history: ModelMessage[] = [];
  let rows: StoredRow[] = []; // the conversation's stored rows (an editor's)
  let imagePaths: string[] = []; // photos uploaded on pick (POST /chat/uploads), in picked order
  if (isEditor) {
    finalise = body.action === "finalise";
    review = body.action === "review_drafts";
    optionalReview = body.action === "review_optional";
    photoGroups = body.action === "photo_groups";
    if (photoGroups) {
      if ((Array.isArray(body.images) && body.images.length) || (Array.isArray(body.image_paths) && body.image_paths.length)) return reply({ error: "Photos can't go with the answers." }, 400);
      if (!isUuid(body.conversation_id)) return reply({ error: "That question isn't in a chat." }, 400);
    }
    if (optionalReview) {
      if ((Array.isArray(body.images) && body.images.length) || (Array.isArray(body.image_paths) && body.image_paths.length)) return reply({ error: "Photos can't go with the answers." }, 400);
      if (!isUuid(body.conversation_id)) return reply({ error: "That question isn't in a chat." }, 400);
      try {
        const st = await finaliseState(caller);
        optionalItems = st?.built ? [...st.built.optional, ...st.built.droppedOptional] : [];
      } catch (err) {
        console.error("Reading the optional items failed:", errorMessage(err));
        return reply({ error: "The tray isn't available right now." }, 502);
      }
      if (!optionalItems.length) return reply({ error: "The list has no optional items any more." }, 409);
      const parsed = parseOptionalAnswers(body.answers, optionalItems);
      if (parsed.error !== undefined) return reply({ error: parsed.error }, 400);
      optionalAnswers = parsed.answers;
    }
    if (review) {
      if ((Array.isArray(body.images) && body.images.length) || (Array.isArray(body.image_paths) && body.image_paths.length)) return reply({ error: "Photos can't go with the drafts' answers." }, 400);
      if (!isUuid(body.conversation_id)) return reply({ error: "That question isn't in a chat." }, 400);
      try {
        reviewDrafts = await thisWeeksDrafts();
      } catch (err) {
        console.error("Reading this week's drafts failed:", errorMessage(err));
        return reply({ error: "The chat isn't available right now." }, 502);
      }
      const parsed = parseAnswers(body.answers, reviewDrafts);
      if (parsed.error !== undefined) return reply({ error: parsed.error }, 400);
      reviewAnswers = parsed.answers;
    }
    const hasImages = Array.isArray(body.images) && body.images.length > 0 && !finalise && !review && !optionalReview && !photoGroups;
    if (body.images !== undefined && body.images !== null && !Array.isArray(body.images)) return reply({ error: "Photos must be a list." }, 400);
    const givenPaths = body.image_paths;
    const uploaded = Array.isArray(givenPaths) && givenPaths.every((p): p is string => isUploadPath(p)) && new Set(givenPaths).size === givenPaths.length ? givenPaths : null;
    if (givenPaths !== undefined && givenPaths !== null && !uploaded) return reply({ error: "Those photos weren't uploaded properly. Attach them again." }, 400);
    if (Array.isArray(givenPaths) && givenPaths.length && finalise) return reply({ error: "Photos can't go with Finalise." }, 400);
    imagePaths = uploaded ?? [];
    if ((Array.isArray(body.images) ? body.images.length : 0) + imagePaths.length > MAX_IMAGES) return reply({ error: `At most ${MAX_IMAGES} photos per message.` }, 400);
    if (imagePaths.length && !isUuid(body.conversation_id)) return reply({ error: "Those photos weren't uploaded properly. Attach them again." }, 400);
    const text = finalise ? "Finalise list" : review ? answersText(reviewDrafts, reviewAnswers).slice(0, MAX_USER_CHARS) : optionalReview ? optionalAnswersText(optionalItems, optionalAnswers).slice(0, MAX_USER_CHARS) : typeof body.message === "string" ? body.message.trim().slice(0, MAX_USER_CHARS) : "";
    if (!text && !hasImages && !imagePaths.length) return reply({ error: "Send a message to start the chat." }, 400);
    if (finalise) {
      try {
        const view = await trayView(await loadTray(), caller);
        if (!view?.count) return reply({ error: "The tray is empty." }, 400);
        if (!view.needs_list) return reply({ error: "No shopping list is needed: the tray can be saved as it is." }, 409);
        // startFinalise runs once this turn holds the chat's lock (below): a busy chat must not leave the tray "finalising"
      } catch (err) {
        console.error("Starting Finalise failed:", errorMessage(err));
        return reply({ error: "The tray isn't available right now." }, 502);
      }
    }
    storedUser = { role: "user", content: text };
    if (body.conversation_id !== undefined && body.conversation_id !== null) {
      try {
        convo = await getConversation(body.conversation_id, caller.userId);
        if (convo) {
          rows = await getMessages(convo.id);
          history = historyForModel(rows);
        }
      } catch (err) {
        console.error("Loading the conversation failed:", errorMessage(err));
        return reply({ error: "The chat isn't available right now." }, 502);
      }
      if (!convo) return reply({ error: "That chat isn't available." }, 404);
      // photos uploaded on pick belong to this conversation, and only once
      const used = new Set(photoList(rows).map((p) => p.path));
      if (imagePaths.some((p) => !p.startsWith(`${convo?.id}/`) || used.has(p))) return reply({ error: "Those photos weren't uploaded properly. Attach them again." }, 400);
      // another turn of this chat is running (a follow-up, usually): say so before anything is counted; the panel sends again when it's done
      if (lockHeld(convo)) return reply({ busy: true, error: "I'm still working on the last answer. Your message goes as soon as I'm done." }, 409);
      if (review && !reviewOpen(rows)) return reply({ error: "Those drafts were already answered." }, 409);
      if (optionalReview && !optionalOpen(rows)) return reply({ error: "Those items were already answered." }, 409);
      if (photoGroups) {
        photoCard = openPhotoGroups(rows);
        if (!photoCard) return reply({ error: "Those photos were already answered." }, 409);
        const parsed = parsePhotoAnswers(body.answers, photoCard);
        if (parsed.error !== undefined) return reply({ error: parsed.error }, 400);
        photoAnswers = parsed.answers;
        storedUser = { role: "user", content: photoAnswersText(photoCard, photoAnswers).slice(0, MAX_USER_CHARS) };
      }
    }
    // `messages` is built after the photos are checked and stored (below)
  } else {
    messages = sanitizeMessages(body.messages);
    if (!messages.length) return reply({ error: "Send a message to start the chat." }, 400);
  }

  const limit = await checkRateLimit(caller);
  if (!limit.ok) return reply({ error: limit.message }, 429, { "Retry-After": String(limit.retryAfter) });

  let images: Awaited<ReturnType<typeof sanitizeUploads>> = []; // the editor's validated, re-encoded photos
  if (isEditor && !finalise && body.images) {
    try {
      images = await sanitizeUploads(body.images);
    } catch (err) {
      if (err instanceof UploadError) return reply({ error: err.message }, err.status);
      console.error("Checking photos failed:", errorMessage(err));
      return reply({ error: "Couldn't read those photos. Try again." }, 400);
    }
  }

  const shortcutOk = isEditor && !finalise && !review && !optionalReview && !photoGroups && !images.length && !imagePaths.length && promoteQuestionOpen(history);
  const notYet = shortcutOk && isNotYet(storedUser.content);
  const justAdd = shortcutOk && isJustAdd(storedUser.content);
  // "Start next week" (or a plain yes) as the answer to the promote question the site asked: the week switch card, no model call. Asking to
  // start next week any other way (the starter chip, "promote next week", "make next week current") goes to the model, which calls review_drafts.
  const promoteIt = shortcutOk && isPromoteIt(storedUser.content);
  const turnId = newId();
  let title: string | undefined;
  let attachments: Attachment[] = []; // [{ path, n }] stored for this message, numbered on from the conversation's earlier photos
  let photos: PhotoNumber[] = []; // every photo of the conversation, this message's included: [{ n, path }]
  let reads: PhotoReadRow[] = []; // the conversation's photo_reads rows
  let lockToken: string | null = null;
  let claimed: Awaited<ReturnType<typeof claimEvents>> = []; // the notes from the site this turn hands to the model
  if (isEditor) {
    try {
      if (!convo) {
        title = titleFrom(storedUser.content || "Photos");
        convo = await createConversation({ userId: editorUser.userId, title });
      } else if (!convo.title) {
        title = titleFrom(storedUser.content || "Photos"); // made by a photo upload: its first message names it
        await setTitle(convo.id, title);
      }
      lockToken = `u:${turnId}`;
      if (!(await takeTurnLock(convo.id, lockToken, TURN_LOCK_MS()))) {
        return reply({ busy: true, error: "I'm still working on the last answer. Your message goes as soon as I'm done." }, 409);
      }
      claimed = await claimEvents(convo.id); // any note from the site not handed over yet goes to the model in THIS turn
      if (body?.conversation_id !== undefined && body?.conversation_id !== null) {
        // read the chat again now that this turn holds the lock: a note stored while this request was being checked (uploads re-encoded, limits
        // counted) is in the history the model gets, and the photo numbers can't collide with a turn that just finished in another tab
        rows = await getMessages(convo.id);
        history = historyForModel(rows);
        const used = new Set(photoList(rows).map((p) => p.path));
        if (imagePaths.some((p) => used.has(p))) {
          await afterTurn(convo.id, lockToken, { origin: originOf(request) });
          return reply({ error: "Those photos were already sent. Attach them again." }, 400);
        }
        // answered once only: a second Done (another tab, a double tap that got past the button) finds the card answered
        if (review && !reviewOpen(rows)) {
          await afterTurn(convo.id, lockToken, { origin: originOf(request) });
          return reply({ error: "Those drafts were already answered." }, 409);
        }
        if (optionalReview && !optionalOpen(rows)) {
          await afterTurn(convo.id, lockToken, { origin: originOf(request) });
          return reply({ error: "Those items were already answered." }, 409);
        }
        if (photoGroups && !openPhotoGroups(rows)) {
          await afterTurn(convo.id, lockToken, { origin: originOf(request) });
          return reply({ error: "Those photos were already answered." }, 409);
        }
      }
      if (finalise) await startFinalise(caller);
      const before = photoList(rows);
      const stored = images.length ? await storeUploads(convo.id, images) : [];
      attachments = [...imagePaths.map((path) => ({ path })), ...stored].map((a, i) => ({ ...a, n: before.length + i + 1 }));
      if (attachments.length) storedUser.images = attachments.map(({ path, width, height }) => ({ path, ...(width ? { width, height } : {}) }));
      await appendMessages(convo.id, [storedUser], { turnId });
      photos = [...before, ...attachments.map(({ n, path }) => ({ n, path }))];
      reads = await readsOf(convo.id).catch(() => []);
      // the main model never sees photos: earlier ones become a line saying what was read, this message's are named by number
      messages = withPhotoNotes(history, before, reads);
      const newText = storedUser.content || "(no message, just the photos)";
      const prev = messages[messages.length - 1];
      // a note from the site just before (photos read) and the user's message go to the model as ONE user message: providers want turns to alternate
      if (prev?.role === "user" && typeof prev.content === "string") messages[messages.length - 1] = { ...prev, content: `${prev.content}\n\n${newText}` };
      else messages.push({ role: "user", content: newText });
    } catch (err) {
      console.error("Saving the chat failed:", errorMessage(err));
      if (finalise) await settleFinalise(caller);
      if (lockToken && convo) await afterTurn(convo.id, lockToken, { origin: originOf(request) });
      return reply({ error: "The chat isn't available right now." }, 502);
    }
  }
  // An editor's turn has its conversation by here (found, or made above); a visitor's never asks for it.
  const conversation = (): Conversation => {
    if (!convo) throw new Error("This turn has no conversation");
    return convo;
  };
  // Photos sent with no words while others are still being read need no model: they join the queue and the report covers them all.
  const photosOnly = isEditor && !finalise && attachments.length > 0 && !storedUser.content && reads.some((r) => r.status === "queued" || r.status === "reading");

  let extraNote = "";
  if (isEditor) {
    try {
      extraNote = await trayNote(await loadTray(), caller);
      if (finalise) extraNote += '\nThe user tapped "Finalise list": run the Finalise steps now.';
      if (attachments.length) {
        const ns = attachments.map((a) => a.n);
        extraNote += `\nThe user attached ${ns.length} photo${ns.length === 1 ? "" : "s"} to this message: ${ns.length === 1 ? `photo-${ns[0]}` : `photo-${ns[0]} to photo-${ns[ns.length - 1]}`} (numbered on through this chat, in the order they picked them; the panel shows these numbers). You can't see photos: call read_recipe_photos to have them read (a separate reader reads them in the background), tell the user, and end your turn. Never describe or guess what is in them.`;
      }
      const progress = progressNote(reads, photos.filter((p) => !attachments.some((a) => a.path === p.path)));
      if (progress) extraNote += `\n${progress}`;
    } catch (err) {
      console.error("Reading the tray for the note failed:", errorMessage(err));
    }
  }
  const model = isEditor ? config.chatEditorModel : config.chatPublicModel;
  const clientConversationId = typeof body?.conversation_id === "string" ? body.conversation_id.replace(/[^\w-]/g, "").slice(0, 64) : undefined;
  const lastText = isEditor ? storedUser.content || (attachments.length ? "[photo]" : "") : messages[messages.length - 1].content;
  const trace = startTrace({
    name: "chat",
    model,
    version: PROMPT_VERSION,
    sessionId: isEditor ? conversation().id : clientConversationId,
    userId: isEditor ? caller.userId : `public:${hashIp(ip)}`, // the Supabase user id, never the email or the IP
    tags: [isEditor ? "editor" : "public"],
    metadata: { mode: isEditor ? "editor" : "public", model, turnId: isEditor ? turnId : undefined, photos: attachments.length ? attachments.map((a) => `photo-${a.n}: chat-uploads/${a.path}`) : undefined, page: page.page === "recipe" ? { page: "recipe", slug: page.slug } : { page: page.page } },
    input: lastText,
  });

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // An editor's turn runs to the end even if the panel goes away (a phone switching apps or tabs drops the stream): its answer and tray
      // changes are stored, and the panel picks them up when it comes back. waitUntil keeps the function alive for it. A visitor's turn,
      // stored nowhere, stops with the connection.
      const job = (async () => {
        let closed = false;
        let content = false; // something the user can see (or an error) went out
        let lastEvent = Date.now();
        // The turn's own time to first token, as the user feels it (tools and earlier rounds included); each generation has the model's own.
        const turnStarted = Date.now();
        let firstTextMs: number | undefined;
        // Long tool-heavy turns can be quiet for a while: say we're still on it instead of leaving "Thinking…" up
        const heartbeat = setInterval(() => {
          if (!closed && Date.now() - lastEvent > STILL_WORKING_MS) send("status", { text: "Still working on it…" });
        }, 5000);
        const write = (event: string, data: unknown) => {
          if (closed) return;
          lastEvent = Date.now();
          if (!["meta", "title", "done", "status"].includes(event)) content = true;
          if (event === "text" && firstTextMs === undefined) firstTextMs = lastEvent - turnStarted;
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            closed = true;
          }
        };
        // What goes on the wire is typed by shared/chat-events.ts, which the browser reads too: an event by its name and data, or whole.
        const send = <K extends ChatEventName>(event: K, data: ChatEventDataMap[K]) => write(event, data);
        const emit = ({ type, ...data }: ChatEvent) => write(type, data);
        let output: string | undefined;
        let shown: Record<string, unknown> | undefined; // cards, chips, a question: recorded on the trace next to the text
        let listTurn = false; // the drafts are answered and this turn builds the list: the tray shows "finalising" meanwhile
        const store = async (msgs: StoredMessage[]) => {
          try {
            await appendMessages(conversation().id, msgs, { turnId, traceId: trace.traceId });
          } catch (err) {
            console.error("Saving the answer failed:", errorMessage(err));
          }
        };
        interface Step {
          text: string;
          ui?: MessageUi | null;
          event?: ChatEvent;
          chips?: Suggestion[];
        }
        // Finalise list after the drafts (docs/structured-ingredients.md 6): the site has already built the list. The model reviews it only when
        // the site flags something; then the optional items card (no model), then Save. Each step ends the turn if it needs an answer.
        const saveOffer = async (line: string): Promise<{ text: string; chips: Suggestion[] }> => {
          const view = await trayView(await loadTray(), caller);
          if (!view) throw new Error("The tray isn't available");
          const save = trayAction(view) === "apply_plan";
          const text = [line, save ? (view.needs_list ? "The shopping list is ready: tap Save to site when you're ready." : "Tap Save to site when you're ready.") : view.blocked ? `${view.blocked}: see the tray.` : ""].filter(Boolean).join(" ");
          const chips: Suggestion[] = save ? [{ label: "Save to site", action: "apply_plan" }] : [];
          return { text, chips };
        };
        const optionalStep = async (line: string): Promise<Step> => {
          const st = await finaliseState(caller);
          const built = st?.built;
          const card = st?.optionalOpen?.length && built ? await optionalCard(built.optional, st.list?.op.edits || [], built.droppedOptional, st.items) : null;
          if (card) {
            const text = [line, optionalLine(card.items.length)].filter(Boolean).join(" ");
            return { text, ui: { optional: card }, event: { type: "optional", ...card } };
          }
          if (st?.needs && !st.reviewed) await markReviewed(caller, {}); // nothing left to ask: the review is done
          const offer = await saveOffer(line);
          return { text: offer.text, ui: offer.chips.length ? { replies: offer.chips } : null, chips: offer.chips };
        };
        const finish = async (step: Step, { prefix = "" }: { prefix?: string } = {}) => {
          emit({ type: "text", delta: `${prefix}${step.text}` });
          if (step.event) emit(step.event);
          if (step.chips?.length) emit({ type: "suggestions", replies: step.chips });
          emit({ type: "done", suggestions: !!step.chips?.length });
          output = `${output ? `${output}\n\n` : ""}${step.text}`;
          if (step.ui?.optional) shown = { ...(shown || {}), optional: step.ui.optional.items.map((i) => i.item) };
          await store([{ role: "assistant", content: step.text, ...(step.ui ? { ui: step.ui } : {}) }]);
        };
        const afterDrafts = async (line: string) => {
          const st = await finaliseState(caller);
          if (!st?.needs) return finish(await saveOffer(line));
          if (st.error) return finish({ text: `${line ? `${line} ` : ""}The shopping list can't be built: ${st.error}` });
          const gaps = unmeasuredLine(st.built?.unmeasured || []); // said by the site at the end of the review, whatever the model says
          if (!st.flagsOpen.length) return finish(await optionalStep([line, gaps].filter(Boolean).join(" ")));
          // the model reviews what the site flagged, with patches; its own chips and end are held back so the steps after it can follow
          listTurn = true;
          await startFinalise(caller);
          if (line) emit({ type: "text", delta: `${line}\n\n` });
          const flags = st.flagsOpen.map((f) => `- [${f.key}] ${f.text}`).join("\n");
          const note = `${await trayNote(await loadTray(), caller)}\nFinalise step (2): the site has built next week's shopping list from the recipes (call get_tray to see it, with item ids). Review ONLY what the site flags:\n${flags}\nFix what needs it with ONE stage_shopping_list_edits call (patches by item id: round_up a fraction of something bought whole, merge two names that are the same thing, a note where it helps; leave what is fine), then say in one short line what you changed, or that it looks right. Don't recite the list, don't mention ingredients without amounts (the site says so itself), don't ask about optional items (the site asks about them next), don't offer Save or Finalise.`;
          const held = (event: ChatEvent) => (event.type === "done" || event.type === "suggestions" ? undefined : emit(event));
          const result = await runChat({ caller, messages, page, emit: held, trace, model, apiKey: config.chatEditorKey, origin: originOf(request), extraNote: note, userText: storedUser.content, conversation: { id: conversation().id, title: conversation().title || title } });
          await markReviewed(caller, { flags: st.flagsOpen.map((f) => f.key) });
          output = line ? `${line}\n\n${result.reply}` : result.reply;
          shown = result.shown;
          const produced = result.produced.map((m): TurnMessage => (m.role === "assistant" && m.ui ? { ...m, ui: { ...m.ui, replies: undefined } } : { ...m }));
          const first = produced.findIndex((m) => m.role === "assistant");
          if (line) {
            const target = produced[first];
            if (target?.role !== "assistant") produced.unshift({ role: "assistant", content: line });
            else target.content = target.content ? `${line}\n\n${target.content}` : line;
          }
          await store(produced);
          await finish(await optionalStep(gaps), { prefix: result.reply ? "\n\n" : "" });
        };
        try {
          if (isEditor) {
            send("meta", { conversation_id: conversation().id, turn_id: turnId });
            if (title) send("title", { conversation_id: conversation().id, title });
            if (attachments.length) send("photos", { numbers: attachments.map((a) => a.n) });
          }
          const host = request.headers.get("x-forwarded-host") || request.headers.get("host");
          if (photosOnly) {
            let queued = 0;
            for (let i = 0; i < attachments.length; i++) {
              if (!(await checkRateLimit(caller)).ok) break; // each photo read counts toward the editor's limit
              queued++;
            }
            const out = queued ? await enqueuePhotos({ conversationId: conversation().id, caller, photos: attachments.slice(0, queued).map(({ n, path }) => ({ n, path })), origin: originOf(request) }) : { queued: [], status: statusOf(reads) };
            const n = out.queued.length;
            const reading = out.status.queued + out.status.reading;
            const line = n
              ? `Added ${n} more photo${n === 1 ? "" : "s"}: reading ${reading} in all. I'll come back when they're all read.`
              : "I couldn't add those photos to the reading just now (too many waiting, or the hourly limit). Try again in a while.";
            emit({ type: "text", delta: line });
            emit({ type: "done", suggestions: false });
            output = line;
            await appendMessages(conversation().id, [{ role: "assistant", content: line }], { turnId, traceId: trace.traceId }).catch((err) => console.error("Saving the answer failed:", errorMessage(err)));
            return;
          }
          if (finalise) {
            // the promote question only when the tray plans recipes into a next week that already has some, and the switch isn't staged yet
            // (design 7.1 step 1); it needs the model (it shows next week's recipes). Otherwise (a fix to a recipe already in next week, say)
            // Finalise goes straight to the review, run by the site.
            const siteNext = (await recipeSummaries()).some((r) => r.next);
            const items = (await loadTray())?.items || [];
            const switched = items.some((i) => i.kind === "switch");
            if (!siteNext || switched || !plansNextWeek(items)) {
              await afterDrafts("");
              return;
            }
          }
          if (optionalReview) {
            // Done on the optional items card: the answers become this week's drops on the list card, no model call; then Save
            emit({ type: "status", text: "Updating the list…" });
            await markReviewed(caller, { optional: optionalAnswers });
            emit({ type: "tray", added: [] });
            const drops = Object.values(optionalAnswers).filter((a) => a === "drop").length;
            await finish(await optionalStep(drops ? `Done: ${drops === 1 ? "that item is" : `those ${drops} items are`} off this week's list.` : "Done: everything stays on the list."));
            return;
          }
          if (photoGroups && photoCard) {
            // Done on the photo groups card: the answers become corrections, no model call; the photos that changed are read again
            emit({ type: "status", text: "Regrouping your photos…" });
            const { line } = await applyPhotoAnswers(conversation().id, photoCard, photoAnswers, { caller, origin: originOf(request) });
            emit({ type: "tray", added: [] });
            emit({ type: "text", delta: line });
            emit({ type: "done", suggestions: false });
            output = line;
            trace.event({ name: "photo-groups-answers", metadata: { card: photoCard, answers: photoAnswers } });
            await store([{ role: "assistant", content: line }]);
            return;
          }
          if (promoteIt) {
            // The week switch card (design 7.1): what moves, what goes back to the book, and every draft of this week with Liked / Not for
            // us / Not tried yet, none chosen. Nothing is staged until the user answers them all and taps Start the week.
            const card = await switchCard();
            if (!card.moving?.length) {
              const line = "Next week has no recipes yet, so there's nothing to start. Send me the recipes you'd like for next week (screenshots, links or names) and I'll plan it.";
              emit({ type: "text", delta: line });
              emit({ type: "done", suggestions: false });
              output = line;
              await store([{ role: "assistant", content: line }]);
              return;
            }
            const n = card.drafts.length;
            const line = n
              ? `Here's what starting next week does. How did this week's ${n === 1 ? "draft" : `${n} drafts`} go? Pick an answer for ${n === 1 ? "it" : "each one"}, then tap Start the week.`
              : "Here's what starting next week does. This week has no drafts to ask about: tap Start the week when you're ready.";
            emit({ type: "text", delta: line });
            emit({ type: "review", ...card });
            emit({ type: "done", suggestions: false });
            output = line;
            shown = { review: card.drafts.map((d) => d.slug) };
            await store([{ role: "assistant", content: line, ui: { review: card } }]);
            return;
          }
          if (review) {
            // Done on the review card: every answer staged in one tray write, no model call; then the list (the model) or Save
            emit({ type: "status", text: "Adding your answers to the tray…" });
            let staged;
            try {
              staged = await stageReview(reviewDrafts, reviewAnswers, caller, { trace });
            } catch (err) {
              // nothing was staged: the card comes back with their answers on it, so Done can be tapped again
              console.error("Staging the drafts' answers failed:", errorMessage(err));
              const line = `I couldn't start the week${err instanceof UserError ? `: ${err.message.replace(/^[A-Z_]+: /, "")}` : ""}. Pick your answers again and tap Start the week.`;
              const card: ChatEventDataMap["review"] = await switchCard();
              emit({ type: "text", delta: line });
              emit({ type: "review", ...card });
              emit({ type: "done", suggestions: false });
              output = line;
              await store([{ role: "assistant", content: line, ui: { review: card } }]);
              return;
            }
            emit({ type: "tray", added: staged.items.map((i) => i.id) });
            await afterDrafts(staged.line);
            return;
          }
          if (justAdd && (await loadTray())?.items?.length) {
            // "No, just add these" to the promote question: no switch, the tray's recipes join next week; on to the list's review (design 7.1)
            await afterDrafts(JUST_ADD_REPLY);
            return;
          }
          if (notYet || justAdd) {
            // "Not yet" to the promote question: nothing is staged, the tray goes back to collecting, no model call (design 7.1)
            await settleFinalise(caller);
            let chips: Suggestion[] = [];
            try {
              if (trayAction(await trayView(await loadTray(), caller)) === "finalise_plan") chips = [{ label: "Finalise list", action: "finalise_plan" }];
            } catch {
              // no chip
            }
            emit({ type: "text", delta: NOT_YET_REPLY });
            if (chips.length) emit({ type: "suggestions", replies: chips });
            emit({ type: "done", suggestions: chips.length > 0 });
            output = NOT_YET_REPLY;
            try {
              await appendMessages(conversation().id, [{ role: "assistant", content: NOT_YET_REPLY, ...(chips.length ? { ui: { replies: chips } } : {}) }], { turnId, traceId: trace.traceId });
            } catch (err) {
              console.error("Saving the answer failed:", errorMessage(err));
            }
            return;
          }
          const result = await runChat({
            caller,
            messages,
            page,
            emit,
            trace,
            signal: isEditor ? undefined : request.signal,
            attachments,
            photos,
            ...(isEditor ? { userText: storedUser.content } : {}), // "use this as the photo" counts only in the editor's own words, never a merged note
            model,
            apiKey: isEditor ? config.chatEditorKey : config.chatPublicKey,
            origin: isEditor ? originOf(request) : host ? `https://${host}` : new URL(request.url).origin,
            extraNote,
            conversation: isEditor ? { id: conversation().id, title: conversation().title || title } : undefined,
          });
          output = result.reply;
          shown = result.shown;
          if (isEditor) {
            // a photo report handed over in this turn: the site's groups card goes under the reply (lib/photo-groups.ts)
            const card = claimed.length && !result.shown?.photo_groups ? await cardForNotes(conversation().id, claimed) : null; // one card per turn: the model's correction view wins
            if (card) {
              emit({ type: "photo_groups", ...card });
              shown = { ...(shown || {}), photo_groups: card };
            }
            try {
              await appendMessages(conversation().id, card ? [...result.produced, { role: "assistant", content: "", ui: { photo_groups: card } }] : result.produced, { turnId, traceId: trace.traceId });
            } catch (err) {
              console.error("Saving the answer failed:", errorMessage(err));
            }
          }
        } catch (err) {
          if (errorName(err) !== "AbortError") {
            if (!(err instanceof ChatError)) console.error(err);
            else if (err.kind === "out-of-credit") trace.event({ name: "out-of-credit", level: "ERROR" });
            const message = err instanceof ChatError ? err.message : "Something went wrong with the chat. Try again in a moment.";
            send("error", { message });
            output = `error: ${message}`;
            if (isEditor) {
              // a marker row so a panel that lost the stream learns the turn ended (the model never sees it: no content)
              await appendMessages(conversation().id, [{ role: "assistant", content: "", ui: { error: message } }], { turnId, traceId: trace.traceId }).catch((e) => console.error("Saving the error failed:", errorMessage(e)));
            }
          }
        } finally {
          clearInterval(heartbeat);
          if (!content && !closed) send("error", { message: "The chat didn't answer. Try again in a moment." }); // a stream is never empty
          if (finalise || listTurn) {
            await settleFinalise(caller);
            trayEvent("tray-finalise", { trace, userId: caller.userId });
          }
          trace.finish(output, { ...(shown ? { shown } : {}), timing: { firstTextMs: firstTextMs ?? null, turnMs: Date.now() - turnStarted } });
          if (isEditor) keepTrayView(caller);
          if (isEditor && lockToken) await afterTurn(conversation().id, lockToken, { origin: originOf(request) }); // a note that came in meanwhile gets its follow-up
          closed = true;
          try {
            controller.close();
          } catch {
            // the client already went away
          }
        }
      })();
      if (isEditor) background(job);
      return job;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { ...headers, "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive", "X-Accel-Buffering": "no" },
  });
}
