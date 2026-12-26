import { prepareOutboxInsert } from '../outbox';
import { admitCaptureWork, primaryD1 } from "../db";
import { CaptureStoppedError } from "../utils/http";
import type { MemoryMutationIdentity, MemoryMutationResult } from "../types/memories";

import type { AssistantMemory, AssistantMemoryInput, AssistantMemorySource } from "../types/assistant-memory";
export type { AssistantMemory, AssistantMemoryInput, AssistantMemorySource } from "../types/assistant-memory";

const ASSISTANT_MEMORY_SOURCES = new Set<AssistantMemorySource>(["manual", "import", "explicit", "auto"]);
export function isAssistantMemorySource(value: unknown): value is AssistantMemorySource {
  return typeof value === "string" && ASSISTANT_MEMORY_SOURCES.has(value as AssistantMemorySource);
}

// Estimate one token per three UTF-8 bytes, rounded up per record, plus four
// tokens per record for separators and formatting. This is an estimate, not a
// model tokenizer; the raw profile is also capped at 1,500 bytes by this rule.
export const CORE_PROFILE_TOKEN_LIMIT = 500;
type Row = {
  user_id: string; memory_id: string; content: string; is_core: number;
  created_at: string; updated_at: string; version: number; source: AssistantMemorySource | null;
};
const map = (r: Row): AssistantMemory => ({
  userId: r.user_id, memoryId: r.memory_id, content: r.content, core: !!r.is_core,
  createdAt: r.created_at, updatedAt: r.updated_at, version: r.version,
  ...(r.source !== null && r.source !== undefined ? { source: r.source } : {}),
});
export async function getAssistantMemory(db: D1Database, userId: string, id: string) {
  const row = await primaryD1(db).prepare("SELECT * FROM assistant_memories WHERE user_id=? AND memory_id=?").bind(userId, id).first<Row>();
  return row ? map(row) : null;
}
export async function listAssistantMemories(db: D1Database, userId: string, limit = 50): Promise<AssistantMemory[]> {
  const rows = await primaryD1(db).prepare("SELECT * FROM assistant_memories WHERE user_id=? ORDER BY created_at DESC,memory_id DESC LIMIT ?").bind(userId, Math.min(Math.max(limit, 1), 100)).all<Row>();
  return rows.results.map(map);
}
/** Returns untrusted user data. Callers must label it as data in prompts. */
export async function getCoreProfile(db: D1Database, userId: string): Promise<string> {
  const rows = await primaryD1(db).prepare("SELECT content FROM assistant_memories WHERE user_id=? AND is_core=1 ORDER BY created_at,memory_id").bind(userId).all<{ content: string ;}>();
  return rows.results.map(r => r.content).join("\n");
}
export async function searchAssistantMemoryKeywords(db: D1Database, userId: string, query: string, limit = 100): Promise<AssistantMemory[]> {
  const tokens = [...new Set(query.toLocaleLowerCase("en-US").match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 12);
  if (!tokens.length) return [];
  const rows = await primaryD1(db).prepare(`SELECT m.* FROM assistant_memory_fts f JOIN assistant_memories m ON m.user_id=f.user_id AND m.memory_id=f.memory_id
    WHERE f.user_id=? AND assistant_memory_fts MATCH ? ORDER BY bm25(assistant_memory_fts,0,0,1),m.updated_at DESC,m.memory_id DESC LIMIT ?`).bind(userId, tokens.map(t => `"${t}"`).join(" OR "), Math.min(Math.max(limit, 1), 200)).all<Row>();
  return rows.results.map(map);
}
type Op = "create" | "update" | "delete";
export class MemoryMutationConflict extends Error {}
type Replay = { operation: Op; fingerprint: string; memory_id: string; version: number; claim_token: string; };
async function replay(db: D1Database, userId: string, identity: MemoryMutationIdentity) {
  return primaryD1(db).prepare("SELECT operation,fingerprint,memory_id,version,claim_token FROM assistant_memory_mutation_replay WHERE user_id=? AND client_capture_id=? AND step_key=?").bind(userId, identity.clientCaptureId, identity.stepKey).first<Replay>();
}
function result(row: Replay, identity: MemoryMutationIdentity, op: Op, id: string, expected: number, token?: string): MemoryMutationResult {
  if (row.operation !== op || row.fingerprint !== identity.fingerprint || row.memory_id !== id) throw new MemoryMutationConflict("Mutation identity conflict");
  return { memoryId: id, version: row.version, replayed: row.claim_token !== token, changed: op !== "update" || row.version !== expected };
}
function validate(input: AssistantMemoryInput): AssistantMemoryInput {
  if (typeof input.content !== "string" || typeof input.core !== "boolean") throw new Error("Invalid assistant memory");
  if (input.source !== undefined && !isAssistantMemorySource(input.source)) throw new Error("Invalid assistant memory source");
  const content = input.content.trim();
  if (!content || content.length > 20000) throw new Error("Invalid assistant memory");
  return { content, core: input.core, ...(input.source !== undefined ? { source: input.source } : {}) };
}
async function mutate(db: D1Database, userId: string, id: string, op: Op, expected: number, input: AssistantMemoryInput | null, identity: MemoryMutationIdentity, now: string, unchanged = false): Promise<MemoryMutationResult> {
  if (!userId || !id || !identity.clientCaptureId || !identity.stepKey || !identity.fingerprint || !Number.isSafeInteger(expected) || expected < (op === "create" ? 0 : 1)) throw new Error("Invalid mutation identity");
  const old = await replay(db, userId, identity);
  if (old) return result(old, identity, op, id, expected);
  const data = input && validate(input);
  const version = unchanged ? expected : expected + 1;
  const token = crypto.randomUUID();
  const claim = "SELECT 1 FROM assistant_memory_mutation_replay WHERE user_id=? AND client_capture_id=? AND step_key=? AND claim_token=?";
  const args = [userId, identity.clientCaptureId, identity.stepKey, token];
  const condition = op === "create"
    ? `NOT EXISTS(SELECT 1 FROM assistant_memories WHERE user_id=? AND memory_id=?)
       AND NOT EXISTS(SELECT 1 FROM assistant_memory_mutation_replay WHERE user_id=? AND memory_id=?)`
    : `EXISTS(SELECT 1 FROM assistant_memories WHERE user_id=? AND memory_id=? AND version=?)`;
  // Check capacity in the same transaction as the mutation and index updates.
  const capacity = data?.core
    ? `AND (SELECT COALESCE(SUM((length(CAST(content AS BLOB))+2)/3+4),0)
       FROM assistant_memories WHERE user_id=? AND is_core=1 AND memory_id<>?)
       + (length(CAST(? AS BLOB))+2)/3+4 <= ?`
    : "";
  const stmts: D1PreparedStatement[] = [
    db.prepare(`INSERT OR IGNORE INTO assistant_memory_mutation_replay
      (user_id,client_capture_id,step_key,operation,fingerprint,memory_id,version,claim_token)
      SELECT ?,?,?,?,?,?,?,? WHERE ${condition} ${capacity} ${identity.extractionClaim ? `AND EXISTS(SELECT 1 FROM outbox WHERE job_id=? AND user_id=? AND job_type='memory.extract' AND dedupe_key=? AND status='processing' AND lease_token=? AND lease_expires_at>?) AND NOT EXISTS(SELECT 1 FROM deleted_conversation_captures WHERE user_id=? AND client_capture_id=?)` : ''} ${identity.notificationEventId ? `AND EXISTS(SELECT 1 FROM memory_notification_events e JOIN memory_notification_items i ON i.event_id=e.event_id WHERE e.event_id=? AND e.user_id=? AND i.memory_id=? AND e.expires_at>? AND NOT EXISTS(SELECT 1 FROM deleted_conversation_captures d WHERE d.user_id=e.user_id AND d.client_capture_id=e.capture_id))` : ''} ${identity.captureLeaseToken !== undefined ? `AND EXISTS(SELECT 1 FROM capture_state cs WHERE cs.user_id=? AND cs.client_capture_id=? AND cs.lease_token=? AND cs.stop_requested_at IS NULL AND cs.response_json IS NULL)` : ''}`).bind(
      userId, identity.clientCaptureId, identity.stepKey, op, identity.fingerprint, id,
      version, token, userId, id, ...(op === "create" ? [userId, id] : [expected]),
      ...(data?.core ? [userId, id, data.content, CORE_PROFILE_TOKEN_LIMIT] : []),
      ...(identity.extractionClaim ? [identity.extractionClaim.jobId, userId, identity.clientCaptureId, identity.extractionClaim.leaseToken, Date.now(), userId, identity.clientCaptureId] : []),
      ...(identity.notificationEventId ? [identity.notificationEventId, userId, id, Date.now()] : []),
      ...(identity.captureLeaseToken !== undefined ? [userId, identity.clientCaptureId, identity.captureLeaseToken] : []),
    ),
  ];
  if (!unchanged) {
    if (op === "create" && data) {
      stmts.push(db.prepare(`INSERT INTO assistant_memories
        (user_id,memory_id,content,is_core,created_at,updated_at,version,source)
        SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(${claim})`).bind(
        userId, id, data.content, +data.core, now, now, version, data.source ?? null, ...args,
      ));
    } else if (op === "update" && data) {
      stmts.push(db.prepare(`UPDATE assistant_memories SET content=?,is_core=?,updated_at=?,version=?
        WHERE user_id=? AND memory_id=? AND version=? AND EXISTS(${claim})`).bind(
        data.content, +data.core, now, version, userId, id, expected, ...args,
      ));
    } else if (op === "delete") {
      stmts.push(db.prepare(`DELETE FROM assistant_memories WHERE user_id=? AND memory_id=?
        AND version=? AND EXISTS(${claim})`).bind(userId, id, expected, ...args));
    }
    if (op === "create" && data?.source === "auto" && identity.extractionClaim) {
      stmts.push(db.prepare(`INSERT OR IGNORE INTO memory_notification_candidates (user_id,capture_id,step_key,memory_id)
        SELECT ?,?,?,? WHERE EXISTS(${claim})`).bind(userId, identity.clientCaptureId, identity.stepKey, id, ...args));
    }
    stmts.push(db.prepare(`DELETE FROM assistant_memory_fts WHERE user_id=? AND memory_id=?
      AND EXISTS(${claim})`).bind(userId, id, ...args));
    if (data) {
      stmts.push(db.prepare(`INSERT INTO assistant_memory_fts(user_id,memory_id,content)
        SELECT ?,?,? WHERE EXISTS(${claim})`).bind(userId, id, data.content, ...args));
    }
    stmts.push(prepareOutboxInsert(db, { jobId: crypto.randomUUID(), userId, jobType: 'memory.index',
      dedupeKey: JSON.stringify([id, version, op === "delete" ? "delete" : "upsert"]),
      payload: { memoryId: id, version, operation: op === "delete" ? "delete" : "upsert" }, now: Date.parse(now),
    }, `EXISTS(${claim})`, args));
  }
  await db.batch(stmts);
  const row = await replay(db, userId, identity);
  if (!row) {
    if (
      identity.captureLeaseToken !== undefined &&
      !(await admitCaptureWork(db, userId, identity.clientCaptureId, identity.captureLeaseToken))
    ) {
      throw new CaptureStoppedError();
    }
    const current = await getAssistantMemory(db, userId, id);
    if (data?.core && ((op === "create" && !current) || (op === "update" && current?.version === expected))) throw new Error(`Core profile exceeds ${CORE_PROFILE_TOKEN_LIMIT} estimated tokens; shorten or unpin a memory`);
    throw new MemoryMutationConflict("Memory not found or version conflict");
  }
  return result(row, identity, op, id, expected, token);
}
export function createAssistantMemory(db: D1Database, userId: string, id: string, input: AssistantMemoryInput, identity: MemoryMutationIdentity, now = new Date().toISOString()) { return mutate(db, userId, id, "create", 0, input, identity, now); }
export async function updateAssistantMemory(db: D1Database, userId: string, id: string, expected: number, patch: Partial<Pick<AssistantMemoryInput, "content" | "core">>, identity: MemoryMutationIdentity, now = new Date().toISOString()) {
  const old = await replay(db, userId, identity);
  if (old) return result(old, identity, "update", id, expected);
  const current = await getAssistantMemory(db, userId, id);
  if (!current) {
    const concurrent = await replay(db, userId, identity);
    if (concurrent) return result(concurrent, identity, "update", id, expected);
    throw new MemoryMutationConflict("Memory not found or version conflict");
  }
  const data = validate({ content: current.content, core: current.core, ...patch });
  return mutate(db, userId, id, "update", expected, data, identity, now, current.version === expected && current.content === data.content && current.core === data.core);
}
export function deleteAssistantMemory(db: D1Database, userId: string, id: string, expected: number, identity: MemoryMutationIdentity, now = new Date().toISOString()) { return mutate(db, userId, id, "delete", expected, null, identity, now); }
