/** Event metadata and outbox intent are committed in the same transaction as extraction completion. */
export function prepareFinalizeMemoryNotification(db: D1Database | D1DatabaseSession, jobId: string, now: number, guard: string, bindings: unknown[]): D1PreparedStatement[] {
  const eventId = crypto.randomUUID();
  const eventGuard = `o.job_id=? AND o.job_type='memory.extract' AND (${guard}) AND NOT EXISTS (SELECT 1 FROM deleted_conversation_captures d WHERE d.user_id=o.user_id AND d.client_capture_id=o.dedupe_key)`;
  return [
    db.prepare(`INSERT OR IGNORE INTO memory_notification_events(event_id,user_id,capture_id,created_at,expires_at)
      SELECT ?,o.user_id,o.dedupe_key,?,? FROM outbox o WHERE ${eventGuard} AND EXISTS
      (SELECT 1 FROM memory_notification_candidates c WHERE c.user_id=o.user_id AND c.capture_id=o.dedupe_key)`).bind(eventId,now,now+7*86400000,jobId,...bindings),
    db.prepare(`INSERT OR IGNORE INTO memory_notification_items(event_id,memory_id)
      SELECT e.event_id,c.memory_id FROM outbox o JOIN memory_notification_events e ON e.user_id=o.user_id AND e.capture_id=o.dedupe_key
      JOIN memory_notification_candidates c ON c.user_id=o.user_id AND c.capture_id=o.dedupe_key
      WHERE ${eventGuard} AND e.expires_at>?`).bind(jobId,...bindings,now),
    db.prepare(`INSERT OR IGNORE INTO outbox(job_id,user_id,job_type,dedupe_key,payload_json,created_at,updated_at)
      SELECT ?,e.user_id,'memory.notify',e.event_id,json_object('eventId',e.event_id),?,? FROM outbox o JOIN memory_notification_events e ON e.user_id=o.user_id AND e.capture_id=o.dedupe_key
      WHERE ${eventGuard} AND e.expires_at>?`).bind(crypto.randomUUID(),now,now,jobId,...bindings,now),
    db.prepare(`DELETE FROM memory_notification_candidates WHERE EXISTS (SELECT 1 FROM outbox o WHERE o.job_id=? AND o.job_type='memory.extract' AND (${guard}) AND o.user_id=memory_notification_candidates.user_id AND o.dedupe_key=memory_notification_candidates.capture_id)`).bind(jobId,...bindings),
  ];
}

/** Keep event identities as deduplication tombstones but remove expired references. */
export async function pruneMemoryNotificationItems(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare(`DELETE FROM memory_notification_candidates WHERE rowid IN (SELECT c.rowid FROM memory_notification_candidates c JOIN deleted_conversation_captures d ON d.user_id=c.user_id AND d.client_capture_id=c.capture_id LIMIT 100)`).run();
  await db.prepare(`DELETE FROM memory_notification_items WHERE event_id IN (SELECT event_id FROM memory_notification_events WHERE expires_at<=? AND EXISTS (SELECT 1 FROM memory_notification_items i WHERE i.event_id=memory_notification_events.event_id) LIMIT 100)`).bind(now).run();
}
