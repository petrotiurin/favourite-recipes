// The guided week's islands in a fake DOM (happy-dom): the home card, the shopping page (kitchen check and read-only list), the use-by page, the servings
// steppers and a recipe's date buttons, as a visitor and as the signed-in editor. fetch is mocked: only our own endpoints are ever called.
import { act } from "preact/test-utils";
import { hydrate, render, type VNode } from "preact";
import { renderToString } from "preact-render-to-string";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_KEY, auth } from "../lib/auth.ts";
import { resetServings } from "../lib/next-servings.ts";
import { keysFor, type ShoppingProps } from "../lib/shopping-state.ts";
import type { UseByProps } from "../lib/use-by-tab.ts";
import type { WeekProps } from "../lib/week-local.ts";
import Made from "./Made.tsx";
import NextServings, { TileServings } from "./NextServings.tsx";
import RecipeDates from "./RecipeDates.tsx";
import Shopping from "./Shopping.tsx";
import UseBy from "./UseBy.tsx";
import WeekCard from "./WeekCard.tsx";

const API = "https://api.test/";
const week = (over: Partial<WeekProps> = {}): WeekProps => ({ version: "v1", state: "planned", stocktake: null, ordered: null, delivered: null, plan: { a: 4, b: 2 }, total: 4, buy: 3, guessed: 2, outdated: false, useByVersion: "d1", ...over });
const props = (over: Partial<ShoppingProps> = {}): ShoppingProps => ({
  sections: [
    { name: "Fresh produce", items: [{ name: "Garlic", quantity: "4", recipes: ["a"] }, { name: "Spinach", quantity: "200g", note: "baby", recipes: ["a"] }] },
    { name: "Pantry", items: [{ name: "Rice", quantity: "400g", recipes: ["a", "b"], amounts: { a: 200, b: 200 } }, { name: "Oil" }] },
  ],
  week: week(),
  guess: { "1-0": true, "1-1": true },
  stocktakeApi: `${API}stocktake`,
  ...over,
});
const checked = (over: Partial<WeekProps> = {}) => props({ week: week({ state: "checked", stocktake: "2026-12-05T10:00:00.000Z", ...over }), sections: props().sections.map((s) => ({ ...s, items: s.items.map((i) => (i.name === "Rice" ? { ...i, have: 200 } : i.name === "Oil" ? { ...i, have: true } : i)) })) });
const useBy: UseByProps = { delivered: "2026-12-05", version: "d1", rows: [{ id: "milk", name: "Milk", use_by: "2026-12-12" }, { id: "spinach", name: "Spinach", use_by: "2026-12-07" }, { id: "chicken", name: "Chicken", use_by: "2026-12-08", frozen: true }] };

let root: HTMLElement;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-06T12:00:00Z"), toFake: ["Date"] });
  localStorage.clear();
  history.replaceState(null, "", "/");
  document.body.innerHTML = '<div id="root"></div>';
  document.body.className = "";
  root = document.getElementById("root")!;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("scrollTo", vi.fn());
  auth.dispose();
  resetServings();
});
afterEach(() => {
  act(() => render(null, root));
  auth.dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const mount = (node: VNode) => act(() => render(node, root));
const signIn = () => {
  localStorage.setItem(SESSION_KEY, JSON.stringify({ access_token: "tok", refresh_token: "r", expires_at: 4_000_000_000, email: "ed@example.com" }));
  auth.init({ supabaseUrl: "https://p.test", supabaseKey: "k" });
};
const answer = (body: unknown, status = 200) => fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status }));
const sent = (n = 0) => ({ url: fetchMock.mock.calls[n][0] as string, auth: fetchMock.mock.calls[n][1].headers.Authorization as string, body: JSON.parse(fetchMock.mock.calls[n][1].body) });
const q = (sel: string) => root.querySelector<HTMLElement>(sel);
const qa = (sel: string) => [...root.querySelectorAll<HTMLElement>(sel)];
const texts = (sel: string) => qa(sel).map((e) => e.textContent);
const click = (el: Element | null | undefined) => act(async () => {
  (el as HTMLElement).click();
  await new Promise((r) => setTimeout(r, 0));
});
const row = (name: string) => qa(".kc-item").find((c) => c.querySelector(".kc-name > span")!.textContent === name);
const rowsOf = (place: string) => texts(`[data-place="${place}"] .kc-name > span`);
const pick = (el: Element | null, value: string) => act(() => {
  (el as HTMLInputElement).value = value;
  el!.dispatchEvent(new Event("change", { bubbles: true }));
});

describe("the home card", () => {
  it("is nothing for a visitor, and in the page the build writes", () => {
    expect(renderToString(<WeekCard week={week()} useBy={useBy} />)).toBe('<div class="week-cards"></div>');
    mount(<WeekCard week={week()} useBy={useBy} />);
    expect(root.textContent).toBe("");
  });
  it("asks for the kitchen check, then for Muse, then is one quiet line, then nothing", () => {
    signIn();
    const state = () => texts(".week-card").join(" | ");
    mount(<WeekCard week={week()} useBy={null} />);
    expect(state()).toContain("2 recipes planned. We think 2 of the 4 ingredients are already at home.");
    expect(q("a.save-button")!.getAttribute("href")).toBe("shopping-list.html");
    mount(<WeekCard week={week({ state: "checked", stocktake: "2026-12-05T10:00:00.000Z" })} useBy={null} />);
    expect(state()).toContain("Ready for MuseThe kitchen is checked. 3 items to buy.");
    mount(<WeekCard week={week({ state: "ordered", ordered: "2026-12-05T10:00:00.000Z" })} useBy={null} />);
    expect(state()).toContain("Ordered, 3 items");
    expect(q(".text-button")!.getAttribute("href")).toBe("use-by.html#add");
    mount(<WeekCard week={week({ state: "dates" })} useBy={useBy} />);
    expect(state()).toBe("Use firstSpinach tomorrow, Milk Sat 12 Dec");
  });
  it("sends nobody shopping from a list that's out of date, or with nothing to buy", () => {
    signIn();
    mount(<WeekCard week={week({ state: "checked", outdated: true })} useBy={null} />);
    expect(q("h2")!.textContent).toBe("The shopping list is out of date");
    expect(q('[data-act="copy"]')).toBeNull();
    mount(<WeekCard week={week({ state: "checked", buy: 0 })} useBy={null} />);
    expect(q("h2")!.textContent).toBe("Nothing to buy");
    expect(q('[data-act="copy"]')).toBeNull();
  });
  it("copies the message for Muse, or shows it to copy by hand", async () => {
    signIn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mount(<WeekCard week={week({ state: "checked" })} useBy={null} />);
    await click(q('[data-act="copy"]'));
    expect(writeText.mock.calls[0][0]).toMatch(/3 items to buy.*get_workflow_guide\(\{ name: "order" \}\).*I'll check the basket and pay/);
    expect(q(".toast")!.textContent).toBe("Copied. Paste it to Muse.");
    writeText.mockRejectedValue(new Error("no"));
    await click(q('[data-act="copy"]'));
    expect((q("textarea") as HTMLTextAreaElement).value).toContain("The kitchen check is done");
  });
});

describe("the shopping page", () => {
  it("is a read-only list for a visitor, the same as the build wrote", () => {
    root.innerHTML = renderToString(<Shopping {...checked()} />);
    expect(q("h1")!.textContent).toBe("3 items to buy");
    expect(q(".shop-status")!.textContent).toBe("Muse orders from this list.");
    expect(texts(".plain-group h2")).toEqual(["Fridge & fresh2", "Cupboard1"]);
    expect(texts(".plain-name")).toEqual(["Garlic", "Spinachbaby", "RiceYou have 200g"]);
    expect(texts(".plain-qty")).toEqual(["8", "400g", "400g"]);
    const before = root.innerHTML;
    act(() => hydrate(<Shopping {...checked()} />, root));
    expect(root.innerHTML).toBe(before);
    expect(q("input, button, .kitchen-check")).toBeNull();
  });
  it("is the kitchen check for an editor while it is due, filled in from the guess", () => {
    signIn();
    mount(<Shopping {...props()} />);
    expect(q("h1")!.textContent).toBe("Check the kitchen");
    expect(rowsOf("Fridge")).toEqual(["Garlic", "Spinach"]);
    expect(rowsOf("Cupboard")).toEqual(["Rice", "Oil"]);
    expect(texts("h2")).toEqual(["Fridge & fresh0 of 2 at home", "Cupboard2 of 2 at home"]);
    expect(row("Garlic")!.textContent).toBe("GGarlicNeed 8To buy"); // G: no icon yet
    expect(row("Oil")!.textContent).toBe("OOilTo tasteAt home");
    expect(q('[data-act="save"]')!.textContent).toBe("Done, 2 to buy");
    expect(q('[data-act="undo"]')).toBeNull();
  });
  it("a tap switches a row where it stands; + and − say how much; undo goes back to the guess", async () => {
    signIn();
    mount(<Shopping {...props()} />);
    await click(row("Rice"));
    expect(row("Rice")!.getAttribute("aria-pressed")).toBe("false");
    expect(rowsOf("Cupboard")).toEqual(["Rice", "Oil"]);
    expect(row("Rice")!.querySelector(".kc-status")).toBeNull(); // the stepper is there instead
    await click(q('[data-step="1"]'));
    expect(row("Rice")!.getAttribute("aria-pressed")).toBe("mixed");
    expect(q(".step-count")!.textContent).toBe("50g");
    expect((q('[data-step="-1"]') as HTMLButtonElement).disabled).toBe(false);
    await click(row("Oil"));
    expect(q(".stepper")).toBeNull(); // no amount to say
    expect(row("Rice")!.querySelector(".kc-status")!.textContent).toBe("Have 50g");
    expect(q('[data-act="save"]')!.textContent).toBe("Done, 4 to buy");
    act(() => render(null, root));
    mount(<Shopping {...props()} />);
    expect(row("Rice")!.getAttribute("aria-pressed")).toBe("mixed"); // kept in this browser
    await click(q('[data-act="undo"]'));
    expect(q('[data-act="save"]')!.textContent).toBe("Done, 2 to buy");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("draws an item's icon, or its first letter until it has one, in the check and on the list", () => {
    signIn();
    const icons = { "0-0": "images/ingredients/garlic.webp" };
    mount(<Shopping {...props({ icons })} />);
    const tile = (name: string) => row(name)!.querySelector(".food-icon")!;
    expect(tile("Garlic").querySelector("img")!.getAttribute("src")).toBe("images/ingredients/garlic.webp");
    expect(tile("Spinach").textContent).toBe("S");
    expect(tile("Spinach").getAttribute("aria-hidden")).toBe("true");
    act(() => render(null, root));
    mount(<Shopping {...checked()} icons={icons} />);
    expect(qa(".plain-rows .food-icon").map((t) => t.querySelector("img")?.getAttribute("src") ?? t.textContent)).toEqual(["images/ingredients/garlic.webp", "S", "R"]);
  });
  it("starts each aisle with what's at home, and leaves the order alone while you tap", async () => {
    signIn();
    mount(<Shopping {...props({ guess: { "0-1": true } })} />);
    expect(rowsOf("Fridge")).toEqual(["Spinach", "Garlic"]);
    await click(row("Spinach"));
    await click(row("Garlic"));
    expect(rowsOf("Fridge")).toEqual(["Spinach", "Garlic"]);
  });
  it("fades the list out above Done only while there is more below", () => {
    signIn();
    let see: (entries: unknown[]) => void = () => {};
    vi.stubGlobal("IntersectionObserver", class { constructor(cb: typeof see) { see = cb; } observe() {} disconnect() {} });
    mount(<Shopping {...props()} />);
    const fades = () => q(".save-bar")!.classList.contains("has-more");
    act(() => see([{ isIntersecting: false, boundingClientRect: { top: 900 } }]));
    expect(fades()).toBe(true);
    act(() => see([{ isIntersecting: true, boundingClientRect: { top: 600 } }]));
    expect(fades()).toBe(false);
  });
  it("Done sends every item once and shows the list with the message for Muse, on the next visit too", async () => {
    signIn();
    answer({ ok: true, stocktake: "2026-12-06T12:00:00.000Z" });
    mount(<Shopping {...props()} />);
    await click(row("Garlic"));
    await click(q('[data-act="save"]'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual({ url: `${API}stocktake`, auth: "Bearer tok", body: { items: [{ name: "Garlic", quantity: "4", have: true }, { name: "Spinach", quantity: "200g" }, { name: "Rice", quantity: "400g", have: true }, { name: "Oil", have: true }] } });
    expect(q("h1")!.textContent).toBe("1 item to buy");
    expect(texts(".toast:not([hidden])")).toEqual(["Saved"]);
    expect(texts(".plain-name")).toEqual(["Spinachbaby"]);
    expect(q('[data-act="copy"]')!.textContent).toBe("Copy message for Muse");
    act(() => render(null, root));
    mount(<Shopping {...props()} />);
    expect(q("h1")!.textContent).toBe("1 item to buy");
    mount(<WeekCard week={week()} useBy={null} />);
    expect(root.textContent).toContain("1 item to buy");
  });
  it("keeps the answers and says why when it can't save", async () => {
    signIn();
    mount(<Shopping {...props()} />);
    await click(row("Garlic"));
    answer({ error: "The shopping list has changed since this page was loaded." }, 409);
    await click(q('[data-act="save"]'));
    expect(q(".is-error")!.textContent).toBe("The shopping list has changed since this page was loaded.");
    fetchMock.mockRejectedValue(new TypeError("offline"));
    await click(q('[data-act="save"]'));
    expect(q(".is-error")!.textContent).toMatch(/Couldn't reach the server/);
    expect(row("Garlic")!.getAttribute("aria-pressed")).toBe("true");
    answer({}, 401);
    await click(q('[data-act="save"]'));
    expect(auth.sheet.value).toBe("email");
    expect(localStorage.getItem(keysFor("v1").draft)).toContain('"0-0":true');
  });
  it("changes what's at home after the check, from the home card's link", async () => {
    signIn();
    history.replaceState(null, "", "/#check");
    mount(<Shopping {...checked()} />);
    expect(q(".kc-lede")!.textContent).toBe("Tap anything that has changed.");
    expect(row("Rice")!.getAttribute("aria-pressed")).toBe("mixed");
    answer({ ok: true, stocktake: "2026-12-06T12:00:00.000Z" });
    await click(row("Rice"));
    await click(q('[data-act="save"]'));
    expect(q(".kitchen-check")).toBeNull();
    expect(location.hash).toBe("");
    expect(q("h1")!.textContent).toBe("3 items to buy");
  });
  it("has Claude as the backup, and neither once it is ordered or delivered", async () => {
    signIn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mount(<Shopping {...checked()} />);
    await click(q('[data-act="use-claude"]'));
    await click(qa(".seg button")[1]);
    await click(q('.use-claude [data-act="copy"]'));
    expect(writeText.mock.calls[0][0]).toMatch(/Shop at Sainsbury's.*"sainsburys-shop"/);
    act(() => render(null, root));
    history.replaceState(null, "", "/#check");
    mount(<Shopping {...checked({ state: "ordered", ordered: "2026-12-06T09:00:00.000Z" })} />);
    expect(q(".tell-agent, .kitchen-check")).toBeNull();
    expect(q("h1")!.textContent).toBe("3 items ordered");
    expect(q(".shop-status")!.textContent).toBe("Ordered Sun 6 Dec.");
  });
});

describe("the use-by page", () => {
  const page = (over: Partial<Parameters<typeof UseBy>[0]> = {}) => <UseBy week={week({ state: "dates" })} useBy={useBy} ordered={[{ id: "milk", name: "Milk" }, { id: "eggs", name: "Eggs" }]} api={`${API}use-by`} {...over} />;
  it("asks a visitor to sign in", () => {
    mount(page());
    expect(q(".shopping-empty")!.textContent).toMatch(/^Sign in to see/);
    expect(q(".ub-row")).toBeNull();
  });
  it("groups the dates, and freezes, unfreezes and re-dates until one Save", async () => {
    signIn();
    answer({ ok: true });
    mount(page());
    expect(texts(".plain-group h2")).toEqual(["Use first1", "Later1", "Frozen1"]);
    expect(texts(".ub-day")).toEqual(["Tomorrow", "Sat 12 Dec", ""]);
    await click(q('[data-freeze="spinach"]'));
    await click(q('[data-freeze="chicken"]'));
    await click(q('[data-item="milk"] .ub-open'));
    expect(document.body.classList.contains("sheet-open")).toBe(true);
    await click(q('[data-days="-1"]'));
    pick(q('.date-sheet input[type="date"]'), "2026-12-15");
    await click(q('[data-act="sheet-done"]'));
    expect(document.body.classList.contains("sheet-open")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(q('[data-act="save"]')!.textContent).toBe("Save 3 changes");
    await click(q('[data-act="save"]'));
    expect(sent().body.items).toEqual([
      { item: "milk", use_by: "2026-12-15", frozen: false, base: "2026-12-12" }, { item: "spinach", use_by: "2026-12-07", frozen: true, base: "2026-12-07" }, { item: "chicken", use_by: "2026-12-08", frozen: false, base: "2026-12-08" },
    ]);
    expect(q('[data-act="save"]')).toBeNull();
    expect(q('[data-freeze="spinach"]')!.getAttribute("aria-pressed")).toBe("true");
    // changed one's mind, long after
    await click(q('[data-freeze="spinach"]'));
    expect(q('[data-act="save"]')!.textContent).toBe("Save 1 change");
  });
  it("types in a new order's dates: the first save ends it, and they show at once", async () => {
    signIn();
    history.replaceState(null, "", "/#add");
    answer({ ok: true, delivered: "2026-12-06" });
    const ordered = week({ state: "ordered", ordered: "2026-12-06T09:00:00.000Z" });
    mount(page({ week: ordered }));
    expect(q("h1")!.textContent).toBe("Add the dates");
    expect(q('[data-act="save"]')).toBeNull();
    pick(q('[data-date="eggs"]'), "2026-12-20");
    await click(q('[data-act="save"]'));
    expect(sent().body).toEqual({ delivery: true, items: [{ item: "eggs", use_by: "2026-12-20" }] });
    expect(texts(".ub-open .ub-name")).toEqual(["Eggs"]); // the last delivery's are gone
    expect(q('[data-act="add-dates"]')!.textContent).toBe("Add another date");
    mount(<WeekCard week={ordered} useBy={useBy} />);
    expect(root.textContent).toBe("Use firstEggs Sun 20 Dec");
  });
  it("adds only what has no date yet, keeps what was typed when refused", async () => {
    signIn();
    mount(page());
    await click(q('[data-act="add-dates"]'));
    expect(qa("[data-date]").map((e) => e.dataset.date)).toEqual(["eggs"]);
    pick(q('[data-date="eggs"]'), "2026-12-20");
    answer({ error: "Eggs already got a date since this page was loaded." }, 409);
    await click(q('[data-act="save"]'));
    expect(q(".is-error")!.textContent).toMatch(/^Eggs already got a date/);
    expect((q('[data-date="eggs"]') as HTMLInputElement).value).toBe("2026-12-20");
  });
});

describe("servings on the Next week page", () => {
  const both = (w: WeekProps) => <div><TileServings slug="a" title="Alpha" week={w} /><TileServings slug="b" title="Beta" week={w} /><TileServings slug="new" title="New" week={w} /><NextServings week={w} api={`${API}servings`} /></div>;
  it("steps each recipe and saves them in one go", async () => {
    signIn();
    answer({ ok: true });
    mount(both(week()));
    expect(texts(".step-count")).toEqual(["4", "2"]); // one planned after the list was made has none
    await click(q('[data-slug="a"] [data-delta="1"]'));
    await click(q('[data-slug="b"] [data-delta="-1"]'));
    expect((q('[data-slug="b"] [data-delta="-1"]') as HTMLButtonElement).disabled).toBe(true);
    expect(q('[data-act="save"]')!.textContent).toBe("Save servings of 2 recipes");
    await click(q('[data-act="save"]'));
    expect(sent()).toMatchObject({ url: `${API}servings`, body: { servings: { a: 5, b: 1 } } });
    expect(texts(".step-count")).toEqual(["5", "1"]);
    expect(q('[data-act="save"]')).toBeNull();
    await click(q('[data-slug="a"] [data-delta="1"]'));
    await click(q('[data-slug="a"] [data-delta="-1"]'));
    expect(q('[data-act="save"]')).toBeNull(); // back where it was
  });
  it("isn't there for a visitor, or once the order is placed", () => {
    mount(both(week()));
    expect(q(".stepper")).toBeNull();
    signIn();
    mount(both(week({ state: "ordered" })));
    expect(q(".stepper")).toBeNull();
  });
});

describe("a recipe made this week", () => {
  const uses = [{ slug: "a", items: ["spinach"] }, { slug: "b", items: ["milk"], made: true as const }];
  const button = () => q(".made-button");
  const recipe = (built = false) => <Made slug="a" built={built} api={`${API}made`} />;
  it("is saved with one tap, shows on the home page at once, and can be undone", async () => {
    document.body.insertAdjacentHTML("afterbegin", '<span class="ub-fact"></span>' + ["a", "b"].map((s) => `<a class="tile is-current${s === "b" ? " is-made" : ""}" data-slug="${s}"><span class="tile-made"${s === "a" ? " hidden" : ""}></span></a>`).join(""));
    const faded = () => [...document.querySelectorAll<HTMLElement>(".tile.is-made")].filter((t) => !t.querySelector<HTMLElement>(".tile-made")!.hidden).map((t) => t.dataset.slug).sort();
    signIn();
    answer({ ok: true });
    mount(recipe());
    expect(button()!.textContent).toBe("Done");
    await click(button());
    expect(sent()).toMatchObject({ url: `${API}made`, body: { made: { a: true } } });
    expect(button()!.textContent).toBe("DoneUndo");
    expect(document.querySelector(".ub-fact")!.classList.contains("is-made")).toBe(true);
    mount(<WeekCard week={null} useBy={useBy} uses={uses} />);
    expect(faded()).toEqual(["a", "b"]);
    expect(q("small")!.textContent).toBe("Nothing left: it's all in recipes you've made");
    mount(<UseBy week={null} useBy={useBy} uses={uses} ordered={[]} api={`${API}use-by`} />);
    expect(texts(".plain-group h2")).toEqual(["In recipes you've made2", "Frozen1"]);
    mount(recipe());
    await click(button());
    expect(sent(1).body).toEqual({ made: { a: false } });
    expect(button()!.getAttribute("aria-pressed")).toBe("false");
    mount(<WeekCard week={null} useBy={useBy} uses={uses} />);
    expect(faded()).toEqual(["b"]);
    expect(q("small")!.textContent).toBe("Spinach tomorrow");
  });
  it("goes after everything still to cook at once, before the rest of the book", async () => {
    const tile = (slug: string, cls: string) => `<a class="tile ${cls}" data-slug="${slug}"><span class="tile-made" hidden></span></a>`;
    document.body.insertAdjacentHTML("afterbegin", `<div class="tile-grid">${tile("a", "is-current")}${tile("c", "is-current")}${tile("b", "is-current is-made")}<p class="tile-divider"></p>${tile("d", "")}</div>`);
    const order = () => [...document.querySelector(".tile-grid")!.children].map((t) => (t as HTMLElement).dataset.slug ?? "-").join("");
    signIn();
    answer({ ok: true });
    mount(<WeekCard week={null} useBy={useBy} uses={uses} />);
    expect(order()).toBe("acb-d");
    mount(recipe());
    await click(button());
    mount(<WeekCard week={null} useBy={useBy} uses={uses} />);
    expect(order()).toBe("cab-d");
  });
  it("stays as it was when saving is refused", async () => {
    signIn();
    answer({ error: "a isn't in this week any more." }, 409);
    mount(recipe());
    await click(button());
    expect(q(".is-error")!.textContent).toMatch(/^a isn't in this week/);
    expect(button()!.getAttribute("aria-pressed")).toBe("false");
  });
  it("trusts the build again after half an hour, and is an editor's only", () => {
    mount(recipe());
    expect(button()).toBeNull();
    signIn();
    localStorage.setItem("made-saved", JSON.stringify({ a: { saved: "2026-12-06T11:00:00.000Z", made: true } }));
    mount(<div>{recipe()}</div>);
    expect(button()!.getAttribute("aria-pressed")).toBe("false");
  });
});

describe("a recipe's date buttons", () => {
  beforeEach(() => {
    document.body.insertAdjacentHTML("afterbegin", `<span class="ub-first ub-fact" data-first-use-by="2026-12-07"><span class="ub-first-icon"></span><span class="ub-first-text"></span></span>
      <section class="recipe-ingredients"><ul class="use-by-list"><li data-item="spinach" data-use-by="2026-12-07"><span class="ub-mark"></span><span class="ub-text">spinach</span></li>
      <li data-item="chicken" data-use-by="2026-12-08" data-frozen=""><span class="ub-mark is-frozen"></span><span class="ub-text">chicken</span></li><li><span class="ub-mark"></span><span class="ub-text">salt</span></li></ul></section>`);
  });
  const buttons = () => [...document.querySelectorAll<HTMLElement>(".ub-line")];
  it("are an editor's only, and freeze from the recipe with one save", async () => {
    mount(<RecipeDates useBy={useBy} api={`${API}use-by`} />);
    expect(buttons()).toEqual([]);
    act(() => signIn());
    expect(buttons().map((b) => b.textContent)).toEqual(["Mon 7", "Frozen"]);
    answer({ ok: true });
    await click(buttons()[0]);
    await click(q('[data-act="freeze"]'));
    await click(q('[data-act="sheet-done"]'));
    expect(sent().body.items).toEqual([{ item: "spinach", use_by: "2026-12-07", frozen: true, base: "2026-12-07" }]);
    expect(q(".date-sheet")).toBeNull();
    expect(buttons().map((b) => b.textContent)).toEqual(["Frozen", "Frozen"]);
    expect(document.querySelector('[data-item="spinach"] .ub-mark')!.className).toBe("ub-mark is-frozen");
    expect((document.querySelector(".ub-fact") as HTMLElement).hidden).toBe(true); // nothing left that goes off
    await click(buttons()[1]);
    await click(q('[data-act="freeze"]'));
    await click(q('[data-act="sheet-done"]'));
    expect(document.querySelector(".ub-fact")!.getAttribute("data-first-use-by")).toBe("2026-12-08");
  });
  it("saves nothing when nothing changed, and says why when refused", async () => {
    signIn();
    mount(<RecipeDates useBy={useBy} api={`${API}use-by`} />);
    await click(buttons()[0]);
    await click(q('[data-act="sheet-done"]'));
    expect(fetchMock).not.toHaveBeenCalled();
    await click(buttons()[0]);
    await click(q('[data-days="1"]'));
    answer({ error: "Spinach changed since this page was loaded." }, 409);
    await click(q('[data-act="sheet-done"]'));
    expect(q(".date-sheet .is-error")!.textContent).toMatch(/^Spinach changed/);
  });
});
