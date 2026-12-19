import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { timingSafeEqual, sha256Hex, requireWatchAuth, getHealthStatus } from "../src/auth";
import { exchangeGoogleSignInCode } from "../src/oidc";
import type { Env, AppVariables } from "../src/types/env";
import { mockDeviceAuth } from "./helpers/mockDeviceAuth";
import { UpstreamError } from "../src/utils/http";
import { mockFetch } from "./helpers/mockFetch";

type App = { Bindings: Env; Variables: AppVariables };
const app = new Hono<App>();
app.use("/v1/*", requireWatchAuth);
app.get("/v1/test", c => c.text(c.get("userId")));
let env: Env;
let devices: ReturnType<typeof mockDeviceAuth>;
const request = (path: string, init?: RequestInit) => app.request(path, init, env);
const tokenUrl = "https://oauth2.googleapis.com/token";
const originalTimingSafeEqual = Object.getOwnPropertyDescriptor(crypto.subtle, "timingSafeEqual");

beforeEach(() => {
  devices = mockDeviceAuth();
  env = { DB: devices.db, GEMINI_MODEL: "test", GEMINI_API_KEY: "key", GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "client-secret" };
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
  it("authenticates only active D1 devices", async () => {
    await devices.add("watch", "alice");
    await devices.add("revoked", "alice", true);
    expect(await (await request("/v1/test", { headers: { Authorization: "Bearer watch" } })).text()).toBe("alice");
    expect((await request("/v1/test")).status).toBe(401);
    for (const token of ["unknown", "revoked", "legacy"]) {
      expect((await request("/v1/test", { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    }
    env = { ...env, DB: undefined as unknown as D1Database };
    expect((await request("/v1/test", { headers: { Authorization: "Bearer watch" } })).status).toBe(401);
  });
  it("exchanges OIDC sign-in authorization codes without storing integration tokens", async () => {
    const fetch = mockFetch([{ method: "POST", url: tokenUrl, response: async req => {
      const form = new URLSearchParams(await req.text());
      expect(form.get("code")).toBe("signin-code");
      expect(form.get("grant_type")).toBe("authorization_code");
      expect(form.get("redirect_uri")).toBe("https://example.test/setup/callback");
      return Response.json({ access_token: "oidc-token", expires_in: 3600, id_token: "id.jwt.sig" });
    } }]);
    const result = await exchangeGoogleSignInCode(env, "signin-code", "https://example.test/setup/callback");
    expect(result.id_token).toBe("id.jwt.sig");
    fetch.assertCalls(1);

    mockFetch([{ method: "POST", url: tokenUrl, response: Response.json({ access_token: "secret", expires_in: 0 }) }]);
    await expect(exchangeGoogleSignInCode(env, "bad", "https://example.test/setup/callback")).rejects.toBeInstanceOf(UpstreamError);
  });
  it("reports minimal health without legacy Google OAuth or Keep fields", async () => {
    expect(await getHealthStatus(env)).toEqual({ status: "ok" });
  });
});
