import { primaryD1 } from "./db";
import { claimOutboxJob, finishOutboxJob, getOutboxJob, retryOutboxJob, publishOutbox } from "./outbox";
import type { Env } from "./types/env";
import type { OutboxJob, OutboxOutcome } from "./types/outbox";

type ProcessJob = (env: Env, job: OutboxJob, token: string) => Promise<OutboxOutcome>;
const LEASE_MS = 16 * 60_000;
const queueTypes = {
  "wearos-memory-index": ["notes.index", "memory.index"],
  "wearos-memory-extract": ["memory.extract"],
  "wearos-memory-notify": ["memory.notify"],
};

export async function consumeOutboxBatch(batch: MessageBatch<unknown>, env: Env, processJob: ProcessJob): Promise<void> {
  const types = queueTypes[batch.queue as keyof typeof queueTypes] ?? [];
  const db = primaryD1(env.DB);
  await Promise.all(batch.messages.map(async message => {
    const body = message.body;
    if (!body || typeof body !== "object" || Object.keys(body).length !== 1 || !("jobId" in body) || typeof body.jobId !== "string" || !body.jobId || body.jobId.length > 128) {
      console.warn("[outbox] malformed queue message");
      message.ack();
      return;
    }
    try {
      const job = await getOutboxJob(db, body.jobId);
      if (!job || !types.includes(job.job_type)) {
        console.warn("[outbox] unknown or misrouted job");
        message.ack();
        return;
      }
      if (["completed", "cancelled", "failed"].includes(job.status)) {
        message.ack();
        return;
      }
      const now = Date.now();
      const token = crypto.randomUUID();
      if (!await claimOutboxJob(db, job.job_id, token, now, now + LEASE_MS)) {
        const latest = await getOutboxJob(db, job.job_id);
        if (!latest || ["failed", "completed", "cancelled"].includes(latest.status)) message.ack();
        else message.retry({ delaySeconds: Math.min(3600, Math.max(15, Math.ceil((latest.next_attempt_at - now) / 1000))) });
        return;
      }
      const claimed = await getOutboxJob(db, job.job_id);
      if (!claimed || claimed.lease_token !== token) {
        message.retry({delaySeconds: 15});
        return;
      }
      let outcome: OutboxOutcome;
      try {
        outcome = await processJob(env, claimed, token);
      } catch {
        outcome = { status: "retry", delaySeconds: 15, reason: "consumer_error" };
      }
      const finishedAt = Date.now();
      if (outcome.status === "retry") {
        const delay = Math.min(job.job_type === "memory.notify" ? 86400 : 3600, Math.max(outcome.delaySeconds,
          outcome.deferred ? 300 : outcome.progress ? 0 : 15 * 2 ** Math.min(claimed.processing_attempts - 1, 8)));
        const terminal = !!outcome.terminal || (!outcome.progress && !outcome.deferred && claimed.processing_attempts >= (job.job_type === "memory.extract" ? 10 : 20));
        if (!await retryOutboxJob(db, job.job_id, token, finishedAt, finishedAt + delay * 1000, outcome.reason, terminal, outcome.progress, outcome.deferred)) {
          message.retry({ delaySeconds: 15 });
          return;
        }
        if (job.job_type === "memory.extract") await publishOutbox(env, {userId: job.user_id, jobTypes: ["memory.notify"]}).catch(() => {});
        const persisted = await getOutboxJob(db, job.job_id);
        console.info("[outbox] lifecycle", { jobId: job.job_id, jobType: job.job_type, status: persisted?.status, attempts: claimed.processing_attempts, ageMs: finishedAt - claimed.created_at });
        if (persisted && (outcome.deferred || ["failed", "completed", "cancelled"].includes(persisted.status))) message.ack();
        else message.retry({ delaySeconds: delay });
        return;
      }
      if (!await finishOutboxJob(db, job.job_id, token, finishedAt, outcome.status)) {
        message.retry({ delaySeconds: 15 });
        return;
      }
      if (job.job_type === "memory.extract") await publishOutbox(env, {userId: job.user_id, jobTypes: ["memory.notify"]}).catch(() => {});
      console.info("[outbox] lifecycle", { jobId: job.job_id, jobType: job.job_type, status: outcome.status, attempts: claimed.processing_attempts, ageMs: finishedAt - claimed.created_at });
      message.ack();
    } catch {
      message.retry({ delaySeconds: 15 });
    }
  }));
}
