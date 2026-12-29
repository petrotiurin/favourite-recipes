import { describe, expect, it } from "vitest";
import { authConfig, chatConfig, posthogConfig, servingsApi, stocktakeAuth, useByApi } from "./env.ts";

describe("build env", () => {
  it("has no chat, sign-in or stocktake without the variables", () => {
    expect(chatConfig({})).toBeNull();
    expect(authConfig({ SUPABASE_URL: "https://x.supabase.co" })).toBeNull();
    expect(stocktakeAuth({ SUPABASE_URL: "https://x.supabase.co", SUPABASE_ANON_KEY: "k" })).toBeNull();
  });

  it("reads the chat, with CHAT_PUBLIC=false (or 0/off/no) turning off the bubble for signed-out visitors", () => {
    expect(chatConfig({ CHAT_API_URL: "https://api/chat" })).toEqual({ api: "https://api/chat", publicOff: false });
    for (const v of ["false", "FALSE", " 0 ", "off", "No"]) expect(chatConfig({ CHAT_API_URL: "https://api/chat", CHAT_PUBLIC: v })?.publicOff).toBe(true);
    expect(chatConfig({ CHAT_API_URL: "https://api/chat", CHAT_PUBLIC: "true" })?.publicOff).toBe(false);
  });

  it("drops the trailing slash of the Supabase URL and needs all three values for the stocktake", () => {
    const env = { SUPABASE_URL: "https://x.supabase.co/", SUPABASE_ANON_KEY: "k", STOCKTAKE_API_URL: "https://api/stocktake" };
    expect(authConfig(env)).toEqual({ supabaseUrl: "https://x.supabase.co", supabaseKey: "k" });
    expect(stocktakeAuth(env)).toEqual({ supabaseUrl: "https://x.supabase.co", supabaseKey: "k", api: "https://api/stocktake" });
  });
});

describe("useByApi", () => {
  it("sits next to /stocktake, only on builds that have the stocktake", () => {
    const auth = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_ANON_KEY: "k" };
    expect(useByApi({ ...auth, STOCKTAKE_API_URL: "https://recipes.vercel.app/stocktake" })).toBe("https://recipes.vercel.app/use-by");
    expect(useByApi({ ...auth, STOCKTAKE_API_URL: "http://localhost:8787/stocktake" })).toBe("http://localhost:8787/use-by");
    expect(servingsApi({ ...auth, STOCKTAKE_API_URL: "https://recipes.vercel.app/stocktake" })).toBe("https://recipes.vercel.app/servings");
    expect(useByApi({ STOCKTAKE_API_URL: "https://recipes.vercel.app/stocktake" })).toBeNull();
    expect(useByApi(auth)).toBeNull();
  });
});

describe("posthogConfig", () => {
  it("is off without POSTHOG_KEY and defaults to the EU host", () => {
    expect(posthogConfig({})).toBeNull();
    expect(posthogConfig({ POSTHOG_KEY: " " })).toBeNull();
    expect(posthogConfig({ POSTHOG_KEY: "phc_x" })).toEqual({ key: "phc_x", host: "https://eu.i.posthog.com" });
    expect(posthogConfig({ POSTHOG_KEY: "phc_x", POSTHOG_HOST: "https://us.i.posthog.com/" })).toEqual({ key: "phc_x", host: "https://us.i.posthog.com" });
  });
});
