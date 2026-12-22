import { processMemoryNotification } from "./push/consumer";
import { pruneMemoryNotificationItems } from "./push/events";
import { prunePushDevices } from "./push/devices";
import { processExtractionOutboxJob } from "./assistant-memory/background";
import { processTargetIndexJob as processAssistantIndexJob } from "./assistant-memory/indexing";
import { processTargetIndexJob as processNotesIndexJob } from "./memories/indexing";
import { publishOutbox, pruneOutbox } from "./outbox";
import { consumeOutboxBatch } from "./outbox-consumer";
import { reconcileLegacyIndexWork } from "./outbox-rollout";
import type { Env } from "./types/env";

export function scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
  ctx.waitUntil((async () => {
    await reconcileLegacyIndexWork(env.DB);
    await env.DB.prepare(`UPDATE outbox SET status='cancelled',updated_at=?,lease_token=NULL,lease_expires_at=NULL WHERE job_type='memory.notify' AND (status IN ('pending','published') OR (status='processing' AND lease_expires_at<=?)) AND (?=0 OR NOT EXISTS (SELECT 1 FROM memory_notification_events e WHERE e.event_id=outbox.dedupe_key AND e.expires_at>?))`).bind(Date.now(),Date.now(),env.FCM_SERVICE_ACCOUNT_JSON ? 1 : 0,Date.now()).run().catch(() => console.error("[push] Notification cancellation failed"));
    await publishOutbox(env);
    await pruneOutbox(env.DB);
    await env.DB.prepare(`DELETE FROM memory_notification_targets WHERE rowid IN (SELECT t.rowid FROM memory_notification_targets t JOIN memory_notification_events e ON e.event_id=t.event_id WHERE e.expires_at<=? LIMIT 100)`).bind(Date.now()).run().catch(() => console.error("[push] Target cleanup failed"));
    await pruneMemoryNotificationItems(env.DB).catch(() => console.error("[push] Notification cleanup failed"));
    await prunePushDevices(env.DB).catch(() => console.error("[push] Registration cleanup failed"));
  })());
}

export function queue(batch: MessageBatch<unknown>, env: Env) {
  return consumeOutboxBatch(batch, env, (bindings, job, token) => {
    if (job.job_type === "memory.notify") return processMemoryNotification(bindings, job, token);
    if (job.job_type === "memory.extract") return processExtractionOutboxJob(bindings, job, token);
    return job.job_type === "notes.index" ? processNotesIndexJob(bindings, job, token) : processAssistantIndexJob(bindings, job, token);
  });
}
