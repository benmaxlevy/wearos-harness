import type { CaptureAction } from './types/capture';
import { primaryD1 } from './db';
import { prepareOutboxInsert } from './outbox';
import type { ConversationDetail, ConversationRow, TurnRow, HistoryTurn, SaveTurn } from './types/history';
import { summarizeTokenUsage } from './usage';
// Keep the selected columns in sync with the mapper used by both history views.
const HISTORY_TURN_COLUMNS = `t.client_capture_id,t.question,t.answer,t.created_at,
  t.actions_json,t.search_used,t.search_source_count,t.response_json,t.prompt_tokens,t.output_tokens`;

type StoredHistoryTurn = TurnRow & { response_json: string | null };

function historyTurn(r: StoredHistoryTurn): HistoryTurn {
  let response: Record<string, unknown> = {};
  try {
    const parsed: unknown = r.response_json ? JSON.parse(r.response_json) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) response = parsed as Record<string, unknown>;
  } catch { /* malformed legacy response metadata is ignored */ }
  let actions: CaptureAction[] = [];
  try {
    const parsed: unknown = JSON.parse(r.actions_json);
    if (Array.isArray(parsed)) actions = parsed.filter((action) =>
      action && typeof action === "object" && typeof action.domain === "string" &&
      typeof action.op === "string" && typeof action.title === "string" &&
      (action.detail === undefined || typeof action.detail === "string") &&
      (action.provider === undefined || typeof action.provider === "string") &&
      (action.connection_name === undefined || typeof action.connection_name === "string"),
    ) as CaptureAction[];
  } catch { /* malformed legacy action metadata is ignored */ }
  const mcpActions = Array.isArray(response.mcp_actions) ? response.mcp_actions.filter((action) =>
    action && typeof action === "object" && typeof action.connectionName === "string" &&
    typeof action.toolName === "string" && typeof action.summary === "string" &&
    typeof action.isReadOnly === "boolean" && typeof action.isError === "boolean",
  ) as HistoryTurn["mcp_actions"] : undefined;
  const undoAvailable = ["available", "partial", "unavailable"].includes(String(response.undo_available))
    ? response.undo_available as HistoryTurn["undo_available"] : undefined;
  const outcome = ["answer", "completed", "partial", "failed", "unknown", "no_changes", "stopped"].includes(String(response.outcome))
    ? response.outcome as HistoryTurn["outcome"]
    : undefined;
  return {
    client_capture_id: r.client_capture_id,
    question: r.question,
    answer: outcome === "stopped" ? null : r.answer,
    created_at: r.created_at,
    actions,
    ...(mcpActions ? { mcp_actions: mcpActions } : {}),
    ...(typeof response.capture_id === "string" ? { capture_id: response.capture_id } : {}),
    ...(typeof response.error === "string" ? { error: response.error } : {}),
    ...(typeof response.message === "string" && response.message ? { message: response.message } : {}),
    ...(typeof response.connection_name === "string" && response.connection_name ? { connection_name: response.connection_name } : {}),
    ...(typeof response.tool_name === "string" && response.tool_name ? { tool_name: response.tool_name } : {}),
    ...(outcome ? { outcome } : {}),
    ...(undoAvailable ? { undo_available: undoAvailable } : {}),
    ...(typeof response.irreversible_count === "number" && Number.isFinite(response.irreversible_count) ? { irreversible_count: response.irreversible_count } : {}),
    ...(typeof response.confirmed_action_count === "number" && Number.isFinite(response.confirmed_action_count) ? { confirmed_action_count: response.confirmed_action_count } : {}),
    ...(typeof response.total_reverted_count === "number" && Number.isFinite(response.total_reverted_count) ? { total_reverted_count: response.total_reverted_count } : {}),
    ...(typeof response.remaining_count === "number" && Number.isFinite(response.remaining_count) ? { remaining_count: response.remaining_count } : {}),
    ...(r.search_used === null ? {} : { search_used: !!r.search_used }),
    ...(r.search_source_count === null ? {} : { search_source_count: r.search_source_count }),
    ...(typeof response.memory_recall_count === "number" && Number.isSafeInteger(response.memory_recall_count) && response.memory_recall_count > 0 ? { memory_recall_count: response.memory_recall_count } : {}),
    input_tokens: r.prompt_tokens ?? null,
    output_tokens: r.output_tokens ?? null,
  };
}
async function resolve(db:D1Database,userId:string,id:string) { return primaryD1(db).prepare(`SELECT c.conversation_id FROM conversation_turns t JOIN conversations c ON c.conversation_id=t.conversation_id AND c.user_id=t.user_id WHERE t.user_id=? AND t.client_capture_id=? AND c.user_id=? AND c.deleted_at IS NULL`).bind(userId,id,userId).first<{conversation_id:string}>(); }
/** Tombstones prevent retries from resurrecting deleted conversations. */
export async function saveHistoryTurn(db: D1Database, input: SaveTurn): Promise<string | null> {
  const hasLeaseGuard = input.leaseToken !== undefined;
  if (!hasLeaseGuard) {
    const existing = await resolve(db,input.userId,input.clientCaptureId);
    if (existing) return existing.conversation_id;
  }
  const id = input.previousClientCaptureId ? (await resolve(db,input.userId,input.previousClientCaptureId))?.conversation_id : input.clientCaptureId;
  if (!id) return null;
  const requireNotStopped = input.requireNotStopped ? 1 : 0;
  const leaseGuardSql = `EXISTS(SELECT 1 FROM capture_state WHERE user_id=? AND client_capture_id=? AND lease_token=? AND response_json IS NULL AND (?=0 OR stop_requested_at IS NULL))`;
  const leaseGuardBinds = [input.userId, input.clientCaptureId, input.leaseToken ?? null, requireNotStopped];
  const statements = [];
  if (!input.previousClientCaptureId) {
    const conversationTitle = input.question.trim().replace(/\s+/g, ' ').slice(0, 80) || input.title?.trim().slice(0, 80) || '';
    if (hasLeaseGuard) {
      statements.push(db.prepare(
        `INSERT OR IGNORE INTO conversations(conversation_id,user_id,title,created_at,updated_at)
         SELECT ?,?,?,?,?
         WHERE ${leaseGuardSql}
           AND NOT EXISTS(SELECT 1 FROM deleted_conversation_captures WHERE user_id=? AND client_capture_id=?)`,
      ).bind(id, input.userId, conversationTitle, input.createdAt, input.createdAt, ...leaseGuardBinds, input.userId, input.clientCaptureId));
    } else {
      statements.push(db.prepare(`INSERT OR IGNORE INTO conversations(conversation_id,user_id,title,created_at,updated_at) VALUES(?,?,?,?,?)`).bind(id,input.userId,conversationTitle,input.createdAt,input.createdAt));
    }
  }
  const turnStmtIndex = statements.length;
  if (hasLeaseGuard) {
    statements.push(db.prepare(
      `INSERT OR IGNORE INTO conversation_turns(
         user_id, client_capture_id, conversation_id, question, answer, created_at,
         actions_json, search_used, search_source_count, fingerprint, response_json,
         prompt_tokens, output_tokens
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
         (SELECT prompt_tokens FROM capture_state WHERE user_id = ? AND client_capture_id = ?),
         (SELECT output_tokens FROM capture_state WHERE user_id = ? AND client_capture_id = ?)
       WHERE EXISTS(SELECT 1 FROM conversations WHERE conversation_id = ? AND user_id = ? AND deleted_at IS NULL)
         AND ${leaseGuardSql}
         AND NOT EXISTS(SELECT 1 FROM deleted_conversation_captures WHERE user_id = ? AND client_capture_id = ?)`,
    ).bind(
      input.userId, input.clientCaptureId, id, input.question, input.answer ?? null,
      input.createdAt, JSON.stringify(input.actions),
      input.searchUsed === undefined ? null : Number(input.searchUsed),
      input.searchSourceCount ?? null, input.fingerprint ?? null, input.responseJson ?? null,
      input.userId, input.clientCaptureId, input.userId, input.clientCaptureId, id, input.userId,
      ...leaseGuardBinds,
      input.userId, input.clientCaptureId,
    ));
  } else {
    statements.push(db.prepare(
      `INSERT OR IGNORE INTO conversation_turns(
         user_id, client_capture_id, conversation_id, question, answer, created_at,
         actions_json, search_used, search_source_count, fingerprint, response_json,
         prompt_tokens, output_tokens
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
         (SELECT prompt_tokens FROM capture_state WHERE user_id = ? AND client_capture_id = ?),
         (SELECT output_tokens FROM capture_state WHERE user_id = ? AND client_capture_id = ?)
       WHERE EXISTS(SELECT 1 FROM conversations WHERE conversation_id = ? AND user_id = ? AND deleted_at IS NULL)`,
    ).bind(
      input.userId, input.clientCaptureId, id, input.question, input.answer ?? null,
      input.createdAt, JSON.stringify(input.actions),
      input.searchUsed === undefined ? null : Number(input.searchUsed),
      input.searchSourceCount ?? null, input.fingerprint ?? null, input.responseJson ?? null,
      input.userId, input.clientCaptureId, input.userId, input.clientCaptureId, id, input.userId,
    ));
  }
  statements.push(db.prepare(`UPDATE conversations SET updated_at=MAX(updated_at,?) WHERE conversation_id=? AND user_id=? AND deleted_at IS NULL AND EXISTS(SELECT 1 FROM conversation_turns WHERE user_id=? AND client_capture_id=? AND conversation_id=?)`).bind(input.createdAt,id,input.userId,input.userId,input.clientCaptureId,id));
  if (input.searchBlockJson) {
    if (hasLeaseGuard) {
      statements.push(db.prepare(
        `UPDATE capture_state SET search_nonreplayable=1, search_block_json=?, search_source_count=COALESCE(?, search_source_count)
         WHERE user_id=? AND client_capture_id=? AND lease_token=? AND response_json IS NULL AND (?=0 OR stop_requested_at IS NULL)
           AND EXISTS(SELECT 1 FROM conversation_turns t JOIN conversations c ON c.conversation_id=t.conversation_id AND c.user_id=t.user_id WHERE t.user_id=? AND t.client_capture_id=? AND c.deleted_at IS NULL)`,
      ).bind(input.searchBlockJson, input.searchSourceCount ?? null, input.userId, input.clientCaptureId, input.leaseToken, requireNotStopped, input.userId, input.clientCaptureId));
    } else {
      statements.push(db.prepare(`UPDATE capture_state SET search_nonreplayable=1, search_block_json=? WHERE user_id=? AND client_capture_id=?`).bind(input.searchBlockJson,input.userId,input.clientCaptureId));
    }
  }
  if (input.persistCaptureStateResponse && input.responseJson && hasLeaseGuard) {
    statements.push(db.prepare(
      `UPDATE capture_state
       SET response_json=?,
           response_status=?,
           search_nonreplayable=CASE WHEN ?=1 THEN 1 ELSE search_nonreplayable END,
           search_source_count=COALESCE(?, search_source_count),
           expires_at=MAX(expires_at, ?)
       WHERE user_id=? AND client_capture_id=?
         AND lease_token=?
         AND response_json IS NULL
         AND (?=0 OR stop_requested_at IS NULL)
         AND EXISTS(SELECT 1 FROM conversation_turns t JOIN conversations c ON c.conversation_id=t.conversation_id AND c.user_id=t.user_id WHERE t.user_id=? AND t.client_capture_id=? AND c.deleted_at IS NULL)`,
    ).bind(input.responseJson, input.responseStatus ?? 200, input.searchUsed ? 1 : 0, input.searchSourceCount ?? null, input.expiresAt ?? input.createdAt, input.userId, input.clientCaptureId, input.leaseToken, requireNotStopped, input.userId, input.clientCaptureId));
  }
  if (input.extract) {
    const outboxCondition = hasLeaseGuard
      ? `EXISTS(SELECT 1 FROM conversation_turns t JOIN conversations c ON c.conversation_id=t.conversation_id AND c.user_id=t.user_id WHERE t.user_id=? AND t.client_capture_id=? AND c.deleted_at IS NULL) AND EXISTS(SELECT 1 FROM capture_state WHERE user_id=? AND client_capture_id=? AND lease_token=? AND (?=0 OR stop_requested_at IS NULL))`
      : `EXISTS(SELECT 1 FROM conversation_turns t JOIN conversations c ON c.conversation_id=t.conversation_id AND c.user_id=t.user_id WHERE t.user_id=? AND t.client_capture_id=? AND c.deleted_at IS NULL)`;
    const outboxBinds = hasLeaseGuard
      ? [input.userId, input.clientCaptureId, input.userId, input.clientCaptureId, input.leaseToken, requireNotStopped]
      : [input.userId, input.clientCaptureId];
    statements.push(prepareOutboxInsert(db, { jobId: crypto.randomUUID(), userId: input.userId, jobType: 'memory.extract', dedupeKey: input.clientCaptureId, payload: { captureId: input.clientCaptureId, threadId: id }, now: Date.now() }, outboxCondition, outboxBinds));
  }
  const results = await db.batch(statements);
  if (hasLeaseGuard && (results[turnStmtIndex]?.meta.changes ?? 0) === 0) {
    return null;
  }
  return (await resolve(db,input.userId,input.clientCaptureId))?.conversation_id ?? null;
}
export async function listConversations(db: D1Database, userId: string, limit: number, cursor?: {updated_at:string; conversation_id:string}) {
  return (await primaryD1(db).prepare(`SELECT conversation_id,title,updated_at FROM conversations WHERE user_id=? AND deleted_at IS NULL AND (? IS NULL OR updated_at < ? OR (updated_at = ? AND conversation_id < ?)) ORDER BY updated_at DESC, conversation_id DESC LIMIT ?`).bind(userId,cursor?.updated_at ?? null,cursor?.updated_at ?? null,cursor?.updated_at ?? null,cursor?.conversation_id ?? null,limit+1).all<ConversationRow>()).results;
}
export async function getConversation(db: D1Database, userId: string, id: string): Promise<ConversationDetail | null> {
  const c = await primaryD1(db).prepare(`SELECT conversation_id,title,updated_at FROM conversations WHERE user_id=? AND conversation_id=? AND deleted_at IS NULL`).bind(userId,id).first<ConversationRow>();
  if (!c) return null;
  const rows = await primaryD1(db).prepare(`SELECT ${HISTORY_TURN_COLUMNS} FROM conversation_turns t JOIN conversations c ON c.conversation_id=t.conversation_id AND c.user_id=t.user_id WHERE t.user_id=? AND c.user_id=? AND c.conversation_id=? AND c.deleted_at IS NULL ORDER BY t.created_at,t.client_capture_id`).bind(userId,userId,id).all<StoredHistoryTurn>();
  return { ...c, ...summarizeTokenUsage(rows.results), turns: rows.results.map(historyTurn) };
}
export async function deleteConversation(db: D1Database, userId: string, id: string, nowIso: string) {
  const result = await db.batch([
    db.prepare(`INSERT OR IGNORE INTO deleted_conversation_captures(user_id,client_capture_id) SELECT user_id,client_capture_id FROM conversation_turns WHERE user_id=? AND conversation_id=?`).bind(userId,id),
    db.prepare(`UPDATE outbox SET status='cancelled',checkpoint_json=NULL,payload_json='{}',lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE user_id=? AND job_type='memory.extract' AND dedupe_key IN (SELECT client_capture_id FROM conversation_turns WHERE user_id=? AND conversation_id=?) AND status NOT IN ('completed','cancelled')`).bind(Date.now(),userId,userId,id),
    db.prepare(`UPDATE capture_state SET extraction_transcript=NULL WHERE user_id=? AND client_capture_id IN (SELECT client_capture_id FROM conversation_turns WHERE user_id=? AND conversation_id=?)`).bind(userId,userId,id),
    db.prepare(`DELETE FROM assistant_memory_plans WHERE user_id=? AND step_key GLOB 'bg-memory-[0-9]*' AND client_capture_id IN (SELECT client_capture_id FROM conversation_turns WHERE user_id=? AND conversation_id=?)`).bind(userId,userId,id),
    db.prepare(`UPDATE conversations SET deleted_at=?, title='' WHERE user_id=? AND conversation_id=? AND deleted_at IS NULL`).bind(nowIso,userId,id),
    db.prepare(`DELETE FROM conversation_turns WHERE user_id=? AND conversation_id=? AND EXISTS(SELECT 1 FROM conversations WHERE user_id=? AND conversation_id=? AND deleted_at IS NOT NULL)`).bind(userId,id,userId,id),
  ]);
  return (result[4]?.meta.changes ?? 0)>0;
}
export async function getHistoryContext(db: D1Database, userId: string, previousId: string, limit=10) {
  const row = await primaryD1(db).prepare(`SELECT c.conversation_id,t.created_at FROM conversation_turns t JOIN conversations c ON c.conversation_id=t.conversation_id AND c.user_id=t.user_id WHERE t.user_id=? AND t.client_capture_id=? AND c.deleted_at IS NULL`).bind(userId,previousId).first<{conversation_id:string;created_at:string}>();
  if (!row) return null;
  const rows = await primaryD1(db).prepare(`SELECT ${HISTORY_TURN_COLUMNS} FROM conversation_turns t JOIN conversations c ON c.conversation_id=t.conversation_id AND c.user_id=t.user_id WHERE t.user_id=? AND t.conversation_id=? AND c.deleted_at IS NULL AND (t.created_at < ? OR (t.created_at=? AND t.client_capture_id<=?)) ORDER BY t.created_at DESC,t.client_capture_id DESC LIMIT ?`).bind(userId,row.conversation_id,row.created_at,row.created_at,previousId,limit).all<StoredHistoryTurn>();
  return {conversation_id:row.conversation_id, turns:rows.results.reverse().map(historyTurn)};
}

export async function isDeletedHistoryCapture(db: D1Database, userId: string, id: string): Promise<boolean> {
  return !!await primaryD1(db).prepare(`SELECT client_capture_id FROM deleted_conversation_captures WHERE user_id=? AND client_capture_id=?`).bind(userId,id).first();
}

export async function getSavedHistoryResponse(db: D1Database, userId: string, id: string) {
  return primaryD1(db).prepare(`SELECT t.fingerprint,t.response_json FROM conversation_turns t JOIN conversations c ON c.user_id=t.user_id AND c.conversation_id=t.conversation_id WHERE t.user_id=? AND t.client_capture_id=? AND c.deleted_at IS NULL`).bind(userId,id).first<{fingerprint:string|null;response_json:string|null}>();
}
