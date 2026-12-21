import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMockD1 } from './helpers/mockD1';
import { createAssistantMemory as create, updateAssistantMemory as update, deleteAssistantMemory as remove, getAssistantMemory as get, getCoreProfile, searchAssistantMemoryKeywords as search } from '../src/assistant-memory/repository';
import { createMemory } from '../src/memories/repository';
const key=(stepKey:string)=>({clientCaptureId:'capture',stepKey,fingerprint:stepKey});
describe('assistant memory repository',()=>{
 let db:D1Database; let dispose:()=>Promise<void>;
 beforeAll(async()=>{({db,dispose}=await createMockD1()); for(const id of ['one','two']) await db.prepare('INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)').bind(id,id,'2026-01-01','2026-01-01').run();});
 afterAll(async()=>{await dispose?.();});
 it('isolates notes and users, replays, and removes lexical entries',async()=>{
  await createMemory(db,'one','note',{title:'Orchid note',content:'orchid private note',tags:[],recordedAt:'2026-01-01'},key('note'));
  const input={content:'orchid preference',core:true};
  expect(await create(db,'one','id',input,key('create'))).toMatchObject({version:1,replayed:false});
  expect(await create(db,'one','id',input,key('create'))).toMatchObject({version:1,replayed:true});
  await expect(create(db,'one','id',input,{...key('create'),fingerprint:'changed'})).rejects.toThrow('identity conflict');
  expect(await get(db,'two','id')).toBeNull();
  expect(await search(db,'two','orchid')).toHaveLength(0);
  expect((await search(db,'one','orchid')).map(x=>x.memoryId)).toEqual(['id']);
  expect(await getCoreProfile(db,'one')).toBe('orchid preference');
  await update(db,'one','id',1,{content:'violet'},key('edit'));
  await expect(update(db,'one','id',1,{content:'stale'},key('stale'))).rejects.toThrow('version conflict');
  await remove(db,'one','id',2,key('delete'));
  expect(await remove(db,'one','id',2,key('delete'))).toMatchObject({replayed:true});
  expect(await search(db,'one','violet')).toHaveLength(0);
  expect(await getCoreProfile(db,'one')).toBe('');
  await expect(create(db,'one','id',input,key('recreate'))).rejects.toThrow();
 });
 it('enforces capacity atomically for concurrent adds and pins',async()=>{
  const results=await Promise.allSettled(['a','b'].map(id=>create(db,'two',id,{content:'x'.repeat(800),core:true},key(id))));
  expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  expect(results.filter(r=>r.status==='rejected')).toHaveLength(1);
  await create(db,'two','unpinned',{content:'y'.repeat(800),core:false},key('unpinned'));
  await expect(update(db,'two','unpinned',1,{core:true},key('pin'))).rejects.toThrow('Core profile exceeds');
  expect(new TextEncoder().encode(await getCoreProfile(db,'two')).length).toBeLessThanOrEqual(1500);
 });
 it('counts UTF-8 bytes in the core profile estimate',async()=>{
  await create(db,'one','unicode',{content:'é'.repeat(744),core:true},key('unicode'));
  await expect(create(db,'one','too-large',{content:'é',core:true},key('too-large'))).rejects.toThrow('Core profile exceeds');
  expect(await search(db,'one','é'.repeat(744))).toHaveLength(1);

 });

});
