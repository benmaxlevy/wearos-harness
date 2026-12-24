import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { consumeOutboxBatch } from "../src/outbox-consumer";
import { getOutboxJob, prepareOutboxInsert } from "../src/outbox";
import { reconcileLegacyIndexWork } from "../src/outbox-rollout";
import type { Env } from "../src/types/env";
import type { OutboxOutcome } from "../src/types/outbox";
import { createMockD1 } from "./helpers/mockD1";
import { createMockQueue } from "./helpers/mockQueue";

let db: D1Database;
let dispose: () => Promise<void>;
let env: Env;
beforeAll(async () => {
  ({ db, dispose } = await createMockD1());
  env = { DB: db } as Env;
  await db.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('queue-user','queue-sub','now','now')").run();
});
afterAll(async () => dispose?.());

it("routes valid jobs independently and acknowledges malformed, missing, misrouted and duplicate references", async () => {
  for (const id of ["ok", "retry"]) await prepareOutboxInsert(db, {
    jobId: id, userId: "queue-user", jobType: "notes.index", dedupeKey: id,
    payload: { memoryId: id, version: 1, operation: "upsert" }, now: Date.now(),
  }).run();
  await prepareOutboxInsert(db, {
    jobId: "extract", userId: "queue-user", jobType: "memory.extract", dedupeKey: "extract",
    payload: { captureId: "capture", transcript: "A preference" }, now: Date.now(),
  }).run();
  const index = createMockQueue("wearos-memory-index");
  const delivery = index.batch(["ok", "retry", "missing", "extract", ""].map(jobId => ({jobId})));
  const process = vi.fn(async (_env, job): Promise<OutboxOutcome> => job.job_id === "retry" ?
    { status: "retry", delaySeconds: 15, reason: "provider_error" } : { status: "completed" });
  await consumeOutboxBatch(delivery.batch, env, process);
  expect(delivery.acknowledged.sort()).toEqual(["", "extract", "missing", "ok"]);
  expect(delivery.retried).toEqual(["retry"]);
  expect((await getOutboxJob(db,"ok"))?.status).toBe("completed");
  expect((await getOutboxJob(db,"retry"))?.status).toBe("pending");
  expect((await getOutboxJob(db,"extract"))?.status).toBe("pending");
  const duplicate = index.batch([{jobId:"ok"}]);
  await consumeOutboxBatch(duplicate.batch, env, process);
  expect(duplicate.acknowledged).toEqual(["ok"]);
  expect(process).toHaveBeenCalledTimes(2);
  const extraction = createMockQueue("wearos-memory-extract").batch([{jobId:"extract"}]);
  await consumeOutboxBatch(extraction.batch, env, process);
  expect(extraction.acknowledged).toEqual(["extract"]);
  expect((await getOutboxJob(db,"extract"))?.payload_json).toBe("{}");
});

it("moves both legacy index domains idempotently, preserving deletion, attempts, checkpoint and per-record lease", async () => {
  const due = "2026-01-01T00:00:00.000Z";
  for (const [table, op] of [["memory_index_work", "delete"], ["assistant_memory_index_work", "upsert"]]) {
    await db.prepare(`INSERT INTO ${table}(user_id,memory_id,version,operation,attempts,next_attempt_at,submitted_at,mutation_id) VALUES('queue-user','legacy',2,?,3,?,?,?)`)
      .bind(op, due, due, "legacy-mutation").run();
  }
  await db.prepare("INSERT INTO memory_index_leases(user_id,memory_id,token,expires_at) VALUES('queue-user','legacy','active',?)").bind(due).run();
  await reconcileLegacyIndexWork(db);
  await reconcileLegacyIndexWork(db);
  const rows = await db.prepare("SELECT * FROM outbox WHERE json_extract(payload_json,'$.memoryId')='legacy' ORDER BY job_type").all<{job_type:string; processing_attempts:number; next_attempt_at:number; checkpoint_json:string; payload_json:string}>();
  expect(rows.results).toHaveLength(2);
  for (const row of rows.results) {
    expect(row.processing_attempts).toBe(3);
    expect(row.next_attempt_at).toBe(Date.parse(due));
    expect(JSON.parse(row.checkpoint_json)).toEqual({submittedAt:due,mutationId:"legacy-mutation"});
    expect(JSON.parse(row.payload_json).operation).toBe(row.job_type === "notes.index" ? "delete" : "upsert");
  }
  expect((await db.prepare("SELECT count(*) AS count FROM memory_index_work").first<{count:number}>())?.count).toBe(0);
  expect((await db.prepare("SELECT token FROM memory_index_leases WHERE memory_id='legacy'").first<{token:string}>())?.token).toBe("active");
});
