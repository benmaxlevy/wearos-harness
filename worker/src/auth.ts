import type { Context, MiddlewareHandler } from "hono";
import type { Env, AppVariables } from "./types/env";
import type {
  ApiKeyRecord,
  OAuthStateRecord,
  GoogleTokenResponse,
  IssueApiKeyResponse,
  LegacyAuthRetiredResponse,
} from "./types/auth";
import type { HealthResponse } from "./types/capture";
import { getDeviceAuthByTokenHash } from "./db";
import { fetchJson, UpstreamError } from "./utils/http";
export const GOOGLE_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/tasks",
  "https://www.googleapis.com/auth/calendar.events",
] as const;

type App = { Bindings: Env; Variables: AppVariables };
const unauthorized = (c: Context<App>) => c.json({ error: "unauthorized", display_summary: "Unauthorized" }, 401);
const invalid = (c: Context<App>) => c.json({ error: "invalid_request", display_summary: "Invalid request" }, 400);
const retiredJson = (c: Context<App>) => {
  const body: LegacyAuthRetiredResponse = {
    error: "legacy_auth_retired",
    display_summary: "Use /setup to link watches",
  };
  return c.json(body, 410);
};
const retiredHtml = (c: Context<App>) =>
  c.html(
    '<!doctype html><html><body>Legacy OAuth flow retired. Use <a href="/setup">/setup</a> to link watches.</body></html>',
    410,
  );
export function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const encodedA = encoder.encode(a);
  const encodedB = encoder.encode(b);
  return encodedA.length === encodedB.length && (crypto.subtle as SubtleCrypto & { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean }).timingSafeEqual(encodedA, encodedB);
}
export async function sha256Hex(input: string | ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", typeof input === "string" ? new TextEncoder().encode(input) : input);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
export function isLegacyAuthRetired(env: Env): boolean {
  return env.RETIRE_LEGACY_AUTH?.trim().toLowerCase() === "true";
}
export function isValidAdminSecret(c: Context<App>): boolean {
  const secret = c.req.header("X-Admin-Secret") ?? c.req.query("secret");
  return !!secret && !!c.env.AUTH_SETUP_SECRET && timingSafeEqual(secret, c.env.AUTH_SETUP_SECRET);
}
export const requireWatchAuth: MiddlewareHandler<App> = async (c, next) => {
  const token = /^Bearer ([^\s]+)$/i.exec(c.req.header("Authorization") ?? "")?.[1];
  if (!token) return unauthorized(c);
  const tokenHash = await sha256Hex(token);
  if (c.env.DB) {
    const device = await getDeviceAuthByTokenHash(c.env.DB, tokenHash);
    if (device) {
      if (device.revoked_at !== null || !device.user_id) return unauthorized(c);
      c.set("userId", device.user_id);
      await next();
      return;
    }
  }
  if (isLegacyAuthRetired(c.env)) return unauthorized(c);
  const record = await c.env.PIPELINE_KV.get<ApiKeyRecord>(`apikey:${tokenHash}`, "json");
  if (!record || record.active !== true || typeof record.userId !== "string" || !record.userId) return unauthorized(c);
  c.set("userId", record.userId);
  await next();
};
export async function handleIssueApiKey(c: Context<App>) {
  if (isLegacyAuthRetired(c.env)) return retiredJson(c);
  if (!isValidAdminSecret(c)) return unauthorized(c);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return invalid(c);
  }
  if (
    !body || typeof body !== 'object' || !('user_id' in body) ||
    typeof body.user_id !== 'string' || !body.user_id.trim() ||
    ('label' in body && typeof body.label !== 'string')
  ) return invalid(c);
  const label = "label" in body ? body.label as string : "";
  const apiKey = `wk_${crypto.randomUUID().replaceAll("-", "")}`;
  const record: ApiKeyRecord = { userId: body.user_id, label, active: true, createdAt: new Date().toISOString() };
  await c.env.PIPELINE_KV.put(`apikey:${await sha256Hex(apiKey)}`, JSON.stringify(record));
  const response: IssueApiKeyResponse = { api_key: apiKey, user_id: record.userId, label };
  return c.json(response, 201);
}
export async function handleAuthLogin(c: Context<App>) {
  if (isLegacyAuthRetired(c.env)) {
    return c.req.header("Accept") === "application/json" ? retiredJson(c) : retiredHtml(c);
  }
  if (!isValidAdminSecret(c)) return unauthorized(c);
  const userId = c.req.query("user_id") ?? "default";
  if (!userId.trim()) return invalid(c);
  const state = crypto.randomUUID();
  await c.env.PIPELINE_KV.put(`oauth:state:${state}`, JSON.stringify({ userId }), { expirationTtl: 600 });
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({ client_id: c.env.GOOGLE_CLIENT_ID, redirect_uri: c.env.GOOGLE_REDIRECT_URI, response_type: "code", access_type: "offline", prompt: "consent", scope: GOOGLE_OAUTH_SCOPES.join(" "), state }).toString();
  c.header("Cache-Control", "no-store");
  if (c.req.header("Accept") === "application/json")
    return c.json({ authorization_url: url.toString(), user_id: userId });
  c.header("Referrer-Policy", "no-referrer");
  return c.redirect(url.toString(), 302);
}
async function exchange(env: Env, fields: Record<string, string>): Promise<GoogleTokenResponse> {
  const token = await fetchJson<GoogleTokenResponse>("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...fields, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET }) }, "google_oauth");
  if (!token || typeof token.access_token !== "string" || !token.access_token || typeof token.expires_in !== "number" || !Number.isFinite(token.expires_in) || token.expires_in <= 0) throw new UpstreamError(502, "google_oauth");
  return token;
}
export async function exchangeGoogleCode(env: Env, code: string, redirectUri: string): Promise<GoogleTokenResponse> {
  return exchange(env, { code, redirect_uri: redirectUri, grant_type: "authorization_code" });
}
export function hasRequiredGoogleScopes(scopeHeader: string | undefined): boolean {
  if (typeof scopeHeader !== "string" || !scopeHeader.trim()) return false;
  const granted = new Set(scopeHeader.trim().split(/\s+/));
  return GOOGLE_OAUTH_SCOPES.every((scope) => granted.has(scope));
}
async function cacheToken(env: Env, userId: string, token: GoogleTokenResponse) {
  await env.PIPELINE_KV.put(`oauth:google:access_token:${userId}`, token.access_token, { expirationTtl: Math.max(60, Math.floor(token.expires_in - 120)) });
}
export async function saveGoogleTokens(env: Env, userId: string, token: GoogleTokenResponse): Promise<void> {
  if (typeof token.refresh_token !== "string" || !token.refresh_token) throw new UpstreamError(502, "google_oauth");
  await env.PIPELINE_KV.put(`oauth:google:refresh_token:${userId}`, token.refresh_token);
  await cacheToken(env, userId, token);
}
export async function handleAuthCallback(c: Context<App>) {
  if (isLegacyAuthRetired(c.env)) return retiredHtml(c);
  const code = c.req.query("code"), state = c.req.query("state");
  if (!code || !state || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(state)) return invalid(c);
  const key = `oauth:state:${state}`;
  const record = await c.env.PIPELINE_KV.get<OAuthStateRecord>(key, "json");
  if (!record || typeof record.userId !== "string" || !record.userId) return invalid(c);
  await c.env.PIPELINE_KV.delete(key);
  const token = await exchangeGoogleCode(c.env, code, c.env.GOOGLE_REDIRECT_URI);
  if (typeof token.scope === "string" && !hasRequiredGoogleScopes(token.scope))
    return c.html("<!doctype html><html><body>Authorize both Google Tasks and Calendar permissions from /auth/login.</body></html>", 400);
  if (typeof token.refresh_token !== "string" || !token.refresh_token)
    return c.html("<!doctype html><html><body>Google did not return an offline refresh token. Authorize again from /auth/login.</body></html>", 400);
  await saveGoogleTokens(c.env, record.userId, token);
  return c.html("<!doctype html><html><body>Authorization complete.</body></html>");
}
export async function getGoogleAccessToken(env: Env, userId: string): Promise<string> {
  const cached = await env.PIPELINE_KV.get(`oauth:google:access_token:${userId}`);
  if (cached) return cached;
  const refresh = await env.PIPELINE_KV.get(`oauth:google:refresh_token:${userId}`);
  if (!refresh) throw new UpstreamError(502, "google_oauth");
  const token = await exchange(env, { grant_type: "refresh_token", refresh_token: refresh });
  await cacheToken(env, userId, token);
  return token.access_token;
}
export async function getHealthStatus(env: Env): Promise<HealthResponse> {
  if (!env?.PIPELINE_KV) return { status: "ok", oauth_configured: false, keep_configured: false };
  const result = await env.PIPELINE_KV.list({ prefix: "oauth:google:refresh_token:", limit: 1 });
  return { status: "ok", oauth_configured: result.keys.length > 0, keep_configured: !!env.KEEP_BRIDGE_URL?.trim() };
}
