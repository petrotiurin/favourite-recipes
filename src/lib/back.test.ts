// Layers and the history. happy-dom's history doesn't go back, so a stand-in keeps the entries and fires popstate as a browser does.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openLayer, pagePath, startBack } from "./back.ts";

let entries: unknown[] = [{ index: 0 }];
let at = 0;
const router = vi.fn(); // the ClientRouter's own listener
const wait = () => new Promise((r) => setTimeout(r, 5));
const go = (n: number) =>
  setTimeout(() => {
    at += n;
    window.dispatchEvent(new PopStateEvent("popstate", { state: entries[at] }));
  });
vi.spyOn(history, "state", "get").mockImplementation(() => entries[at]);
vi.spyOn(history, "pushState").mockImplementation((s) => {
  entries = [...entries.slice(0, at + 1), s];
  at++;
});
vi.spyOn(history, "go").mockImplementation((n) => void go(n ?? 0));
startBack();
window.addEventListener("popstate", router);

describe("Back", () => {
  beforeEach(() => router.mockClear());

  it("closes what is open and stays on the page", async () => {
    const close = vi.fn();
    const release = openLayer(close);
    await wait();
    expect(at).toBe(1);
    go(-1);
    await wait();
    expect(close).toHaveBeenCalledOnce();
    expect(at).toBe(0);
    expect(router).not.toHaveBeenCalled();
    release();
    await wait();
    expect(at).toBe(0);
  });

  it("closed with its button, its entry goes too", async () => {
    const close = vi.fn();
    const release = openLayer(close);
    await wait();
    release();
    await wait();
    expect(at).toBe(0);
    expect(close).not.toHaveBeenCalled();
    expect(router).not.toHaveBeenCalled();
  });

  it("closes the top one of two", async () => {
    const under = vi.fn();
    const over = vi.fn();
    const r1 = openLayer(under);
    await wait();
    openLayer(over);
    await wait();
    expect(at).toBe(2);
    go(-1);
    await wait();
    expect(over).toHaveBeenCalledOnce();
    expect(under).not.toHaveBeenCalled();
    r1();
    await wait();
    expect(at).toBe(0);
  });

  it("Forward to something that is closed comes straight back", async () => {
    openLayer(() => {});
    await wait();
    go(-1);
    await wait();
    go(1);
    await wait();
    expect(at).toBe(0);
    expect(router).not.toHaveBeenCalled();
  });

  it("one page has two addresses", () => expect(pagePath("/x/index.html")).toBe(pagePath("/x/")));
});
