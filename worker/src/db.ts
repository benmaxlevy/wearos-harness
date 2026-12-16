import type {
  OAuthTransactionKind,
  OAuthTransactionRow,
  SetupSessionRow,
  SetupSessionWithUser,
  SetupUserRow,
} from "./types/setup";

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
  return db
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
