import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { timingSafeEqual, sha256Hex, requireWatchAuth, getGoogleAccessToken, getHealthStatus } from "../src/auth";
import type { Env, AppVariables } from "../src/types/env";
import { mockDeviceAuth } from "./helpers/mockDeviceAuth";
import { UpstreamError } from "../src/utils/http";
import { mockKv } from "./helpers/mockKv";
import { mockFetch } from "./helpers/mockFetch";

type App = { Bindings: Env; Variables: AppVariables };
const app = new Hono<App>();
app.use("/v1/*", requireWatchAuth);
app.get("/v1/test", c => c.text(c.get("userId")));
let kv: KVNamespace;
let env: Env;
let devices: ReturnType<typeof mockDeviceAuth>;
const request = (path: string, init?: RequestInit) => app.request(path, init, env);
const tokenUrl = "https://oauth2.googleapis.com/token";
const originalTimingSafeEqual = Object.getOwnPropertyDescriptor(crypto.subtle, "timingSafeEqual");

beforeEach(() => {
  kv = mockKv();
  devices = mockDeviceAuth();
  env = { PIPELINE_KV: kv, DB: devices.db, GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "client-secret", KEEP_BRIDGE_URL: "https://keep" } as Env;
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
  it("authenticates only active D1 devices and rejects KV-only credentials", async () => {
    await devices.add("watch", "alice");
    await devices.add("revoked", "alice", true);
    await kv.put(`apikey:${await sha256Hex("legacy")}`, JSON.stringify({ userId: "alice", active: true }));
    expect(await (await request("/v1/test", { headers: { Authorization: "Bearer watch" } })).text()).toBe("alice");
    expect((await request("/v1/test")).status).toBe(401);
    for (const token of ["unknown", "revoked", "legacy"]) {
      expect((await request("/v1/test", { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    }
    env.DB = undefined;
    expect((await request("/v1/test", { headers: { Authorization: "Bearer watch" } })).status).toBe(401);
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
