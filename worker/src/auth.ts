import type { Context, MiddlewareHandler } from "hono";
import type { Env, AppVariables } from "./types/env";
import type { GoogleTokenResponse } from "./types/auth";
import type { HealthResponse } from "./types/capture";
import { getDeviceAuthByTokenHash } from "./db";
import { fetchJson, UpstreamError } from "./utils/http";
export const GOOGLE_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/tasks",
  "https://www.googleapis.com/auth/calendar.events",
] as const;

type App = { Bindings: Env; Variables: AppVariables };
const unauthorized = (c: Context<App>) => c.json({ error: "unauthorized", display_summary: "Unauthorized" }, 401);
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
export const requireWatchAuth: MiddlewareHandler<App> = async (c, next) => {
  const token = /^Bearer ([^\s]+)$/i.exec(c.req.header("Authorization") ?? "")?.[1];
  if (!token) return unauthorized(c);
  const tokenHash = await sha256Hex(token);
  if (!c.env.DB) return unauthorized(c);
  const device = await getDeviceAuthByTokenHash(c.env.DB, tokenHash);
  if (!device || device.revoked_at !== null || !device.user_id) return unauthorized(c);
  c.set("userId", device.user_id);
  await next();
};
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
