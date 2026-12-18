import type { CaptureAction } from './types/capture';
import { primaryD1 } from './db';
import type { ConversationRow, TurnRow, HistoryTurn, SaveTurn } from './types/history';
async function resolve(db:D1Database,userId:string,id:string) { return primaryD1(db).prepare(`SELECT c.conversation_id FROM conversation_turns t JOIN conversations c ON c.conversation_id=t.conversation_id AND c.user_id=t.user_id WHERE t.user_id=? AND t.client_capture_id=? AND c.user_id=? AND c.deleted_at IS NULL`).bind(userId,id,userId).first<{conversation_id:string}>(); }
/** Tombstones prevent retries from resurrecting deleted conversations. */
export async function saveHistoryTurn(db: D1Database, input: SaveTurn): Promise<string | null> {
  const existing = await resolve(db,input.userId,input.clientCaptureId);
  if (existing) return existing.conversation_id;
  const id = input.previousClientCaptureId ? (await resolve(db,input.userId,input.previousClientCaptureId))?.conversation_id : input.clientCaptureId;
  if (!id) return null;
  const statements = [];
  if (!input.previousClientCaptureId) statements.push(db.prepare(`INSERT OR IGNORE INTO conversations(conversation_id,user_id,title,created_at,updated_at) VALUES(?,?,?,?,?)`).bind(id,input.userId,input.question.trim().replace(/\s+/g,' ').slice(0,80),input.createdAt,input.createdAt));
  statements.push(db.prepare(`INSERT OR IGNORE INTO conversation_turns(user_id,client_capture_id,conversation_id,question,answer,created_at,actions_json,search_used,search_source_count,fingerprint,response_json) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM conversations WHERE conversation_id=? AND user_id=? AND deleted_at IS NULL)`).bind(input.userId,input.clientCaptureId,id,input.question,input.answer ?? null,input.createdAt,JSON.stringify(input.actions),input.searchUsed === undefined ? null : Number(input.searchUsed),input.searchSourceCount ?? null,input.fingerprint ?? null,input.responseJson ?? null,id,input.userId));
  statements.push(db.prepare(`UPDATE conversations SET updated_at=MAX(updated_at,?) WHERE conversation_id=? AND user_id=? AND deleted_at IS NULL AND EXISTS(SELECT 1 FROM conversation_turns WHERE user_id=? AND client_capture_id=? AND conversation_id=?)`).bind(input.createdAt,id,input.userId,input.userId,input.clientCaptureId,id));
  await db.batch(statements);
  return (await resolve(db,input.userId,input.clientCaptureId))?.conversation_id ?? null;
}
export async function listConversations(db: D1Database, userId: string, limit: number, cursor?: {updated_at:string; conversation_id:string}) {
  return (await primaryD1(db).prepare(`SELECT conversation_id,title,updated_at FROM conversations WHERE user_id=? AND deleted_at IS NULL AND (? IS NULL OR updated_at < ? OR (updated_at = ? AND conversation_id < ?)) ORDER BY updated_at DESC, conversation_id DESC LIMIT ?`).bind(userId,cursor?.updated_at ?? null,cursor?.updated_at ?? null,cursor?.updated_at ?? null,cursor?.conversation_id ?? null,limit+1).all<ConversationRow>()).results;
}
export async function getConversation(db: D1Database, userId: string, id: string) {
  const c = await primaryD1(db).prepare(`SELECT conversation_id,title,updated_at FROM conversations WHERE user_id=? AND conversation_id=? AND deleted_at IS NULL`).bind(userId,id).first<ConversationRow>();
  if (!c) return null;
  const rows = await primaryD1(db).prepare(`SELECT t.client_capture_id,t.question,t.answer,t.created_at,t.actions_json,t.search_used,t.search_source_count FROM conversation_turns t JOIN conversations c ON c.conversation_id=t.conversation_id AND c.user_id=t.user_id WHERE t.user_id=? AND c.user_id=? AND c.conversation_id=? AND c.deleted_at IS NULL ORDER BY t.created_at,t.client_capture_id`).bind(userId,userId,id).all<TurnRow>();
  return {...c, turns: rows.results.map((r): HistoryTurn => ({client_capture_id:r.client_capture_id,question:r.question,answer:r.answer,created_at:r.created_at,actions:JSON.parse(r.actions_json) as CaptureAction[],...(r.search_used === null ? {} : {search_used:!!r.search_used}),...(r.search_source_count === null ? {} : {search_source_count:r.search_source_count})}))};
}
export async function deleteConversation(db: D1Database, userId: string, id: string, nowIso: string) {
  const result = await db.batch([
    db.prepare(`INSERT OR IGNORE INTO deleted_conversation_captures(user_id,client_capture_id) SELECT user_id,client_capture_id FROM conversation_turns WHERE user_id=? AND conversation_id=?`).bind(userId,id),
    db.prepare(`UPDATE conversations SET deleted_at=?, title='' WHERE user_id=? AND conversation_id=? AND deleted_at IS NULL`).bind(nowIso,userId,id),
    db.prepare(`DELETE FROM conversation_turns WHERE user_id=? AND conversation_id=? AND EXISTS(SELECT 1 FROM conversations WHERE user_id=? AND conversation_id=? AND deleted_at IS NOT NULL)`).bind(userId,id,userId,id),
  ]);
  return (result[1]?.meta.changes ?? 0)>0;
}
export async function getHistoryContext(db: D1Database, userId: string, previousId: string, limit=10) {
  const row = await primaryD1(db).prepare(`SELECT c.conversation_id,t.created_at FROM conversation_turns t JOIN conversations c ON c.conversation_id=t.conversation_id AND c.user_id=t.user_id WHERE t.user_id=? AND t.client_capture_id=? AND c.deleted_at IS NULL`).bind(userId,previousId).first<{conversation_id:string;created_at:string}>();
  if (!row) return null;
  const rows = await primaryD1(db).prepare(`SELECT t.client_capture_id,t.question,t.answer,t.created_at,t.actions_json,t.search_used,t.search_source_count FROM conversation_turns t JOIN conversations c ON c.conversation_id=t.conversation_id AND c.user_id=t.user_id WHERE t.user_id=? AND t.conversation_id=? AND c.deleted_at IS NULL AND (t.created_at < ? OR (t.created_at=? AND t.client_capture_id<=?)) ORDER BY t.created_at DESC,t.client_capture_id DESC LIMIT ?`).bind(userId,row.conversation_id,row.created_at,row.created_at,previousId,limit).all<TurnRow>();
  return {conversation_id:row.conversation_id, turns:rows.results.reverse().map((r):HistoryTurn => ({client_capture_id:r.client_capture_id,question:r.question,answer:r.answer,created_at:r.created_at,actions:JSON.parse(r.actions_json),...(r.search_used === null ? {} : {search_used:!!r.search_used}),...(r.search_source_count === null ? {} : {search_source_count:r.search_source_count})}))};
}

export async function isDeletedHistoryCapture(db: D1Database, userId: string, id: string): Promise<boolean> {
  return !!await primaryD1(db).prepare(`SELECT client_capture_id FROM deleted_conversation_captures WHERE user_id=? AND client_capture_id=?`).bind(userId,id).first();
}

export async function getSavedHistoryResponse(db: D1Database, userId: string, id: string) {
  return primaryD1(db).prepare(`SELECT t.fingerprint,t.response_json FROM conversation_turns t JOIN conversations c ON c.user_id=t.user_id AND c.conversation_id=t.conversation_id WHERE t.user_id=? AND t.client_capture_id=? AND c.deleted_at IS NULL`).bind(userId,id).first<{fingerprint:string|null;response_json:string|null}>();
}
