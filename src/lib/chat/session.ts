// Who is chatting (docs/chatbot-design.md 4, 5): requests with the signed-in user's token through the sign-in store (src/lib/auth.ts), the server's
// answer to "who am I" (GET /chat/me decides the role from the token), the editor's server-owned chats, the chats list and the thumbs up / down.
import type { AuthInfo, Session } from "../auth.ts";
import type { ChatApp, Locked } from "./app.ts";
import { cleanPhotos, cleanServerMessages, type Feedback, type Message } from "./clean.ts";
import { clearTray, loadTray, renderTray } from "./tray.ts";
import { cleanCount } from "./tray-data.ts";
import { paintShelf, schedulePhotoPoll } from "./photos.ts";
import { EDITOR_KEY, PENDING_KEY, SIGNIN_PENDING_MS, loadUi, publicKnown, readJson, rememberPublic, writeJson } from "./storage.ts";
import { resumePending } from "./turn.ts";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The sheet's words when it is opened from the chat's header, and from the locked panel ("editors only"). */
export const SIGNIN_COPY = { title: "Sign in to the chat", lede: "Family editors can sign in to keep their chats, on any of their devices." };
export const LOCKED_SIGNIN_COPY = { title: "Sign in to the chat", lede: "Family editors can sign in to ask about the recipes." };

function authError(): Error {
  const e = new Error("Your sign-in has expired. Sign in again.");
  e.name = "AuthExpired";
  return e;
}

/**
 * fetch with the signed-in user's token (refreshed when it is about to expire). A 401 refreshes once and retries; if that fails too the
 * session is over: the sign-in sheet opens and the promise rejects with an "AuthExpired" error. Without a session it is a plain fetch.
 */
export function authedFetch(app: ChatApp, url: string, opts: RequestInit = {}): Promise<Response> {
  const { auth } = app;
  if (!app.canSignIn || !auth.getSession()) return fetch(url, opts);
  const withToken = (token: string) => fetch(url, { ...opts, headers: { ...(opts.headers as Record<string, string>), Authorization: `Bearer ${token}` } });
  const expired = (): never => {
    app.markSigninPending();
    auth.sessionExpired("Your sign-in has expired. Sign in again to keep chatting.");
    throw authError();
  };
  return auth.getAccessToken().then((token) => {
    if (!token) return expired();
    return withToken(token).then((res) => {
      if (res.status !== 401) return res;
      return auth.refresh().then((fresh) => {
        if (!fresh) return expired();
        return withToken(fresh).then((again) => (again.status === 401 ? expired() : again));
      });
    });
  });
}

/** The Sign in button in the header (and on the locked panel) opens the sheet with the chat's own wording, and remembers the open panel and draft. */
export function signInFromChat(app: ChatApp, copy = SIGNIN_COPY): void {
  app.markSigninPending();
  app.auth.openSignIn(copy);
}

/** After a sign-in: a sheet opened from the chat less than 30 minutes ago reopens the panel with the draft (a magic link reloads the page). */
export function handlePending(app: ChatApp): void {
  const p = readJson(app.local, PENDING_KEY) as { t?: unknown; open?: boolean; draft?: unknown } | null;
  writeJson(app.local, PENDING_KEY, null);
  if (!p || !(Date.now() - Number(p.t) < SIGNIN_PENDING_MS)) return;
  if (p.open && app.panelHidden) app.open({ restore: true });
  if (typeof p.draft === "string" && p.draft && !(app.els.input?.value ?? "")) app.setInput(p.draft.slice(0, 2000));
}

/** The store's sign-in / sign-out: the server decides again who this is. */
export function onAuthChange(app: ChatApp, _session: Session | null, info: AuthInfo): void {
  app.paintBubble();
  if (info.type === "sign-in") {
    if (app.locked === "signin" || app.locked === "account") app.locked = null; // the server decides again for the new account
    handlePending(app);
    void refreshMe(app);
  } else if (info.type === "sign-out") {
    app.meSeq++; // a check still on its way answers for the old session: dropped
    stopMeRetry(app);
    const keepEmail = info.reason === "expired" ? app.me.email : "";
    app.me = { signedIn: false, email: "" };
    app.checkingMe = false;
    goPublic(app, { keepEmail });
    void visitorCheck(app); // editors only: back to the sign-in screen
  }
}

/** Back to the visitor's chat (signed out, expired, or a signed-in account that can't edit). The editor's chat leaves the panel. */
export function goPublic(app: ChatApp, opts?: { keepEmail?: string }): void {
  const keepId = app.chat.server && app.chat.id && opts && opts.keepEmail ? { email: opts.keepEmail, id: app.chat.id } : null;
  if (app.streaming && app.chat.server) app.streaming.abort();
  if (app.chat.server) {
    app.streaming = null;
    app.setBusy(false);
  }
  app.mode = "public";
  app.pending = [];
  app.creating = null;
  paintShelf(app);
  schedulePhotoPoll(app, null);
  clearTray(app);
  app.chat = app.anonChat;
  // An expired session keeps the open conversation's id, so signing in again comes back to it; only an explicit sign-out forgets it.
  writeJson(app.local, EDITOR_KEY, keepId);
  setListing(app, false);
  app.paintHeader();
  app.renderAll();
}

/** trayCount: how many changes the server said wait in the tray, for the strip's loading state while the tray itself loads. */
export function enterEditor(app: ChatApp, trayCount = 0): void {
  if (app.mode === "editor" && app.chat.server) {
    app.paintHeader();
    return;
  }
  if (app.streaming) app.streaming.abort();
  app.streaming = null;
  app.setBusy(false);
  app.mode = "editor";
  // A new visit starts a new chat (the last one stays in the Chats list) unless a reply in it hasn't been seen yet; later sign-ins
  // on this page (an expired session signed in again) come back to the stored one as before.
  const stored = app.newVisit ? null : (readJson(app.local, EDITOR_KEY) as { email?: string; id?: string } | null);
  const uiId = loadUi(app.session).id;
  const wantId =
    (UUID.test(uiId || "") && uiId) ||
    (UUID.test(app.visitResumeId || "") && app.visitResumeId) ||
    (stored && stored.email === app.me.email && UUID.test(stored.id || "") && stored.id) ||
    null;
  if (app.newVisit) {
    app.newVisit = false;
    app.visitResumeId = null;
    if (!wantId) writeJson(app.local, EDITOR_KEY, null);
  }
  app.chat = { server: true, id: null, title: "", messages: [] };
  app.paintHeader();
  app.renderAll();
  app.trayExpected = trayCount;
  renderTray(app);
  void loadTray(app);
  if (wantId) void loadConversation(app, wantId).then(() => resumePending(app));
}

export function loadConversation(app: ChatApp, id: string): Promise<void> {
  const seq = ++app.loadSeq;
  app.push({ key: app.key(), kind: "wait", text: "Opening your chat…" });
  return authedFetch(app, `${app.apiBase}/conversations/${encodeURIComponent(id)}`)
    .then((res) => {
      if (res.status === 404) return null;
      if (!res.ok) throw new Error("load");
      return res.json();
    })
    .then(
      (j: { id: string; title?: unknown; messages?: unknown; photos?: unknown; last_reply_at?: unknown } | null) => {
        if (seq !== app.loadSeq || app.mode !== "editor") return;
        if (!j) app.chat = { server: true, id: null, title: "", messages: [] }; // expired or deleted: start fresh
        else app.chat = { server: true, id: j.id, title: String(j.title || "").slice(0, 80), messages: cleanServerMessages(j.messages, app.origin, app.config.photoBase) };
        app.rememberEditorChat();
        setListing(app, false);
        app.paintHeader();
        app.photoState = j ? cleanPhotos(j.photos) : null;
        app.renderAll();
        app.saveUi();
        if (j) app.noteReply(j.last_reply_at);
        if (j && !app.panelHidden) app.markSeen(j.last_reply_at);
        // the reading counts from now: without this a page load (photoChangedAt still 0) took it for 10 quiet minutes and dropped it
        app.photoChangedAt = Date.now();
        schedulePhotoPoll(app, app.photoState);
      },
      (err: Error) => {
        if (seq !== app.loadSeq || (err && err.name === "AuthExpired")) return;
        app.renderAll();
        app.showError("Couldn't open that chat. Try again in a moment.");
      },
    );
}

/** A /chat/me that hasn't answered by then (the token's refresh included) counts as "couldn't reach the server". */
export const ME_TIMEOUT_MS = 20_000;
/** How long to wait before asking /chat/me again after the n-th failure in a row (then every 30 s). */
const ME_RETRY_MS = [2000, 5000, 10000, 20000, 30000];

function stopMeRetry(app: ChatApp): void {
  clearTimeout(app.meTimer);
  app.meTimer = undefined;
  app.meFailed = false;
  app.meTries = 0;
}

/**
 * Asks the server who this is (GET /chat/me) and starts the editor's or the visitor's chat. Only the server's answer makes this an editor's
 * chat: until it has said so this browser is a visitor. When the server can't be reached the chat is the visitor's, a line under the header
 * says the sign-in couldn't be checked, and it is asked again quietly (on a timer, when the panel is opened, when the page comes back and
 * when the phone is back online) until the server answers.
 */
export function refreshMe(app: ChatApp): Promise<void> {
  clearTimeout(app.meTimer);
  app.meTimer = undefined;
  if (!app.canSignIn || !app.auth.getSession()) {
    stopMeRetry(app);
    app.me = { signedIn: false, email: "" };
    return visitorCheck(app);
  }
  const seq = ++app.meSeq;
  if (!app.meFailed) {
    app.checkingMe = true; // the first check: "Checking your sign-in…"; a retry leaves the visitor's chat as it is
    app.renderAll();
  }
  return authedFetch(app, `${app.apiBase}/me`, { signal: AbortSignal.timeout(ME_TIMEOUT_MS) })
    .then(async (res) => {
      if (!res.ok) {
        let j: { disabled?: boolean } | null;
        try {
          j = await res.json();
        } catch {
          throw new Error("me");
        }
        if (j && j.disabled === true) {
          const stop = new Error("locked");
          stop.name = "Locked";
          throw stop;
        }
        throw new Error("me");
      }
      return res.json();
    })
    .then(
      (j: { signedIn?: boolean; email?: unknown; role?: string; public_enabled?: boolean; last_reply?: { at?: unknown; conversation_id?: unknown }; tray?: unknown }) => {
        if (seq !== app.meSeq) return; // a newer check (a sign-in, a retry) answers instead
        stopMeRetry(app);
        app.me = { signedIn: !!j.signedIn, email: String(j.email || "") };
        app.checkingMe = false;
        // a reply that came while this browser wasn't looking (a follow-up after the photos were read): the bubble's dot
        const last = j.last_reply && typeof j.last_reply.at === "string" ? j.last_reply.at : "";
        if (last && j.role === "editor") {
          if (!app.seenAt()) app.markSeen(last); // first time on this browser: nothing is "new"
          else if (last > app.seenAt() && app.panelHidden) {
            // a new visit opens the chat with the unseen reply (a follow-up after the photos were read), not a blank one
            if (app.newVisit && typeof j.last_reply!.conversation_id === "string") app.visitResumeId = j.last_reply!.conversation_id;
            app.unread = true;
            app.paintNotice();
            app.saveUi();
          }
          app.noteReply(last);
        }
        if (j.role === "editor") {
          app.locked = app.locked === "off" ? null : app.locked;
          enterEditor(app, cleanCount(j.tray));
        } else if (j.public_enabled === false) {
          app.lock(j.signedIn ? "account" : "signin"); // editors only: this account (or no account) can't use it
        } else {
          if (j.public_enabled === true) rememberPublic(app.session, true);
          goPublic(app);
        }
      },
      (err: Error) => {
        if (seq !== app.meSeq) return;
        if (err && err.name === "Locked") {
          stopMeRetry(app);
          app.checkingMe = false;
          return app.lock("off");
        }
        if (err && err.name === "AuthExpired") {
          stopMeRetry(app);
          app.checkingMe = false;
          return; // the sign-out event has taken the panel back to the visitor chat
        }
        if (!app.auth.getSession()) return void refreshMe(app); // signed out meanwhile: the visitor's chat
        // Couldn't reach the server (offline, a timeout, a server error): the visitor's chat, with a line saying so, and ask again.
        const wait = ME_RETRY_MS[Math.min(app.meTries, ME_RETRY_MS.length - 1)];
        app.meTries++;
        const first = !app.meFailed;
        app.meFailed = true;
        app.me = { signedIn: false, email: "" };
        app.checkingMe = false;
        if (first || app.mode !== "public") goPublic(app);
        else app.paintHeader();
        app.meTimer = setTimeout(() => void refreshMe(app), wait);
      },
    );
}

/**
 * A signed-out visitor: GET /chat/me without a token says whether the chat is open to visitors (`public_enabled`). When it is for editors only
 * the panel is the sign-in screen from the start, so nobody types a message only to be told afterwards. The answer is kept for the tab
 * (`recipes-chat-public`): later pages open straight on it and ask again quietly. While nobody knows yet the panel says "Opening the chat…" and
 * sending waits; if the server can't be reached it is the visitor's chat (a message then gets the server's own answer, a sign-in screen included).
 */
function visitorCheck(app: ChatApp): Promise<void> {
  if (app.locked === "off") {
    app.checkingMe = false;
    app.renderAll();
    return Promise.resolve();
  }
  const seq = ++app.meSeq;
  const known = publicKnown(app.session);
  const show = (open: boolean | null) => {
    app.checkingMe = false;
    if (app.locked === "signin" || app.locked === "account") app.locked = null;
    if (app.mode !== "public") goPublic(app); // an editor's chat that was open leaves the panel
    if (open === false) app.lock("signin");
    else app.renderAll();
  };
  if (known !== null) show(known); // this tab knows: no wait
  else if (!app.checkingMe) {
    app.checkingMe = true;
    app.renderAll();
  }
  return fetch(`${app.apiBase}/me`, { signal: AbortSignal.timeout(ME_TIMEOUT_MS) })
    .then(async (res) => {
      const j = (await res.json().catch(() => null)) as { disabled?: boolean; public_enabled?: boolean } | null;
      if (seq !== app.meSeq || app.auth.getSession()) return; // signed in meanwhile: that check answers
      if (j && j.disabled === true) {
        app.checkingMe = false;
        return app.lock("off");
      }
      if (!res.ok || !j || typeof j.public_enabled !== "boolean") return void (known === null && show(null));
      rememberPublic(app.session, j.public_enabled);
      if (j.public_enabled !== known) show(j.public_enabled);
    })
    .catch(() => {
      if (seq !== app.meSeq || app.auth.getSession()) return;
      if (known === null) show(null);
    });
}

// --- the chats list ---
export function setListing(app: ChatApp, on: boolean): void {
  app.listing = !!on;
  app.redraw();
  if (app.listing) loadList(app);
}
function loadList(app: ChatApp): void {
  app.list = { state: "loading", convs: [], now: 0, current: null, gen: app.list.gen + 1 };
  app.redraw();
  authedFetch(app, `${app.apiBase}/conversations`)
    .then((res) => {
      if (!res.ok) throw new Error("list");
      return res.json();
    })
    .then(
      (j: { conversations?: unknown }) => {
        if (!app.listing) return;
        const convs = (Array.isArray(j.conversations) ? j.conversations : []).filter((c: unknown) => !!c && typeof (c as { id?: unknown }).id === "string");
        app.list = { state: "ready", convs, now: Date.now(), current: app.chat.server ? app.chat.id : null, gen: app.list.gen + 1 };
        app.redraw();
      },
      (err: Error) => {
        if (!app.listing || (err && err.name === "AuthExpired")) return;
        app.list = { ...app.list, state: "failed" };
        app.redraw();
      },
    );
}
export function toggleListing(app: ChatApp): void {
  setListing(app, !app.listing);
}
/** A chat picked from the list. */
export function openChat(app: ChatApp, c: { id: string; title?: unknown }): void {
  if (app.streaming) app.streaming.abort();
  app.streaming = null;
  app.setBusy(false);
  app.chat = { server: true, id: c.id, title: String(c.title || ""), messages: [] };
  setListing(app, false);
  app.paintHeader();
  app.renderAll();
  void loadConversation(app, c.id);
}
/** Deletes a chat from the list: true when it is gone (or was already). */
export function deleteChat(app: ChatApp, id: string): Promise<boolean> {
  return authedFetch(app, `${app.apiBase}/conversations/${encodeURIComponent(id)}`, { method: "DELETE" }).then(
    (res) => {
      if (!res.ok && res.status !== 404) return false;
      app.list = { ...app.list, convs: app.list.convs.filter((c) => c.id !== id) };
      if (app.chat.server && app.chat.id === id) {
        app.chat = { server: true, id: null, title: "", messages: [] };
        app.rememberEditorChat();
        app.paintHeader();
        app.renderAll();
      }
      app.redraw();
      return true;
    },
    (err: Error) => {
      if (err && err.name === "AuthExpired") throw err;
      return false;
    },
  );
}

// --- thumbs up / down under a turn's last message (editors only) ---
/** Sends (or, with null, clears) the score of a turn; false when the server didn't take it. */
export function postFeedback(app: ChatApp, convId: string | null, m: Message, value: 0 | 1 | null, fb: Feedback | null): Promise<boolean> {
  const body: Record<string, unknown> = { conversation_id: convId, turn_id: m.turn_id, value };
  if (value === 0 && fb) {
    body.reasons = fb.reasons;
    body.note = fb.note;
  }
  return authedFetch(app, `${app.apiBase}/feedback`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(
    (res) => res.ok,
    () => false,
  );
}

export type { Locked };
