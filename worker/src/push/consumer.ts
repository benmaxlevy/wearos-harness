import { primaryD1 } from '../db';
import { sendFcm } from './fcm';
import { PUSH_REGISTRATION_TTL_MS } from './devices';
import type { Env } from '../types/env';
import type { OutboxJob, OutboxOutcome } from '../types/outbox';

type Target = { device_id: string; generation: string; token: string; attempts: number };
/** Deliver bounded batches; durable target outcomes let retries continue independently. */
export async function processMemoryNotification(env: Env, job: OutboxJob, leaseToken: string): Promise<OutboxOutcome> {
  if (!env.FCM_SERVICE_ACCOUNT_JSON) {
    console.error('[push] Notification cancelled: FCM credentials missing');
    return { status: 'cancelled' };
  }
  let eventId: string;
  try {
    const payload = JSON.parse(job.payload_json) as { eventId?: unknown };
    if (job.job_type !== 'memory.notify' || typeof payload.eventId !== 'string' || !payload.eventId || payload.eventId !== job.dedupe_key) throw new Error();
    eventId = payload.eventId;
  } catch {
    console.error('[push] Notification rejected: invalid job payload');
    return { status: 'retry', delaySeconds: 0, reason: 'invalid_payload', terminal: true };
  }
  const db = primaryD1(env.DB);
  const now = Date.now();
  const event = await db.prepare(`SELECT e.created_at,e.expires_at FROM memory_notification_events e WHERE e.event_id=? AND e.user_id=? AND e.expires_at>?
    AND NOT EXISTS (SELECT 1 FROM deleted_conversation_captures d WHERE d.user_id=e.user_id AND d.client_capture_id=e.capture_id)
    AND EXISTS (SELECT 1 FROM memory_notification_items i JOIN assistant_memories m ON m.memory_id=i.memory_id AND m.user_id=e.user_id WHERE i.event_id=e.event_id)`).bind(eventId,job.user_id,now).first<{created_at:number;expires_at:number}>();
  if (!event) {
    console.error('[push] Notification cancelled: event unavailable');
    return { status: 'cancelled' };
  }
  const guard = `EXISTS (SELECT 1 FROM outbox WHERE job_id=? AND status='processing' AND lease_token=? AND lease_expires_at>?)`;
  const seeded = await db.prepare(`INSERT OR IGNORE INTO memory_notification_targets(event_id,device_id,generation)
    SELECT ?,p.device_id,p.generation FROM push_devices p JOIN devices d ON d.id=p.device_id AND d.user_id=p.user_id AND d.revoked_at IS NULL
    WHERE p.user_id=? AND p.registered_at<=? AND p.updated_at>? AND ${guard}`).bind(eventId,job.user_id,new Date(event.created_at).toISOString(),new Date(now-PUSH_REGISTRATION_TTL_MS).toISOString(),job.job_id,leaseToken,now).run();
  void seeded;
  const targets = await db.prepare(`SELECT t.device_id,t.generation,t.attempts,p.token FROM memory_notification_targets t JOIN push_devices p ON p.device_id=t.device_id AND p.generation=t.generation AND p.user_id=?
    JOIN devices d ON d.id=p.device_id AND d.user_id=p.user_id AND d.revoked_at IS NULL WHERE t.event_id=? AND t.status='pending' AND t.next_attempt_at<=? AND p.updated_at>? ORDER BY t.next_attempt_at,t.device_id LIMIT 20`).bind(job.user_id,eventId,now,new Date(now-PUSH_REGISTRATION_TTL_MS).toISOString()).all<Target>();
  for (const target of targets.results) {
    const current = Date.now();
    const eligible = await db.prepare(`SELECT 1 FROM outbox o JOIN memory_notification_events e ON e.event_id=? AND e.user_id=o.user_id JOIN push_devices p ON p.device_id=? AND p.user_id=o.user_id AND p.generation=? JOIN devices d ON d.id=p.device_id AND d.user_id=p.user_id AND d.revoked_at IS NULL
      WHERE o.job_id=? AND o.status='processing' AND o.lease_token=? AND o.lease_expires_at>? AND e.expires_at>? AND p.registered_at<=? AND p.updated_at>?
      AND NOT EXISTS (SELECT 1 FROM deleted_conversation_captures x WHERE x.user_id=e.user_id AND x.client_capture_id=e.capture_id)
      AND EXISTS (SELECT 1 FROM memory_notification_items i JOIN assistant_memories m ON m.memory_id=i.memory_id AND m.user_id=e.user_id WHERE i.event_id=e.event_id)`).bind(eventId,target.device_id,target.generation,job.job_id,leaseToken,current,current,new Date(event.created_at).toISOString(),new Date(current-PUSH_REGISTRATION_TTL_MS).toISOString()).first();
    if (!eligible) continue;
    const ttl = Math.floor((event.expires_at-Date.now())/1000);
    if (ttl < 1) return { status: 'cancelled' };
    const result = await sendFcm(env,target.token,eventId,target.generation,ttl);
    if (result.status === 'configuration_error') return { status: 'retry', delaySeconds: 0, reason: 'provider_error', terminal: true };
    const finished = Date.now();
    const statements: D1PreparedStatement[] = [];
    if (result.status === 'invalid_token') statements.push(db.prepare(`DELETE FROM push_devices WHERE device_id=? AND user_id=? AND generation=? AND ${guard}`).bind(target.device_id,job.user_id,target.generation,job.job_id,leaseToken,finished));
    const status = result.status === 'sent' ? 'sent' : result.status === 'invalid_token' ? 'invalid' : target.attempts + 1 >= 10 ? 'failed' : 'pending';
    const next = result.status === 'retry' ? finished + Math.max(Math.min(3600,15 * 2 ** Math.min(target.attempts,8)),result.retryAfterSeconds ?? 0)*1000 : 0;
    statements.push(db.prepare(`UPDATE memory_notification_targets SET status=?,next_attempt_at=?,attempts=attempts+1 WHERE event_id=? AND generation=? AND ${guard}`).bind(status,next,eventId,target.generation,job.job_id,leaseToken,finished));
    const results = await db.batch(statements);
    if (results[results.length-1]?.meta.changes !== 1) return { status: 'retry', delaySeconds: 1, reason: 'contention', deferred: true };
  }
  const pending = await db.prepare(`SELECT MIN(CASE WHEN t.status='pending' THEN t.next_attempt_at END) AS next, SUM(CASE WHEN t.status='failed' THEN 1 ELSE 0 END) AS failures FROM memory_notification_targets t JOIN push_devices p ON p.device_id=t.device_id AND p.generation=t.generation AND p.user_id=? JOIN devices d ON d.id=p.device_id AND d.user_id=p.user_id AND d.revoked_at IS NULL WHERE t.event_id=? AND p.updated_at>?`).bind(job.user_id,eventId,new Date(Date.now()-PUSH_REGISTRATION_TTL_MS).toISOString()).first<{next:number|null;failures:number}>();
  if (pending?.next == null) {
    return pending?.failures ? { status: 'retry', delaySeconds: 0, reason: 'provider_error', terminal: true } : { status: 'completed' };
  }
  return { status: 'retry', delaySeconds: Math.max(0,Math.ceil((pending.next-Date.now())/1000)), reason: 'provider_unavailable', progress: true };
}
