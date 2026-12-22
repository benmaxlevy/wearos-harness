import type { Env } from "../types/env";

import type { FcmResult } from "../types/fcm";
import { base64UrlEncode } from "../utils/base64";

type Credentials = { project_id: string; client_email: string; private_key: string };
let cached: { key: string; token: string; expires: number } | undefined;
const timeoutMs = 10000;
const base64url = (bytes: Uint8Array) => base64UrlEncode(Uint8Array.from(bytes).buffer);
const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
async function boundedFetch(url: string, init: RequestInit): Promise<{ response: Response; body: unknown }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetch(url, { ...init, signal: controller.signal });
        // Only responses requiring a body are parsed; an abort remains active during reads.
        let body: unknown = null;
        if ((url.includes("oauth2.googleapis.com") && response.ok) || response.status === 400 || response.status === 404) {
          const text = await response.text();
          if (text.length <= 65536) { try { body = JSON.parse(text); } catch { /* malformed provider response */ } }
        }
        return { response, body };
      })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("provider timeout")); }, timeoutMs); }),
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
function retryAfter(response: Response): number | undefined {
  const value = response.headers.get("Retry-After");
  if (!value) return undefined;
  const seconds = Number(value);
  const parsed = Number.isFinite(seconds) ? seconds : (Date.parse(value) - Date.now()) / 1000;
  return Number.isFinite(parsed) ? Math.max(0, Math.min(86400, Math.ceil(parsed))) : undefined;
}
function classify(response: Response): FcmResult {
  if (response.status === 429 || response.status >= 500 || response.status === 408) return { status: "retry", retryAfterSeconds: response.status === 429 ? Math.max(60, retryAfter(response) ?? 60) : retryAfter(response) };
  return { status: "configuration_error" };
}
async function accessToken(credentials: Credentials): Promise<string | FcmResult> {
  const key = JSON.stringify(credentials);
  if (cached?.key === key && cached.expires > Date.now() + 60000) return cached.token;
  let assertion: string;
  try {
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: credentials.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
    const pem = credentials.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
    const binary = atob(pem);
    const cryptoKey = await crypto.subtle.importKey("pkcs8", Uint8Array.from(binary, c => c.charCodeAt(0)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, new TextEncoder().encode(unsigned));
    assertion = `${unsigned}.${base64url(new Uint8Array(signature))}`;
  } catch (error) {
    console.error("[push] OAuth signing configuration failed", { kind: error instanceof Error ? error.name : "unknown" });
    return { status: "configuration_error" };
  }
  try {
    const { response, body: rawBody } = await boundedFetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString() });
    if (!response.ok) {
      console.error("[push] OAuth token request rejected", { status: response.status });
      return classify(response);
    }
    const body = rawBody as { access_token?: unknown; expires_in?: unknown } | null;
    if (!body || typeof body.access_token !== "string" || !body.access_token || typeof body.expires_in !== "number" || !Number.isFinite(body.expires_in) || body.expires_in <= 0) {
      console.error("[push] OAuth response malformed", { hasBody: !!body });
      return { status: "configuration_error" };
    }
    cached = { key, token: body.access_token, expires: Date.now() + Math.min(body.expires_in, 3600) * 1000 };
    return body.access_token;
  } catch (error) {
    console.error("[push] OAuth token request failed", { kind: error instanceof Error ? error.name : "unknown" });
    return { status: "retry" };
  }
}
export async function sendFcm(env: Pick<Env, "FCM_SERVICE_ACCOUNT_JSON">, destination: string, eventId: string, generation: string, ttlSeconds = 86400): Promise<FcmResult> {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds < 1) return { status: "configuration_error" };
  let credentials: Credentials;
  try {
    const parsed: unknown = JSON.parse(env.FCM_SERVICE_ACCOUNT_JSON || "");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.error("[push] Service account configuration invalid", { reason: "invalid_json_shape" });
      return { status: "configuration_error" };
    }
    const input = parsed as Record<string, unknown>;
    const invalidFields = [
      !/^[a-z0-9][a-z0-9-]{4,62}$/.test(typeof input.project_id === "string" ? input.project_id : "") ? "project_id" : undefined,
      typeof input.client_email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.client_email) ? "client_email" : undefined,
      typeof input.private_key !== "string" || !input.private_key ? "private_key" : undefined,
    ].filter((field): field is string => field !== undefined);
    if (invalidFields.length) {
      console.error("[push] Service account configuration invalid", { reason: "invalid_fields", fields: invalidFields });
      return { status: "configuration_error" };
    }
    credentials = input as unknown as Credentials;
  } catch {
    console.error("[push] Service account configuration invalid", { reason: "malformed_json" });
    return { status: "configuration_error" };
  }
  const token = await accessToken(credentials);
  if (typeof token !== "string") return token;
  try {
    const { response, body: rawBody } = await boundedFetch(`https://fcm.googleapis.com/v1/projects/${credentials.project_id}/messages:send`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ message: { token: destination, data: { type: "memory_notification", event_id: eventId, generation }, android: { priority: "HIGH", ttl: `${Math.min(86400, Math.floor(ttlSeconds))}s` } } }) });
    if (response.ok) return { status: "sent" };
    console.error("[push] FCM send rejected", { status: response.status, code: (rawBody as { error?: { status?: unknown } } | null)?.error?.status ?? "unknown" });
    if (response.status === 401) { cached = undefined; return { status: "retry" }; }
    if (response.status === 404 || response.status === 400) {
      const body = rawBody as { error?: { details?: Array<{ errorCode?: string }> } } | null;
      if (body?.error?.details?.some(detail => detail.errorCode === "UNREGISTERED")) return { status: "invalid_token" };
    }
    return classify(response);
  } catch (error) {
    console.error("[push] FCM send failed", { kind: error instanceof Error ? error.name : "unknown" });
    return { status: "retry" };
  }
}
