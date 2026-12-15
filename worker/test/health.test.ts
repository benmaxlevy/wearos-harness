import { describe, expect, it, vi, afterEach } from "vitest";
import { app } from "../src/index";
import { mockKv } from "./helpers/mockKv";
import { mockFetch } from "./helpers/mockFetch";
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
describe("scaffold", () => {
  it("returns health", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "ok",
      oauth_configured: false,
      keep_configured: false,
    });
  });
  it("expires keys and lists prefixes", async () => {
    vi.useFakeTimers();
    const kv = mockKv();
    await kv.put("a:one", "value", { expirationTtl: 10 });
    await kv.put("a:two", JSON.stringify({ ok: true }));
    await kv.put("b:one", "other");
    expect(await kv.get("a:two", "json")).toEqual({ ok: true });
    expect((await kv.list({ prefix: "a:", limit: 1 })).keys).toHaveLength(1);
    vi.advanceTimersByTime(10000);
    expect(await kv.get("a:one")).toBeNull();
    expect((await kv.list({ prefix: "a:" })).keys.map((k) => k.name)).toEqual([
      "a:two",
    ]);
    await kv.delete("a:two");
    expect(await kv.get("a:two")).toBeNull();
  });
  it("matches fetch and counts calls", async () => {
    const mock = mockFetch([
      {
        method: "POST",
        url: "https://example.test/",
        response: new Response("ok"),
      },
    ]);
    expect(
      await (await fetch("https://example.test/", { method: "POST" })).text(),
    ).toBe("ok");
    mock.assertCalls(1);
    await expect(fetch("https://unexpected.test/")).rejects.toThrow();
  });
});
