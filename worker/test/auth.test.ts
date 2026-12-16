import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { timingSafeEqual, sha256Hex, requireWatchAuth, handleIssueApiKey, handleAuthLogin, handleAuthCallback, getGoogleAccessToken, getHealthStatus } from "../src/auth";
import type { Env, AppVariables } from "../src/types/env";
import type { IssueApiKeyResponse } from "../src/types/auth";
import { UpstreamError } from "../src/utils/http";
import { mockKv } from "./helpers/mockKv";
import { mockFetch } from "./helpers/mockFetch";

type App = { Bindings: Env; Variables: AppVariables };
const app = new Hono<App>();
app.post("/admin/keys", handleIssueApiKey);
app.get("/auth/login", handleAuthLogin);
app.get("/auth/callback", handleAuthCallback);
app.use("/v1/*", requireWatchAuth);
app.get("/v1/test", c => c.text(c.get("userId")));
let kv: KVNamespace;
let env: Env;
const request = (path: string, init?: RequestInit) => app.request(path, init, env);
const tokenUrl = "https://oauth2.googleapis.com/token";
const originalTimingSafeEqual = Object.getOwnPropertyDescriptor(crypto.subtle, "timingSafeEqual");

beforeEach(() => {
  kv = mockKv();
  env = { PIPELINE_KV: kv, AUTH_SETUP_SECRET: "secret", GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "client-secret", GOOGLE_REDIRECT_URI: "https://example.com/auth/callback", KEEP_BRIDGE_URL: "https://keep" } as Env;
  Object.defineProperty(crypto.subtle, "timingSafeEqual", { configurable: true, value: (a: Uint8Array, b: Uint8Array) => a.every((v, i) => v === b[i]) });
});
afterEach(() => {
  if (originalTimingSafeEqual) Object.defineProperty(crypto.subtle, "timingSafeEqual", originalTimingSafeEqual);
  else Reflect.deleteProperty(crypto.subtle, "timingSafeEqual");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe("authentication", () => {
  it("compares and hashes strings", async () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("a", "bb")).toBe(false);
    expect(timingSafeEqual("a", "b")).toBe(false);
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("provisions hashed keys and authenticates only active keys", async () => {
    expect((await request("/admin/keys", { method: "POST", headers: { "X-Admin-Secret": "wrong" } })).status).toBe(401);
    expect((await request("/admin/keys", { method: "POST", headers: { "X-Admin-Secret": "secret" }, body: "bad" })).status).toBe(400);
    const response = await request("/admin/keys", { method: "POST", headers: { "X-Admin-Secret": "secret", "Content-Type": "application/json" }, body: JSON.stringify({ user_id: "alice", label: "watch" }) });
    expect(response.status).toBe(201);
    const data = await response.json() as IssueApiKeyResponse;
    const key = `apikey:${await sha256Hex(data.api_key)}`;
    expect(await kv.get(key)).toContain('"userId":"alice"');
    expect((await kv.list()).keys.map(entry => entry.name)).toEqual([key]);
    expect((await kv.get(key))).not.toContain(data.api_key);
    expect((await request("/v1/test")).status).toBe(401);
    expect((await request("/v1/test", { headers: { Authorization: "Bearer unknown" } })).status).toBe(401);
    expect(await (await request("/v1/test", { headers: { Authorization: `Bearer ${data.api_key}` } })).text()).toBe("alice");
    await kv.put(key, JSON.stringify({ userId: "alice", active: false }));
    expect((await request("/v1/test", { headers: { Authorization: `Bearer ${data.api_key}` } })).status).toBe(401);
    env.AUTH_SETUP_SECRET = "";
    expect((await request("/auth/login?secret=")).status).toBe(401);
  });
  it.each(["browser", "JSON"])("binds %s OAuth state, consumes it before exchange and caches scoped tokens", async (format) => {
    const put = vi.spyOn(kv, "put");
    expect((await request("/auth/login?secret=bad")).status).toBe(401);
    const json = format === "JSON";
    const headers = { Accept: "application/json", "X-Admin-Secret": "secret" };
    expect((await request("/auth/login?user_id=alice", { headers: { ...headers, "X-Admin-Secret": "bad" } })).status).toBe(401);
    const login = json
      ? await request("/auth/login?user_id=alice", { headers })
      : await request("/auth/login?secret=secret&user_id=alice");
    expect(login.status).toBe(json ? 200 : 302);
    expect(login.headers.get("Cache-Control")).toBe("no-store");
    let authorizationUrl: string;
    if (json) {
      expect(login.headers.get("Location")).toBeNull();
      const body = await login.json() as { authorization_url: string; user_id: string };
      expect(body.user_id).toBe("alice");
      authorizationUrl = body.authorization_url;
    } else {
      authorizationUrl = login.headers.get("Location")!;
    }
    const url = new URL(authorizationUrl);
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.has("secret")).toBe(false);
    const state = url.searchParams.get("state")!;
    expect(url.searchParams.get("scope")).toContain("calendar.events");
    expect(url.searchParams.get("scope")).toContain("/auth/tasks");
    expect(put).toHaveBeenCalledWith(`oauth:state:${state}`, JSON.stringify({ userId: "alice" }), { expirationTtl: 600 });
    const fetch = mockFetch([{ method: "POST", url: tokenUrl, response: async req => {
      expect(await kv.get(`oauth:state:${state}`)).toBeNull();
      const form = new URLSearchParams(await req.text());
      expect(form.get("code")).toBe("code");
      expect(form.get("grant_type")).toBe("authorization_code");
      expect(form.get("client_id")).toBe("client");
      expect(form.get("redirect_uri")).toBe(env.GOOGLE_REDIRECT_URI);
      return Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
    } }]);
    expect((await request(`/auth/callback?state=${state}&code=code`)).status).toBe(200);
    expect(await kv.get("oauth:google:refresh_token:alice")).toBe("refresh");
    expect(await kv.get("oauth:google:access_token:alice")).toBe("access");
    expect(put).toHaveBeenCalledWith("oauth:google:access_token:alice", "access", { expirationTtl: 3480 });
    expect((await request(`/auth/callback?state=${state}&code=code`)).status).toBe(400);
    expect((await request("/auth/callback?state=invalid&code=code")).status).toBe(400);
    fetch.assertCalls(1);
  });
  it("rejects expired state without exchanging", async () => {
    vi.useFakeTimers();
    const fetch = mockFetch([]);
    const login = await request("/auth/login?secret=secret");
    const state = new URL(login.headers.get("Location")!).searchParams.get("state");
    vi.advanceTimersByTime(601000);
    expect((await request(`/auth/callback?state=${state}&code=code`)).status).toBe(400);
    fetch.assertCalls(0);
  });
  it("isolates cached and refreshed tokens, with safe upstream errors", async () => {
    const put = vi.spyOn(kv, "put");
    await kv.put("oauth:google:access_token:alice", "alice-token");
    await kv.put("oauth:google:refresh_token:bob", "bob-refresh");
    const fetch = mockFetch([{ method: "POST", url: tokenUrl, response: async req => {
      const form = new URLSearchParams(await req.text());
      expect(form.get("refresh_token")).toBe("bob-refresh");
      expect(form.get("grant_type")).toBe("refresh_token");
      return Response.json({ access_token: "bob-token", expires_in: 100 });
    } }]);
    expect(await getGoogleAccessToken(env, "alice")).toBe("alice-token");
    fetch.assertCalls(0);
    expect(await getGoogleAccessToken(env, "bob")).toBe("bob-token");
    expect(put).toHaveBeenCalledWith("oauth:google:access_token:bob", "bob-token", { expirationTtl: 60 });
    await expect(getGoogleAccessToken(env, "missing")).rejects.toBeInstanceOf(UpstreamError);
    await kv.delete("oauth:google:access_token:bob");
    mockFetch([{ method: "POST", url: tokenUrl, response: Response.json({ access_token: "secret", expires_in: 0 }) }]);
    await expect(getGoogleAccessToken(env, "bob")).rejects.toBeInstanceOf(UpstreamError);
  });
  it("reports configuration without exposing tokens", async () => {
    const list = vi.spyOn(kv, "list");
    expect(await getHealthStatus(env)).toEqual({ status: "ok", oauth_configured: false, keep_configured: true });
    await kv.put("oauth:google:refresh_token:alice", "secret-token");
    expect(await getHealthStatus(env)).toEqual({ status: "ok", oauth_configured: true, keep_configured: true });
    expect(list).toHaveBeenCalledWith({ prefix: "oauth:google:refresh_token:", limit: 1 });
  });
});
