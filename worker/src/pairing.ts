import type { Context } from "hono";
import { sha256Hex, timingSafeEqual } from "./auth";
import {
  completePairingDelivery,
  consumeRateLimit,
  createPairingAttempt,
  getDeviceById,
  getPairingAttemptById,
} from "./db";
import type { AppVariables, Env } from "./types/env";
import type {
  DeviceRow,
  EncryptedPairingDelivery,
  PairingAttemptRow,
  PairingErrorCode,
  PairingErrorResponse,
  PairingPollResponse,
  PairingStartResponse,
} from "./types/pairing";
import { base64UrlDecode, base64UrlEncode, randomToken } from "./utils/base64";

type App = { Bindings: Env; Variables: AppVariables };

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const USER_CODE_LENGTH = 8;
const PAIRING_TTL_SECONDS = 600;
const PAIRING_POLL_INTERVAL_SECONDS = 3;
const PAIRING_START_RATE_LIMIT = 10;
export const PAIRING_RATE_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_DEVICE_LABEL = "Galaxy Watch";

function pairingError(
  c: Context<App>,
  status: 400 | 401 | 403 | 404 | 410 | 429 | 503,
  error: PairingErrorCode,
  displaySummary: string,
  pairingStatus?: "expired" | "revoked",
): Response {
  const body: PairingErrorResponse = {
    error,
    display_summary: displaySummary,
    ...(pairingStatus ? { status: pairingStatus } : {}),
  };
  return c.json(body, status);
}

/** Normalizes a user-entered pairing code by stripping whitespace/hyphens and uppercasing. */
export function normalizePairingCode(raw: string): string {
  return raw.replace(/[\s-]+/g, "").toUpperCase();
}

/** Generates an 8-character unambiguous pairing code formatted as XXXX-XXXX. */
export function generateUserCode(): string {
  const bytes = new Uint8Array(USER_CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let raw = "";
  for (const byte of bytes) {
    raw += USER_CODE_ALPHABET[byte & 31]!;
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

async function deriveDeliveryKey(pollSecret: string): Promise<CryptoKey> {
  const material = new TextEncoder().encode(`pairing-delivery:${pollSecret}`);
  const digest = await crypto.subtle.digest("SHA-256", material);
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Encrypts a device token for single-attempt delivery using a key derived from the poll secret. */
export async function encryptPairingDelivery(
  pollSecret: string,
  deviceToken: string,
): Promise<string> {
  const key = await deriveDeliveryKey(pollSecret);
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const plaintext = new TextEncoder().encode(deviceToken);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  const payload: EncryptedPairingDelivery = {
    iv: base64UrlEncode(iv.buffer),
    ct: base64UrlEncode(ciphertext),
  };
  return JSON.stringify(payload);
}

/** Decrypts a stored pairing delivery payload using the watch's poll secret. */
export async function decryptPairingDelivery(
  pollSecret: string,
  encryptedPayload: string,
): Promise<string> {
  const parsed = JSON.parse(encryptedPayload) as Partial<EncryptedPairingDelivery>;
  if (typeof parsed.iv !== "string" || typeof parsed.ct !== "string") {
    throw new Error("Malformed encrypted pairing delivery");
  }
  const key = await deriveDeliveryKey(pollSecret);
  const iv = base64UrlDecode(parsed.iv);
  const ciphertext = base64UrlDecode(parsed.ct);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  return new TextDecoder().decode(plaintext);
}

function getClientIp(c: Context<App>): string {
  const cfIp = c.req.header("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const forwarded = c.req.header("X-Forwarded-For")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  return "unknown";
}

async function parseStartLabel(c: Context<App>): Promise<string | null> {
  const rawBody = await c.req.text();
  if (!rawBody.trim()) return DEFAULT_DEVICE_LABEL;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  if (!("label" in parsed) || parsed.label === undefined) {
    return DEFAULT_DEVICE_LABEL;
  }
  if (typeof parsed.label !== "string") {
    return null;
  }
  const trimmed = parsed.label.trim();
  return trimmed ? trimmed.slice(0, 64) : DEFAULT_DEVICE_LABEL;
}

async function deliverLinkedCredential(
  c: Context<App>,
  attempt: PairingAttemptRow | null,
  device: DeviceRow | null,
  pollSecret: string,
  nowIso: string,
): Promise<Response> {
  if (!device || device.revoked_at !== null) {
    return pairingError(c, 403, "device_revoked", "Device was removed", "revoked");
  }
  if (!attempt || attempt.expires_at <= nowIso) {
    return pairingError(c, 410, "pairing_expired", "Pairing code expired", "expired");
  }
  if (!attempt.encrypted_delivery || !device.token_hash) {
    return pairingError(c, 410, "pairing_expired", "Pairing code expired", "expired");
  }
  const deviceToken = await decryptPairingDelivery(pollSecret, attempt.encrypted_delivery);
  const body: PairingPollResponse = {
    status: "linked",
    device_id: device.id,
    user_id: device.user_id,
    label: device.label,
    device_token: deviceToken,
  };
  return c.json(body, 200);
}

/** Starts an unauthenticated watch pairing attempt via `POST /pairing/start`. */
export async function handlePairingStart(c: Context<App>): Promise<Response> {
  c.header("Cache-Control", "no-store");
  const db = c.env.DB;
  if (!db) {
    return pairingError(c, 503, "service_unavailable", "Pairing unavailable");
  }

  const nowMs = Date.now();
  const rate = await consumeRateLimit(db, {
    bucketKey: `pairing_start:${getClientIp(c)}`,
    limit: PAIRING_START_RATE_LIMIT,
    windowMs: PAIRING_RATE_WINDOW_MS,
    nowMs,
  });
  if (!rate.allowed) {
    return pairingError(c, 429, "rate_limited", "Too many pairing attempts");
  }

  const label = await parseStartLabel(c);
  if (label === null) {
    return pairingError(c, 400, "invalid_request", "Invalid request");
  }

  const attemptId = crypto.randomUUID();
  const pollSecret = randomToken(32);
  const pollSecretHash = await sha256Hex(pollSecret);
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + PAIRING_TTL_SECONDS * 1000).toISOString();

  let userCode = "";
  let inserted = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    userCode = generateUserCode();
    const codeHash = await sha256Hex(normalizePairingCode(userCode));
    try {
      await createPairingAttempt(db, {
        id: attemptId,
        code_hash: codeHash,
        poll_secret_hash: pollSecretHash,
        device_label: label,
        expires_at: expiresAt,
        created_at: createdAt,
      });
      inserted = true;
      break;
    } catch (error) {
      // D1 reports UNIQUE constraint failures with this column-specific message.
      // Do not turn transient or unrelated database failures into code retries.
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("UNIQUE constraint failed: pairing_attempts.code_hash")) {
        throw error;
      }
    }
  }
  if (!inserted) {
    return pairingError(c, 503, "service_unavailable", "Pairing unavailable");
  }

  const response: PairingStartResponse = {
    attempt_id: attemptId,
    user_code: userCode,
    poll_secret: pollSecret,
    setup_url: `${new URL(c.req.url).origin}/setup`,
    expires_at: expiresAt,
    expires_in: PAIRING_TTL_SECONDS,
    interval_seconds: PAIRING_POLL_INTERVAL_SECONDS,
  };
  return c.json(response, 201);
}

/** Polls a pairing attempt and delivers an encrypted-at-rest device credential via `POST /pairing/poll`. */
export async function handlePairingPoll(c: Context<App>): Promise<Response> {
  c.header("Cache-Control", "no-store");
  const db = c.env.DB;
  if (!db) {
    return pairingError(c, 503, "service_unavailable", "Pairing unavailable");
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return pairingError(c, 400, "invalid_request", "Invalid request");
  }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !("attempt_id" in body) ||
    !("poll_secret" in body) ||
    typeof body.attempt_id !== "string" ||
    typeof body.poll_secret !== "string" ||
    !body.attempt_id.trim() ||
    !body.poll_secret.trim()
  ) {
    return pairingError(c, 400, "invalid_request", "Invalid request");
  }

  const attemptId = body.attempt_id.trim();
  const pollSecret = body.poll_secret;
  const attempt = await getPairingAttemptById(db, attemptId);
  if (!attempt) {
    return pairingError(c, 404, "not_found", "Pairing attempt not found");
  }

  const pollSecretHash = await sha256Hex(pollSecret);
  if (!timingSafeEqual(pollSecretHash, attempt.poll_secret_hash)) {
    return pairingError(c, 401, "unauthorized", "Invalid pairing secret");
  }

  const nowIso = new Date().toISOString();
  if (attempt.status === "expired" || attempt.expires_at <= nowIso) {
    return pairingError(c, 410, "pairing_expired", "Pairing code expired", "expired");
  }

  if (attempt.status === "pending") {
    const pending: PairingPollResponse = {
      status: "pending",
      expires_at: attempt.expires_at,
    };
    return c.json(pending, 202);
  }

  if (!attempt.device_id) {
    return pairingError(c, 410, "pairing_expired", "Pairing code expired", "expired");
  }

  if (attempt.status === "approved" && attempt.encrypted_delivery === null) {
    const device = await getDeviceById(db, attempt.device_id);
    if (!device || device.revoked_at !== null) {
      return pairingError(c, 403, "device_revoked", "Device was removed", "revoked");
    }

    const candidateToken = `wk_${randomToken(32)}`;
    const tokenHash = await sha256Hex(candidateToken);
    const encryptedDelivery = await encryptPairingDelivery(pollSecret, candidateToken);

    await completePairingDelivery(db, {
      attemptId: attempt.id,
      pollSecretHash: attempt.poll_secret_hash,
      deviceId: device.id,
      tokenHash,
      encryptedDelivery,
      nowIso,
    });

    const [latestAttempt, latestDevice] = await Promise.all([
      getPairingAttemptById(db, attempt.id),
      getDeviceById(db, device.id),
    ]);
    return deliverLinkedCredential(c, latestAttempt, latestDevice, pollSecret, nowIso);
  }

  const device = await getDeviceById(db, attempt.device_id);
  return deliverLinkedCredential(c, attempt, device, pollSecret, nowIso);
}
