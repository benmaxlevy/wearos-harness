
import type {
  DeviceAuthRow,
  DeviceRow,
  PairingAttemptRow,
  RateLimitRow,
} from "./types/pairing";
import type { MigrationDeviceInsert } from "./types/migration";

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
         u.email,
         u.google_connected_at,
         u.google_scopes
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

/** Updates a user's Google Tasks/Calendar connection metadata after verified consent. */
export async function recordUserGoogleConnection(
  db: D1Database,
  input: { userId: string; connectedAt: string; scopes: string; updatedAt: string },
): Promise<void> {
  await db
    .prepare(
      `UPDATE users
       SET google_connected_at = ?, google_scopes = ?, updated_at = ?
       WHERE user_id = ?`,
    )
    .bind(input.connectedAt, input.scopes, input.updatedAt, input.userId)
    .run();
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
    .prepare("SELECT user_id, revoked_at FROM devices WHERE token_hash = ?")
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

/** Loads any user rows matching either internal user_id or Google subject. */
export async function findUsersByIdOrGoogleSub(
  db: D1Database,
  userId: string,
  googleSub: string,
): Promise<SetupUserRow[]> {
  const result = await primaryD1(db)
    .prepare("SELECT * FROM users WHERE user_id = ? OR google_sub = ?")
    .bind(userId, googleSub)
    .all<SetupUserRow>();
  return result.results;
}

/** Loads a device record by credential hash using primary-pinned read consistency. */
export async function getDeviceByTokenHash(
  db: D1Database,
  tokenHash: string,
): Promise<DeviceRow | null> {
  return primaryD1(db)
    .prepare("SELECT * FROM devices WHERE token_hash = ?")
    .bind(tokenHash)
    .first<DeviceRow>();
}

/** Atomically applies owner account mapping and legacy device imports in D1. */
export async function applyOwnerMigration(
  db: D1Database,
  input: {
    userExists: boolean;
    userId: string;
    googleSub: string;
    email: string | null;
    nowIso: string;
    devicesToInsert: MigrationDeviceInsert[];
  },
): Promise<void> {
  const userStatement = input.userExists
    ? db
        .prepare(
          `UPDATE users
           SET email = COALESCE(?, email), updated_at = ?
           WHERE user_id = ? AND google_sub = ?`,
        )
        .bind(input.email, input.nowIso, input.userId, input.googleSub)
    : db
        .prepare(
          `INSERT INTO users (
             user_id, google_sub, email, google_connected_at, google_scopes, created_at, updated_at
           )
           VALUES (?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .bind(input.userId, input.googleSub, input.email, input.nowIso, input.nowIso);

  const deviceStatements = input.devicesToInsert.map((device) =>
    db
      .prepare(
        `INSERT INTO devices (id, user_id, label, token_hash, created_at, linked_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        device.id,
        device.userId,
        device.label,
        device.tokenHash,
        device.createdAt,
        device.linkedAt,
        device.revokedAt,
      ),
  );

  await db.batch([userStatement, ...deviceStatements]);
}
