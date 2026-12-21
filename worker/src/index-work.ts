import type { Env } from "./types/env";
import { primaryD1 } from "./db";

type Work = {
  user_id: string;
  memory_id: string;
  version: number;
  operation: "upsert" | "delete";
  attempts: number;
  submitted_at: string | null;
  mutation_id: string | null;
};

// A lease outlives a scheduled invocation, preventing another processor from
// submitting newer writes while an earlier invocation can still send mutations.
const LEASE_MS = 16 * 60_000;
const VECTOR_BATCH_SIZE = 1000;
const RETRY_BASE_MS = 15_000;


function obsoleteVersions(through: number, start: number): number[] {
  return Array.from({ length: Math.min(VECTOR_BATCH_SIZE, through - start + 1) }, (_, index) => start + index);
}

/** Processes a bounded batch. Expired leases allow scheduled retries after a worker crash. */
export async function processIndexWork<T extends { version: number }>(env: Env, limit: number, config: {
  workTable: "memory_index_work" | "assistant_memory_index_work";
  leaseTable: "memory_index_leases" | "assistant_memory_index_leases";
  get: (db: D1Database, userId: string, id: string) => Promise<T | null>;
  upsert: (index: Vectorize, apiKey: string, memory: T) => Promise<string>;
  remove: (index: Vectorize, userId: string, id: string, versions: number[]) => Promise<string | null>;
  vectorId: (userId: string, id: string, version: number) => Promise<string>;
}): Promise<void> {
  const {workTable, leaseTable} = config;
  const newestWork = `NOT EXISTS (SELECT 1 FROM ${workTable} newer
    WHERE newer.user_id=w.user_id AND newer.memory_id=w.memory_id AND newer.version>w.version)`;
  const index = env.MEMORY_VECTORS;
  if (!index) return;
  const db = primaryD1(env.DB);
  const due = await db.prepare(`SELECT w.user_id,w.memory_id,w.version FROM ${workTable} w
    WHERE w.next_attempt_at<=? AND ${newestWork}
    ORDER BY w.next_attempt_at LIMIT ?`)
    .bind(new Date().toISOString(), Math.max(1, Math.min(limit, 100)))
    .all<Pick<Work, "user_id" | "memory_id" | "version">>();

  for (const candidate of due.results) {
    const token = crypto.randomUUID();
    const now = new Date().toISOString();
    const leaseUntil = new Date(Date.now() + LEASE_MS).toISOString();
    const claim = await db.prepare(`INSERT INTO ${leaseTable}(user_id,memory_id,token,expires_at)
      VALUES (?,?,?,?) ON CONFLICT(user_id,memory_id) DO UPDATE
      SET token=excluded.token,expires_at=excluded.expires_at
      WHERE ${leaseTable}.expires_at<=?`).bind(
      candidate.user_id, candidate.memory_id, token, leaseUntil, now,
    ).run();
    if (!claim.meta.changes) continue;

    let work: Work | null = null;
    try {
      // Reread after claiming: another processor may have completed or deferred
      // an item since the initial listing, or a newer memory version may exist.
      work = await db.prepare(`SELECT w.* FROM ${workTable} w
        WHERE w.user_id=? AND w.memory_id=? AND w.version=? AND w.next_attempt_at<=? AND ${newestWork}`)
        .bind(candidate.user_id, candidate.memory_id, candidate.version, now).first<Work>();
      if (!work) continue;

      const memory = await config.get(env.DB, work.user_id, work.memory_id);
      const current = work.operation === "upsert" && memory?.version === work.version ? memory : null;
      const lastObsolete = work.operation === "delete" && !memory ? work.version : work.version - 1;
      const key = [work.user_id, work.memory_id, work.version];

      if (!work.submitted_at) {
        const started = new Date().toISOString();
        let mutationId = current ? await config.upsert(index, env.GEMINI_API_KEY, current) : null;
        for (let start = 1; start <= lastObsolete; start += VECTOR_BATCH_SIZE) {
          mutationId = await config.remove(index, work.user_id, work.memory_id, obsoleteVersions(lastObsolete, start));
        }
        await db.prepare(`UPDATE ${workTable} SET submitted_at=?,mutation_id=?,next_attempt_at=?
          WHERE user_id=? AND memory_id=? AND version=?`)
          .bind(started, mutationId, new Date(Date.now() + RETRY_BASE_MS).toISOString(), ...key).run();
        continue;
      }

      // Vectorize accepts mutations asynchronously. Confirm that the service has
      // processed them and that the expected IDs are actually present or absent.
      const info = await index.describe();
      const timestamp: unknown = info.processedUpToDatetime;
      const watermark = typeof timestamp === "number" ? timestamp : Date.parse(String(timestamp));
      const mutationMatches = work.mutation_id !== null &&
        String(info.processedUpToMutation) === work.mutation_id;
      if (work.mutation_id && !mutationMatches &&
          (!Number.isFinite(watermark) || watermark < Date.parse(work.submitted_at))) {
        throw new Error("Index mutation pending");
      }

      let obsoletePresent = false;
      for (let start = 1; start <= lastObsolete; start += VECTOR_BATCH_SIZE) {
        const ids = await Promise.all(obsoleteVersions(lastObsolete, start)
          .map(version => config.vectorId(work!.user_id, work!.memory_id, version)));
        if ((await index.getByIds(ids)).length) {
          obsoletePresent = true;
          break;
        }
      }
      const currentMissing = current &&
        !(await index.getByIds([await config.vectorId(work.user_id, work.memory_id, work.version)])).length;
      if (obsoletePresent || currentMissing) {
        await db.prepare(`UPDATE ${workTable} SET submitted_at=NULL,mutation_id=NULL
          WHERE user_id=? AND memory_id=? AND version=?`).bind(...key).run();
        throw new Error("Vector state does not match memory");
      }
      await db.prepare(`DELETE FROM ${workTable} WHERE user_id=? AND memory_id=? AND version<=?`)
        .bind(...key).run();
    } catch {
      if (work) {
        const delay = Math.min(3600_000, RETRY_BASE_MS * 2 ** Math.min(work.attempts, 8));
        await db.prepare(`UPDATE ${workTable} SET attempts=attempts+1,next_attempt_at=?
          WHERE user_id=? AND memory_id=? AND version=?`)
          .bind(new Date(Date.now() + delay).toISOString(), work.user_id, work.memory_id, work.version).run();
      }
    } finally {
      await db.prepare(`DELETE FROM ${leaseTable} WHERE user_id=? AND memory_id=? AND token=?`)
        .bind(candidate.user_id, candidate.memory_id, token).run();
    }
  }
}
