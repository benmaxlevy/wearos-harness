import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sendFcm } from "../src/push/fcm";

describe("FCM transport", () => {
  afterEach(() => vi.restoreAllMocks());
  it("fails closed without configuration and does not call the provider", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    expect(await sendFcm({}, "secret-token", "event", "generation")).toEqual({ status: "configuration_error" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("rejects malformed credentials without exposing them", async () => {
    const result = await sendFcm({ FCM_SERVICE_ACCOUNT_JSON: '{"private_key":"secret"}' }, "secret-token", "event", "generation");
    expect(result).toEqual({ status: "configuration_error" });
    expect(JSON.stringify(result)).not.toContain("secret");
  });
});

describe("FCM provider requests", () => {
  let env: { FCM_SERVICE_ACCOUNT_JSON: string };
  const makeFetchMock = () => vi.spyOn(globalThis, "fetch");
  let fetchMock: ReturnType<typeof makeFetchMock>;
  beforeAll(async () => {
    const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
    const bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...bytes))}\n-----END PRIVATE KEY-----`;
    env = { FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: "test-project", client_email: "test@example.com", private_key: pem }) };
  });
  beforeEach(() => { vi.resetModules(); fetchMock = makeFetchMock(); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const oauth = () => new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 });
  it("signs an OAuth assertion, sends only opaque data, and caches the token", async () => {
    const { sendFcm } = await import("../src/push/fcm");
    fetchMock.mockResolvedValueOnce(oauth()).mockResolvedValue(new Response("{}", { status: 200 }));
    expect(await sendFcm(env, "device-secret", "event-1", "gen-1", 37)).toEqual({ status: "sent" });
    expect(await sendFcm(env, "device-secret", "event-2", "gen-1")).toEqual({ status: "sent" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const oauthInit = fetchMock.mock.calls[0]![1] as RequestInit;
    const params = new URLSearchParams(oauthInit.body as string);
    const jwt = params.get("assertion")!.split(".");
    expect(jwt).toHaveLength(3);
    const payload = JSON.parse(atob(jwt[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    expect(payload).toMatchObject({ iss: "test@example.com", aud: "https://oauth2.googleapis.com/token", scope: "https://www.googleapis.com/auth/firebase.messaging" });
    const sendInit = fetchMock.mock.calls[1]![1] as RequestInit;
    const message = JSON.parse(sendInit.body as string).message;
    expect(message).toEqual({ token: "device-secret", data: { type: "memory_notification", event_id: "event-1", generation: "gen-1" }, android: { priority: "HIGH", ttl: "37s" } });
    expect(JSON.stringify(message.data)).not.toContain("device-secret");
  });
  it.each([
    [429, {}, { status: "retry", retryAfterSeconds: 60 }],
    [503, {}, { status: "retry", retryAfterSeconds: undefined }],
    [403, {}, { status: "configuration_error" }],
    [404, { error: { details: [{ errorCode: "UNREGISTERED" }] } }, { status: "invalid_token" }],
  ])("classifies provider status %s", async (status, body, expected) => {
    const { sendFcm } = await import("../src/push/fcm");
    fetchMock.mockResolvedValueOnce(oauth()).mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
    expect(await sendFcm(env, "secret", "event", "generation")).toEqual(expected);
  });
  it("refreshes after authentication failure", async () => {
    const { sendFcm } = await import("../src/push/fcm");
    fetchMock.mockResolvedValueOnce(oauth()).mockResolvedValueOnce(new Response("", { status: 401 })).mockResolvedValueOnce(oauth()).mockResolvedValueOnce(new Response("", { status: 200 }));
    expect(await sendFcm(env, "device", "event", "gen")).toEqual({ status: "retry" });
    expect(await sendFcm(env, "device", "event", "gen")).toEqual({ status: "sent" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
  it("refreshes expired OAuth tokens and caps TTL", async () => {
    const { sendFcm } = await import("../src/push/fcm");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "short", expires_in: 1 }))).mockResolvedValueOnce(new Response(""))
      .mockResolvedValueOnce(oauth()).mockResolvedValueOnce(new Response(""));
    await sendFcm(env, "device", "event", "gen", 999999);
    await sendFcm(env, "device", "event", "gen");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string).message.android.ttl).toBe("86400s");
  });
  it("returns retries for network and OAuth throttling and rejects expired events", async () => {
    const { sendFcm } = await import("../src/push/fcm");
    expect(await sendFcm(env, "device", "event", "gen", 0)).toEqual({ status: "configuration_error" });
    fetchMock.mockRejectedValueOnce(new Error("secret provider error"));
    expect(await sendFcm(env, "device", "event", "gen")).toEqual({ status: "retry" });
    fetchMock.mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": "120" } }));
    expect(await sendFcm(env, "device", "event", "gen")).toEqual({ status: "retry", retryAfterSeconds: 120 });
  });
  it("times out while reading a provider response", async () => {
    const { sendFcm } = await import("../src/push/fcm");
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: () => new Promise(() => {}) } as Response);
    vi.useFakeTimers();
    const pending = sendFcm(env, "device", "event", "gen");
    await vi.advanceTimersByTimeAsync(100);
    // Allow asynchronous WebCrypto signing to finish before advancing the timeout.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(10001);
    expect(await pending).toEqual({ status: "retry" });
  });
});
