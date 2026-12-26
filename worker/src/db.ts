
import type { CaptureStateRow } from "./types/capture";
import type { GeminiUsageMetadata } from "./types/gemini";
import { normalizeGeminiUsageMetadata } from "./utils/http";
import type {
  DeviceAuthRow,
  DeviceRow,
  PairingAttemptRow,
  RateLimitRow,
} from "./types/pairing";

import type {
  OAuthTransactionKind,
  OAuthTransactionRow,
  SetupSessionRow,
  SetupSessionWithUser,
  SetupUserRow,
} from "./types/setup";

/** Uses a primary-pinned D1 session when available so revocations and pairing state are strongly consistent. */
export function primaryD1(db: D1Database): D1Database | D1DatabaseSession {
  return typeof db.withSession === "function" ? db.withSession("first-primary") : db;
}

/** Creates or updates a user row keyed by verified Google subject, preserving stable user_id. */
export async function upsertUserByGoogleSub(
  db: D1Database,
  input: { googleSub: string; email: string | null; nowIso: string },
): Promise<SetupUserRow> {
  const newUserId = `usr_${crypto.randomUUID()}`;
  const row = await db
    .prepare(
      `INSERT INTO users (user_id, google_sub, email, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(google_sub) DO UPDATE SET
         email = COALESCE(excluded.email, users.email),
         updated_at = excluded.updated_at
       RETURNING *`,
    )
    .bind(newUserId, input.googleSub, input.email, input.nowIso, input.nowIso)
    .first<SetupUserRow>();

  if (!row) {
    throw new Error("Failed to upsert user by Google subject");
  }
  return row;
}

/** Inserts a new browser session row. */
export async function createSession(db: D1Database, session: SetupSessionRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO sessions (id, token_hash, user_id, csrf_token, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      session.id,
      session.token_hash,
      session.user_id,
      session.csrf_token,
      session.expires_at,
      session.created_at,
    )
    .run();
}

/** Loads an active, unexpired browser session joined with its owning user record. */
export async function getActiveSession(
  db: D1Database,
  tokenHash: string,
  nowIso: string,
): Promise<SetupSessionWithUser | null> {
  return primaryD1(db)
    .prepare(
      `SELECT
         s.id,
         s.token_hash,
         s.user_id,
         s.csrf_token,
         s.expires_at,
         s.created_at,
         u.google_sub,
         u.email
       FROM sessions s
       INNER JOIN users u ON u.user_id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .bind(tokenHash, nowIso)
    .first<SetupSessionWithUser>();
}

/** Deletes a browser session row by ID. */
export async function deleteSession(db: D1Database, sessionId: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionId).run();
}

/** Persists a short-lived OAuth transaction for sign-in or session-bound consent. */
export async function createOAuthTransaction(
  db: D1Database,
  tx: Omit<OAuthTransactionRow, "consumed_at">,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO oauth_transactions (id, state_hash, kind, session_id, user_id, nonce_hash, expires_at, consumed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .bind(
      tx.id,
      tx.state_hash,
      tx.kind,
      tx.session_id,
      tx.user_id,
      tx.nonce_hash,
      tx.expires_at,
      tx.created_at,
    )
    .run();
}

/** Atomically consumes an unexpired, unconsumed OAuth transaction matching browser binding and session. */
export async function consumeOAuthTransaction(
  db: D1Database,
  input: {
    id: string;
    stateHash: string;
    kind: OAuthTransactionKind;
    sessionId: string | null;
    userId: string | null;
    nowIso: string;
  },
): Promise<OAuthTransactionRow | null> {
  if (input.kind === "connect") {
    if (!input.sessionId || !input.userId) return null;
    return db
      .prepare(
        `UPDATE oauth_transactions
         SET consumed_at = ?
         WHERE id = ?
           AND state_hash = ?
           AND kind = 'connect'
           AND session_id = ?
           AND user_id = ?
           AND consumed_at IS NULL
           AND expires_at > ?
         RETURNING *`,
      )
      .bind(
        input.nowIso,
        input.id,
        input.stateHash,
        input.sessionId,
        input.userId,
        input.nowIso,
      )
      .first<OAuthTransactionRow>();
  }

  return db
    .prepare(
      `UPDATE oauth_transactions
       SET consumed_at = ?
       WHERE id = ?
         AND state_hash = ?
         AND kind = 'signin'
         AND consumed_at IS NULL
         AND expires_at > ?
       RETURNING *`,
    )
    .bind(input.nowIso, input.id, input.stateHash, input.nowIso)
    .first<OAuthTransactionRow>();
}

/** Atomically increments a fixed-window rate-limit counter in D1 and checks whether the request is allowed. */
export async function consumeRateLimit(
  db: D1Database,
  input: { bucketKey: string; limit: number; windowMs: number; nowMs: number },
): Promise<{ allowed: boolean; count: number }> {
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, window_start_ms, count)
       VALUES (?1, ?2, 1)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = CASE
           WHEN rate_limits.window_start_ms + ?3 <= ?2 THEN 1
           ELSE rate_limits.count + 1
         END,
         window_start_ms = CASE
           WHEN rate_limits.window_start_ms + ?3 <= ?2 THEN ?2
           ELSE rate_limits.window_start_ms
         END
       RETURNING bucket_key, window_start_ms, count`,
    )
    .bind(input.bucketKey, input.nowMs, input.windowMs)
    .first<RateLimitRow>();

  if (!row) {
    throw new Error("Failed to update rate limit bucket");
  }
  return { allowed: row.count <= input.limit, count: row.count };
}

/** Inserts a new pending watch pairing attempt. */
export async function createPairingAttempt(
  db: D1Database,
  attempt: {
    id: string;
    code_hash: string;
    poll_secret_hash: string;
    device_label: string;
    expires_at: string;
    created_at: string;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO pairing_attempts (
         id, code_hash, poll_secret_hash, status, user_id, device_id,
         device_label, encrypted_delivery, expires_at, approved_at, delivered_at, created_at
       )
       VALUES (?, ?, ?, 'pending', NULL, NULL, ?, NULL, ?, NULL, NULL, ?)`,
    )
    .bind(
      attempt.id,
      attempt.code_hash,
      attempt.poll_secret_hash,
      attempt.device_label,
      attempt.expires_at,
      attempt.created_at,
    )
    .run();
}

/** Loads a pairing attempt by ID using primary-pinned read consistency. */
export async function getPairingAttemptById(
  db: D1Database,
  attemptId: string,
): Promise<PairingAttemptRow | null> {
  return primaryD1(db)
    .prepare("SELECT * FROM pairing_attempts WHERE id = ?")
    .bind(attemptId)
    .first<PairingAttemptRow>();
}

/** Atomically approves a pending unexpired pairing attempt and creates its linked device row. */
export async function approvePairingAttemptAndCreateDevice(
  db: D1Database,
  input: {
    codeHash: string;
    userId: string;
    deviceId: string;
    labelOverride: string;
    nowIso: string;
  },
): Promise<{ approved: true } | { approved: false; reason: "already_used" | "invalid_or_expired" }> {
  await db.batch([
    db
      .prepare(
        `UPDATE pairing_attempts
         SET status = 'approved',
             user_id = ?1,
             device_id = ?2,
             device_label = COALESCE(NULLIF(?3, ''), device_label, 'Galaxy Watch'),
             approved_at = ?4
         WHERE code_hash = ?5
           AND status = 'pending'
           AND expires_at > ?4`,
      )
      .bind(input.userId, input.deviceId, input.labelOverride, input.nowIso, input.codeHash),
    db
      .prepare(
        `INSERT INTO devices (id, user_id, label, token_hash, created_at)
         SELECT device_id, user_id, COALESCE(device_label, 'Galaxy Watch'), NULL, approved_at
         FROM pairing_attempts
         WHERE code_hash = ?1
           AND status = 'approved'
           AND user_id = ?2
           AND device_id = ?3
           AND NOT EXISTS (SELECT 1 FROM devices WHERE id = ?3)`,
      )
      .bind(input.codeHash, input.userId, input.deviceId),
  ]);

  const created = await primaryD1(db)
    .prepare("SELECT id FROM devices WHERE id = ? AND user_id = ?")
    .bind(input.deviceId, input.userId)
    .first<{ id: string }>();
  if (created) {
    return { approved: true };
  }

  const existing = await primaryD1(db)
    .prepare("SELECT status, expires_at FROM pairing_attempts WHERE code_hash = ?")
    .bind(input.codeHash)
    .first<{ status: string; expires_at: string }>();

  if (existing && existing.status !== "pending" && existing.expires_at > input.nowIso) {
    return { approved: false, reason: "already_used" };
  }
  return { approved: false, reason: "invalid_or_expired" };
}

/** Atomically claims credential delivery on an approved pairing attempt and binds the device token hash. */
export async function completePairingDelivery(
  db: D1Database,
  input: {
    attemptId: string;
    pollSecretHash: string;
    deviceId: string;
    tokenHash: string;
    encryptedDelivery: string;
    nowIso: string;
  },
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `UPDATE pairing_attempts
         SET status = 'completed',
             encrypted_delivery = ?1,
             delivered_at = ?2
         WHERE id = ?3
           AND poll_secret_hash = ?4
           AND status = 'approved'
           AND expires_at > ?2
           AND encrypted_delivery IS NULL`,
      )
      .bind(input.encryptedDelivery, input.nowIso, input.attemptId, input.pollSecretHash),
    db
      .prepare(
        `UPDATE devices
         SET token_hash = ?1,
             linked_at = ?2
         WHERE id = ?3
           AND token_hash IS NULL
           AND revoked_at IS NULL
           AND EXISTS (
             SELECT 1 FROM pairing_attempts
             WHERE id = ?4 AND encrypted_delivery = ?5
           )`,
      )
      .bind(
        input.tokenHash,
        input.nowIso,
        input.deviceId,
        input.attemptId,
        input.encryptedDelivery,
      ),
  ]);
}

/** Loads a device record by ID using primary-pinned read consistency. */
export async function getDeviceById(db: D1Database, deviceId: string): Promise<DeviceRow | null> {
  return primaryD1(db)
    .prepare("SELECT * FROM devices WHERE id = ?")
    .bind(deviceId)
    .first<DeviceRow>();
}

/** Resolves a watch device auth record by credential hash using primary-pinned read consistency. */
export async function getDeviceAuthByTokenHash(
  db: D1Database,
  tokenHash: string,
): Promise<DeviceAuthRow | null> {
  return primaryD1(db)
    .prepare("SELECT id, user_id, revoked_at FROM devices WHERE token_hash = ?")
    .bind(tokenHash)
    .first<DeviceAuthRow>();
}

/** Lists all devices owned by the given user, newest first. */
export async function listDevicesByUserId(db: D1Database, userId: string): Promise<DeviceRow[]> {
  const result = await primaryD1(db)
    .prepare("SELECT * FROM devices WHERE user_id = ? ORDER BY created_at DESC")
    .bind(userId)
    .all<DeviceRow>();
  return result.results;
}

/** Revokes an active device owned by the given user; returns false if missing, already revoked, or owned by another user. */
export async function revokeDeviceForUser(
  db: D1Database,
  input: { deviceId: string; userId: string; nowIso: string },
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE devices
       SET revoked_at = ?
       WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
    )
    .bind(input.nowIso, input.deviceId, input.userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

const OUTBOX_RETAINED_CAPTURE_STATE = "EXISTS (SELECT 1 FROM outbox o WHERE o.user_id=capture_state.user_id AND o.job_type='memory.extract' AND o.dedupe_key=capture_state.client_capture_id AND (o.status IN ('pending','published','processing') OR (o.status='failed' AND o.payload_json<>'{}')))";
const OUTBOX_RETAINED_JOURNAL_STEP = "EXISTS (SELECT 1 FROM outbox o WHERE o.user_id=capture_journal_steps.user_id AND o.job_type='memory.extract' AND o.dedupe_key=capture_journal_steps.client_capture_id AND (o.status IN ('pending','published','processing') OR (o.status='failed' AND o.payload_json<>'{}')))";
const ACTIVE_HISTORY_TURN_EXISTS = "EXISTS (SELECT 1 FROM conversation_turns t JOIN conversations c ON c.user_id=t.user_id AND c.conversation_id=t.conversation_id WHERE t.user_id=capture_state.user_id AND t.client_capture_id=capture_state.client_capture_id AND c.deleted_at IS NULL)";
const GROUNDED_COMPLETED_EXPR = "(capture_state.search_nonreplayable = 1 AND capture_state.search_block_json IS NOT NULL)";

/** Atomically claims a capture row and lease (or takes over an expired lease) after pruning expired entries. */
export async function claimCaptureState(
  db: D1Database,
  input: {
    userId: string;
    clientCaptureId: string;
    captureId: string;
    fingerprint: string;
    previousClientCaptureId?: string | null;
    leaseToken: string;
    leaseUntil: string;
    nowIso: string;
    expiresAt: string;
  },
): Promise<{ row: CaptureStateRow; claimed: boolean }> {
  await db.batch([
    db.prepare(`DELETE FROM capture_journal_steps WHERE expires_at <= ? AND NOT ${OUTBOX_RETAINED_JOURNAL_STEP}`).bind(input.nowIso),
    db.prepare(`DELETE FROM capture_state WHERE expires_at <= ? AND NOT ${OUTBOX_RETAINED_CAPTURE_STATE}`).bind(input.nowIso),
    db
      .prepare(
        `INSERT INTO capture_state (
           user_id, client_capture_id, capture_id, fingerprint,
           search_nonreplayable, search_block_json, response_json, response_status,
           in_flight_until, lease_token, created_at, expires_at,
           stop_requested_at, previous_client_capture_id, stopped_transcript, search_source_count
         )
         VALUES (?, ?, ?, ?, 0, NULL, NULL, NULL, ?, ?, ?, ?, NULL, ?, NULL, NULL)
         ON CONFLICT(user_id, client_capture_id) DO UPDATE SET
           in_flight_until = excluded.in_flight_until,
           lease_token = excluded.lease_token,
           previous_client_capture_id = COALESCE(capture_state.previous_client_capture_id, excluded.previous_client_capture_id),
           expires_at = MAX(capture_state.expires_at, excluded.expires_at)
         WHERE capture_state.fingerprint = excluded.fingerprint
           AND capture_state.response_json IS NULL
           AND capture_state.stop_requested_at IS NULL
           AND (capture_state.in_flight_until IS NULL OR capture_state.in_flight_until <= ?)`,
      )
      .bind(
        input.userId,
        input.clientCaptureId,
        input.captureId,
        input.fingerprint,
        input.leaseUntil,
        input.leaseToken,
        input.nowIso,
        input.expiresAt,
        input.previousClientCaptureId ?? null,
        input.nowIso,
      ),
  ]);

  const row = await getCaptureState(db, input.userId, input.clientCaptureId, input.nowIso);
  if (!row) {
    throw new Error("Failed to claim capture state");
  }
  return { row, claimed: row.lease_token === input.leaseToken };
}

/**
 * Atomically records a durable stop request for an unsettled capture (or inserts an early-stop
 * tombstone when no capture row exists yet). Never overwrites a completed capture.
 */
export async function requestCaptureStop(
  db: D1Database,
  input: {
    userId: string;
    clientCaptureId: string;
    captureId: string;
    nowIso: string;
    expiresAt: string;
  },
): Promise<CaptureStateRow | null> {
  await db.batch([
    db.prepare(`DELETE FROM capture_journal_steps WHERE expires_at <= ? AND NOT ${OUTBOX_RETAINED_JOURNAL_STEP}`).bind(input.nowIso),
    db.prepare(`DELETE FROM capture_state WHERE expires_at <= ? AND NOT ${OUTBOX_RETAINED_CAPTURE_STATE}`).bind(input.nowIso),
    db
      .prepare(
        `INSERT INTO capture_state (
           user_id, client_capture_id, capture_id, fingerprint,
           search_nonreplayable, search_block_json, response_json, response_status,
           in_flight_until, lease_token, created_at, expires_at,
           stop_requested_at, previous_client_capture_id, stopped_transcript, search_source_count
         )
         SELECT ?, ?, ?, '', 0, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, NULL, NULL, NULL
         WHERE NOT EXISTS (
           SELECT 1 FROM conversation_turns t
           JOIN conversations c ON c.user_id = t.user_id AND c.conversation_id = t.conversation_id
           WHERE t.user_id = ? AND t.client_capture_id = ? AND c.deleted_at IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM deleted_conversation_captures
           WHERE user_id = ? AND client_capture_id = ?
         )
         ON CONFLICT(user_id, client_capture_id) DO UPDATE SET
           stop_requested_at = COALESCE(capture_state.stop_requested_at, excluded.stop_requested_at),
           expires_at = MAX(capture_state.expires_at, excluded.expires_at)
         WHERE capture_state.response_json IS NULL
           AND NOT ${GROUNDED_COMPLETED_EXPR}
           AND NOT ${ACTIVE_HISTORY_TURN_EXISTS}`,
      )
      .bind(
        input.userId,
        input.clientCaptureId,
        input.captureId,
        input.nowIso,
        input.expiresAt,
        input.nowIso,
        input.userId,
        input.clientCaptureId,
        input.userId,
        input.clientCaptureId,
      ),
  ]);

  return getCaptureState(db, input.userId, input.clientCaptureId, input.nowIso);
}

/** Atomically claims a finalization lease for a stop-requested capture whose prior lease is absent or expired. */
export async function claimStopFinalizationLease(
  db: D1Database,
  input: {
    userId: string;
    clientCaptureId: string;
    leaseToken: string;
    leaseUntil: string;
    nowIso: string;
    expiresAt: string;
  },
): Promise<CaptureStateRow | null> {
  const result = await db
    .prepare(
      `UPDATE capture_state
       SET in_flight_until = ?,
           lease_token = ?,
           expires_at = MAX(expires_at, ?)
       WHERE user_id = ? AND client_capture_id = ?
         AND stop_requested_at IS NOT NULL
         AND response_json IS NULL
         AND NOT ${GROUNDED_COMPLETED_EXPR}
         AND NOT ${ACTIVE_HISTORY_TURN_EXISTS}
         AND (in_flight_until IS NULL OR in_flight_until <= ?)
       RETURNING *`,
    )
    .bind(
      input.leaseUntil,
      input.leaseToken,
      input.expiresAt,
      input.userId,
      input.clientCaptureId,
      input.nowIso,
    )
    .first<CaptureStateRow>();
  return result ?? null;
}

/** Returns true iff the given lease token currently owns an unstopped, unsettled capture row. */
export async function admitCaptureWork(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
  leaseToken: string,
): Promise<boolean> {
  const row = await primaryD1(db)
    .prepare(
      `SELECT 1 AS ok FROM capture_state
       WHERE user_id = ? AND client_capture_id = ?
         AND lease_token = ?
         AND stop_requested_at IS NULL
         AND response_json IS NULL`,
    )
    .bind(userId, clientCaptureId, leaseToken)
    .first<{ ok: number }>();
  return row !== null;
}

/** Primary-pinned check for whether stop has been requested for a capture. */
export async function isCaptureStopRequested(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
): Promise<boolean> {
  const row = await primaryD1(db)
    .prepare(
      `SELECT 1 AS stopped FROM capture_state
       WHERE user_id = ? AND client_capture_id = ?
         AND stop_requested_at IS NOT NULL`,
    )
    .bind(userId, clientCaptureId)
    .first<{ stopped: number }>();
  return row !== null;
}

/** Records the first non-blank transcript on an unsettled capture owned by the given lease token. */
export async function saveCaptureStoppedTranscript(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
  transcript: string,
  leaseToken: string,
): Promise<boolean> {
  if (!transcript.trim()) return false;
  const result = await db
    .prepare(
      `UPDATE capture_state
       SET stopped_transcript = ?
       WHERE user_id = ? AND client_capture_id = ?
         AND lease_token = ?
         AND response_json IS NULL
         AND (stopped_transcript IS NULL OR TRIM(stopped_transcript) = '')`,
    )
    .bind(transcript, userId, clientCaptureId, leaseToken)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Releases an active capture lease only when owned by the matching lease token. */
export async function releaseCaptureLease(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
  leaseToken: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE capture_state
       SET in_flight_until = NULL,
           lease_token = NULL
       WHERE user_id = ? AND client_capture_id = ? AND lease_token = ?`,
    )
    .bind(userId, clientCaptureId, leaseToken)
    .run();
}

/** Loads an unexpired capture state row from primary D1. */
export async function getCaptureState(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
  nowIso: string,
): Promise<CaptureStateRow | null> {
  return primaryD1(db)
    .prepare(
      `SELECT * FROM capture_state
       WHERE user_id = ? AND client_capture_id = ? AND (expires_at > ? OR EXISTS (SELECT 1 FROM outbox o WHERE o.user_id=capture_state.user_id AND o.job_type='memory.extract' AND o.dedupe_key=capture_state.client_capture_id AND (o.status IN ('pending','published','processing') OR (o.status='failed' AND o.payload_json<>'{}'))))`,
    )
    .bind(userId, clientCaptureId, nowIso)
    .first<CaptureStateRow>();
}

/** Atomically accumulates validated Gemini input and output usage on an active capture row. */
export async function addCaptureTokenUsage(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
  usage: GeminiUsageMetadata,
  guard?: { leaseToken?: string; requireNotStopped?: boolean },
): Promise<void> {
  const normalized = normalizeGeminiUsageMetadata(usage);
  if (!normalized) return;
  const conditions = ["user_id = ?3", "client_capture_id = ?4"];
  const bindings: unknown[] = [
    normalized.promptTokenCount ?? null,
    normalized.candidatesTokenCount ?? null,
    userId,
    clientCaptureId,
  ];
  if (guard?.leaseToken !== undefined) {
    bindings.push(guard.leaseToken);
    conditions.push(`lease_token = ?${bindings.length}`, "response_json IS NULL");
  }
  if (guard?.requireNotStopped) {
    conditions.push("stop_requested_at IS NULL");
  }
  await primaryD1(db)
    .prepare(
      `UPDATE capture_state
       SET prompt_tokens = CASE WHEN ?1 IS NULL THEN prompt_tokens ELSE COALESCE(prompt_tokens, 0) + ?1 END,
           output_tokens = CASE WHEN ?2 IS NULL THEN output_tokens ELSE COALESCE(output_tokens, 0) + ?2 END
       WHERE ${conditions.join(" AND ")}`,
    )
    .bind(...bindings)
    .run();
}

/** Marks a capture as grounded/non-replayable so retries cannot regenerate writes. */
export async function markCaptureSearchNonreplayable(
  db: D1Database,
  input: {
    userId: string;
    clientCaptureId: string;
    blockJson?: string | null;
    expiresAt: string;
    leaseToken?: string;
  },
): Promise<boolean> {
  const result = input.leaseToken
    ? await db
        .prepare(
          `UPDATE capture_state
           SET search_nonreplayable = 1,
               search_block_json = COALESCE(?, search_block_json),
               expires_at = MAX(expires_at, ?)
           WHERE user_id = ? AND client_capture_id = ? AND lease_token = ?`,
        )
        .bind(input.blockJson ?? null, input.expiresAt, input.userId, input.clientCaptureId, input.leaseToken)
        .run()
    : await db
        .prepare(
          `UPDATE capture_state
           SET search_nonreplayable = 1,
               search_block_json = COALESCE(?, search_block_json),
               expires_at = MAX(expires_at, ?)
           WHERE user_id = ? AND client_capture_id = ?`,
        )
        .bind(input.blockJson ?? null, input.expiresAt, input.userId, input.clientCaptureId)
        .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Persists a capture completion response for idempotent replay, optionally guarded by lease and stop state. */
export async function saveCaptureResponse(
  db: D1Database,
  input: {
    userId: string;
    clientCaptureId: string;
    responseJson: string | null;
    responseStatus: number | null;
    expiresAt: string;
    extractionTranscript?: string;
    searchBlockJson?: string;
    searchNonreplayable?: boolean;
    searchSourceCount?: number | null;
    leaseToken?: string;
    requireNotStopped?: boolean;
  },
): Promise<boolean> {
  const requireNotStopped = input.requireNotStopped ? 1 : 0;
  const markNonreplayable = input.searchBlockJson !== undefined || input.searchNonreplayable === true ? 1 : 0;
  const statement = input.leaseToken !== undefined
    ? db
        .prepare(
          `UPDATE capture_state
           SET extraction_transcript = COALESCE(?, extraction_transcript),
               search_nonreplayable = CASE WHEN ? = 1 THEN 1 ELSE search_nonreplayable END,
               search_block_json = COALESCE(?, search_block_json),
               search_source_count = COALESCE(?, search_source_count),
               response_json = ?,
               response_status = ?,
               expires_at = MAX(expires_at, ?)
           WHERE user_id = ? AND client_capture_id = ?
             AND lease_token = ?
             AND response_json IS NULL
             AND NOT ${GROUNDED_COMPLETED_EXPR}
             AND (? = 0 OR stop_requested_at IS NULL)`,
        )
        .bind(
          input.extractionTranscript ?? null,
          markNonreplayable,
          input.searchBlockJson ?? null,
          input.searchSourceCount ?? null,
          input.responseJson,
          input.responseStatus,
          input.expiresAt,
          input.userId,
          input.clientCaptureId,
          input.leaseToken,
          requireNotStopped,
        )
    : db
        .prepare(
          `UPDATE capture_state
           SET extraction_transcript = COALESCE(?, extraction_transcript),
               search_nonreplayable = CASE WHEN ? = 1 THEN 1 ELSE search_nonreplayable END,
               search_block_json = COALESCE(?, search_block_json),
               search_source_count = COALESCE(?, search_source_count),
               response_json = ?,
               response_status = ?,
               expires_at = MAX(expires_at, ?)
           WHERE user_id = ? AND client_capture_id = ?`,
        )
        .bind(
          input.extractionTranscript ?? null,
          markNonreplayable,
          input.searchBlockJson ?? null,
          input.searchSourceCount ?? null,
          input.responseJson,
          input.responseStatus,
          input.expiresAt,
          input.userId,
          input.clientCaptureId,
        );
  if (!input.extractionTranscript) {
    const result = await statement.run();
    return (result.meta.changes ?? 0) > 0;
  }
  const { prepareOutboxInsert } = await import('./outbox');
  const outboxCondition = input.leaseToken !== undefined
    ? `EXISTS(SELECT 1 FROM capture_state WHERE user_id=? AND client_capture_id=? AND lease_token=? AND (?=0 OR stop_requested_at IS NULL)) AND NOT EXISTS(SELECT 1 FROM deleted_conversation_captures WHERE user_id=? AND client_capture_id=?)`
    : `EXISTS(SELECT 1 FROM capture_state WHERE user_id=? AND client_capture_id=?) AND NOT EXISTS(SELECT 1 FROM deleted_conversation_captures WHERE user_id=? AND client_capture_id=?)`;
  const outboxBinds = input.leaseToken !== undefined
    ? [input.userId, input.clientCaptureId, input.leaseToken, requireNotStopped, input.userId, input.clientCaptureId]
    : [input.userId, input.clientCaptureId, input.userId, input.clientCaptureId];
  const results = await db.batch([
    statement,
    prepareOutboxInsert(
      db,
      {
        jobId: crypto.randomUUID(),
        userId: input.userId,
        jobType: 'memory.extract',
        dedupeKey: input.clientCaptureId,
        payload: { captureId: input.clientCaptureId },
        now: Date.now(),
      },
      outboxCondition,
      outboxBinds,
    ),
  ]);
  return (results[0]?.meta.changes ?? 0) > 0;
}

/** Reads an unexpired capture journal step memo from primary D1. */
export async function getCaptureJournalStep<T>(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
  stepKey: string,
  nowIso: string,
): Promise<T | null> {
  const row = await primaryD1(db)
    .prepare(
      `SELECT value_json FROM capture_journal_steps
       WHERE user_id = ? AND client_capture_id = ? AND step_key = ? AND (expires_at > ? OR EXISTS (SELECT 1 FROM outbox o WHERE o.user_id=capture_journal_steps.user_id AND o.job_type='memory.extract' AND o.dedupe_key=capture_journal_steps.client_capture_id AND (o.status IN ('pending','published','processing') OR (o.status='failed' AND o.payload_json<>'{}'))))`,
    )
    .bind(userId, clientCaptureId, stepKey, nowIso)
    .first<{ value_json: string }>();
  if (!row) return null;
  return JSON.parse(row.value_json) as T;
}

/** Upserts a capture journal step memo in D1 and extends parent expiry so child rows are not cascade-pruned early. */
export async function putCaptureJournalStep(
  db: D1Database,
  input: {
    userId: string;
    clientCaptureId: string;
    stepKey: string;
    value: unknown;
    expiresAt: string;
  },
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `UPDATE capture_state
         SET expires_at = MAX(expires_at, ?)
         WHERE user_id = ? AND client_capture_id = ?`,
      )
      .bind(input.expiresAt, input.userId, input.clientCaptureId),
    db
      .prepare(
        `INSERT INTO capture_journal_steps (user_id, client_capture_id, step_key, value_json, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, client_capture_id, step_key) DO UPDATE SET
           value_json = excluded.value_json,
           expires_at = excluded.expires_at`,
      )
      .bind(
        input.userId,
        input.clientCaptureId,
        input.stepKey,
        JSON.stringify(input.value),
        input.expiresAt,
      ),
  ]);
}
