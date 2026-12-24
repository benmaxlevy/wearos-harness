import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMockD1 } from './helpers/mockD1';
import { prepareOutboxInsert, getOutboxJob, claimOutboxJob, checkpointOutboxJob, finishOutboxJob, publishOutbox, pruneOutbox, redriveOutboxJob, retryOutboxJob } from '../src/outbox';
import type { Env } from '../src/types/env';

describe('durable outbox', () => {
  let db: D1Database; let dispose: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    ({ db, dispose } = await createMockD1());
    await db.prepare('INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)').bind('u','u','now','now').run();
  });
  afterAll(async () => { await dispose?.(); });
  it('deduplicates intent and fences expired owners', async () => {
    const job = { jobId:'j', userId:'u', jobType:'notes.index' as const, dedupeKey:'key', payload:{memoryId:'m',version:1,operation:'upsert' as const}, now:100 };
    await db.batch([prepareOutboxInsert(db,job), prepareOutboxInsert(db,{...job,jobId:'duplicate'})]);
    expect(await getOutboxJob(db,'duplicate')).toBeNull();
    expect(await claimOutboxJob(db,'j','first',100,200)).toBe(true);
    expect(await claimOutboxJob(db,'j','second',150,300)).toBe(false);
    expect(await claimOutboxJob(db,'j','second',201,300)).toBe(true);
    expect(await checkpointOutboxJob(db,'j','first',202,{})).toBe(false);
    expect(await finishOutboxJob(db,'j','second',202,'completed')).toBe(true);
  });
  it('backs off failed publication and recovers committed jobs', async () => {
    await prepareOutboxInsert(db,{jobId:'p',userId:'u',jobType:'memory.index',dedupeKey:'p',payload:{memoryId:'m',version:1,operation:'upsert'},now:100}).run();
    const sendBatch = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const env = { DB:db, MEMORY_INDEX_QUEUE:{sendBatch} } as unknown as Env;
    expect(await publishOutbox(env,{now:100})).toBe(0);
    expect((await getOutboxJob(db,'p'))?.next_attempt_at).toBe(1100);
    expect(await publishOutbox(env,{now:1099})).toBe(0);
    expect(await publishOutbox(env,{now:1100})).toBe(1);
    expect(sendBatch).toHaveBeenLastCalledWith([{body:{jobId:'p'}}]);
    expect((await getOutboxJob(db,'p'))?.status).toBe('published');
  });
  it('batches references and preserves an early consumer claim', async () => {
    for (const id of ['early1','early2']) await prepareOutboxInsert(db,{jobId:id,userId:'u',jobType:'notes.index',dedupeKey:id,payload:{memoryId:id,version:1,operation:'upsert'},now:2000}).run();
    const sendBatch = vi.fn(async (_messages: unknown[]) => { expect(await claimOutboxJob(db,'early1','consumer',2000,9000)).toBe(true); });
    const env = { DB:db, MEMORY_INDEX_QUEUE:{sendBatch} } as unknown as Env;
    expect(await publishOutbox(env,{now:2000})).toBe(2);
    expect(sendBatch.mock.calls[0]?.[0]).toHaveLength(2);
    expect((await getOutboxJob(db,'early1'))?.status).toBe('processing');
    expect((await getOutboxJob(db,'early2'))?.status).toBe('published');
  });
  it('redrives a valid delete and prunes old failed extraction input', async () => {
    await prepareOutboxInsert(db,{jobId:'delete',userId:'u',jobType:'notes.index',dedupeKey:'delete',payload:{memoryId:'gone',version:2,operation:'delete'},now:1}).run();
    await prepareOutboxInsert(db,{jobId:'extract',userId:'u',jobType:'memory.extract',dedupeKey:'extract',payload:{captureId:'capture',transcript:'private'},now:1}).run();
    await db.prepare("UPDATE outbox SET status='failed' WHERE job_id IN ('delete','extract')").run();
    const env = {DB:db} as Env;
    expect(await redriveOutboxJob(env,'u','delete',100)).toBe(true);
    expect((await getOutboxJob(db,'delete'))?.status).toBe('pending');
    expect(await pruneOutbox(db, 31*24*60*60_000)).toBeGreaterThanOrEqual(1);
    expect(await getOutboxJob(db,'j')).toMatchObject({status:'completed',payload_json:'{}',dedupe_key:'key'});
    expect((await getOutboxJob(db,'extract'))?.payload_json).toBe('{}');
    expect(await redriveOutboxJob(env,'u','extract',31*24*60*60_000)).toBe(false);
  });

  it('recovers a send when publication bookkeeping fails', async () => {
    await db.prepare("UPDATE outbox SET status='cancelled' WHERE status IN ('pending','published','processing')").run();
    await prepareOutboxInsert(db,{jobId:'bookkeeping',userId:'u',jobType:'memory.index',dedupeKey:'bookkeeping',payload:{memoryId:'m',version:1,operation:'upsert'},now:100000}).run();
    let fail = true;
    const broken = new Proxy(db, {get(target, prop) {
      if (prop === 'prepare') return (sql: string) => {
        if (fail && sql.includes("SET status='published'")) { fail = false; throw new Error('D1 unavailable'); }
        return target.prepare(sql);
      };
      const value = Reflect.get(target,prop,target);
      return typeof value === 'function' ? value.bind(target) : value;
    }});
    const sendBatch = vi.fn(async (_messages: unknown[]) => {});
    const env = {DB:broken,MEMORY_INDEX_QUEUE:{sendBatch}} as unknown as Env;
    await expect(publishOutbox(env,{now:100000})).rejects.toThrow();
    expect((await getOutboxJob(db,'bookkeeping'))?.status).toBe('pending');
    expect(await publishOutbox(env,{now:160001})).toBeGreaterThanOrEqual(1);
    expect(sendBatch.mock.calls.flat(2).filter((x: any) => x?.body?.jobId === 'bookkeeping')).toHaveLength(2);
  });
  it('bounds progress retries without consuming provider attempts', async () => {
    await prepareOutboxInsert(db,{jobId:'progress',userId:'u',jobType:'memory.extract',dedupeKey:'progress',payload:{captureId:'c'},now:1}).run();
    for (let n=0; n<20; n++) {
      const now = 1000+n*10;
      expect(await claimOutboxJob(db,'progress',`token${n}`,now,now+9)).toBe(true);
      expect(await retryOutboxJob(db,'progress',`token${n}`,now+1,now+2,'verification_pending',false,true)).toBe(true);
    }
    const row = await getOutboxJob(db,'progress');
    expect(row?.status).toBe('failed');
    expect(row?.processing_attempts).toBe(0);
    expect(row?.last_error).toBe('progress_exhausted');
  });

  it('rolls back intent with its originating mutation and rejects invalid states', async () => {
    const insert = prepareOutboxInsert(db,{jobId:'rollback',userId:'u',jobType:'notes.index',dedupeKey:'rollback',payload:{memoryId:'m',version:1,operation:'upsert'},now:1});
    await expect(db.batch([insert,db.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('u','duplicate','now','now')")])).rejects.toThrow();
    expect(await getOutboxJob(db,'rollback')).toBeNull();
    await expect(db.prepare("UPDATE outbox SET status='invalid' WHERE job_id='j'").run()).rejects.toThrow();
    await expect(db.prepare("INSERT INTO outbox(job_id,user_id,job_type,dedupe_key,payload_json,created_at,updated_at) VALUES('bad','u','invalid','bad','{}',1,1)").run()).rejects.toThrow();
  });

});
