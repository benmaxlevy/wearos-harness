import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMockD1 } from './helpers/mockD1';
import { createMemory, updateMemory, deleteMemory } from '../src/memories/repository';
import { processTargetIndexJob } from '../src/memories/indexing';
import { claimOutboxJob, getOutboxJob, finishOutboxJob } from '../src/outbox';
import { memoryVectorId } from '../src/memory-provider';
import type { Env } from '../src/types/env';

describe('memory indexing with D1', () => {
  let db: D1Database; let dispose: (() => Promise<void>) | undefined;
  const vectors = new Map<string, VectorizeVector>();
  const index = {
    upsert: vi.fn(async (items: VectorizeVector[]) => { items.forEach(v => vectors.set(v.id,v)); return { mutationId:'mutation' }; }),
    deleteByIds: vi.fn(async (ids: string[]) => { ids.forEach(id => vectors.delete(id)); return { mutationId:'mutation' }; }),
    describe: vi.fn(async () => ({ processedUpToDatetime: '2000-01-01T00:00:00Z', processedUpToMutation: 'mutation' })),
    getByIds: vi.fn(async (ids: string[]) => ids.flatMap(id => vectors.has(id) ? [vectors.get(id)!] : [])),
  } as unknown as Vectorize;
  let env: Env;
  const due = async () => { await db.prepare("UPDATE outbox SET next_attempt_at=0 WHERE status='pending'").run(); };
  const processMemoryIndexWork = async (_env: Env) => {
    const rows = await db.prepare("SELECT job_id FROM outbox WHERE status='pending' ORDER BY created_at").all<{job_id:string}>();
    for (const row of rows.results) {
      const token = crypto.randomUUID();
      if (!await claimOutboxJob(db, row.job_id, token, Date.now(), Date.now()+60000)) continue;
      const job = (await getOutboxJob(db,row.job_id))!;
      try {
        const result = await processTargetIndexJob(env,job,token);
        if (result.status === 'retry') await db.prepare("UPDATE outbox SET status='pending',lease_token=NULL WHERE job_id=?").bind(row.job_id).run();
        else await finishOutboxJob(db,row.job_id,token,Date.now(),result.status);
      } catch {
        await db.prepare("UPDATE outbox SET status='pending',lease_token=NULL WHERE job_id=?").bind(row.job_id).run();
      }
    }
  };
  beforeAll(async () => {
    ({db,dispose}=await createMockD1());
    await db.prepare('INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)').bind('u','u','2026-01-01','2026-01-01').run();
    env = { DB:db, MEMORY_VECTORS:index, GEMINI_API_KEY:'key' } as Env;
  });
  afterAll(async () => { await dispose?.(); });
  afterEach(() => vi.unstubAllGlobals());
  it('retries outages, confirms indexing, and removes superseded and deleted vectors', async () => {
    await createMemory(db,'u','id',{title:'Tea',content:'Green',tags:[],recordedAt:'2026-01-01'}, {clientCaptureId:'c',stepKey:'create',fingerprint:'1'});
    vi.stubGlobal('fetch',vi.fn().mockRejectedValueOnce(new Error('outage')).mockImplementation(async () => new Response(JSON.stringify({embedding:{values:Array(768).fill(0.1)}}))));
    await processMemoryIndexWork(env);
    expect((await db.prepare('SELECT processing_attempts FROM outbox').first<{processing_attempts:number}>())?.processing_attempts).toBe(1);
    await due(); await processMemoryIndexWork(env);
    expect(vectors.has(await memoryVectorId('u','id',1))).toBe(true);
    await due(); await processMemoryIndexWork(env);
    expect((await db.prepare("SELECT * FROM outbox WHERE status!='completed'").all()).results).toHaveLength(0);
    await updateMemory(db,'u','id',1,{title:'Coffee'},{clientCaptureId:'c',stepKey:'edit',fingerprint:'2'});
    await processMemoryIndexWork(env);
    expect(vectors.has(await memoryVectorId('u','id',1))).toBe(false);
    expect(vectors.has(await memoryVectorId('u','id',2))).toBe(true);
    await due(); await processMemoryIndexWork(env);
    await deleteMemory(db,'u','id',2,{clientCaptureId:'c',stepKey:'delete',fingerprint:'3'});
    await processMemoryIndexWork(env); await due(); await processMemoryIndexWork(env);
    expect(vectors.size).toBe(0);
    expect((await db.prepare("SELECT * FROM outbox WHERE status!='completed'").all()).results).toHaveLength(0);
  });
});
