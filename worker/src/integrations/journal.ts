import { primaryD1 } from "../db";
import type {
  ClaimInvocationResult,
  IntegrationCryptoEnv,
  IntegrationKeyring,
  McpExecutionInvocationEncryptedPayload,
  McpExecutionInvocationRow,
  McpExecutionInvocationStatus,
  McpExecutionInvocationV2Row,
} from "../types/integrations";
import { CaptureStoppedError } from "../utils/http";
import {
  IntegrationCryptoError,
  decryptIntegrationRowJsonWithKeyring,
  encryptIntegrationRowJsonWithKeyring,
  loadIntegrationKeyring,
  validateExecutionInvocationPayload,
} from "./crypto";
import { resolveNowIso } from "./helpers";

const MAX_INVOCATION_CAS_RETRIES = 3;

async function decryptInvocationRow(
  keyring: IntegrationKeyring,
  row: McpExecutionInvocationV2Row,
): Promise<McpExecutionInvocationRow> {
  const payload = await decryptIntegrationRowJsonWithKeyring(
    keyring,
    { keyVersion: row.key_version, ciphertext: row.payload_ciphertext },
    {
      table: "mcp_execution_invocations_v2",
      userId: row.user_id,
      invocationId: row.invocation_id,
    },
    validateExecutionInvocationPayload,
  );
  return {
    invocation_id: row.invocation_id,
    user_id: row.user_id,
    client_capture_id: row.client_capture_id,
    step_key: row.step_key,
    connection_id: row.connection_id,
    connection_name: payload.connectionName,
    grant_id: row.grant_id,
    catalog_revision: row.catalog_revision,
    tool_id: row.tool_id,
    tool_name: payload.toolName,
    material_hash: row.material_hash,
    arguments_json: payload.argumentsJson,
    is_read_only: row.is_read_only,
    local_approved: row.local_approved,
    approval_id: row.approval_id,
    elicitation_json: payload.elicitationJson,
    status: row.status,
    result_json: payload.resultJson,
    error_code: payload.errorCode,
    error_message: payload.errorMessage,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function getRawInvocationById(
  db: D1Database,
  userId: string,
  invocationId: string,
): Promise<McpExecutionInvocationV2Row | null> {
  return primaryD1(db)
    .prepare(
      `SELECT * FROM mcp_execution_invocations_v2
       WHERE user_id = ? AND invocation_id = ?`,
    )
    .bind(userId, invocationId)
    .first<McpExecutionInvocationV2Row>();
}

/**
 * Builds CAS-guarded statements that encrypt `errorCode`/`errorMessage` into
 * matching `pending_approval` invocations and cancel them. Always appends an
 * atomic fallback sweep so concurrent inserts matching `whereSql` cannot slip past.
 */
export async function buildCancelPendingInvocationStatements(
  db: D1Database,
  keyring: IntegrationKeyring,
  whereSql: string,
  whereBindings: unknown[],
  errorCode: string,
  errorMessage: string,
  now: string,
): Promise<D1PreparedStatement[]> {
  const safeMessage = errorMessage.slice(0, 300);
  const pending = await primaryD1(db)
    .prepare(
      `SELECT * FROM mcp_execution_invocations_v2
       WHERE status = 'pending_approval' AND ${whereSql}`,
    )
    .bind(...whereBindings)
    .all<McpExecutionInvocationV2Row>();

  const statements: D1PreparedStatement[] = [];
  for (const row of pending.results) {
    let encrypted: { keyVersion: string; ciphertext: string };
    try {
      const payload = await decryptIntegrationRowJsonWithKeyring(
        keyring,
        { keyVersion: row.key_version, ciphertext: row.payload_ciphertext },
        {
          table: "mcp_execution_invocations_v2",
          userId: row.user_id,
          invocationId: row.invocation_id,
        },
        validateExecutionInvocationPayload,
      );
      const updatedPayload: McpExecutionInvocationEncryptedPayload = {
        ...payload,
        errorCode,
        errorMessage: safeMessage,
      };
      encrypted = await encryptIntegrationRowJsonWithKeyring(keyring, updatedPayload, {
        table: "mcp_execution_invocations_v2",
        userId: row.user_id,
        invocationId: row.invocation_id,
      });
    } catch (error) {
      if (error instanceof IntegrationCryptoError) {
        // Do not block kill-switches on corrupt or missing-key rows; the fallback sweep below still cancels them.
        console.warn("[mcp-journal] Skipping pending invocation payload rewrite during cancellation", {
          code: error.code,
        });
        continue;
      }
      throw error;
    }
    statements.push(
      db
        .prepare(
          `UPDATE mcp_execution_invocations_v2
           SET status = 'cancelled',
               approval_id = NULL,
               key_version = ?,
               payload_ciphertext = ?,
               updated_at = ?
           WHERE user_id = ?
             AND invocation_id = ?
             AND status = 'pending_approval'
             AND key_version = ?
             AND payload_ciphertext = ?
             AND ${whereSql}`,
        )
        .bind(
          encrypted.keyVersion,
          encrypted.ciphertext,
          now,
          row.user_id,
          row.invocation_id,
          row.key_version,
          row.payload_ciphertext,
          ...whereBindings,
        ),
    );
  }

  statements.push(
    db
      .prepare(
        `UPDATE mcp_execution_invocations_v2
         SET status = 'cancelled',
             approval_id = NULL,
             updated_at = ?
         WHERE status = 'pending_approval' AND ${whereSql}`,
      )
      .bind(now, ...whereBindings),
  );
  return statements;
}

async function updateInvocationWithPayloadCas(
  db: D1Database,
  env: IntegrationCryptoEnv,
  input: {
    userId: string;
    invocationId: string;
    expectedStatus: McpExecutionInvocationStatus;
    expectedApprovalId?: string;
    nextStatus: McpExecutionInvocationStatus;
    nextApprovalId: string | null;
    /** When non-null, replaces grant_id; null/undefined preserves the existing grant_id via COALESCE. */
    nextGrantId?: string | null;
    nowIso?: string;
    patchPayload: (
      payload: McpExecutionInvocationEncryptedPayload,
    ) => McpExecutionInvocationEncryptedPayload;
  },
): Promise<boolean> {
  const keyring = await loadIntegrationKeyring(env);
  const now = resolveNowIso(input.nowIso);

  for (let attempt = 0; attempt < MAX_INVOCATION_CAS_RETRIES; attempt++) {
    const row = await getRawInvocationById(db, input.userId, input.invocationId);
    if (!row || row.status !== input.expectedStatus) return false;
    if (input.expectedApprovalId !== undefined && row.approval_id !== input.expectedApprovalId) {
      return false;
    }

    const currentPayload = await decryptIntegrationRowJsonWithKeyring(
      keyring,
      { keyVersion: row.key_version, ciphertext: row.payload_ciphertext },
      {
        table: "mcp_execution_invocations_v2",
        userId: row.user_id,
        invocationId: row.invocation_id,
      },
      validateExecutionInvocationPayload,
    );
    const nextPayload = input.patchPayload(currentPayload);
    const encrypted = await encryptIntegrationRowJsonWithKeyring(keyring, nextPayload, {
      table: "mcp_execution_invocations_v2",
      userId: row.user_id,
      invocationId: row.invocation_id,
    });

    const approvalClause =
      input.expectedApprovalId !== undefined ? "AND approval_id = ?" : "";
    const binds: unknown[] = [
      input.nextStatus,
      input.nextApprovalId,
      input.nextGrantId ?? null,
      encrypted.keyVersion,
      encrypted.ciphertext,
      now,
      input.userId,
      input.invocationId,
      input.expectedStatus,
      row.key_version,
      row.payload_ciphertext,
    ];
    if (input.expectedApprovalId !== undefined) {
      binds.push(input.expectedApprovalId);
    }

    const result = await db
      .prepare(
        `UPDATE mcp_execution_invocations_v2
         SET status = ?,
             approval_id = ?,
             grant_id = COALESCE(?, grant_id),
             key_version = ?,
             payload_ciphertext = ?,
             updated_at = ?
         WHERE user_id = ?
           AND invocation_id = ?
           AND status = ?
           AND key_version = ?
           AND payload_ciphertext = ?
           ${approvalClause}`,
      )
      .bind(...binds)
      .run();

    if ((result.meta.changes ?? 0) === 1) return true;
  }
  return false;
}

/** Reads and decrypts an invocation row by `(userId, clientCaptureId, stepKey)` from primary D1. */
export async function getInvocationByStep(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  clientCaptureId: string,
  stepKey: string,
): Promise<McpExecutionInvocationRow | null> {
  const row = await primaryD1(db)
    .prepare(
      `SELECT * FROM mcp_execution_invocations_v2
       WHERE user_id = ? AND client_capture_id = ? AND step_key = ?`,
    )
    .bind(userId, clientCaptureId, stepKey)
    .first<McpExecutionInvocationV2Row>();
  if (!row) return null;
  const keyring = await loadIntegrationKeyring(env);
  return decryptInvocationRow(keyring, row);
}

/** Reads and decrypts an invocation row by `(userId, invocationId)` from primary D1. */
export async function getInvocationById(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  invocationId: string,
): Promise<McpExecutionInvocationRow | null> {
  const row = await getRawInvocationById(db, userId, invocationId);
  if (!row) return null;
  const keyring = await loadIntegrationKeyring(env);
  return decryptInvocationRow(keyring, row);
}

/** Reads and decrypts an invocation row by active `(userId, approvalId)` from primary D1. */
export async function getInvocationByApprovalId(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  approvalId: string,
): Promise<McpExecutionInvocationRow | null> {
  const row = await primaryD1(db)
    .prepare(
      `SELECT * FROM mcp_execution_invocations_v2
       WHERE user_id = ? AND approval_id = ?`,
    )
    .bind(userId, approvalId)
    .first<McpExecutionInvocationV2Row>();
  if (!row) return null;
  const keyring = await loadIntegrationKeyring(env);
  return decryptInvocationRow(keyring, row);
}

/** Lists and decrypts all invocations recorded for a user's capture in execution order. */
export async function listInvocationsForCapture(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  clientCaptureId: string,
): Promise<McpExecutionInvocationRow[]> {
  const result = await primaryD1(db)
    .prepare(
      `SELECT * FROM mcp_execution_invocations_v2
       WHERE user_id = ? AND client_capture_id = ?
       ORDER BY created_at, step_key`,
    )
    .bind(userId, clientCaptureId)
    .all<McpExecutionInvocationV2Row>();
  if (result.results.length === 0) return [];
  const keyring = await loadIntegrationKeyring(env);
  return Promise.all(result.results.map((row) => decryptInvocationRow(keyring, row)));
}

/** Reads whether an approval ID was durably issued for `(userId, clientCaptureId)` (or is currently pending on it). */
export async function hasApprovalForCapture(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
  approvalId: string,
): Promise<boolean> {
  const row = await primaryD1(db)
    .prepare(
      `SELECT 1 AS found FROM mcp_invocation_approvals_v2
       WHERE user_id = ? AND client_capture_id = ? AND approval_id = ?
       UNION ALL
       SELECT 1 AS found FROM mcp_execution_invocations_v2
       WHERE user_id = ? AND client_capture_id = ? AND approval_id = ?
       LIMIT 1`,
    )
    .bind(userId, clientCaptureId, approvalId, userId, clientCaptureId, approvalId)
    .first<{ found: number }>();
  return row !== null;
}

/**
 * Inserts a new `pending_approval` invocation bound to the exact connection,
 * grant, catalog revision, tool ID, material hash, and encrypted payload.
 * If another isolate raced the same step, returns the existing decrypted row.
 */
export async function createPendingApprovalInvocation(
  db: D1Database,
  env: IntegrationCryptoEnv,
  input: {
    invocationId: string;
    userId: string;
    clientCaptureId: string;
    stepKey: string;
    connectionId: string;
    connectionName: string;
    grantId: string | null;
    catalogRevision: number;
    toolId: string;
    toolName: string;
    materialHash: string;
    argumentsJson: string;
    isReadOnly: boolean;
    leaseToken?: string;
    nowIso?: string;
  },
): Promise<McpExecutionInvocationRow> {
  const keyring = await loadIntegrationKeyring(env);
  const now = resolveNowIso(input.nowIso);
  const payload: McpExecutionInvocationEncryptedPayload = {
    v: 1,
    connectionName: input.connectionName,
    toolName: input.toolName,
    argumentsJson: input.argumentsJson,
    elicitationJson: null,
    resultJson: null,
    errorCode: null,
    errorMessage: null,
  };
  const encrypted = await encryptIntegrationRowJsonWithKeyring(keyring, payload, {
    table: "mcp_execution_invocations_v2",
    userId: input.userId,
    invocationId: input.invocationId,
  });

  const insertStmt =
    input.leaseToken !== undefined
      ? db
          .prepare(
            `INSERT INTO mcp_execution_invocations_v2 (
               invocation_id, user_id, client_capture_id, step_key,
               connection_id, grant_id, catalog_revision, tool_id,
               material_hash, is_read_only, local_approved, approval_id,
               status, key_version, payload_ciphertext, created_at, updated_at
             )
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'pending_approval', ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM capture_state cs
               WHERE cs.user_id = ?
                 AND cs.client_capture_id = ?
                 AND cs.lease_token = ?
                 AND cs.stop_requested_at IS NULL
                 AND cs.response_json IS NULL
             )
             ON CONFLICT(user_id, client_capture_id, step_key) DO NOTHING`,
          )
          .bind(
            input.invocationId,
            input.userId,
            input.clientCaptureId,
            input.stepKey,
            input.connectionId,
            input.grantId,
            input.catalogRevision,
            input.toolId,
            input.materialHash,
            input.isReadOnly ? 1 : 0,
            input.invocationId,
            encrypted.keyVersion,
            encrypted.ciphertext,
            now,
            now,
            input.userId,
            input.clientCaptureId,
            input.leaseToken,
          )
      : db
          .prepare(
            `INSERT INTO mcp_execution_invocations_v2 (
               invocation_id, user_id, client_capture_id, step_key,
               connection_id, grant_id, catalog_revision, tool_id,
               material_hash, is_read_only, local_approved, approval_id,
               status, key_version, payload_ciphertext, created_at, updated_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'pending_approval', ?, ?, ?, ?)
             ON CONFLICT(user_id, client_capture_id, step_key) DO NOTHING`,
          )
          .bind(
            input.invocationId,
            input.userId,
            input.clientCaptureId,
            input.stepKey,
            input.connectionId,
            input.grantId,
            input.catalogRevision,
            input.toolId,
            input.materialHash,
            input.isReadOnly ? 1 : 0,
            input.invocationId,
            encrypted.keyVersion,
            encrypted.ciphertext,
            now,
            now,
          );
  await db.batch([
    insertStmt,
    db
      .prepare(
        `INSERT OR IGNORE INTO mcp_invocation_approvals_v2 (
           user_id, client_capture_id, approval_id, invocation_id, created_at
         )
         SELECT user_id, client_capture_id, approval_id, invocation_id, ?
         FROM mcp_execution_invocations_v2
         WHERE user_id = ?
           AND client_capture_id = ?
           AND step_key = ?
           AND invocation_id = ?
           AND approval_id IS NOT NULL`,
      )
      .bind(now, input.userId, input.clientCaptureId, input.stepKey, input.invocationId),
  ]);

  const row = await getInvocationByStep(db, env, input.userId, input.clientCaptureId, input.stepKey);
  if (!row) {
    if (input.leaseToken !== undefined) {
      throw new CaptureStoppedError();
    }
    throw new Error("Failed to persist pending MCP invocation");
  }
  return row;
}

/**
 * Atomically inserts and claims a direct (`allow`) invocation only while the
 * connection is enabled, the grant matches, the tool is present, permission is
 * still `allow`, and `material_hash` matches.
 */
export async function claimDirectInvocation(
  db: D1Database,
  env: IntegrationCryptoEnv,
  input: {
    invocationId: string;
    userId: string;
    clientCaptureId: string;
    stepKey: string;
    connectionId: string;
    connectionName: string;
    grantId: string | null;
    catalogRevision: number;
    toolId: string;
    toolName: string;
    materialHash: string;
    argumentsJson: string;
    isReadOnly: boolean;
    allowAskPermission?: boolean;
    leaseToken?: string;
    nowIso?: string;
  },
): Promise<ClaimInvocationResult> {
  const keyring = await loadIntegrationKeyring(env);
  const now = resolveNowIso(input.nowIso);
  const payload: McpExecutionInvocationEncryptedPayload = {
    v: 1,
    connectionName: input.connectionName,
    toolName: input.toolName,
    argumentsJson: input.argumentsJson,
    elicitationJson: null,
    resultJson: null,
    errorCode: null,
    errorMessage: null,
  };
  const encrypted = await encryptIntegrationRowJsonWithKeyring(keyring, payload, {
    table: "mcp_execution_invocations_v2",
    userId: input.userId,
    invocationId: input.invocationId,
  });

  const permissionClause = input.allowAskPermission
    ? "AND t.permission != 'deny'"
    : "AND t.permission = 'allow'";
  const captureGuardSql =
    input.leaseToken !== undefined
      ? `AND EXISTS (
         SELECT 1 FROM capture_state cs
         WHERE cs.user_id = ?
           AND cs.client_capture_id = ?
           AND cs.lease_token = ?
           AND cs.stop_requested_at IS NULL
           AND cs.response_json IS NULL
       )`
      : "";
  const binds: unknown[] = [
    input.invocationId,
    input.userId,
    input.clientCaptureId,
    input.stepKey,
    input.connectionId,
    input.grantId,
    input.catalogRevision,
    input.toolId,
    input.materialHash,
    input.isReadOnly ? 1 : 0,
    encrypted.keyVersion,
    encrypted.ciphertext,
    now,
    now,
    input.userId,
    input.connectionId,
    input.grantId,
    input.toolId,
    input.materialHash,
  ];
  if (input.leaseToken !== undefined) {
    binds.push(input.userId, input.clientCaptureId, input.leaseToken);
  }
  const result = await db
    .prepare(
      `INSERT INTO mcp_execution_invocations_v2 (
         invocation_id, user_id, client_capture_id, step_key,
         connection_id, grant_id, catalog_revision, tool_id,
         material_hash, is_read_only, local_approved, approval_id,
         status, key_version, payload_ciphertext, created_at, updated_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 'claimed', ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1
         FROM mcp_connections_v2 c
         INNER JOIN mcp_connection_tools_v2 t
           ON t.user_id = c.user_id AND t.connection_id = c.id
         WHERE c.user_id = ?
           AND c.id = ?
           AND c.enabled = 1
           AND c.status != 'disabled'
           AND c.active_grant_id IS ?
           AND t.tool_id = ?
           AND t.present_in_catalog = 1
           ${permissionClause}
           AND t.material_hash = ?
       )
       ${captureGuardSql}
       ON CONFLICT(user_id, client_capture_id, step_key) DO NOTHING`,
    )
    .bind(...binds)
    .run();

  if ((result.meta.changes ?? 0) === 1) {
    const claimed = await getInvocationById(db, env, input.userId, input.invocationId);
    if (claimed) return { claimed: true, invocation: claimed };
  }

  const existing = await getInvocationByStep(db, env, input.userId, input.clientCaptureId, input.stepKey);
  return {
    claimed: false,
    existing,
    reason: existing ? "already_exists" : "state_changed",
  };
}

/**
 * Atomically claims an approved `pending_approval` invocation across Worker
 * isolates while verifying connection enabled state, matching grant, tool ID
 * presence, non-deny permission, and unchanged material hash in the same SQL statement.
 */
export async function claimApprovedInvocation(
  db: D1Database,
  env: IntegrationCryptoEnv,
  input: {
    userId: string;
    invocationId: string;
    approvalId: string;
    leaseToken?: string;
    nowIso?: string;
  },
): Promise<ClaimInvocationResult> {
  const now = resolveNowIso(input.nowIso);
  const captureGuardSql =
    input.leaseToken !== undefined
      ? `AND EXISTS (
           SELECT 1 FROM capture_state cs
           WHERE cs.user_id = mcp_execution_invocations_v2.user_id
             AND cs.client_capture_id = mcp_execution_invocations_v2.client_capture_id
             AND cs.lease_token = ?
             AND cs.stop_requested_at IS NULL
             AND cs.response_json IS NULL
         )`
      : "";
  const binds: unknown[] = [now, input.userId, input.invocationId, input.approvalId];
  if (input.leaseToken !== undefined) {
    binds.push(input.leaseToken);
  }
  const result = await db
    .prepare(
      `UPDATE mcp_execution_invocations_v2
       SET status = 'claimed',
           local_approved = 1,
           approval_id = NULL,
           updated_at = ?
       WHERE user_id = ?
         AND invocation_id = ?
         AND approval_id = ?
         AND status = 'pending_approval'
         AND EXISTS (
           SELECT 1
           FROM mcp_connections_v2 c
           INNER JOIN mcp_connection_tools_v2 t
             ON t.user_id = c.user_id AND t.connection_id = c.id
           WHERE c.user_id = mcp_execution_invocations_v2.user_id
             AND c.id = mcp_execution_invocations_v2.connection_id
             AND c.enabled = 1
             AND c.status != 'disabled'
             AND c.active_grant_id IS mcp_execution_invocations_v2.grant_id
             AND t.tool_id = mcp_execution_invocations_v2.tool_id
             AND t.present_in_catalog = 1
             AND t.permission != 'deny'
             AND t.material_hash = mcp_execution_invocations_v2.material_hash
         )
         ${captureGuardSql}`,
    )
    .bind(...binds)
    .run();

  if ((result.meta.changes ?? 0) === 1) {
    const claimed = await getInvocationById(db, env, input.userId, input.invocationId);
    if (claimed) return { claimed: true, invocation: claimed };
  }

  const existing = await getInvocationById(db, env, input.userId, input.invocationId);
  if (!existing) return { claimed: false, existing: null, reason: "not_found" };
  if (existing.status !== "pending_approval") {
    return { claimed: false, existing, reason: "conflict" };
  }
  if (existing.approval_id !== input.approvalId) {
    return { claimed: false, existing, reason: "approval_mismatch" };
  }
  return { claimed: false, existing, reason: "state_changed" };
}

/** Marks a pending invocation as denied only if it still matches the presented approval ID. */
export async function denyPendingInvocation(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  invocationId: string,
  approvalId: string,
  nowIso?: string,
): Promise<boolean> {
  return updateInvocationWithPayloadCas(db, env, {
    userId,
    invocationId,
    expectedStatus: "pending_approval",
    expectedApprovalId: approvalId,
    nextStatus: "denied",
    nextApprovalId: null,
    nowIso,
    patchPayload: (payload) => ({
      ...payload,
      errorCode: "approval_denied",
      errorMessage: "Action declined by user",
    }),
  });
}

/** Cancels a single pending invocation when its binding is no longer valid. */
export async function cancelPendingInvocation(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  invocationId: string,
  errorCode: string,
  errorMessage: string,
  nowIso?: string,
): Promise<boolean> {
  return updateInvocationWithPayloadCas(db, env, {
    userId,
    invocationId,
    expectedStatus: "pending_approval",
    nextStatus: "cancelled",
    nextApprovalId: null,
    nowIso,
    patchPayload: (payload) => ({
      ...payload,
      errorCode,
      errorMessage: errorMessage.slice(0, 300),
    }),
  });
}

/**
 * Cancels all `pending_approval` invocations for a stopped capture so stale
 * approval IDs cannot be resubmitted. Never alters claimed, completed, denied,
 * failed, or unknown_outcome invocations.
 */
export async function invalidatePendingApprovalsForCapture(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  clientCaptureId: string,
  nowIso?: string,
): Promise<number> {
  const keyring = await loadIntegrationKeyring(env);
  const now = resolveNowIso(nowIso);
  const statements = await buildCancelPendingInvocationStatements(
    db,
    keyring,
    "user_id = ? AND client_capture_id = ?",
    [userId, clientCaptureId],
    "approval_invalidated",
    "Capture was stopped",
    now,
  );
  const results = await db.batch(statements);
  return results.reduce((sum, result) => sum + (result.meta.changes ?? 0), 0);
}

/**
 * Cancels a claimed invocation that was definitely NOT sent to the remote MCP
 * server (e.g., Stop won between claim and `session.callTool`).
 */
export async function cancelClaimedUnsentInvocation(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  invocationId: string,
  errorCode = "approval_invalidated",
  errorMessage = "Capture was stopped",
  nowIso?: string,
): Promise<boolean> {
  return updateInvocationWithPayloadCas(db, env, {
    userId,
    invocationId,
    expectedStatus: "claimed",
    nextStatus: "cancelled",
    nextApprovalId: null,
    nowIso,
    patchPayload: (payload) => ({
      ...payload,
      errorCode,
      errorMessage: errorMessage.slice(0, 300),
    }),
  });
}

/** Transitions a claimed invocation back to `pending_approval` with a fresh approval ID (and current grant ID) for server elicitation. */
export async function saveElicitationChallenge(
  db: D1Database,
  env: IntegrationCryptoEnv,
  input: {
    userId: string;
    invocationId: string;
    approvalId: string;
    grantId: string | null;
    elicitationJson: string;
    nowIso?: string;
  },
): Promise<boolean> {
  const keyring = await loadIntegrationKeyring(env);
  const now = resolveNowIso(input.nowIso);

  for (let attempt = 0; attempt < MAX_INVOCATION_CAS_RETRIES; attempt++) {
    const row = await getRawInvocationById(db, input.userId, input.invocationId);
    if (!row || row.status !== "claimed") return false;

    const currentPayload = await decryptIntegrationRowJsonWithKeyring(
      keyring,
      { keyVersion: row.key_version, ciphertext: row.payload_ciphertext },
      {
        table: "mcp_execution_invocations_v2",
        userId: row.user_id,
        invocationId: row.invocation_id,
      },
      validateExecutionInvocationPayload,
    );
    const nextPayload: McpExecutionInvocationEncryptedPayload = {
      ...currentPayload,
      elicitationJson: input.elicitationJson,
    };
    const encrypted = await encryptIntegrationRowJsonWithKeyring(keyring, nextPayload, {
      table: "mcp_execution_invocations_v2",
      userId: row.user_id,
      invocationId: row.invocation_id,
    });

    const results = await db.batch([
      db
        .prepare(
          `UPDATE mcp_execution_invocations_v2
           SET status = 'pending_approval',
               approval_id = ?,
               grant_id = ?,
               key_version = ?,
               payload_ciphertext = ?,
               updated_at = ?
           WHERE user_id = ?
             AND invocation_id = ?
             AND status = 'claimed'
             AND key_version = ?
             AND payload_ciphertext = ?`,
        )
        .bind(
          input.approvalId,
          input.grantId,
          encrypted.keyVersion,
          encrypted.ciphertext,
          now,
          input.userId,
          input.invocationId,
          row.key_version,
          row.payload_ciphertext,
        ),
      db
        .prepare(
          `INSERT OR IGNORE INTO mcp_invocation_approvals_v2 (
             user_id, client_capture_id, approval_id, invocation_id, created_at
           )
           SELECT user_id, client_capture_id, approval_id, invocation_id, ?
           FROM mcp_execution_invocations_v2
           WHERE user_id = ?
             AND invocation_id = ?
             AND approval_id = ?
             AND status = 'pending_approval'`,
        )
        .bind(now, input.userId, input.invocationId, input.approvalId),
    ]);
    if ((results[0]?.meta.changes ?? 0) === 1) return true;
  }
  return false;
}

/** Records a completed bounded result for a claimed invocation. */
export async function completeInvocation(
  db: D1Database,
  env: IntegrationCryptoEnv,
  input: {
    userId: string;
    invocationId: string;
    resultJson: string;
    grantId?: string | null;
    nowIso?: string;
  },
): Promise<boolean> {
  return updateInvocationWithPayloadCas(db, env, {
    userId: input.userId,
    invocationId: input.invocationId,
    expectedStatus: "claimed",
    nextStatus: "completed",
    nextApprovalId: null,
    nextGrantId: input.grantId ?? null,
    nowIso: input.nowIso,
    patchPayload: (payload) => ({
      ...payload,
      resultJson: input.resultJson,
      errorCode: null,
      errorMessage: null,
    }),
  });
}

/** Records an ambiguous mid-flight failure without allowing silent resend. */
export async function markInvocationUnknownOutcome(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  invocationId: string,
  errorCode: string,
  errorMessage: string,
  nowIso?: string,
): Promise<boolean> {
  return updateInvocationWithPayloadCas(db, env, {
    userId,
    invocationId,
    expectedStatus: "claimed",
    nextStatus: "unknown_outcome",
    nextApprovalId: null,
    nowIso,
    patchPayload: (payload) => ({
      ...payload,
      errorCode,
      errorMessage: errorMessage.slice(0, 300),
    }),
  });
}

/** Records a definite non-ambiguous execution failure on a claimed invocation. */
export async function failInvocation(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  invocationId: string,
  errorCode: string,
  errorMessage: string,
  nowIso?: string,
): Promise<boolean> {
  return updateInvocationWithPayloadCas(db, env, {
    userId,
    invocationId,
    expectedStatus: "claimed",
    nextStatus: "failed",
    nextApprovalId: null,
    nowIso,
    patchPayload: (payload) => ({
      ...payload,
      errorCode,
      errorMessage: errorMessage.slice(0, 300),
    }),
  });
}
