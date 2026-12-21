import type { Env } from "./types/env";
import { primaryD1 } from "./db";
import { checkpointOutboxJob } from "./outbox";
import type { OutboxJob, OutboxOutcome, IndexOutboxPayload, IndexOutboxCheckpoint } from "./types/outbox";

// A record lease serializes mutations across outbox jobs and outlives an invocation.
const LEASE_MS = 16 * 60_000;
const VECTOR_BATCH_SIZE = 1000;
function obsoleteVersions(through: number, start: number): number[] {
  return Array.from({ length: Math.min(VECTOR_BATCH_SIZE, through - start + 1) }, (_, index) => start + index);
}

/** Process one claimed outbox index job, retaining the per-record serialization lease. */
export async function processTargetIndexWork<T extends { version: number }>(env: Env, job: OutboxJob, token: string, config: {
  leaseTable: 'memory_index_leases' | 'assistant_memory_index_leases';
  get: (db: D1Database, userId: string, id: string) => Promise<T | null>;
  upsert: (index: Vectorize, apiKey: string, memory: T) => Promise<string>;
  remove: (index: Vectorize, userId: string, id: string, versions: number[]) => Promise<string | null>;
  vectorId: (userId: string, id: string, version: number) => Promise<string>;
}): Promise<OutboxOutcome> {
  const db = primaryD1(env.DB);
  let payload: IndexOutboxPayload;
  try {
    payload = JSON.parse(job.payload_json) as IndexOutboxPayload;
    if (!payload || typeof payload.memoryId !== 'string' || !payload.memoryId || !Number.isSafeInteger(payload.version) || payload.version < 1 || !['upsert', 'delete'].includes(payload.operation)) throw new Error();
  } catch { return {status: 'retry', delaySeconds: 0, reason: 'invalid_payload', terminal: true}; }
  const now = Date.now();
  const lease = await db.prepare(`INSERT INTO ${config.leaseTable}(user_id,memory_id,token,expires_at) VALUES (?,?,?,?) ON CONFLICT(user_id,memory_id) DO UPDATE SET token=excluded.token,expires_at=excluded.expires_at WHERE ${config.leaseTable}.expires_at<=?`)
    .bind(job.user_id, payload.memoryId, token, new Date(now + LEASE_MS).toISOString(), new Date(now).toISOString()).run();
  const retry = (reason: string): OutboxOutcome => ({status: 'retry', delaySeconds: 15, reason, progress: reason === 'verification_pending' || reason === 'contention'});
  if (!lease.meta.changes) return retry('contention');
  try {
    if (!env.MEMORY_VECTORS) return {status: 'retry', delaySeconds: 300, reason: 'provider_unavailable', deferred: true};
    const index = env.MEMORY_VECTORS;
    const memory = await config.get(env.DB, job.user_id, payload.memoryId);
    // A newer job must perform all cleanup, so old work cannot mutate current vectors.
    if (memory && memory.version > payload.version) {
      const newer = await db.prepare(`SELECT job_id FROM outbox WHERE user_id=? AND job_type=? AND status NOT IN ('failed','cancelled')
        AND json_extract(CASE WHEN json_valid(dedupe_key) THEN dedupe_key ELSE '[]' END,'$[0]')=?
        AND json_extract(CASE WHEN json_valid(dedupe_key) THEN dedupe_key ELSE '[]' END,'$[1]')>? LIMIT 1`)
        .bind(job.user_id, job.job_type, payload.memoryId, payload.version).first();
      if (!newer) return retry('processing_error');
      return {status: 'cancelled'};
    }
    const current = payload.operation === 'upsert' && memory?.version === payload.version ? memory : null;
    const lastObsolete = !memory ? payload.version : payload.version - 1;
    let checkpoint = job.checkpoint_json ? JSON.parse(job.checkpoint_json) as IndexOutboxCheckpoint | null : null;
    if (!checkpoint) {
      const submittedAt = new Date().toISOString();
      const mutationId = current ? await config.upsert(index, env.GEMINI_API_KEY, current) : null;
      checkpoint = { submittedAt, mutationId, phase: 'submit', nextVersion: 1 };
    }
    if (checkpoint.phase === 'submit') {
      const start = checkpoint.nextVersion ?? 1;
      if (start <= lastObsolete) {
        checkpoint.submittedAt = new Date().toISOString();
        checkpoint.mutationId = await config.remove(index, job.user_id, payload.memoryId, obsoleteVersions(lastObsolete, start));
        checkpoint.nextVersion = start + VECTOR_BATCH_SIZE;
      }
      if ((checkpoint.nextVersion ?? 1) > lastObsolete) { checkpoint.phase = 'verify'; checkpoint.nextVersion = 1; }
      if (!await checkpointOutboxJob(env.DB, job.job_id, token, Date.now(), checkpoint)) throw new Error('Lost outbox claim');
      return retry('verification_pending');
    }
    const info = await index.describe();
    const watermark = typeof info.processedUpToDatetime === 'number' ? info.processedUpToDatetime : Date.parse(String(info.processedUpToDatetime));
    if (checkpoint.mutationId && String(info.processedUpToMutation) !== checkpoint.mutationId && (!Number.isFinite(watermark) || watermark < Date.parse(checkpoint.submittedAt))) return retry('verification_pending');
    const start = checkpoint.nextVersion ?? 1;
    let mismatch = false;
    if (start <= lastObsolete) {
      const ids = await Promise.all(obsoleteVersions(lastObsolete, start).map(v => config.vectorId(job.user_id, payload.memoryId, v)));
      mismatch = (await index.getByIds(ids)).length > 0;
    }
    if (current && !(await index.getByIds([await config.vectorId(job.user_id, payload.memoryId, payload.version)])).length) mismatch = true;
    if (mismatch) {
      if (!await checkpointOutboxJob(env.DB, job.job_id, token, Date.now(), null)) throw new Error('Lost outbox claim');
      return retry('provider_error');
    }
    if (start + VECTOR_BATCH_SIZE <= lastObsolete) {
      checkpoint.nextVersion = start + VECTOR_BATCH_SIZE;
      if (!await checkpointOutboxJob(env.DB, job.job_id, token, Date.now(), checkpoint)) throw new Error('Lost outbox claim');
      return retry('verification_pending');
    }
    return {status: 'completed'};
  } finally {
    await db.prepare(`DELETE FROM ${config.leaseTable} WHERE user_id=? AND memory_id=? AND token=?`).bind(job.user_id, payload.memoryId, token).run();
  }
}
