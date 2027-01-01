// @vitest-environment node
// The static components through Astro's Container API: the HTML the build writes, which the browser scripts hook into. In the node environment: under happy-dom the .astro files compile for the browser and the container can't render them.
import { experimental_AstroContainer as AstroContainer } from "astro/container";
import { getContainerRenderer } from "@astrojs/preact/container-renderer";
import { loadRenderers } from "astro:container";
import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import IngredientList from "./IngredientList.astro";
import Layout from "./Layout.astro";
import { pageContextSchema } from "../../shared/page-context.ts";
import Tile from "./Tile.astro";
import WeekHead from "./WeekHead.astro";

// With the Preact renderer always: the Layout draws the chat island whenever the build has CHAT_API_URL, as the Pages workflow does.
const renderers = await loadRenderers([getContainerRenderer()]);
const render = async (component: Parameters<AstroContainer["renderToString"]>[0], options: Parameters<AstroContainer["renderToString"]>[1]) =>
  (await AstroContainer.create({ renderers })).renderToString(component, options);
const dom = (html: string) => {
  const w = new Window();
  w.document.write(html);
  return w.document;
};

afterEach(() => vi.unstubAllEnvs());
// The Pages workflow builds (and runs these tests) with the public variables set: every Layout test starts from a build without them,
// and the one about them sets its own.
const plainBuild = () => {
  for (const k of ["CHAT_API_URL", "CHAT_PUBLIC", "SUPABASE_URL", "SUPABASE_ANON_KEY", "STOCKTAKE_API_URL", "POSTHOG_KEY", "POSTHOG_HOST"]) vi.stubEnv(k, "");
};

describe("IngredientList", () => {
  const ingredients = [
    { amount: 200, unit: "g" as const, name: "jasmine rice", item: "jasmine-rice" },
    { amount: [2, 3] as [number, number], unit: "clove" as const, name: "garlic <b>", item: "garlic" },
    { name: "sesame seeds", note: "to serve", optional: true, item: "sesame-seeds" },
    { amount: 2, unit: "tbsp" as const, name: "soy sauce", section: "Sauce", item: "soy-sauce" },
  ];

  it("writes each number as a .qty with data-qty and the unit word as a .qty-unit, when scalable", async () => {
    const html = await render(IngredientList, { props: { ingredients, scalable: true } });
    expect(html).toContain('<li><span class="qty" data-qty="200">200</span>g <strong>jasmine rice</strong></li>');
    expect(html).toContain('<span class="qty" data-qty="2">2</span>–<span class="qty" data-qty="3">3</span> <span class="qty-unit" data-one="clove" data-many="cloves">cloves</span> <strong>garlic &lt;b&gt;</strong>');
    expect(html).toContain("<strong>sesame seeds</strong>, to serve, optional");
    expect(html).toContain('<h3 class="ingredient-section">Sauce</h3>');
    expect(dom(html).querySelectorAll(".qty").length).toBe(4);
  });

  it("is plain text without the hooks when not scalable", async () => {
    const html = await render(IngredientList, { props: { ingredients, scalable: false } });
    expect(html).not.toContain("data-qty");
    expect(html).toContain("<li>200g <strong>jasmine rice</strong></li>");
  });

  it("says when nothing is recorded", async () => {
    expect(await render(IngredientList, { props: { ingredients: [], scalable: true } })).toContain("<p>Ingredients not yet recorded.</p>");
  });

  it("with use-by dates: a left column on every line, the snowflake drawn for frozen lines, the dates left for the browser", async () => {
    const useBy = [{ use_by: "2026-12-07" }, null, null, { use_by: "2026-12-09", frozen: true as const }];
    const doc = dom(await render(IngredientList, { props: { ingredients, scalable: true, useBy } }));
    const lis = [...doc.querySelectorAll("li")];
    expect([...doc.querySelectorAll("ul")].every((ul) => ul.classList.contains("use-by-list"))).toBe(true);
    expect(lis.map((li) => li.querySelector(".ub-mark") !== null)).toEqual([true, true, true, true]);
    expect(lis.map((li) => li.getAttribute("data-use-by"))).toEqual(["2026-12-07", null, null, "2026-12-09"]);
    expect(lis.map((li) => li.hasAttribute("data-frozen"))).toEqual([false, false, false, true]);
    // no words and no dates on the line: the frozen one is an icon with a label
    expect(lis[0].querySelector(".ub-mark")!.innerHTML).toBe("");
    const frozen = lis[3].querySelector(".ub-mark")!;
    expect(frozen.getAttribute("aria-label")).toBe("Frozen (use-by was Wed 9 Dec)");
    expect(frozen.querySelector("svg")).not.toBeNull();
    expect(lis[3].querySelector(".ub-text")!.textContent).toBe("2 tbsp soy sauce");
    expect(doc.querySelectorAll(".qty").length).toBe(4); // the servings picker still finds every amount
  });

  it("without any dated line it is the plain list", async () => {
    const html = await render(IngredientList, { props: { ingredients, scalable: true, useBy: [null, null, null, null] } });
    expect(html).not.toContain("use-by-list");
    expect(html).not.toContain("ub-mark");
  });
});

describe("Layout", () => {
  beforeEach(plainBuild);
  const page = (props: Record<string, unknown>) => render(Layout, { props: { title: "T", ...props }, slots: { default: "<main>hi</main>" } });

  it("embeds the page context as JSON that can't close the script element, and reads back as written", async () => {
    const pageContext = { page: "recipe", slug: "a-b", title: `</script><script>alert(1)</script> & "q" <!--` };
    const html = await page({ pageContext });
    const doc = dom(html);
    const block = doc.getElementById("page-context")!;
    expect(block.getAttribute("type")).toBe("application/json");
    expect(pageContextSchema.parse(JSON.parse(block.textContent))).toEqual(pageContext);
    expect(html.match(/<script/g)?.length).toBe(4); // the page context, the reload guard, Back (back.ts) and the ClientRouter
    expect(html).not.toMatch(/id="page-context">[^]*?[<>&][^]*?<\/script>/);
  });

  it("writes the reload guard first in the head, as a script that works on its own", async () => {
    const html = await page({ pageContext: { page: "index" } });
    const head = dom(html).head;
    const first = head.querySelector("script")!;
    expect(head.querySelector("title")!.compareDocumentPosition(first) & 2).toBeTruthy(); // before the title
    expect(first.getAttribute("type")).toBeNull();
    const listeners: Record<string, () => void> = {};
    const reload = vi.fn();
    const win = {
      document: { querySelector: () => null },
      location: { pathname: "/x.html", reload },
      sessionStorage: { getItem: () => null, setItem: () => {} },
      addEventListener: (name: string, f: () => void) => (listeners[name] = f),
    };
    new Function("window", first.textContent!)(win);
    expect(Object.keys(listeners).sort()).toEqual(["astro:hydration-error", "vite:preloadError"]);
    listeners["astro:hydration-error"]();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("refuses a page with no page context", async () => {
    await expect(page({ pageContext: {} })).rejects.toThrow();
  });

  it("adds the sign-in and the chat only on builds that have their variables", async () => {
    const plain = await page({ pageContext: { page: "index" } });
    expect(plain).not.toMatch(/auth-config|astro-island|Chat\.tsx/);
    vi.stubEnv("SUPABASE_URL", "https://x.supabase.co/");
    vi.stubEnv("SUPABASE_ANON_KEY", "key");
    vi.stubEnv("CHAT_API_URL", 'https://api.test/chat?a=1&b="2"');
    vi.stubEnv("CHAT_PUBLIC", "false");
    const html = await (await AstroContainer.create({ renderers })).renderToString(Layout, { props: { title: "T", pageContext: { page: "index" } }, slots: { default: "<main>hi</main>" } });
    const doc = dom(html);
    // The public values the sign-in boot script reads, as JSON.
    const auth = doc.querySelector("script#auth-config")!;
    expect(auth.getAttribute("type")).toBe("application/json");
    expect(JSON.parse(auth.textContent)).toEqual({ supabaseUrl: "https://x.supabase.co", supabaseKey: "key" });
    expect(doc.querySelector("[data-supabase-url]")).toBeNull();
    // The chat is one island that wakes when the page has settled, with the build's values as its props (and nothing drawn by the build).
    const islands = [...doc.querySelectorAll("astro-island")].filter((i) => /Chat/.test(i.getAttribute("component-url") ?? ""));
    expect(islands.length).toBe(1);
    const island = islands[0];
    expect(island.getAttribute("client")).toBe("idle");
    const props = JSON.parse(island.getAttribute("props")!) as Record<string, [number, unknown]>;
    const { "data-astro-transition-persist": _persist, ...own } = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, v[1]]));
    expect(own).toEqual({ api: 'https://api.test/chat?a=1&b="2"', publicOff: true, supabaseUrl: "https://x.supabase.co" });
    // Links swap pages in place (ClientRouter) and keep the chat and the sign-in sheet's root alive from page to page.
    expect(island.getAttribute("data-astro-transition-persist")).toBe("chat");
    expect(doc.getElementById("auth-sheet-root")!.getAttribute("data-astro-transition-persist")).toBe("auth-sheet");
    expect(doc.querySelector('meta[name="astro-view-transitions-enabled"]')).not.toBeNull();
    expect(island.textContent!.trim()).toBe("");
    expect(doc.querySelector('script[src$="chat.js"]')).toBeNull();
    // The island is the last thing on the page, after the footer.
    expect(doc.querySelector("footer")!.compareDocumentPosition(island) & 4).toBeTruthy();
    vi.stubEnv("CHAT_PUBLIC", "true");
    const pub = dom(await (await AstroContainer.create({ renderers })).renderToString(Layout, { props: { title: "T", pageContext: { page: "index" } }, slots: { default: "" } }));
    const pubProps = JSON.parse([...pub.querySelectorAll("astro-island")].find((i) => /Chat/.test(i.getAttribute("component-url") ?? ""))!.getAttribute("props")!);
    expect(pubProps.publicOff[1]).toBe(false);
  });
});

describe("Layout analytics", () => {
  beforeEach(plainBuild);

  it("writes PostHog's public config and its script only on builds with POSTHOG_KEY", async () => {
    const render = async () => (await AstroContainer.create({ renderers })).renderToString(Layout, { props: { title: "T", pageContext: { page: "index" } }, slots: { default: "" } });
    expect(await render()).not.toContain("posthog-config");
    vi.stubEnv("POSTHOG_KEY", "phc_test");
    const doc = dom(await render());
    const config = doc.querySelector("script#posthog-config")!;
    expect(config.getAttribute("type")).toBe("application/json");
    expect(JSON.parse(config.textContent)).toEqual({ key: "phc_test", host: "https://eu.i.posthog.com" });
    expect(doc.querySelectorAll("script").length).toBe(6); // the page context, the reload guard, Back (back.ts), the ClientRouter, the config and the analytics module
  });
});

describe("Tile and WeekHead", () => {
  it("a recipe whose photo isn't in images/recipes/ fails the build", async () => {
    const recipe = { slug: "no-photo", title: "X", image: "/images/recipes/no-photo.jpg", total_mins: 1, calories: 1 };
    await expect(render(Tile, { props: { recipe, kicker: { label: "Dinner" } } })).rejects.toThrow(/no-photo: its photo \/images\/recipes\/no-photo\.jpg isn't in images\/recipes/);
  });

  it("a tile links to its recipe page with the photo, the kicker and the meta", async () => {
    const recipe = { slug: "avocado-toast", title: "Tom & Jerry's", image: "/images/recipes/avocado-toast.jpg", total_mins: 15, calories: 200 };
    const doc = dom(await render(Tile, { props: { recipe, kicker: { label: "Dinner", cls: "kicker-current" }, cls: "course-dinner is-current" } }));
    const a = doc.querySelector("a")!;
    expect(a.getAttribute("class")).toBe("tile course-dinner is-current");
    expect(a.getAttribute("href")).toBe("recipes/avocado-toast.html");
    // The photo is a sized WebP copy with a srcset, width and height set (so the page doesn't jump) and lazy loading, as the original was.
    const img = a.querySelector("img")!;
    expect(img.getAttribute("class")).toBe("tile-image");
    expect(img.getAttribute("src")).toMatch(/avocado-toast/); // a built site has /_astro/<name>.<hash>.webp; the test renderer serves /_image?...
    expect(img.getAttribute("src")).toMatch(/webp/);
    expect(img.getAttribute("srcset")!.split(",")).toHaveLength(3);
    expect(img.getAttribute("sizes")).toBeTruthy();
    expect(img.getAttribute("width")).toBe(img.getAttribute("height"));
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(a.querySelector("p")!.getAttribute("class")).toBe("kicker kicker-current");
    expect(a.querySelector("h2")!.textContent).toBe("Tom & Jerry's");
    expect(a.querySelector(".tile-meta")!.textContent).toBe("15 min · 200 kcal");
  });

  it("with a first use-by, the photo carries a tab: the calendar and the short date, which the browser redraws for today", async () => {
    const recipe = { slug: "avocado-toast", title: "T", image: "/images/recipes/avocado-toast.jpg", total_mins: 5, calories: 280 };
    const doc = dom(await render(Tile, { props: { recipe, kicker: { label: "Breakfast" }, useBy: "2026-12-07" } }));
    const tab = doc.querySelector(".tile-photo > .ub-tab")!;
    expect(doc.querySelector(".tile-photo > img.tile-image")).not.toBeNull();
    expect(tab.getAttribute("data-first-use-by")).toBe("2026-12-07");
    expect(tab.getAttribute("aria-label")).toBe("Use by Mon 7 Dec");
    expect(tab.querySelector(".ub-first-text")!.textContent).toBe("Mon 7");
    expect(tab.querySelector(".ub-first-icon svg")).not.toBeNull();
    // none: the tile as it always was
    const plain = dom(await render(Tile, { props: { recipe, kicker: { label: "Breakfast" }, useBy: null } }));
    expect(plain.querySelector(".tile-photo, .ub-tab")).toBeNull();
  });

  it("the week heading links to next week with its count, says it's not planned, or is left out", async () => {
    const heads = async (thisWeek: number, nextWeek: number) => dom(await render(WeekHead, { props: { thisWeek, nextWeek } }));
    const both = await heads(2, 3);
    expect(both.querySelector(".week-label")!.textContent).toBe("This week");
    expect(both.querySelector("a.week-link")!.getAttribute("href")).toBe("next-week.html");
    expect(both.querySelector("a.week-link")!.textContent).toBe("Next week · 3");
    const onlyThis = await heads(2, 0);
    expect(onlyThis.querySelector(".week-empty")!.textContent).toBe("Next week: not planned");
    const onlyNext = await heads(0, 1);
    expect(onlyNext.querySelector(".week-label")).toBeNull();
    expect((await heads(0, 0)).querySelector(".week-head")).toBeNull();
  });
});
