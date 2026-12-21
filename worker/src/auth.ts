import type { Context, MiddlewareHandler } from "hono";
import type { Env, AppVariables } from "./types/env";
import type { HealthResponse } from "./types/capture";
import { getDeviceAuthByTokenHash } from "./db";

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
  c.set("deviceId", device.id);
  await next();
};
export async function getHealthStatus(_env: Env): Promise<HealthResponse> {
  return { status: "ok" };
}
