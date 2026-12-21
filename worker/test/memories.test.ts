import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatchMemory as legacyDispatchMemory } from './fixtures/legacyMemoryDispatch';
import { dispatchMemory } from '../src/memories/dispatch';
import type { Env } from '../src/types/env';
import { createMockD1 } from './helpers/mockD1';
import { createMemory, deleteMemory, getMemory, listMemories, searchMemoryKeywords, updateMemory } from '../src/memories/repository';

describe('memory storage with D1', () => {
  let db:D1Database; let dispose:()=>Promise<void>;
  beforeAll(async()=>{ ({db,dispose}=await createMockD1()); for(const id of ['one','two']) await db.prepare('INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)').bind(id,id,'2026-01-01','2026-01-01').run(); });
  afterAll(async()=>{await dispose?.();});
  it('replays mutations, enforces versions and isolation, searches and permanently deletes',async()=>{
    const input={title:'Secret orchid',content:'A remarkable flower',tags:['Plants','plants'],recordedAt:'2026-01-01T00:00:00Z'};
    const identity={clientCaptureId:'capture',stepKey:'create',fingerprint:'create-fingerprint'};
    expect(await createMemory(db,'one','id',input,identity)).toMatchObject({version:1,replayed:false});
    expect(await createMemory(db,'one','id',input,identity)).toMatchObject({version:1,replayed:true});
    expect(await getMemory(db,'two','id')).toBeNull();
    expect((await listMemories(db,'one',10,undefined,{tag:'PLANTS'}))).toHaveLength(1);
    expect(await searchMemoryKeywords(db,'one','orchid')).toHaveLength(1);
    expect(await searchMemoryKeywords(db,'two','orchid')).toHaveLength(0);
    const unchanged = {clientCaptureId:"capture",stepKey:"unchanged",fingerprint:"unchanged-fingerprint"};
    expect(await updateMemory(db,"one","id",1,{title:input.title},unchanged))
      .toMatchObject({version:1,changed:false,replayed:false});
    expect(await updateMemory(db,"one","id",1,{title:input.title},unchanged))
      .toMatchObject({version:1,changed:false,replayed:true});
    expect((await db.prepare("SELECT * FROM outbox WHERE job_type='notes.index' AND user_id=?").bind("one").all()).results).toHaveLength(1);
    const edit={clientCaptureId:'capture',stepKey:'edit',fingerprint:'edit-fingerprint'};
    await updateMemory(db,'one','id',1,{title:'New title'},edit);
    await expect(updateMemory(db,'one','id',1,{title:'Stale'}, {...edit,stepKey:'stale'})).rejects.toThrow();
    const deletion={clientCaptureId:'capture',stepKey:'delete',fingerprint:'delete-fingerprint'};
    await deleteMemory(db,'one','id',2,deletion);
    expect(await deleteMemory(db,'one','id',2,deletion)).toMatchObject({replayed:true});
    expect(await getMemory(db,'one','id')).toBeNull();
    expect(await updateMemory(db,'one','id',1,{title:'New title'},edit)).toMatchObject({replayed:true,version:2});
    await expect(updateMemory(db,'one','id',1,{title:'New title'},{...edit,fingerprint:'different'})).rejects.toThrow();
    await expect(createMemory(db,'one','id',input,{...identity,stepKey:'new-create'})).rejects.toThrow();
    expect(await searchMemoryKeywords(db,'one','flower')).toHaveLength(0);
    expect((await db.prepare("SELECT * FROM outbox WHERE job_type='notes.index' AND user_id=?").bind('one').all()).results).toHaveLength(3);
  });
  it('replays a legacy mutation through the Notes alias and rejects changed arguments', async () => {
    const env = { DB: db } as Env;
    const args = { title: 'Legacy retry', content: 'Existing data', tags: ['migration'] };
    const first = await legacyDispatchMemory(env, 'one', 'legacy-capture', 'tool-0-0', '2026-01-01T00:00:00Z', 'memory_add', args);
    const retry = await dispatchMemory(env, 'one', 'legacy-capture', 'tool-0-0', '2026-01-01T00:00:00Z', 'note_add', args);
    expect(retry.response).toEqual(first.response);
    // Rollback to the pre-Notes dispatcher can still replay this legacy journal.
    const rollback = await legacyDispatchMemory(env, 'one', 'legacy-capture', 'tool-0-0', '2026-01-01T00:00:00Z', 'memory_add', args);
    expect(rollback.response).toEqual(first.response);
    expect(await searchMemoryKeywords(db, 'one', 'Legacy retry')).toHaveLength(1);
    await expect(dispatchMemory(env, 'one', 'legacy-capture', 'tool-0-0', '2026-01-01T00:00:00Z', 'note_add', {...args, content: 'Changed'})).rejects.toThrow();
  });
  it('serializes simultaneous retries and rejects a competing edit', async () => {
    const input={title:'Concurrent',content:'Value',tags:['Race'],recordedAt:'2026-01-02T00:00:00Z'};
    const identity={clientCaptureId:'concurrent',stepKey:'create',fingerprint:'same'};
    const creates=await Promise.all([createMemory(db,'one','race',input,identity),createMemory(db,'one','race',input,identity)]);
    expect(creates.map(x=>x.replayed).sort()).toEqual([false,true]);
    const edits=await Promise.allSettled([
      updateMemory(db,'one','race',1,{title:'First'},{clientCaptureId:'concurrent',stepKey:'first',fingerprint:'first'}),
      updateMemory(db,'one','race',1,{title:'Second'},{clientCaptureId:'concurrent',stepKey:'second',fingerprint:'second'}),
    ]);
    expect(edits.filter(x=>x.status==='fulfilled')).toHaveLength(1);
    expect(edits.filter(x=>x.status==='rejected')).toHaveLength(1);
    expect(await searchMemoryKeywords(db,'one','value',10,{tag:'missing'})).toHaveLength(0);
    expect(await searchMemoryKeywords(db,'one','value',10,{from:'2026-02-01T00:00:00.000Z'})).toHaveLength(0);
    expect(await searchMemoryKeywords(db,'one','value',10,{tag:'RACE'})).toHaveLength(1);
  });

});
