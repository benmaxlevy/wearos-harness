import { afterEach, describe, expect, it, vi } from "vitest";
import { arrayBufferToBase64 } from "../src/utils/base64";
import { formatDisplaySummary, formatDisplaySubtitle } from "../src/utils/format";
import { bearerHeaders, fetchJson, fetchOk, jsonRequest, UpstreamError } from "../src/utils/http";

afterEach(() => vi.unstubAllGlobals());

describe("utilities", () => {
  it("round trips 128 KB", () => {
    const data = Uint8Array.from({ length: 128 * 1024 }, (_, i) => i % 256);
    const decoded = atob(arrayBufferToBase64(data.buffer));
    expect(Uint8Array.from(decoded, c => c.charCodeAt(0))).toEqual(data);
  });
  it("trims and limits display text", () => {
    expect(formatDisplaySummary("  hello  ")).toBe("hello");
    expect(formatDisplaySummary("a".repeat(49))).toBe(`${"a".repeat(47)}…`);
    expect(formatDisplaySubtitle("b".repeat(33))).toBe(`${"b".repeat(31)}…`);
    expect(formatDisplaySubtitle("b".repeat(32))).toHaveLength(32);
    expect(formatDisplaySubtitle("a".repeat(30) + "😀xx"))
      .toBe("a".repeat(30) + "…");
  });
  it("parses JSON and rejects bodyless JSON responses", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response('{"ok":true}'))
      .mockResolvedValueOnce(new Response(null, { status: 204 })));
    expect(await fetchJson("https://example.test")).toEqual({ ok: true });
    await expect(fetchJson("https://example.test", {}, "gemini"))
      .rejects.toMatchObject({ status: 502, service: "gemini" });
  });
  it.each([200, 204, 205])("accepts bodyless success %s", async status => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
    await expect(fetchOk("https://example.test", { method: "DELETE" }))
      .resolves.toBeUndefined();
  });
  it.each([400, 500])("maps HTTP %s", async status => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
    await expect(fetchJson("https://example.test", {}, "gemini"))
      .rejects.toMatchObject({ status, service: "gemini" });
    await expect(fetchOk("https://example.test", {}, "gemini"))
      .rejects.toMatchObject({ status, service: "gemini" });
  });
  it("maps network and malformed JSON failures", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockRejectedValueOnce(new Error())
      .mockResolvedValueOnce(new Response("{"))
      .mockResolvedValueOnce(new Response("  ")));
    await expect(fetchJson("https://example.test")).rejects.toBeInstanceOf(UpstreamError);
    await expect(fetchJson("https://example.test")).rejects.toMatchObject({ status: 502 });
    await expect(fetchJson("https://example.test")).rejects.toMatchObject({ status: 502 });
  });
  it("distinguishes a request deadline from a network failure", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("Timed out", "TimeoutError"));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(controller.signal.reason));
    await expect(fetchJson("https://example.test", { signal: controller.signal }, "gemini"))
      .rejects.toMatchObject({ status: 502, reason: "timeout" });
  });
  it("builds JSON and bearer headers", () => {
    const init = jsonRequest({ a: 1 }, "token");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer token");
    expect(init.body).toBe('{"a":1}');
    expect(bearerHeaders("token").get("authorization")).toBe("Bearer token");
  });
});
