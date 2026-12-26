import { primaryD1 } from "../db";
import type {
  ClaimInvocationResult,
  McpExecutionInvocationRow,
} from "../types/integrations";
import { CaptureStoppedError } from "../utils/http";
import { resolveNowIso } from "./helpers";

/** Reads an invocation row by `(userId, clientCaptureId, stepKey)` from primary D1. */
export async function getInvocationByStep(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
  stepKey: string,
): Promise<McpExecutionInvocationRow | null> {
  return primaryD1(db)
    .prepare(
      `SELECT * FROM mcp_execution_invocations
       WHERE user_id = ? AND client_capture_id = ? AND step_key = ?`,
    )
    .bind(userId, clientCaptureId, stepKey)
    .first<McpExecutionInvocationRow>();
}

/** Reads an invocation row by `(userId, invocationId)` from primary D1. */
export async function getInvocationById(
  db: D1Database,
  userId: string,
  invocationId: string,
): Promise<McpExecutionInvocationRow | null> {
  return primaryD1(db)
    .prepare(
      `SELECT * FROM mcp_execution_invocations
       WHERE user_id = ? AND invocation_id = ?`,
    )
    .bind(userId, invocationId)
    .first<McpExecutionInvocationRow>();
}

/** Reads an invocation row by active `(userId, approvalId)` from primary D1. */
export async function getInvocationByApprovalId(
  db: D1Database,
  userId: string,
  approvalId: string,
): Promise<McpExecutionInvocationRow | null> {
  return primaryD1(db)
    .prepare(
      `SELECT * FROM mcp_execution_invocations
       WHERE user_id = ? AND approval_id = ?`,
    )
    .bind(userId, approvalId)
    .first<McpExecutionInvocationRow>();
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
      `SELECT 1 AS found FROM mcp_invocation_approvals
       WHERE user_id = ? AND client_capture_id = ? AND approval_id = ?
       UNION ALL
       SELECT 1 AS found FROM mcp_execution_invocations
       WHERE user_id = ? AND client_capture_id = ? AND approval_id = ?
       LIMIT 1`,
    )
    .bind(userId, clientCaptureId, approvalId, userId, clientCaptureId, approvalId)
    .first<{ found: number }>();
  return row !== null;
}

/**
 * Inserts a new `pending_approval` invocation bound to the exact connection,
 * grant, catalog revision, tool, material hash, and arguments. If another
 * isolate raced the same step, returns the existing stored row.
 */
export async function createPendingApprovalInvocation(
  db: D1Database,
  input: {
    invocationId: string;
    userId: string;
    clientCaptureId: string;
    stepKey: string;
    connectionId: string;
    connectionName: string;
    grantId: string | null;
    catalogRevision: number;
    toolName: string;
    materialHash: string;
    argumentsJson: string;
    isReadOnly: boolean;
    leaseToken?: string;
    nowIso?: string;
  },
): Promise<McpExecutionInvocationRow> {
  const now = resolveNowIso(input.nowIso);
  const insertStmt =
    input.leaseToken !== undefined
      ? db
          .prepare(
            `INSERT INTO mcp_execution_invocations (
               invocation_id, user_id, client_capture_id, step_key,
               connection_id, connection_name, grant_id, catalog_revision,
               tool_name, material_hash, arguments_json, is_read_only,
               local_approved, approval_id, elicitation_json,
               status, result_json, error_code, error_message,
               created_at, updated_at
             )
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, 'pending_approval', NULL, NULL, NULL, ?, ?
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
            input.connectionName,
            input.grantId,
            input.catalogRevision,
            input.toolName,
            input.materialHash,
            input.argumentsJson,
            input.isReadOnly ? 1 : 0,
            input.invocationId,
            now,
            now,
            input.userId,
            input.clientCaptureId,
            input.leaseToken,
          )
      : db
          .prepare(
            `INSERT INTO mcp_execution_invocations (
               invocation_id, user_id, client_capture_id, step_key,
               connection_id, connection_name, grant_id, catalog_revision,
               tool_name, material_hash, arguments_json, is_read_only,
               local_approved, approval_id, elicitation_json,
               status, result_json, error_code, error_message,
               created_at, updated_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, 'pending_approval', NULL, NULL, NULL, ?, ?)
             ON CONFLICT(user_id, client_capture_id, step_key) DO NOTHING`,
          )
          .bind(
            input.invocationId,
            input.userId,
            input.clientCaptureId,
            input.stepKey,
            input.connectionId,
            input.connectionName,
            input.grantId,
            input.catalogRevision,
            input.toolName,
            input.materialHash,
            input.argumentsJson,
            input.isReadOnly ? 1 : 0,
            input.invocationId,
            now,
            now,
          );
  await db.batch([
    insertStmt,
    db
      .prepare(
        `INSERT OR IGNORE INTO mcp_invocation_approvals (
           user_id, client_capture_id, approval_id, invocation_id, created_at
         )
         SELECT user_id, client_capture_id, approval_id, invocation_id, ?
         FROM mcp_execution_invocations
         WHERE user_id = ?
           AND client_capture_id = ?
           AND step_key = ?
           AND invocation_id = ?
           AND approval_id IS NOT NULL`,
      )
      .bind(now, input.userId, input.clientCaptureId, input.stepKey, input.invocationId),
  ]);

  const row = await getInvocationByStep(db, input.userId, input.clientCaptureId, input.stepKey);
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
  input: {
    invocationId: string;
    userId: string;
    clientCaptureId: string;
    stepKey: string;
    connectionId: string;
    connectionName: string;
    grantId: string | null;
    catalogRevision: number;
    toolName: string;
    materialHash: string;
    argumentsJson: string;
    isReadOnly: boolean;
    allowAskPermission?: boolean;
    leaseToken?: string;
    nowIso?: string;
  },
): Promise<ClaimInvocationResult> {
  const now = resolveNowIso(input.nowIso);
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
    input.connectionName,
    input.grantId,
    input.catalogRevision,
    input.toolName,
    input.materialHash,
    input.argumentsJson,
    input.isReadOnly ? 1 : 0,
    now,
    now,
    input.userId,
    input.connectionId,
    input.grantId,
    input.toolName,
    input.materialHash,
  ];
  if (input.leaseToken !== undefined) {
    binds.push(input.userId, input.clientCaptureId, input.leaseToken);
  }
  const result = await db
    .prepare(
      `INSERT INTO mcp_execution_invocations (
         invocation_id, user_id, client_capture_id, step_key,
         connection_id, connection_name, grant_id, catalog_revision,
         tool_name, material_hash, arguments_json, is_read_only,
         local_approved, approval_id, elicitation_json,
         status, result_json, error_code, error_message,
         created_at, updated_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, 'claimed', NULL, NULL, NULL, ?, ?
       WHERE EXISTS (
         SELECT 1
         FROM mcp_connections c
         INNER JOIN mcp_connection_tools t
           ON t.user_id = c.user_id AND t.connection_id = c.id
         WHERE c.user_id = ?
           AND c.id = ?
           AND c.enabled = 1
           AND c.status != 'disabled'
           AND c.active_grant_id IS ?
           AND t.tool_name = ?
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
    const claimed = await getInvocationById(db, input.userId, input.invocationId);
    if (claimed) return { claimed: true, invocation: claimed };
  }

  const existing = await getInvocationByStep(db, input.userId, input.clientCaptureId, input.stepKey);
  return {
    claimed: false,
    existing,
    reason: existing ? "already_exists" : "state_changed",
  };
}

/**
 * Atomically claims an approved `pending_approval` invocation across Worker
 * isolates while verifying connection enabled state, matching grant, tool
 * presence, non-deny permission, and unchanged material hash in the same SQL statement.
 */
export async function claimApprovedInvocation(
  db: D1Database,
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
           WHERE cs.user_id = mcp_execution_invocations.user_id
             AND cs.client_capture_id = mcp_execution_invocations.client_capture_id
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
      `UPDATE mcp_execution_invocations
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
           FROM mcp_connections c
           INNER JOIN mcp_connection_tools t
             ON t.user_id = c.user_id AND t.connection_id = c.id
           WHERE c.user_id = mcp_execution_invocations.user_id
             AND c.id = mcp_execution_invocations.connection_id
             AND c.enabled = 1
             AND c.status != 'disabled'
             AND c.active_grant_id IS mcp_execution_invocations.grant_id
             AND t.tool_name = mcp_execution_invocations.tool_name
             AND t.present_in_catalog = 1
             AND t.permission != 'deny'
             AND t.material_hash = mcp_execution_invocations.material_hash
         )
         ${captureGuardSql}`,
    )
    .bind(...binds)
    .run();

  if ((result.meta.changes ?? 0) === 1) {
    const claimed = await getInvocationById(db, input.userId, input.invocationId);
    if (claimed) return { claimed: true, invocation: claimed };
  }

  const existing = await getInvocationById(db, input.userId, input.invocationId);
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
  userId: string,
  invocationId: string,
  approvalId: string,
  nowIso?: string,
): Promise<boolean> {
  const now = resolveNowIso(nowIso);
  const result = await db
    .prepare(
      `UPDATE mcp_execution_invocations
       SET status = 'denied',
           approval_id = NULL,
           error_code = 'approval_denied',
           error_message = 'Action declined by user',
           updated_at = ?
       WHERE user_id = ?
         AND invocation_id = ?
         AND approval_id = ?
         AND status = 'pending_approval'`,
    )
    .bind(now, userId, invocationId, approvalId)
    .run();
  return (result.meta.changes ?? 0) === 1;
}

/** Cancels a single pending invocation when its binding is no longer valid. */
export async function cancelPendingInvocation(
  db: D1Database,
  userId: string,
  invocationId: string,
  errorCode: string,
  errorMessage: string,
  nowIso?: string,
): Promise<boolean> {
  const now = resolveNowIso(nowIso);
  const result = await db
    .prepare(
      `UPDATE mcp_execution_invocations
       SET status = 'cancelled',
           approval_id = NULL,
           error_code = ?,
           error_message = ?,
           updated_at = ?
       WHERE user_id = ?
         AND invocation_id = ?
         AND status = 'pending_approval'`,
    )
    .bind(errorCode, errorMessage.slice(0, 300), now, userId, invocationId)
    .run();
  return (result.meta.changes ?? 0) === 1;
}

/**
 * Cancels all `pending_approval` invocations for a stopped capture so stale
 * approval IDs cannot be resubmitted. Never alters claimed, completed, denied,
 * failed, or unknown_outcome invocations.
 */
export async function invalidatePendingApprovalsForCapture(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
  nowIso?: string,
): Promise<number> {
  const now = resolveNowIso(nowIso);
  const result = await db
    .prepare(
      `UPDATE mcp_execution_invocations
       SET status = 'cancelled',
           approval_id = NULL,
           error_code = 'approval_invalidated',
           error_message = 'Capture was stopped',
           updated_at = ?
       WHERE user_id = ?
         AND client_capture_id = ?
         AND status = 'pending_approval'`,
    )
    .bind(now, userId, clientCaptureId)
    .run();
  return result.meta.changes ?? 0;
}

/**
 * Cancels a claimed invocation that was definitely NOT sent to the remote MCP
 * server (e.g., Stop won between claim and `session.callTool`).
 */
export async function cancelClaimedUnsentInvocation(
  db: D1Database,
  userId: string,
  invocationId: string,
  errorCode = "approval_invalidated",
  errorMessage = "Capture was stopped",
  nowIso?: string,
): Promise<boolean> {
  const now = resolveNowIso(nowIso);
  const result = await db
    .prepare(
      `UPDATE mcp_execution_invocations
       SET status = 'cancelled',
           approval_id = NULL,
           error_code = ?,
           error_message = ?,
           updated_at = ?
       WHERE user_id = ?
         AND invocation_id = ?
         AND status = 'claimed'`,
    )
    .bind(errorCode, errorMessage.slice(0, 300), now, userId, invocationId)
    .run();
  return (result.meta.changes ?? 0) === 1;
}

/** Transitions a claimed invocation back to `pending_approval` with a fresh approval ID (and current grant ID) for server elicitation. */
export async function saveElicitationChallenge(
  db: D1Database,
  input: {
    userId: string;
    invocationId: string;
    approvalId: string;
    grantId: string | null;
    elicitationJson: string;
    nowIso?: string;
  },
): Promise<boolean> {
  const now = resolveNowIso(input.nowIso);
  const results = await db.batch([
    db
      .prepare(
        `UPDATE mcp_execution_invocations
         SET status = 'pending_approval',
             approval_id = ?,
             grant_id = ?,
             elicitation_json = ?,
             updated_at = ?
         WHERE user_id = ?
           AND invocation_id = ?
           AND status = 'claimed'`,
      )
      .bind(
        input.approvalId,
        input.grantId,
        input.elicitationJson,
        now,
        input.userId,
        input.invocationId,
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO mcp_invocation_approvals (
           user_id, client_capture_id, approval_id, invocation_id, created_at
         )
         SELECT user_id, client_capture_id, approval_id, invocation_id, ?
         FROM mcp_execution_invocations
         WHERE user_id = ?
           AND invocation_id = ?
           AND approval_id = ?
           AND status = 'pending_approval'`,
      )
      .bind(now, input.userId, input.invocationId, input.approvalId),
  ]);
  return (results[0]?.meta.changes ?? 0) === 1;
}

/** Records a completed bounded result for a claimed invocation. */
export async function completeInvocation(
  db: D1Database,
  input: {
    userId: string;
    invocationId: string;
    resultJson: string;
    grantId?: string | null;
    nowIso?: string;
  },
): Promise<boolean> {
  const now = resolveNowIso(input.nowIso);
  const result = await db
    .prepare(
      `UPDATE mcp_execution_invocations
       SET status = 'completed',
           grant_id = COALESCE(?, grant_id),
           approval_id = NULL,
           result_json = ?,
           error_code = NULL,
           error_message = NULL,
           updated_at = ?
       WHERE user_id = ?
         AND invocation_id = ?
         AND status = 'claimed'`,
    )
    .bind(input.grantId ?? null, input.resultJson, now, input.userId, input.invocationId)
    .run();
  return (result.meta.changes ?? 0) === 1;
}

/** Records an ambiguous mid-flight failure without allowing silent resend. */
export async function markInvocationUnknownOutcome(
  db: D1Database,
  userId: string,
  invocationId: string,
  errorCode: string,
  errorMessage: string,
  nowIso?: string,
): Promise<boolean> {
  const now = resolveNowIso(nowIso);
  const result = await db
    .prepare(
      `UPDATE mcp_execution_invocations
       SET status = 'unknown_outcome',
           approval_id = NULL,
           error_code = ?,
           error_message = ?,
           updated_at = ?
       WHERE user_id = ?
         AND invocation_id = ?
         AND status = 'claimed'`,
    )
    .bind(errorCode, errorMessage.slice(0, 300), now, userId, invocationId)
    .run();
  return (result.meta.changes ?? 0) === 1;
}

/** Records a definite non-ambiguous execution failure on a claimed invocation. */
export async function failInvocation(
  db: D1Database,
  userId: string,
  invocationId: string,
  errorCode: string,
  errorMessage: string,
  nowIso?: string,
): Promise<boolean> {
  const now = resolveNowIso(nowIso);
  const result = await db
    .prepare(
      `UPDATE mcp_execution_invocations
       SET status = 'failed',
           approval_id = NULL,
           error_code = ?,
           error_message = ?,
           updated_at = ?
       WHERE user_id = ?
         AND invocation_id = ?
         AND status = 'claimed'`,
    )
    .bind(errorCode, errorMessage.slice(0, 300), now, userId, invocationId)
    .run();
  return (result.meta.changes ?? 0) === 1;
}
