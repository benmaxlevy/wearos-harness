import { describe, expect, it, vi, afterEach } from "vitest";
import { app } from "../src/index";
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
    });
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
