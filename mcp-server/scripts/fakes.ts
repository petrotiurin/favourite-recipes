// Fakes for the outside world, shared by the local dev harness (scripts/dev.ts) and the tests, so nothing here ever
// touches the real GitHub, OpenRouter or Supabase:
//   createFakeGitHub    the repo's recipes/, images/, shopping-list.json and use-by.json read from disk; commits stay in memory
//   createMockOpenRouter a scripted, deterministic chat model that streams OpenAI-format SSE and exercises tool calls
//   createFakeSupabase  Auth (token check, password and email-code sign-in, refresh, logout) and PostgREST for the chat's tables
//                       (conversations, messages) and RPCs (rate_limit_hit, purge_old_chats), all in memory
import { readdirSync, readFileSync, existsSync } from "node:fs";

const REPO_ROOT = new URL("../../", import.meta.url);

// --- GitHub -------------------------------------------------------------------------------------------------------

/**
 * A fake of the GitHub REST calls lib/github.ts makes. `files` is a Map of repo path -> Buffer, seeded from the working tree
 * (never written back). `clean: true` strips draft/current/next flags so tests start from a known book.
 */
export function createFakeGitHub({ repo = "petrotiurin/favourite-recipes", clean = false, root = REPO_ROOT }: any = {}) {
  const files = new Map();
  for (const dir of ["recipes", "images/recipes", "data"]) {
    const base = new URL(`${dir}/`, root);
    if (!existsSync(base)) continue;
    for (const f of readdirSync(base)) files.set(`${dir}/${f}`, readFileSync(new URL(f, base)));
  }
  for (const f of ["shopping-list.json", "use-by.json", "astro.config.ts"]) if (existsSync(new URL(f, root))) files.set(f, readFileSync(new URL(f, root)));
  // The fake photo reader (fakeRead below) makes a dish's main ingredient from its title's last word: give those words a catalogue item, so
  // its recipes pass the write-time checks. Only in the fake repo.
  if (files.has("data/ingredients.json")) {
    const cat: Record<string, any> = JSON.parse(files.get("data/ingredients.json").toString());
    cat["test-main"] = { name: "Test main ingredient", section: "Fresh produce", unit: "g", aliases: FAKE_MAINS.filter((w) => !Object.values(cat).some((e) => [e.name, ...(e.aliases || [])].some((n) => n.toLowerCase() === w))) };
    files.set("data/ingredients.json", Buffer.from(JSON.stringify(cat, null, 2) + "\n"));
  }
  if (clean) for (const [p, buf] of files) if (p.endsWith(".md")) files.set(p, Buffer.from(buf.toString().replace(/^(draft|current|made|next): true\n/gm, "")));

  const blobs = new Map();
  const trees = new Map();
  const commits = new Map<any, any>([["c0", { tree: "t0" }]]);
  let head = "c0";
  let n = 0;
  const commitLog: any[] = [];
  const requests: string[] = []; // "METHOD /path", in order

  async function fetch(url: any, init: any = {}) {
    const u = new URL(url);
    const path = decodeURI(u.pathname.replace(`/repos/${repo}`, ""));
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    const json = (o: any, status = 200) => new Response(JSON.stringify(o), { status });
    requests.push(`${method} ${path}`);
    if (method === "POST" && path === "/graphql") {
      // the whole book in one request (fetchBook): each variable but owner and name is "<sha>:<path>"
      const at = (k: string) => body.variables[k].slice(body.variables[k].indexOf(":") + 1);
      const blob = (p: string) => (files.has(p) ? { text: files.get(p).toString("utf8"), isBinary: false, isTruncated: false } : null);
      const dir = `${at("recipes")}/`;
      const entries = [...files.keys()].filter((k) => k.startsWith(dir)).map((k) => ({ name: k.slice(dir.length), type: "blob", object: blob(k) }));
      const rest = Object.keys(body.variables).filter((k) => !["owner", "name", "recipes"].includes(k));
      return json({ data: { repository: { recipes: { entries }, ...Object.fromEntries(rest.map((k) => [k, blob(at(k))])) } } });
    }
    if (method === "GET" && path.startsWith("/contents/")) {
      const p = path.slice("/contents/".length);
      if (files.has(p)) return new Response(files.get(p));
      const entries = [...files.keys()].filter((k) => k.startsWith(p + "/") && !k.slice(p.length + 1).includes("/"));
      return entries.length ? json(entries.map((k) => ({ type: "file", name: k.split("/").pop() }))) : json({}, 404);
    }
    if (method === "POST" && path === "/git/blobs") { const sha = `b${++n}`; blobs.set(sha, Buffer.from(body.content, "base64")); return json({ sha }); }
    if (method === "GET" && path.startsWith("/git/ref/")) return json({ object: { sha: head } });
    if (method === "GET" && path.startsWith("/git/commits/")) return json({ tree: { sha: commits.get(path.split("/").pop()).tree } });
    if (method === "POST" && path === "/git/trees") { const sha = `t${++n}`; trees.set(sha, body.tree); return json({ sha }); }
    if (method === "POST" && path === "/git/commits") { const sha = `c${++n}`; commits.set(sha, { tree: body.tree, message: body.message }); return json({ sha, html_url: `https://github.com/x/commit/${sha}` }); }
    if (method === "PATCH" && path.startsWith("/git/refs/")) {
      const c = commits.get(body.sha);
      for (const e of trees.get(c.tree)) e.sha === null ? files.delete(e.path) : files.set(e.path, blobs.get(e.sha));
      head = body.sha;
      commitLog.push({ message: c.message, paths: trees.get(c.tree).map((e: any) => e.path) });
      return json({});
    }
    throw new Error(`fake GitHub: unexpected call ${method} ${path}`);
  }
  return { fetch, files, commitLog, requests };
}

// --- OpenRouter chat -----------------------------------------------------------------------------------------------

const sse = (events: any, delayMs: any) => {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (const e of events) {
          controller.enqueue(encoder.encode(`data: ${e === "[DONE]" ? e : JSON.stringify(e)}\n\n`));
          if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        }
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } }
  );
};

const chunk = (delta: any, finish: string | null = null) => ({ id: "gen-mock", provider: "Mock", model: "mock/model", choices: [{ index: 0, delta, finish_reason: finish }] });

/** Streams `text` word by word, then tool calls (arguments split in two pieces, like a real model), then usage. */
function scriptedStream({ text = "", calls = [], delayMs = 12 }: { text?: string; calls?: any[]; delayMs?: number }) {
  const events: any[] = [chunk({ role: "assistant", content: "" })];
  for (const word of text.match(/\S+\s*/g) || []) events.push(chunk({ content: word }));
  calls.forEach((c, index) => {
    const args = JSON.stringify(c.arguments);
    const half = Math.ceil(args.length / 2);
    events.push(chunk({ tool_calls: [{ index, id: `call_mock_${index}_${c.name}`, type: "function", function: { name: c.name, arguments: "" } }] }));
    events.push(chunk({ tool_calls: [{ index, function: { arguments: args.slice(0, half) } }] }));
    events.push(chunk({ tool_calls: [{ index, function: { arguments: args.slice(half) } }] }));
  });
  events.push(chunk({}, calls.length ? "tool_calls" : "stop"));
  events.push({ id: "gen-mock", provider: "Mock", model: "mock/model", choices: [] as any[], usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280, cost: 0.0004 } });
  events.push("[DONE]");
  return sse(events, delayMs);
}

const replies = (...r: any[]) => ({ name: "suggest_replies", arguments: { replies: r } });
const showRecipes = (slugs: any) => ({ name: "show_recipes", arguments: { slugs, reason: "mock" } });
const rowsOf = (toolMessage: any) => {
  try {
    const rows = JSON.parse(toolMessage.content);
    return Array.isArray(rows) ? rows : [];
  } catch {
    // "No recipes match", or a long result the server cut off: pull out the rows that are whole
    return [...String(toolMessage.content).matchAll(/"slug":\s*"([^"]+)",\s*"title":\s*"((?:[^"\\]|\\.)+)"/g)].map((m) => ({ slug: m[1], title: m[2] }));
  }
};


// --- the editor's scripted flows (stage tools, ask_user, Finalise) ------------------------------------------------------------------
const titleCase = (t: any) => t.replace(/\b\w/g, (c: any) => c.toUpperCase());
const callsOf = (m: any) => (m.tool_calls || []).map((c: any) => ({ name: c.function.name, args: (() => { try { return JSON.parse(c.function.arguments); } catch { return {}; } })(), id: c.id }));

/** The editor's flows. Returns a scripted response, or null when the message is not one of them. */
function editorFlow({ msgs, lastUserIdx, user, note, opts }: any) {
  const after = msgs.slice(lastUserIdx + 1);
  const turnCalls = after.filter((m: any) => m.role === "assistant").flatMap(callsOf);
  const lastCall = turnCalls[turnCalls.length - 1];
  const lastResult = after.filter((m: any) => m.role === "tool").at(-1);
  const pageSlug = String(note || "").match(/viewing: .+? \(([a-z0-9-]+)\)/)?.[1];
  const tray = (name: any, args: any, text: any) => scriptedStream({ ...opts, text, calls: [{ name, arguments: args }] });
  const ask = (question: any, options: any, text = "") => scriptedStream({ ...opts, text, calls: [{ name: "ask_user", arguments: { question, options } }] });
  const done = (text: any, ...chips: any[]) => scriptedStream({ ...opts, text, calls: [replies(...(chips.length ? chips : ["Anything else?"]))] });

  // "we've got 6 eggs and plenty of rice": read the list, stage what is at home
  const haveLine = user.match(/we(?:'ve| have)(?: got)? (.+)/);
  if (haveLine) {
    if (!lastCall) return tray("get_shopping_list", {}, "Let me check the list.");
    if (lastCall.name === "get_shopping_list") {
      let stored: any[] = [];
      // the chat's compact table: "Section | Name | quantity | at home | recipes"
      stored = String(lastResult.content).split("\n").filter((l) => l.split(" | ").length === 5 && !/^Item names|^Recipes:/.test(l)).map((l) => { const [, name, quantity] = l.split(" | "); return { name, quantity }; });
      const items: any[] = [];
      for (const phrase of haveLine[1].replace(/[.!]$/, "").split(/,| and /)) {
        const m = phrase.trim().match(/^(?:(\d+(?:\.\d+)?)\s*(?:g|ml)?\s+)?(?:plenty of |loads of |lots of )?(.+)$/);
        const word = m?.[2]?.replace(/s$/, "");
        const hit = word && stored.find((i) => i.name.toLowerCase().includes(word));
        if (hit) items.push({ name: hit.name, have: m[1] && /\d/.test(hit.quantity || "") ? Number(m[1]) : true });
      }
      if (!items.length) return done("None of that is on the shopping list, so there's nothing to record.", "What's left to buy?");
      return tray("stage_stocktake", { items }, "I'll note that in the tray.");
    }
    if (lastCall.name === "stage_stocktake") return done("It's in the tray as an At home card. Tap Save now on it when you're ready; it doesn't touch next week.", "What's left to buy?");
  }
  // "I froze the brie" / "I took the brie out of the freezer": read the use-by dates, stage the change (docs/use-by.md)
  const froze = user.match(/\b(?:i |we )?(froze|unfroze|took) (?:the )?([a-z -]+?)(?: out of the freezer)?[.!]?$/);
  if (froze) {
    if (!lastCall) return tray("get_use_by", {}, "Let me check the use-by dates.");
    if (lastCall.name === "get_use_by") {
      const word = froze[2].trim().replace(/s$/, "");
      const line = String(lastResult.content).split("\n").find((l) => l.split(" | ").length === 5 && l.split(" | ")[1].toLowerCase().includes(word));
      if (!line) return done(`${froze[2]} isn't in the last delivery, so there's no date to change.`, "What needs using up?");
      return tray("stage_use_by", { items: [{ item: line.split(" | ")[0], frozen: froze[1] === "froze" }] }, "I'll note that in the tray.");
    }
    if (lastCall.name === "stage_use_by") return done("It's in the tray as a Use by card. Tap Save now on it when you're ready; it doesn't touch next week.", "What needs using up?");
  }
  // photos the user attached: the mock never sees them either. It sends them to the photo reader and ends its turn.
  const full = contentText(msgs[lastUserIdx]);
  const attached = full.match(/The user attached (\d+) photos? to this message: (photo-\d+)/);
  if (attached && !/photos read\./.test(full)) {
    // "mock-forget-photos": the model that never calls the reader ("silently": doesn't even mention the photo; "and ask": asks something first)
    if (user.includes("mock-forget-photos")) return user.includes("and ask") ? ask("Next week or just the book?", ["Next week", "Just the book"]) : done(user.includes("silently") ? "Here you go." : "I'll get that photo read now.", "What's planned?");
    if (!lastCall) return tray("read_recipe_photos", {}, "");
    if (lastCall.name === "read_recipe_photos") return done(`I'm reading your ${attached[1] === "1" ? "photo" : `${attached[1]} photos`} now. I'll come back when they're done.`, "What's planned?");
  }
  // "the photos are grouped wrong" with no exact change: the correction view (the site builds it from the photos as read)
  if (/grouped wrong|wrong recipe|isn't part of|not part of|wrong photos/.test(user)) {
    if (!lastCall) return tray("fix_photo_groups", {}, "");
    if (lastCall.name === "fix_photo_groups") return done(/"shown":true/.test(String(lastResult.content)) ? "Here's how I grouped them. Tap the photo that's in the wrong recipe." : "I haven't read any photos in this chat yet.");
  }
  // corrections: "3 and 4 are one recipe" / "2 and 3 are different" / "skip photo 4"
  const pairQ = msgs.slice(0, lastUserIdx).reverse().find((m: any) => m.role === "assistant" && m.tool_calls)?.tool_calls?.map((c: any) => { try { return JSON.parse(c.function.arguments).question || ""; } catch { return ""; } }).find((q: any) => /may be one recipe/.test(q));
  const pairAsked = pairQ?.match(/Photos (\d+) and (\d+)/);
  const joinAsk = user.match(/(\d+) and (\d+) are (one|the same) recipe/) || (pairAsked && user === "same recipe" ? pairAsked : null);
  const splitAsk = user.match(/(\d+) and (\d+) are different/) || (pairAsked && user === "two recipes" ? pairAsked : null);
  const skipAsk = user.match(/skip photo (\d+)/);
  if (joinAsk || splitAsk || skipAsk) {
    if (!lastCall) return tray("read_recipe_photos", joinAsk ? { join: [[Number(joinAsk[1]), Number(joinAsk[2])]] } : splitAsk ? { split: [[Number(splitAsk[1]), Number(splitAsk[2])]] } : { skip: [Number(skipAsk[1])] }, "");
    return done(skipAsk && !joinAsk && !splitAsk ? `Skipped photo ${skipAsk[1]}.` : "Done: I'll come back when they're read again.");
  }
  // the site's note: photos read. Stage every recipe marked ok (one reply, several calls); the site's card asks about the unsure pairs.
  if (/photos read\./.test(full)) {
    const ok = [...full.matchAll(/^(photo-[\d+]+)[^\n]*· ok$/gm)].map((m) => m[1]).filter((id) => !/looks like/.test(full.split("\n").find((l: any) => l.startsWith(`${id}`)) || ""));
    const unsure = full.match(/unsure: photo-(\d+) and photo-(\d+) may be one recipe/);
    if (!lastCall && ok.length) {
      const dish = full.match(/^(photo-\d+): a photo of a dish/m)?.[1];
      return scriptedStream({ ...opts, text: "", calls: ok.map((id) => ({ name: "stage_create_recipe", arguments: { from_photo: id, next_week: true, ...(dish && msgs.some((m: any) => m.role === "user" && /as the photo/.test(userText(m).toLowerCase())) ? { photo_from_attachment: Number(dish.slice(6)) } : {}) } })) });
    }
    // unsure pairs are asked on the site's photo groups card under the reply, never by the model
    const look = unsure || /^check: /m.test(full) ? " A couple of photos need a look on the card below." : "";
    if (ok.length) return done(`Added ${ok.length} recipe${ok.length === 1 ? "" : "s"} from your photos to the tray; their photos are being made.${look}`, "Add another", { label: "Finalise list", action: "finalise_plan" });
    if (look) return done(`I've read your photos.${look}`);
    if (/already in the (tray|book)|in this lot/.test(full)) return done("I've read your photos: those recipes are already in the tray or the book, so I didn't add them again. Say \"add mine anyway\" if they're different.", "What's planned?");
    return done("I've read your photos but there was nothing I could add straight away.", "Try again");
  }
  // a link: read it with fetch_url, then stage the recipe from the page's own recipe data
  const link = userText(msgs[lastUserIdx]).match(/https?:\/\/[^\s)]+/)?.[0];
  if (link && !/add a new recipe:/.test(user)) {
    if (!lastCall) return tray("fetch_url", { url: link }, "Let me read that page.");
    if (lastCall.name === "fetch_url") {
      const body = String(lastResult.content);
      const json = body.match(/\(JSON-LD[^\n]*\):\n([\s\S]*?)\nPage text:/)?.[1];
      let recipe;
      try { recipe = JSON.parse(json!); } catch { /* none */ }
      if (!recipe) return done("I couldn't read a recipe off that page. Could you paste it or send a screenshot?", "I'll paste it");
      const ingredients = (recipe.ingredients || []).map((line: any) => {
        const m = line.match(/^(\d+(?:\.\d+)?)\s*(g|kg|ml|l|tbsp|tsp|cup)?\s+(.+)$/i);
        return m ? { amount: Number(m[1]), ...(m[2] ? { unit: m[2].toLowerCase() } : {}), name: m[3].trim() } : { amount: 1, name: line };
      });
      return tray("stage_create_recipe", {
        title: recipe.name || "Linked Recipe", course: ["Dinner"], total_mins: recipe.total_mins || 30, serves: 4, calories: 400,
        ingredients, instructions: (recipe.steps || ["Cook everything."]).map((x: any) => x), image_url: link, next_week: true, reason: "from a link",
      }, `I read ${recipe.name || "the page"} and will put it in the tray.`);
    }
    if (lastCall.name === "stage_create_recipe") return done("It's in the tray as a draft for next week, with the page's own photo. It isn't on the site until you tap Save.", "Add another", { label: "Finalise list", action: "finalise_plan" });
  }
  // a model that stages an edit and then says nothing at all (the server adds the confirmation line and chips)
  if (user.includes("mock-silent-edit") && pageSlug) {
    if (!lastCall) return tray("stage_update_recipe", { slug: pageSlug, total_mins: 33 }, "");
    return scriptedStream({ ...opts });
  }
  // the same with a new recipe whose card has a problem (no such catalogue item); "then fix" stages it again without the problem
  if (user.includes("mock-silent-problem")) {
    const stage = (name: string) => tray("stage_create_recipe", { title: "Problem Pasta", course: ["Dinner"], total_mins: 20, serves: 2, calories: 400, next_week: true, ingredients: [{ amount: 1, name }], instructions: [`Cook the **${name}**.`] }, "");
    if (!lastCall) return stage("zorblax");
    // "as text": keeps trying until its tools are taken away (the last round, see fetch), then writes the call as text, as DeepSeek does
    if (user.includes("as text")) return stage(`zorblax ${"abcdefgh"[after.filter((m: any) => m.role === "tool").length]}`);
    if (user.includes("then fix") && /PROBLEM/.test(String(lastResult?.content))) return stage("onion");
    return scriptedStream({ ...opts });
  }
  // a new recipe
  const created = user.match(/add a new recipe( with a garnish)?:\s*(.+)$/);
  if (created) {
    if (!lastResult) {
      const title = titleCase(created[2].trim());
      const garnish = created[1] ? [{ name: "sesame seeds", note: "to serve", optional: true }, { name: "chilli oil", note: "to serve", optional: true }] : [];
      return tray("stage_create_recipe", {
        title, course: ["Dinner"], tags: ["Quick"], total_mins: 20, serves: 2, calories: 450,
        ingredients: [{ amount: 200, unit: "g", name: "pasta" }, { amount: 2, unit: "clove", name: "garlic" }, { amount: 2, unit: "tbsp", name: "olive oil" }, { name: "parmesan", note: "to serve" }, ...garnish],
        instructions: ["Boil the **pasta** until al dente.", "Fry the **garlic cloves** in the **olive oil** for a minute.", "Toss the **pasta** in the pan and top with **parmesan**."],
        next_week: true, reason: "from this chat",
      }, `I'll put ${title} in the tray.`);
    }
    return done("It's in the tray as a draft for next week, and its photo is being made. It isn't on the site until you tap Save.", "Add another", { label: "Finalise list", action: "finalise_plan" });
  }
  // "add this to next week" on a recipe page
  if (/\badd\b/.test(user) && user.includes("next week") && pageSlug) {
    if (!lastResult) return tray("stage_set_week_recipes", { slugs: [pageSlug], add: true, reason: "from the recipe page" }, "I'll add it to next week in the tray.");
    return done("Added to next week in the tray. It's not saved to the site yet.", { label: "Finalise list", action: "finalise_plan" }, "Not yet");
  }
  // a quick fix
  const mins = user.match(/(\d+)\s*minutes?/);
  if (mins && /it's|its|actually|not/.test(user) && pageSlug) {
    if (!lastResult) return tray("stage_update_recipe", { slug: pageSlug, total_mins: Number(mins[1]), reason: "quick fix from the recipe page" }, "I'll stage that fix.");
    return done("Staged. Its card in the tray has a Save now button for a small fix like this.");
  }
  // asking to save
  if (/\bsave\b/.test(user) && !user.includes("finalise")) {
    return done("Nothing is saved until you tap Save to site, and because this changes next week, the shopping list has to be made first.", { label: "Finalise list", action: "finalise_plan" }, "Not yet");
  }
  // clashes
  const clash = String(note || "").match(/\[([a-f0-9]{8})\][^\n]*CLASH/)?.[1];
  if (clash && /clash|changed|resolve/.test(user) && !lastResult) return ask("That recipe changed on the site since you staged this. What now?", ["Keep yours", "Keep theirs", "Drop it"]);
  if (clash && /^(keep yours|keep theirs|drop it)$/.test(user)) {
    if (!lastResult) return tray("resolve_clash", { id: clash, resolution: ({ "keep yours": "keep_mine", "keep theirs": "keep_theirs", "drop it": "drop" } as Record<string, string>)[user] }, "");
    return done("Done.", { label: "Finalise list", action: "finalise_plan" });
  }

  // Finalise list, and the answers it asks for
  const prev = msgs.slice(0, lastUserIdx).reverse().find((m: any) => m.role === "assistant" && m.tool_calls);
  const prevAsk = prev ? callsOf(prev).find((c: any) => c.name === "ask_user")?.args : null;
  const finaliseTap = user === "finalise list" || /tapped "finalise list"/i.test(String(note || ""));
  const nextN = Number(String(note || "").match(/Next week on the site now: (\d+) recipe/)?.[1] || 0);
  // Finalise step (2): the site built the list and flags what to review. Round up the fractions, then one line.
  if (/Finalise step \(2\): the site has built next week's shopping list/.test(String(note || ""))) {
    const fractions = [...String(note).matchAll(/\[fraction:([a-z0-9-]+)\]/g)].map((m) => m[1]);
    if (!lastCall && fractions.length) return tray("stage_shopping_list_edits", { edits: fractions.map((id) => ({ round_up: id })) }, "");
    return scriptedStream({ ...opts, text: fractions.length ? `I rounded up ${fractions.length === 1 ? "one item" : `${fractions.length} items`} bought whole; the rest looks right.` : "The list looks right." });
  }
  const answer = user;
  if (finaliseTap && !lastCall) {
    if (nextN > 0) {
      const nextSlugs = [...String(note || "").match(/Next week on the site now: ([^\n]*)/)?.[1].matchAll(/\(([a-z0-9-]+)\)/g) || []].map((m) => m[1]);
      // the recipes' cards first, then the question (both in one reply: the question ends the turn)
      return scriptedStream({ ...opts, text: "Next week already has recipes, so first: is it ready to become this week?", calls: [showRecipes(nextSlugs.slice(0, 6)), { name: "ask_user", arguments: { question: `Next week has ${nextN} recipe${nextN === 1 ? "" : "s"}. Is it ready to become this week?`, options: ["Start next week", "No, just add these"] } }] });
    }
    // next week is empty: the site runs Finalise itself (no promote question); the model isn't asked
    return done("Next week is empty, so there's nothing to switch.");
  }
  if (prevAsk && /ready to become this week/.test(prevAsk.question)) {
    if (answer === "not yet") return done("Okay: nothing changes, and next week and its list stay as they are. Say the word when you want to finalise.", { label: "Finalise list", action: "finalise_plan" });
    // "Start next week" is answered by the server (the week switch card); a model that gets it anyway shows the same card
    if (answer === "start next week" || answer === "promote it") return !lastCall ? tray("review_drafts", {}, "Here's what starting next week does.") : done("");
  }
  // asking to start next week any time (the starter chip "Start next week (n)", "promote next week", "make next week current"): the model
  // routes it to the week switch card; with nothing in next week the tool says so and the model passes it on
  if (/^(?:ok,? |please )?(?:start (?:the )?next week|promote next week|make next week current|move next week (?:up|to this week)|switch weeks)\b/.test(answer)) {
    if (!lastCall) return tray("review_drafts", {}, "");
    return /nothing to start/.test(String(lastResult?.content || "")) ? done("Next week has no recipes yet, so there's nothing to start. Shall we plan it?") : done("Here's what starting next week does: pick an answer for every draft, then tap Start the week.");
  }
  return null;
}

// --- the photo reader (a separate vision model, lib/photo-reader.ts) ----------------------------------------------------------------

/** A reader answer for a whole recipe, in the reader's schema. `over` changes fields (and recipe fields under `recipe`). */
export function fakeRead(title: any, over: any = {}) {
  const words = title.toLowerCase().split(" ");
  const main = words[words.length - 1];
  const read = {
    kind: "recipe", has_title: true, has_ingredients: true, has_method: true, mixed_recipes: false,
    recipe: {
      title, course: ["Dinner"], tags: [] as any[], total_mins: 30, total_mins_estimated: false, serves: 4, serves_estimated: false, calories: 450, calories_estimated: true,
      ingredients: [{ amount: 400, amount_max: null, unit: "g", name: main, note: "", optional: false }, { amount: 1, amount_max: null, unit: null, name: "onion", note: "chopped", optional: false }, { amount: 1, amount_max: null, unit: "tbsp", name: "olive oil", note: "", optional: false }],
      instructions: [`Soften the **onion** in the **olive oil**.`, `Add the **${main}** and cook for 20 minutes.`, `Serve the ${title.toLowerCase()} hot.`],
      notes: "",
    },
    dish_description: "", unreadable: "",
  };
  const { recipe, ...rest } = over;
  return { ...read, ...rest, recipe: { ...read.recipe, ...(recipe || {}) } };
}
const FAKE_MAINS = ["aubergine", "aubergines", "bowl", "makhani", "orzo", "risotto", "soup", "tart", "dal", "chilli", "thai", "salmon", "dish", "recipe"];
const DEV_READS = ["Miso Aubergine", "Lemon Chicken Orzo", "Dal Makhani", "Smoky Bean Chilli", "Prawn Pad Thai", "Mushroom Risotto", "Harissa Salmon", "Pea And Mint Soup"];

/** The rounded average colour of a data-URL JPEG ("#c05030"), so tests can tell their solid-colour photos apart after the server re-encodes them. */
async function colourOf(url: any) {
  const { default: sharp } = await import("sharp");
  const { channels } = await sharp(Buffer.from(String(url).split(",")[1] || "", "base64")).stats();
  const hex = (c: any) => (Math.round(c.mean / 16) * 16).toString(16).padStart(2, "0").slice(0, 2);
  return `#${channels.slice(0, 3).map(hex).join("")}`;
}

/** A message's text, whether its content is a string or text + image parts. */
const contentText = (m: any) => (Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n") : String(m.content ?? ""));
const imagesIn = (m: any) => (Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "image_url").length : 0);
const userText = (m: any) => contentText(m).replace(/\n\n\[Note from the site[\s\S]*$/, "");

/**
 * A scripted stand-in for OpenRouter's /chat/completions. Behaviour depends on the latest user message:
 *   "chicken"      -> search_recipes({ include_ingredients: ["chicken"] }), then a short intro + show_recipes (cards) + suggest_replies
 *                     with an action chip ("Open the first one" -> that recipe's page)
 *   "quick"        -> search_recipes (max 25 min) -> cards;   "light" -> search_recipes (max 400 kcal) -> cards
 *   "planned"      -> search_recipes({ week: "next" }) -> cards (the next-week starter chip)
 *   "rice"         -> search_recipes({ text: "rice" }) -> offer_navigation (an "Open <recipe>" button) + replies
 *   "add ... next week" -> a read-only answer with an action chip to the Next week page
 *   "left to buy"  -> the shopping answer (as "shopping")
 *   "this recipe"  -> answers from the site note about the page the user is on (+ suggest_replies)
 *   "shopping"     -> get_shopping_list, then a one-line answer
 *   "mock-402"     -> HTTP 402 (out of credit);   "mock-500" -> HTTP 500;   "mock-stream-error" -> an error event mid-stream
 *   "mock-add"     -> asks for create_recipe, which the public caller must be refused (shows the refusal path)
 *   "mock-call:x"  -> asks for the tool x with no arguments (the auth tests walk the whole registry with it)
 *   anything else  -> a plain reply + suggest_replies
 * An editor's turn (the stage tools are offered) also knows:
 *   "add a new recipe: test pasta"     -> stage_create_recipe (a draft for next week, photo generated), then a short answer
 *   "add this to next week" on a recipe page -> stage_set_week_recipes for that page's recipe
 *   "it's 35 minutes" on a recipe page -> stage_update_recipe (a quick fix, eligible for Save now)
 *   "save it"                          -> explains and offers the chips Finalise list / Not yet
 *   "Finalise list" (the button)       -> asks "Next week has N recipes. Is it ready to become this week?" when it has, then the
 *                                         week switch card (the server answers "Start next week" itself), then the list's review;
 *                                         answers: "Start next week", "Not yet"
 * `requests` records every request body, so tests can assert on what the server sent.
 */
export function createMockOpenRouter({ delayMs = 12, readDelayMs = 0 }: any = {}) {
  const requests: any[] = [];
  const readerRequests: any[] = [];
  const decisionRequests: any[] = [];
  // The photo reader: `mock.readerFor({ colours, consecutive })` may return a reader answer, { status, body } for an HTTP error, or { throws } to
  // fail the connection; by default every photo is a whole recipe picked by its colour.
  // The grouping model (OpenRouter's decisions endpoint): `mock.sameFor({ a, b })` (a and b are the two photos' colours) may return the
  // probability that they are one recipe, or `mock.decisionsFail` = { status, body } / { throws }; by default photos of the same colour are one
  // recipe (0.95) and any others are not (0.03).
  const mock: any = { requests, readerRequests, decisionRequests, readerFor: null, sameFor: null, decisionsFail: null, fetch };
  async function decisions(body: any) {
    decisionRequests.push(body);
    const fail = mock.decisionsFail;
    if (fail?.throws) throw new TypeError(fail.throws);
    if (fail?.status) return new Response(fail.body || "error", { status: fail.status });
    const colours = await Promise.all((body.state || []).filter((p: any) => p.type === "image_url").map((p: any) => colourOf(p.image_url.url)));
    const answers: any = {};
    for (const k of Object.keys(body.questions || {})) {
      const [i, j] = k.slice(1).split("_").map(Number);
      const given = mock.sameFor ? await mock.sameFor({ a: colours[i - 1], b: colours[j - 1], i, j }) : null;
      const same = typeof given === "number" ? given : colours[i - 1] === colours[j - 1] ? 0.95 : 0.03;
      answers[k] = { type: "choice", choice: same >= 0.5 ? "same" : "different", probabilities: { same, different: Math.round((1 - same) * 1000) / 1000 }, confidence: Math.abs(2 * same - 1) };
    }
    return Response.json({ model: `${body.model}-fake`, answers, usage: { input_tokens: 1000 * colours.length, output_tokens: 20, cost: 0.0001 } });
  }
  async function reader(body: any, init: any) {
    readerRequests.push({ ...body, auth: init.headers.Authorization });
    const urls = body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "image_url").map((p: any) => p.image_url.url) : []));
    const colours = await Promise.all(urls.map(colourOf));
    const consecutive = /screenshots of ONE recipe/.test(JSON.stringify(body.messages[1]?.content?.[0] || ""));
    if (readDelayMs) await new Promise((r) => setTimeout(r, readDelayMs));
    let out = mock.readerFor ? await mock.readerFor({ colours, consecutive, body }) : null;
    if (out?.throws) throw new TypeError(out.throws);
    if (out?.status) return new Response(out.body || "error", { status: out.status });
    if (!out) {
      let h = 0;
      for (const c of colours.join("")) h = (h * 31 + c.charCodeAt(0)) % 9973;
      out = fakeRead(DEV_READS[h % DEV_READS.length]);
    }
    const text = typeof out === "string" ? out : JSON.stringify(out);
    if (body.tools) return Response.json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "r1", type: "function", function: { name: "recipe_read", arguments: text } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1000, completion_tokens: 300 } });
    return Response.json({ choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 300 } });
  }
  async function fetch(url: any, init: any) {
    const body = JSON.parse(init.body);
    if (String(url).endsWith("/alpha/decisions")) return decisions(body);
    if (body.response_format?.json_schema?.name === "recipe_read" || body.tools?.some((t: any) => t.function?.name === "recipe_read")) return reader(body, init);
    requests.push({ ...body, auth: init.headers.Authorization, url: String(url) });
    // the loop may add a "you already told the user" note to the last tool result; the mock reads results without it
    const msgs = body.messages.map((m: any) => (m.role === "tool" && typeof m.content === "string" ? { ...m, content: m.content.replace(/\n\n\[Note from the site, not a tool result[\s\S]*$/, "") } : m));
    const lastUserIdx = msgs.findLastIndex((m: any) => m.role === "user");
    const user = userText(msgs[lastUserIdx]).toLowerCase();
    const note = contentText(msgs[lastUserIdx]).match(/\[Note from the site, not from the user: ([\s\S]*)\]$/)?.[1];
    const after = msgs.slice(lastUserIdx + 1);
    const toolResults = after.filter((m: any) => m.role === "tool");
    const lastTool = toolResults[toolResults.length - 1];
    const calledShown = after.some((m: any) => m.role === "assistant" && m.tool_calls?.some((c: any) => c.function.name === "suggest_replies"));
    const opts = { delayMs };

    if (user.includes("mock-402")) return new Response(JSON.stringify({ error: { code: 402, message: "Insufficient credits" } }), { status: 402 });
    if (user.includes("mock-500")) return new Response("boom", { status: 500 });
    if (user.includes("mock-stream-error")) return sse([chunk({ role: "assistant", content: "Let me" }), { error: { code: 500, message: "upstream died" } }], delayMs);
    if (calledShown) return scriptedStream({ ...opts }); // nothing more to say after the replies were shown
    if (after.some((m: any) => m.role === "assistant" && m.tool_calls?.some((c: any) => c.function.name === "ask_user"))) return scriptedStream({ ...opts }); // the question is on screen: the answer comes next
    // the site's reminder about photos nobody sent to the reader: only that tool is offered
    if (user.includes("mock-forget-photos") || /haven't called read_recipe_photos/.test(contentText(msgs[lastUserIdx]))) {
      const only = body.tools?.length === 1 && body.tools[0].function.name === "read_recipe_photos";
      const asked = msgs.filter((m: any) => m.role === "user").map(contentText).join("\n");
      if (only) return scriptedStream({ ...opts, ...(/mock-forget-photos[^\n]*add/i.test(asked) ? { calls: [{ name: "read_recipe_photos", arguments: {} }] } : { text: "no" }) });
    }
    if (user.includes("as text") && !body.tools?.length) return scriptedStream({ ...opts, text: `${user.includes("with words") ? "Fixing that now. " : ""}<｜DSML｜ calls>\n<｜DSML｜ invoke name="stage_update_recipe">` });
    if (body.tools?.some((t: any) => t.function.name === "stage_create_recipe")) {
      const flow = editorFlow({ msgs, lastUserIdx, user, note, opts });
      if (flow) return flow;
    }

    // "mock-call:<tool>" asks for that tool with no arguments (the registry-wide auth test uses it), then closes with a line of text.
    const forced = user.match(/mock-call:([a-z_]+)/)?.[1];
    if (forced) {
      if (!lastTool) return scriptedStream({ ...opts, text: "Doing that.", calls: [{ name: forced, arguments: {} }] });
      return scriptedStream({ ...opts, text: "That didn't go through." });
    }
    if (user.includes("mock-add")) {
      if (!lastTool) return scriptedStream({ ...opts, text: "I'll add that.", calls: [{ name: "create_recipe", arguments: { title: "Mock Pie" } }] });
      return scriptedStream({ ...opts, text: "I can't change the site from here, but an editor can sign in to do that.", calls: [replies("How do editors sign in?", "Show me pies")] });
    }
    const searchThenCards = (searchArgs: any, intro: any, none: any) => {
      if (!lastTool) return scriptedStream({ ...opts, text: "Let me check our book.", calls: [{ name: "search_recipes", arguments: searchArgs }] });
      const rows = rowsOf(lastTool);
      const top = rows.slice(0, 3);
      if (!top.length) return scriptedStream({ ...opts, text: none, calls: [replies("What's on this week?", "Show me everything")] });
      return scriptedStream({
        ...opts,
        text: intro(rows.length),
        calls: [
          showRecipes(top.map((r) => r.slug)),
          replies("Under 400 kcal", "Quick ones only", { label: "Open the first one", action: { navigate: top[0].slug } }),
        ],
      });
    };
    if (user.includes("chicken")) return searchThenCards({ include_ingredients: ["chicken"] }, (n: any) => `We have ${n} with chicken. A few to start with:`, "Nothing with chicken in our book yet.");
    if (user.includes("quick")) return searchThenCards({ max_minutes: 25 }, () => "These are all quick:", "Nothing that quick in our book yet.");
    if (user.includes("light") || user.includes("healthy")) return searchThenCards({ max_calories: 400 }, () => "These are light and still filling:", "Nothing that light in our book yet.");
    if (user.includes("planned")) return searchThenCards({ week: "next" }, (n: any) => `${n} recipe${n === 1 ? " is" : "s are"} planned for next week:`, "Nothing is planned for next week yet.");
    if (user.includes("rice")) {
      if (!lastTool) return scriptedStream({ ...opts, calls: [{ name: "search_recipes", arguments: { text: "rice" } }] });
      const first = rowsOf(lastTool)[0];
      if (!first) return scriptedStream({ ...opts, text: "Nothing with rice in our book yet." });
      return scriptedStream({ ...opts, text: `${first.title} is the best match.`, calls: [{ name: "offer_navigation", arguments: { slug: first.slug, label: `Open ${first.title}` } }, replies("Something quicker", "What's on this week?")] });
    }
    if (user.includes("add") && user.includes("next week")) {
      return scriptedStream({ ...opts, text: "Planning is something only a signed-in editor can do, so I can't add it from here. You can see what's planned on the Next week page.", calls: [replies("What's planned?", { label: "Open next week", action: { navigate: "next-week" } })] });
    }
    // cooking help on a recipe page: read the recipe, then answer from it
    const pageSlug = String(note || "").match(/viewing: .+? \(([a-z0-9-]+)\)/)?.[1];
    const scaleTo = user.match(/scale (?:it |this )?(?:for|to) (\d+)/)?.[1];
    const stepNo = user.match(/(?:what'?s|what is|tell me) step (\d+)/)?.[1];
    if (pageSlug && (scaleTo || stepNo || /swap the |substitut|replace the /.test(user))) {
      if (!lastTool) return scriptedStream({ ...opts, text: "Let me check the recipe.", calls: [scaleTo ? { name: "scale_recipe", arguments: { slug: pageSlug, servings: Number(scaleTo) } } : { name: "get_recipe", arguments: { slug: pageSlug } }] });
      const body = String(lastTool.content);
      if (scaleTo) return scriptedStream({ ...opts, text: `For ${scaleTo} people:\n\n${body.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.replace(/\*\*/g, "")).join("\n")}\n\nTimes and pan sizes may need a tweak.`, calls: [replies("Scale it for 2", "Swap an ingredient")] });
      if (stepNo) {
        const steps = (body.split(/^## Instructions/m)[1] || "").split("\n").filter((l) => /^\d+\./.test(l));
        return scriptedStream({ ...opts, text: steps[stepNo - 1] ? `Step ${stepNo}: ${steps[stepNo - 1].replace(/^\d+\.\s*/, "").replace(/\*\*/g, "")}` : `There's no step ${stepNo} in this recipe.`, calls: [replies("What's step 3?", "Scale it for 6")] });
      }
      return scriptedStream({ ...opts, text: "A plain swap: use Greek yogurt with a squeeze of lemon, same amount. It will be a little tangier and less rich.", calls: [replies("Scale it for 6", "What's step 2?")] });
    }
    if (user.includes("this recipe") || user.includes("this one")) {
      const text = note?.includes("is viewing") || note?.includes("viewing:")
        ? `You're looking at ${note.match(/viewing: ([^(]+) \(/)?.[1].trim()}. ${note.match(/serves \d+/)?.[0] ? `It ${note.match(/serves \d+/)[0]}.` : ""} What would you like to know about it?`
        : "I'm not sure which recipe you mean. Open one and ask again, or tell me its name.";
      return scriptedStream({ ...opts, text, calls: [replies("What can I swap?", "How long does it take?", "Something similar")] });
    }
    if (/what can i make|at home\?|what.s in the (cupboard|fridge)/.test(user)) {
      if (!lastTool) return scriptedStream({ ...opts, text: "Let me see what's at home.", calls: [{ name: "recipes_from_home", arguments: {} }] });
      const rows = String(lastTool.content).split("\n").filter((l) => /^[a-z0-9-]+ \| /.test(l)).map((l) => l.split(" | ")[0]);
      if (!rows.length) return scriptedStream({ ...opts, text: String(lastTool.content).slice(0, 200), calls: [replies("What's left to buy?")] });
      return scriptedStream({ ...opts, text: "These use the most of what you have at home:", calls: [showRecipes(rows.slice(0, 3)), replies("Which is quickest?", "What's missing?")] });
    }
    if (user.includes("shopping") || user.includes("left to buy")) {
      if (!lastTool) return scriptedStream({ ...opts, calls: [{ name: "get_shopping_list", arguments: {} }] });
      return scriptedStream({ ...opts, text: "I've had a look at the shopping list for next week.", calls: [replies("What's left to buy?", "Which recipes?")] });
    }
    return scriptedStream({
      ...opts,
      text: "I can help you pick something from our recipe book. What are you in the mood for?",
      calls: [replies("Something quick", "Under 400 kcal", "Use up some chicken")],
    });
  }
  return mock;
}

// --- Supabase ---------------------------------------------------------------------------------------------------------

const UUID_V4 = () => crypto.randomUUID();
const HOUR = 3600;

/**
 * An in-memory Supabase.
 *   Auth      users: { "<access token>": { id, email } } are tokens that are valid from the start (tests); accounts:
 *             [{ id, email, password }] can sign in with a password (POST /auth/v1/token?grant_type=password), with the email code
 *             (/otp then /verify with the code "123456") or refresh (grant_type=refresh_token). Tokens it issues expire after
 *             `tokenTtlSeconds` (default an hour), after which /auth/v1/user answers 401 like the real thing; `expire(token)` ages one now.
 *   PostgREST the chat's tables (conversations, messages) with the filters, ordering and limits lib/chat-store.ts uses, only
 *             for the service-role key (the anon key gets 401, like RLS with no policies), and the RPCs rate_limit_hit and
 *             purge_old_chats (rows older than 14 days go, messages with them).
 * Inspect: `tables.conversations` / `tables.messages` (arrays), `counters`, `calls`.
 */
export function createFakeSupabase({ url = "http://supabase.fake", anonKey = "dev-anon", serviceKey = "dev-service", users = {}, accounts = [], tokenTtlSeconds = HOUR, now = () => Date.now() }: any = {}) {
  const counters = new Map();
  const calls: any[] = [];
  const tables: Record<string, any[]> = { conversations: [] as any[], messages: [] as any[], trays: [] as any[], photo_reads: [] as any[] };
  const objects = new Map(); // storage: "<bucket>/<path>" -> { bytes, type }
  const signed = new Map(); // token -> { key, exp }
  let seq = 0;
  let issued = 0;
  const tokens = new Map(); // access token -> { id, email, exp (ms, or Infinity) }
  for (const [token, u] of Object.entries<any>(users)) tokens.set(token, { ...u, exp: Infinity });
  const refreshTokens = new Map(); // refresh token -> account
  const byEmail = (email: any) => accounts.find((a: any) => a.email.toLowerCase() === String(email || "").toLowerCase());

  function issue(account: any) {
    const n = ++issued;
    const access = `fake-access-${n}`;
    const refresh = `fake-refresh-${n}`;
    tokens.set(access, { id: account.id, email: account.email, exp: now() + tokenTtlSeconds * 1000 });
    refreshTokens.set(refresh, account);
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "bearer",
      expires_in: tokenTtlSeconds,
      expires_at: Math.floor(now() / 1000) + tokenTtlSeconds,
      user: { id: account.id, email: account.email },
    };
  }
  const expire = (token: any) => {
    const t = tokens.get(token);
    if (t) t.exp = 0;
  };

  const json = (body: any, status = 200) => Response.json(body, { status });
  const bearer = (headers: any) => String(headers.Authorization || headers.authorization || "").replace(/^Bearer /, "");

  // ----- Auth
  async function auth(u: any, init: any, headers: any) {
    const method = init.method || "GET";
    if (headers.apikey !== anonKey && !(headers.apikey === serviceKey && /^\/auth\/v1\/admin\//.test(u.pathname))) return json({ msg: "bad apikey" }, 401);
    const body = init.body ? JSON.parse(init.body) : {};
    const route = u.pathname.replace("/auth/v1/", "");
    const admin = route.match(/^admin\/users\/([^/]+)$/);
    if (admin && method === "GET") {
      // the Auth admin API: service-role key only (the server's follow-up turn looks up a conversation owner's email)
      if (bearer(headers) !== serviceKey) return json({ msg: "not admin" }, 401);
      const id = decodeURIComponent(admin[1]);
      const a = accounts.find((x: any) => x.id === id) || [...tokens.values()].find((t) => t.id === id);
      return a ? json({ id, email: a.email }) : json({ msg: "User not found" }, 404);
    }
    if (route === "user" && method === "GET") {
      const t = tokens.get(bearer(headers));
      return t && t.exp > now() ? json({ id: t.id, email: t.email }) : json({ msg: "invalid JWT" }, 401);
    }
    if (route === "token") {
      const grant = u.searchParams.get("grant_type");
      if (grant === "password") {
        const a = byEmail(body.email);
        return a && a.password === body.password ? json(issue(a)) : json({ error_description: "Invalid login credentials", msg: "Invalid login credentials" }, 400);
      }
      if (grant === "refresh_token") {
        const a = refreshTokens.get(body.refresh_token);
        return a ? json(issue(a)) : json({ msg: "Invalid Refresh Token" }, 400);
      }
    }
    if (route === "otp") {
      const a = byEmail(body.email);
      if (!a) return json({ msg: "Signups not allowed for otp" }, 422);
      calls.push({ otp: a.email, redirect: u.searchParams.get("redirect_to") });
      return json({});
    }
    if (route === "verify") {
      const a = byEmail(body.email);
      return a && body.token === "123456" ? json(issue(a)) : json({ msg: "Token has expired or is invalid" }, 403);
    }
    if (route === "user" && method === "PUT") {
      const t = tokens.get(bearer(headers));
      const a = t && t.exp > now() && accounts.find((x: any) => x.id === t.id);
      if (!a) return json({ msg: "invalid JWT" }, 401);
      a.password = body.password;
      return json({ id: a.id, email: a.email });
    }
    if (route === "logout") {
      tokens.delete(bearer(headers));
      return new Response(null, { status: 204 });
    }
    return json({ msg: `fake Supabase: unexpected auth call ${method} ${route}` }, 404);
  }

  // ----- PostgREST
  const COLUMNS: Record<string, any> = {
    conversations: () => ({ id: UUID_V4(), title: null, created_at: new Date(now()).toISOString(), updated_at: new Date(now()).toISOString(), archived: false, turn_lock_until: null, turn_lock_id: null, last_reply_at: null }),
    messages: () => ({ id: UUID_V4(), seq: ++seq, turn_id: null, trace_id: null, feedback: null, created_at: new Date(now()).toISOString(), handled_at: null }),
    photo_reads: () => ({ id: UUID_V4(), name: null, status: "queued", attempts: 0, lease_until: null, result: null, group_id: null, recipe: null, same: null, joined_to: null, split_from: [], split_from_prev: false, tray_item_id: null, error: null, created_at: new Date(now()).toISOString(), read_at: null, report_lease_until: null, reported_at: null }),
    trays: () => ({ id: UUID_V4(), status: "collecting", items: [] as any[], list_hash: null, version: 0, created_at: new Date(now()).toISOString(), expires_at: new Date(now() + 7 * 24 * HOUR * 1000).toISOString(), updated_at: new Date(now()).toISOString(), updated_by: null, view: null }),
  };
  function matches(row: any, params: any) {
    for (const [k, v] of params) {
      if (["select", "order", "limit"].includes(k)) continue;
      const [op, ...rest] = v.split(".");
      const want = rest.join(".");
      const have = row[k];
      if (op === "eq" && String(have) !== want) return false;
      if (op === "is" && want === "null" && have != null) return false;
      if (op === "not" && want === "is.null" && have == null) return false;
      if (op === "lt" && !(have != null && String(have) < want)) return false;
      if (op === "gt" && !(String(have) > want)) return false; // ISO timestamps compare as strings
      if (op === "in" && !want.replace(/^\(|\)$/g, "").split(",").includes(String(have))) return false;
    }
    return true;
  }
  const order = (rows: any, spec: any) => {
    if (!spec) return rows;
    const [col, dir] = spec.split(".");
    return [...rows].sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (dir === "desc" ? -1 : 1));
  };
  function dropConversation(id: any) {
    tables.conversations = tables.conversations.filter((c) => c.id !== id);
    tables.messages = tables.messages.filter((m) => m.conversation_id !== id); // on delete cascade
    tables.photo_reads = tables.photo_reads.filter((m) => m.conversation_id !== id);
  }

  async function rest(u: any, init: any, headers: any) {
    if (headers.apikey !== serviceKey || bearer(headers) !== serviceKey) return json({ message: "permission denied", code: "42501" }, 401);
    const method = init.method || "GET";
    const name = u.pathname.replace("/rest/v1/", "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (name === "rpc/rate_limit_hit") {
      const { p_key, p_window_seconds } = body;
      calls.push({ p_key, p_window_seconds });
      const window = Math.floor(Date.now() / 1000 / p_window_seconds);
      const k = `${p_key}|${window}`;
      counters.set(k, (counters.get(k) || 0) + 1);
      return json(counters.get(k));
    }
    const iso = () => new Date(now()).toISOString();
    const later = (ms: any) => new Date(now() + ms).toISOString();
    if (name === "rpc/take_turn_lock") {
      const c = tables.conversations.find((x) => x.id === body.p_conversation);
      if (!c || (c.turn_lock_until && c.turn_lock_until > iso())) return json(false);
      c.turn_lock_until = later(body.p_ms);
      c.turn_lock_id = body.p_token;
      calls.push({ lock: body.p_token });
      return json(true);
    }
    if (name === "rpc/claim_photo_reads") {
      const { p_conversation, p_max, p_cap, p_lease_ms, p_max_attempts = 2 } = body;
      for (const r of tables.photo_reads) {
        if (r.status === "reading" && r.lease_until < iso()) {
          r.status = r.attempts >= p_max_attempts ? "failed" : "queued";
          if (r.status === "failed") r.error = "The read was cut off twice";
          r.lease_until = null;
        }
      }
      const free = Math.max(0, p_cap - tables.photo_reads.filter((r) => r.status === "reading").length);
      const picked = tables.photo_reads.filter((r) => r.conversation_id === p_conversation && r.status === "queued").sort((a, b) => a.n - b.n).slice(0, Math.min(p_max, free));
      for (const r of picked) Object.assign(r, { status: "reading", attempts: r.attempts + 1, lease_until: later(p_lease_ms) });
      calls.push({ claimed: picked.map((r) => r.n) });
      return json(picked.map((r) => ({ ...r })));
    }
    if (name === "rpc/claim_photo_report") {
      const rows = tables.photo_reads.filter((r) => r.conversation_id === body.p_conversation);
      if (rows.some((r) => r.status === "queued" || r.status === "reading")) return json([]);
      if (rows.some((r) => !r.reported_at && r.report_lease_until && r.report_lease_until > iso())) return json([]);
      const lot = rows.filter((r) => (r.status === "read" || r.status === "failed") && !r.reported_at);
      for (const r of lot) r.report_lease_until = later(body.p_lease_ms);
      calls.push({ reported: lot.map((r) => r.n) });
      return json(lot.map((r) => ({ ...r })));
    }
    if (name === "rpc/purge_old_chats") {
      const cutoff = new Date(now() - 14 * 24 * HOUR * 1000).toISOString();
      const old = tables.conversations.filter((c) => c.updated_at < cutoff);
      old.forEach((c) => dropConversation(c.id));
      calls.push({ purged: old.length });
      return json(old.length);
    }
    if (!tables[name]) return json({ message: `unknown table ${name}` }, 404);
    const wantRows = /return=representation/.test(headers.Prefer || "");
    if (method === "GET") {
      const rows = order(tables[name].filter((r: any) => matches(r, u.searchParams)), u.searchParams.get("order"));
      const limit = Number(u.searchParams.get("limit")) || rows.length;
      return json(rows.slice(0, limit).map((r: any) => structuredClone(r))); // a copy, like a real response: callers can't change the table by accident
    }
    if (method === "POST") {
      const inserted = (Array.isArray(body) ? body : [body]).map((r) => ({ ...COLUMNS[name](), ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)) }));
      if (name === "messages" && inserted.some((m) => !tables.conversations.some((c) => c.id === m.conversation_id))) return json({ message: "foreign key violation", code: "23503" }, 409);
      if (name === "trays" && tables.trays.length) return json({ message: "duplicate key value violates unique constraint trays_one_per_household", code: "23505" }, 409);
      let added = inserted;
      if (name === "photo_reads") {
        const clash = (r: any) => tables.photo_reads.some((x) => x.conversation_id === r.conversation_id && (x.path === r.path || x.n === r.n));
        if (/resolution=ignore-duplicates/.test(headers.Prefer || "")) added = inserted.filter((r) => !clash(r));
        else if (inserted.some(clash)) return json({ message: "duplicate key", code: "23505" }, 409);
        if (added.some((r) => !tables.conversations.some((c) => c.id === r.conversation_id))) return json({ message: "foreign key violation", code: "23503" }, 409);
      }
      tables[name].push(...added);
      return wantRows ? json(added.map((r) => ({ ...r })), 201) : new Response(null, { status: 201 });
    }
    if (method === "PATCH") {
      const rows = tables[name].filter((r: any) => matches(r, u.searchParams));
      rows.forEach((r: any) => Object.assign(r, structuredClone(body)));
      return wantRows ? json(rows.map((r: any) => structuredClone(r))) : new Response(null, { status: 204 });
    }
    if (method === "DELETE") {
      const rows = tables[name].filter((r: any) => matches(r, u.searchParams));
      if (name === "conversations") rows.forEach((r: any) => dropConversation(r.id));
      else tables[name] = tables[name].filter((r: any) => !rows.includes(r));
      return wantRows ? json(rows) : new Response(null, { status: 204 });
    }
    return json({ message: "unsupported" }, 405);
  }

  // ----- Storage (the private bucket tray-photos): upload, download, delete (one or many), list, signed URLs
  async function storage(u: any, init: any, headers: any) {
    const method = init.method || "GET";
    const route = u.pathname.replace("/storage/v1/", "");
    const isService = headers.apikey === serviceKey && bearer(headers) === serviceKey;
    const bytes = (body: any) => (typeof body === "string" ? Buffer.from(body) : Buffer.from(body || []));
    let m: any;
    if ((m = route.match(/^object\/sign\/([^/]+)\/(.+)$/)) && method === "GET") {
      const t = signed.get(u.searchParams.get("token"));
      const key = `${m[1]}/${decodeURIComponent(m[2])}`;
      if (!t || t.key !== key || t.exp < now()) return json({ message: "Invalid token" }, 400);
      const o = objects.get(key);
      return o ? new Response(o.bytes, { headers: { "content-type": o.type } }) : json({ message: "Object not found" }, 404);
    }
    if (!isService) return json({ message: "permission denied" }, 401);
    if ((m = route.match(/^object\/sign\/([^/]+)\/(.+)$/)) && method === "POST") {
      const key = `${m[1]}/${decodeURIComponent(m[2])}`;
      if (!objects.has(key)) return json({ message: "Object not found" }, 400);
      const token = `tok-${UUID_V4()}`;
      signed.set(token, { key, exp: now() + (JSON.parse(init.body).expiresIn || 60) * 1000 });
      return json({ signedURL: `/object/sign/${m[1]}/${m[2]}?token=${token}` });
    }
    if ((m = route.match(/^object\/list\/([^/]+)$/)) && method === "POST") {
      const { prefix = "" } = JSON.parse(init.body);
      if (!prefix) return json([...new Set([...objects.keys()].filter((k) => k.startsWith(`${m[1]}/`)).map((k) => k.slice(m[1].length + 1).split("/")[0]))].map((name) => ({ name, id: null })));
      return json([...objects.keys()].filter((k) => k.startsWith(`${m[1]}/${prefix}/`)).map((k) => ({ name: k.slice(`${m[1]}/${prefix}/`.length) })));
    }
    if ((m = route.match(/^object\/([^/]+)$/)) && method === "DELETE") {
      for (const p of JSON.parse(init.body).prefixes || []) objects.delete(`${m[1]}/${p}`);
      return json([]);
    }
    if ((m = route.match(/^object\/([^/]+)\/(.+)$/))) {
      const key = `${m[1]}/${decodeURIComponent(m[2])}`;
      if (method === "POST") {
        if (objects.has(key) && headers["x-upsert"] !== "true") return json({ message: "The resource already exists" }, 409);
        objects.set(key, { bytes: bytes(init.body), type: headers["Content-Type"] || "application/octet-stream" });
        return json({ Key: key });
      }
      if (method === "GET") {
        const o = objects.get(key);
        return o ? new Response(o.bytes, { headers: { "content-type": o.type } }) : json({ message: "Object not found" }, 404);
      }
      if (method === "DELETE") return objects.delete(key) ? json({}) : json({ message: "Object not found" }, 404);
    }
    return json({ message: `fake Supabase: unexpected storage call ${method} ${route}` }, 404);
  }

  async function fetch(input: any, init: any = {}) {
    const u = new URL(input);
    const headers = init.headers || {};
    if (u.pathname.startsWith("/storage/v1/")) return storage(u, init, headers);
    if (u.pathname.startsWith("/auth/v1/")) return auth(u, init, headers);
    if (u.pathname.startsWith("/rest/v1/")) return rest(u, init, headers);
    throw new Error(`fake Supabase: unexpected call ${init.method || "GET"} ${u.pathname}`);
  }
  return { fetch, url, counters, calls, tables, expire, tokens, objects };
}

// --- the image API (photo generation) -------------------------------------------------------------------------------------------

/** A fake of OpenRouter's image endpoint: a plain coloured "plate" JPEG per prompt, so staged photos have something to show. */
export function createFakeImageApi() {
  const requests: any[] = [];
  async function fetch(url: any, init: any) {
    const { default: sharp } = await import("sharp");
    const { prompt = "", background } = JSON.parse(init.body);
    requests.push({ prompt, auth: init.headers?.Authorization });
    let h = 0;
    for (const c of prompt) h = (h * 31 + c.charCodeAt(0)) % 360;
    if (background === "transparent") {
      // an ingredient's icon: a plain round thing with nothing behind it
      const icon = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><circle cx="512" cy="512" r="400" fill="hsl(${h},55%,55%)"/></svg>`)).png().toBuffer();
      return Response.json({ data: [{ b64_json: icon.toString("base64") }] });
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900"><rect width="1200" height="900" fill="hsl(${h},30%,85%)"/><circle cx="600" cy="450" r="300" fill="hsl(${h},45%,95%)"/><circle cx="600" cy="450" r="200" fill="hsl(${(h + 30) % 360},55%,60%)"/></svg>`;
    const jpeg = await sharp(Buffer.from(svg)).jpeg().toBuffer();
    return Response.json({ data: [{ b64_json: jpeg.toString("base64") }] });
  }
  return { fetch, requests };
}
