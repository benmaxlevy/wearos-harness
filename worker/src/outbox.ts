import { prepareFinalizeMemoryNotification } from './push/events';
import { primaryD1 } from './db';
import type { Env } from './types/env';
import type { OutboxJob, OutboxJobType, OutboxPayload } from './types/outbox';

// Transitions: pending -> published -> processing -> completed/failed/cancelled;
// processing may return to pending for retry. Expired claims can be reclaimed.
export function prepareOutboxInsert(db: D1Database | D1DatabaseSession, job: { jobId: string; userId: string; jobType: OutboxJobType; dedupeKey: string; payload: OutboxPayload; now: number }, guardSql = '1', guardBindings: unknown[] = []): D1PreparedStatement {
  const payload = JSON.stringify(job.payload);
  if (payload.length > 16384) throw new Error('Outbox payload too large');
  return db.prepare(`INSERT INTO outbox (job_id,user_id,job_type,dedupe_key,payload_json,created_at,updated_at) SELECT ?,?,?,?,?,?,? WHERE ${guardSql} ON CONFLICT(user_id,job_type,dedupe_key) DO NOTHING`).bind(job.jobId, job.userId, job.jobType, job.dedupeKey, payload, job.now, job.now, ...guardBindings);
}
export function getOutboxJob(db: D1Database | D1DatabaseSession, jobId: string): Promise<OutboxJob | null> {
  return ('withSession' in db ? primaryD1(db) : db).prepare('SELECT * FROM outbox WHERE job_id = ?').bind(jobId).first<OutboxJob>();
}
export async function claimOutboxJob(db: D1Database | D1DatabaseSession, jobId: string, token: string, now: number, leaseUntil: number): Promise<boolean> {
  const notification = prepareFinalizeMemoryNotification(db, jobId, now, "status='processing' AND job_type!='memory.notify' AND recovery_attempts>=20 AND lease_expires_at<=? AND next_attempt_at<=?", [now,now]);
  const results = await db.batch([...notification, db.prepare("UPDATE outbox SET status=CASE WHEN status='processing' AND job_type!='memory.notify' AND recovery_attempts>=20 THEN 'failed' ELSE 'processing' END, last_error=CASE WHEN status='processing' AND job_type!='memory.notify' AND recovery_attempts>=20 THEN 'delivery_exhausted' ELSE last_error END, recovery_attempts=recovery_attempts+CASE WHEN status='processing' AND job_type!='memory.notify' THEN 1 ELSE 0 END, lease_token=CASE WHEN status='processing' AND job_type!='memory.notify' AND recovery_attempts>=20 THEN NULL ELSE ? END, lease_expires_at=CASE WHEN status='processing' AND job_type!='memory.notify' AND recovery_attempts>=20 THEN NULL ELSE ? END, processing_attempts=processing_attempts+1, updated_at=? WHERE job_id=? AND next_attempt_at<=? AND (status IN ('pending','published') OR (status='processing' AND lease_expires_at<=?))").bind(token, leaseUntil, now, jobId, now, now)]);
  if ((results[notification.length]?.meta.changes ?? 0) !== 1) return false;
  return (await getOutboxJob(db, jobId))?.status === 'processing';
}
export async function finishOutboxJob(db: D1Database | D1DatabaseSession, jobId: string, token: string, now: number, status: 'completed' | 'cancelled'): Promise<boolean> {
  const notification = prepareFinalizeMemoryNotification(db, jobId, now, "status='processing' AND lease_token=? AND lease_expires_at>?", [token,now]);
  const results = await db.batch([
    ...notification,
    db.prepare("DELETE FROM memory_notification_candidates WHERE EXISTS (SELECT 1 FROM outbox WHERE job_id=? AND job_type='memory.extract' AND status='processing' AND lease_token=? AND lease_expires_at>? AND outbox.user_id=memory_notification_candidates.user_id AND outbox.dedupe_key=memory_notification_candidates.capture_id)").bind(jobId,token,now),
    db.prepare("DELETE FROM assistant_memory_plans WHERE step_key GLOB 'bg-memory-[0-9]*' AND EXISTS (SELECT 1 FROM outbox WHERE job_id=? AND status='processing' AND lease_token=? AND lease_expires_at>? AND job_type='memory.extract' AND outbox.user_id=assistant_memory_plans.user_id AND outbox.dedupe_key=assistant_memory_plans.client_capture_id)").bind(jobId,token,now),
    db.prepare("UPDATE capture_state SET extraction_transcript=NULL WHERE EXISTS (SELECT 1 FROM outbox WHERE job_id=? AND status='processing' AND lease_token=? AND lease_expires_at>? AND job_type='memory.extract' AND outbox.user_id=capture_state.user_id AND json_extract(outbox.payload_json,'$.captureId')=capture_state.client_capture_id)").bind(jobId,token,now),
    db.prepare("UPDATE outbox SET status=?, completed_at=?, updated_at=?, lease_token=NULL, lease_expires_at=NULL, checkpoint_json=NULL, payload_json=CASE WHEN job_type='memory.extract' THEN '{}' ELSE payload_json END WHERE job_id=? AND status='processing' AND lease_token=? AND lease_expires_at>?").bind(status,now,now,jobId,token,now)
  ]);
  const result = results[notification.length + 3];
  return (result?.meta.changes ?? 0) === 1;
}
export async function checkpointOutboxJob(db: D1Database | D1DatabaseSession, jobId: string, token: string, now: number, checkpoint: unknown): Promise<boolean> {
  const json = JSON.stringify(checkpoint);
  if (json.length > 32768) throw new Error('Outbox checkpoint too large');
  const result = await db.prepare("UPDATE outbox SET checkpoint_json=?, updated_at=? WHERE job_id=? AND status='processing' AND lease_token=? AND lease_expires_at>?").bind(json, now, jobId, token, now).run();
  return (result.meta.changes ?? 0) === 1;
}
export async function retryOutboxJob(db: D1Database | D1DatabaseSession, jobId: string, token: string, now: number, nextAttemptAt: number, reason: string, terminal = false, progress = false, deferred = false): Promise<boolean> {
  const sanitized = ['provider_unavailable', 'provider_error', 'verification_pending', 'contention', 'invalid_payload', 'processing_error'].includes(reason) ? reason : 'processing_error';
  const notification = prepareFinalizeMemoryNotification(db, jobId, now, "status='processing' AND lease_token=? AND lease_expires_at>? AND (? OR (? AND job_type!='memory.notify' AND recovery_attempts>=19))", [token,now,terminal ? 1 : 0,progress && !deferred ? 1 : 0]);
  const results = await db.batch([...notification, db.prepare("UPDATE outbox SET status=CASE WHEN ? OR (? AND job_type!='memory.notify' AND recovery_attempts>=19) THEN 'failed' ELSE 'pending' END, recovery_attempts=recovery_attempts+CASE WHEN job_type='memory.notify' THEN 0 ELSE ? END, processing_attempts=MAX(0, processing_attempts-?), next_attempt_at=?, last_error=CASE WHEN ? AND recovery_attempts>=19 THEN 'progress_exhausted' ELSE ? END, updated_at=?, lease_token=NULL, lease_expires_at=NULL WHERE job_id=? AND status='processing' AND lease_token=? AND lease_expires_at>?").bind(terminal ? 1 : 0, progress && !deferred ? 1 : 0, progress && !deferred ? 1 : 0, progress || deferred ? 1 : 0, nextAttemptAt, progress && !deferred ? 1 : 0, sanitized, now, jobId, token, now)]);
  return (results[notification.length]?.meta.changes ?? 0) === 1;
}

const DELIVERY_GRACE_MS = 5 * 60_000;
const PUBLISH_LEASE_MS = 60_000;
const MAX_RECOVERIES = 20;

/** Publish committed references. Each conditional lease prevents simultaneous publishers. */
export async function publishOutbox(env: Env, options: { userId?: string; limit?: number; now?: number; jobTypes?: OutboxJobType[] } = {}): Promise<number> {
  const now = options.now ?? Date.now();
  const limit = Math.max(1, Math.min(options.limit ?? 30, 100));
  let sent = 0;
  const types: OutboxJobType[] = options.jobTypes?.length ? options.jobTypes : ['notes.index', 'memory.index', 'memory.extract', 'memory.notify'];
  const offset = Math.floor(now / 300_000) % types.length;
  for (const type of [...types.slice(offset), ...types.slice(0, offset)]) {
    const queue = type === 'memory.extract' ? env.MEMORY_EXTRACT_QUEUE : type === 'memory.notify' ? env.FCM_QUEUE : env.MEMORY_INDEX_QUEUE;
    if (!queue || (type === 'memory.notify' && !env.FCM_SERVICE_ACCOUNT_JSON)) continue;
    const rows = await primaryD1(env.DB).prepare(`SELECT * FROM outbox WHERE job_type=? AND (? IS NULL OR user_id=?) AND (? OR last_error IS NULL OR last_error!='provider_unavailable') AND next_attempt_at<=? AND ((status='pending' AND (lease_expires_at IS NULL OR lease_expires_at<=?)) OR (status='published' AND published_at<=?) OR (status='processing' AND lease_expires_at<=?)) ORDER BY next_attempt_at,created_at LIMIT ?`).bind(type, options.userId ?? null, options.userId ?? null, type === 'memory.extract' || type === 'memory.notify' || !!env.MEMORY_VECTORS ? 1 : 0, now, now, now-DELIVERY_GRACE_MS, now, Math.ceil(limit / types.length)).all<OutboxJob>();
    const claimed: { row: OutboxJob; token: string }[] = [];
    for (const row of rows.results) {
      if (type !== 'memory.extract' && type !== 'memory.notify' && !env.MEMORY_VECTORS && row.last_error === 'provider_unavailable') continue;
      if (sent + claimed.length >= limit) break;
      const token = crypto.randomUUID();
      const claim = await env.DB.prepare(`UPDATE outbox SET status='pending',lease_token=?,lease_expires_at=?,publication_attempts=publication_attempts+1,recovery_attempts=recovery_attempts+CASE WHEN publication_attempts>0 AND job_type!='memory.notify' THEN 1 ELSE 0 END,updated_at=? WHERE job_id=? AND next_attempt_at<=? AND ((status='pending' AND (lease_expires_at IS NULL OR lease_expires_at<=?)) OR (status='published' AND published_at<=?) OR (status='processing' AND lease_expires_at<=?))`).bind(token,now+PUBLISH_LEASE_MS,now,row.job_id,now,now,now-DELIVERY_GRACE_MS,now).run();
      if (claim.meta.changes !== 1) continue;
      if (type !== 'memory.notify' && row.recovery_attempts >= MAX_RECOVERIES) {
        await env.DB.batch([
          ...prepareFinalizeMemoryNotification(env.DB, row.job_id, now, "status='pending' AND lease_token=?", [token]),
          env.DB.prepare("UPDATE outbox SET status='failed',last_error='delivery_exhausted',lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE job_id=? AND status='pending' AND lease_token=?").bind(now,row.job_id,token),
        ]);
      } else claimed.push({row,token});
    }
    if (!claimed.length) continue;
    let success = false;
    try {
      await queue.sendBatch(claimed.map(({row}) => ({body:{jobId:row.job_id}})));
      success = true;
      sent += claimed.length;
    } catch { /* Claims are released with backoff below. */ }
    for (const {row,token} of claimed) {
      if (success) {
        await env.DB.prepare("UPDATE outbox SET status='published',published_at=?,updated_at=?,lease_token=NULL,lease_expires_at=NULL WHERE job_id=? AND status='pending' AND lease_token=?").bind(now,now,row.job_id,token).run();
      } else {
        const delay = Math.min(300_000, 1000 * 2 ** Math.min(row.publication_attempts, 8));
        await env.DB.prepare("UPDATE outbox SET next_attempt_at=?,last_error='publication_failed',updated_at=?,lease_token=NULL,lease_expires_at=NULL WHERE job_id=? AND status='pending' AND lease_token=?").bind(now+delay,now,row.job_id,token).run();
      }
    }
  }
  return sent;
}

/** Redrive only if the original source still supports this exact intent. */
export async function redriveOutboxJob(env: Env, userId: string, jobId: string, now = Date.now()): Promise<boolean> {
  const reset = env.DB.prepare(`UPDATE memory_notification_targets SET status='pending',attempts=0,next_attempt_at=0 WHERE event_id=(SELECT dedupe_key FROM outbox WHERE job_id=? AND user_id=? AND job_type='memory.notify' AND status='failed' AND EXISTS (SELECT 1 FROM memory_notification_events e WHERE e.event_id=outbox.dedupe_key AND e.user_id=outbox.user_id AND e.expires_at>? AND NOT EXISTS (SELECT 1 FROM deleted_conversation_captures d WHERE d.user_id=e.user_id AND d.client_capture_id=e.capture_id) AND EXISTS (SELECT 1 FROM memory_notification_items i JOIN assistant_memories m ON m.user_id=e.user_id AND m.memory_id=i.memory_id WHERE i.event_id=e.event_id))) AND status IN ('failed','pending')`).bind(jobId,userId,now);
  const update = env.DB.prepare(`UPDATE outbox SET status='pending',processing_attempts=0,publication_attempts=0,recovery_attempts=0,next_attempt_at=?,last_error=NULL,updated_at=?,lease_token=NULL,lease_expires_at=NULL
    WHERE user_id=? AND job_id=? AND status='failed' AND json_valid(payload_json) AND (
      (job_type='memory.notify' AND EXISTS (SELECT 1 FROM memory_notification_events e WHERE e.event_id=outbox.dedupe_key AND e.user_id=outbox.user_id AND e.expires_at>? AND NOT EXISTS (SELECT 1 FROM deleted_conversation_captures d WHERE d.user_id=e.user_id AND d.client_capture_id=e.capture_id) AND EXISTS (SELECT 1 FROM memory_notification_items i JOIN assistant_memories m ON m.user_id=e.user_id AND m.memory_id=i.memory_id WHERE i.event_id=e.event_id))) OR
      (job_type='memory.extract' AND NOT EXISTS (SELECT 1 FROM deleted_conversation_captures d WHERE d.user_id=outbox.user_id AND d.client_capture_id=json_extract(outbox.payload_json,'$.captureId')) AND
        (length(json_extract(payload_json,'$.transcript'))>0 OR EXISTS (SELECT 1 FROM capture_state s WHERE s.user_id=outbox.user_id AND s.client_capture_id=json_extract(outbox.payload_json,'$.captureId') AND length(s.extraction_transcript)>0) OR EXISTS (SELECT 1 FROM conversation_turns t JOIN conversations c ON c.user_id=t.user_id AND c.conversation_id=t.conversation_id WHERE t.user_id=outbox.user_id AND t.client_capture_id=json_extract(outbox.payload_json,'$.captureId') AND c.deleted_at IS NULL))) OR
      (job_type='notes.index' AND ((json_extract(payload_json,'$.operation')='upsert' AND EXISTS (SELECT 1 FROM memories m WHERE m.user_id=outbox.user_id AND m.memory_id=json_extract(outbox.payload_json,'$.memoryId') AND m.version=json_extract(outbox.payload_json,'$.version'))) OR (json_extract(payload_json,'$.operation')='delete' AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.user_id=outbox.user_id AND m.memory_id=json_extract(outbox.payload_json,'$.memoryId'))))) OR
      (job_type='memory.index' AND ((json_extract(payload_json,'$.operation')='upsert' AND EXISTS (SELECT 1 FROM assistant_memories m WHERE m.user_id=outbox.user_id AND m.memory_id=json_extract(outbox.payload_json,'$.memoryId') AND m.version=json_extract(outbox.payload_json,'$.version'))) OR (json_extract(payload_json,'$.operation')='delete' AND NOT EXISTS (SELECT 1 FROM assistant_memories m WHERE m.user_id=outbox.user_id AND m.memory_id=json_extract(outbox.payload_json,'$.memoryId')))))
    )`).bind(now,now,userId,jobId,now);
  const results = await env.DB.batch([reset,update]);
  if (results[1]?.meta.changes !== 1) return false;
  await publishOutbox(env, { userId, now });
  return true;
}

/** Retain identity tombstones indefinitely, but remove sensitive failed inputs after 30 days. */
export async function pruneOutbox(db: D1Database, now = Date.now(), limit = 100): Promise<number> {
  const cutoff = now - 30 * 24 * 60 * 60_000;
  const bounded = Math.max(1,Math.min(limit,500));
  const results = await db.batch([
    db.prepare(`DELETE FROM assistant_memory_plans WHERE step_key GLOB 'bg-memory-[0-9]*' AND EXISTS (SELECT 1 FROM outbox WHERE job_id IN (SELECT job_id FROM outbox WHERE job_type='memory.extract' AND status IN ('completed','cancelled','failed') AND updated_at<=? AND (payload_json!='{}' OR checkpoint_json IS NOT NULL) ORDER BY updated_at LIMIT ?) AND outbox.user_id=assistant_memory_plans.user_id AND outbox.dedupe_key=assistant_memory_plans.client_capture_id)`).bind(cutoff,bounded),
    db.prepare(`UPDATE capture_state SET extraction_transcript=NULL WHERE EXISTS (SELECT 1 FROM outbox WHERE job_id IN (SELECT job_id FROM outbox WHERE job_type='memory.extract' AND status IN ('completed','cancelled','failed') AND updated_at<=? AND (payload_json!='{}' OR checkpoint_json IS NOT NULL) ORDER BY updated_at LIMIT ?) AND outbox.user_id=capture_state.user_id AND json_extract(outbox.payload_json,'$.captureId')=capture_state.client_capture_id)`).bind(cutoff,bounded),
    db.prepare(`UPDATE outbox SET payload_json='{}',checkpoint_json=NULL WHERE job_id IN (SELECT job_id FROM outbox WHERE job_type='memory.extract' AND status IN ('completed','cancelled','failed') AND updated_at<=? AND (payload_json!='{}' OR checkpoint_json IS NOT NULL) ORDER BY updated_at LIMIT ?)`).bind(cutoff,bounded)
  ]);
  const indexResults = await db.prepare(`UPDATE outbox SET payload_json='{}',checkpoint_json=NULL
    WHERE job_id IN (SELECT job_id FROM outbox WHERE job_type IN ('notes.index','memory.index')
      AND status IN ('completed','cancelled') AND updated_at<=? AND payload_json!='{}'
      ORDER BY updated_at LIMIT ?)`).bind(cutoff,bounded).run();
  return (results[2]?.meta.changes ?? 0) + (indexResults.meta.changes ?? 0);
}
