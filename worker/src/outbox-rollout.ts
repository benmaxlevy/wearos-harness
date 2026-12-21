import { primaryD1 } from "./db";

/** Move a bounded set of legacy jobs after the old Worker has been quiesced.
 *  Per-record leases are retained in their original tables for the new consumer.
 */
export async function reconcileLegacyIndexWork(database: D1Database, limit = 100): Promise<void> {
  const db = primaryD1(database);
  const now = Date.now();
  for (const [table, jobType] of [
    ["memory_index_work", "notes.index"],
    ["assistant_memory_index_work", "memory.index"],
  ] as const) {
    await db.batch([
      db.prepare(`INSERT INTO outbox (
        job_id, user_id, job_type, dedupe_key, payload_json, processing_attempts,
        next_attempt_at, checkpoint_json, created_at, updated_at
      ) SELECT lower(hex(randomblob(16))), user_id, ?, json_array(memory_id,version,operation),
        json_object('memoryId',memory_id,'version',version,'operation',operation), attempts,
        CAST(round((julianday(next_attempt_at)-2440587.5)*86400000) AS INTEGER),
        CASE WHEN submitted_at IS NOT NULL THEN json_object('submittedAt',submitted_at,'mutationId',mutation_id) END,
        ?, ? FROM ${table} ORDER BY next_attempt_at LIMIT ?
      ON CONFLICT(user_id,job_type,dedupe_key) DO NOTHING`).bind(jobType, now, now, limit),
      db.prepare(`DELETE FROM ${table} WHERE (user_id,memory_id,version) IN (
        SELECT w.user_id,w.memory_id,w.version FROM ${table} w JOIN outbox o
        ON o.user_id=w.user_id AND o.job_type=? AND o.dedupe_key=json_array(w.memory_id,w.version,w.operation)
        ORDER BY w.next_attempt_at LIMIT ?
      )`).bind(jobType, limit),
    ]);
  }
}
