import { readdirSync, readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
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
 it('validates, persists, and preserves source provenance without leaking it into core profile',async()=>{
  await db.prepare('INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)').bind('three','three','2026-01-01','2026-01-01').run();
  await create(db,'three','src-null',{content:'legacy source omitted',core:false},key('src-null'));
  const nullRow=await db.prepare('SELECT source FROM assistant_memories WHERE user_id=? AND memory_id=?').bind('three','src-null').first<{source:string|null}>();
  expect(nullRow?.source).toBeNull();
  const mappedNull=await get(db,'three','src-null');
  expect(mappedNull?.source).toBeUndefined();
  expect('source' in mappedNull!).toBe(false);

  await expect(create(db,'three','src-bad',{content:'bad',core:false,source:'invalid' as never},key('src-bad'))).rejects.toThrow('Invalid assistant memory source');
  await expect(
   db.prepare('INSERT INTO assistant_memories(user_id,memory_id,content,is_core,created_at,updated_at,version,source) VALUES(?,?,?,?,?,?,?,?)')
    .bind('three','src-check','bad check',0,'2026-01-01','2026-01-01',1,'invalid').run()
  ).rejects.toThrow();

  await create(db,'three','src-auto',{content:'auto provenance fact',core:false,source:'auto'},key('src-auto'));
  expect((await get(db,'three','src-auto'))?.source).toBe('auto');
  await update(db,'three','src-auto',1,{content:'edited auto fact',core:true},key('src-auto-edit'));
  const updated=await get(db,'three','src-auto');
  expect(updated).toMatchObject({content:'edited auto fact',core:true,source:'auto',version:2});
  await update(db,'three','src-auto',2,{core:false},key('src-auto-unpin'));
  expect((await get(db,'three','src-auto'))?.source).toBe('auto');

  await update(db,'three','src-null',1,{content:'edited legacy fact'},key('src-null-edit'));
  expect((await get(db,'three','src-null'))?.source).toBeUndefined();
  expect(await getCoreProfile(db,'three')).not.toContain('auto');
 });
 it('applies migration 0014 cleanly onto 0001-0013 preserving existing rows with source IS NULL',async()=>{
  const migrationsDir=new URL('../migrations/',import.meta.url);
  const files=readdirSync(migrationsDir).filter(n=>n.endsWith('.sql')).sort();
  const pre=files.filter(n=>n<'0014_');
  expect(pre.at(-1)).toBe('0013_assistant_memory_import.sql');
  const mf=new Miniflare({workers:[{config:{name:'d1-0014-test',compatibilityDate:'2025-01-01',manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:'export default { fetch() { return new Response("ok"); } }'}}},env:{DB:{type:'d1',id:`mig-0014-${crypto.randomUUID()}`}}}}]});
  try{
   const migDb=(await mf.getD1Database('DB')) as unknown as D1Database;
   const runSql=async(file:string)=>{
    const stmts=readFileSync(new URL(file,migrationsDir),'utf8').split(';').map(s=>s.trim()).filter(Boolean);
    if(stmts.length) await migDb.batch(stmts.map(s=>migDb.prepare(s)));
   };
   for(const file of pre) await runSql(file);
   await migDb.prepare('INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)').bind('u1','sub1','2026-01-01','2026-01-01').run();
   await migDb.prepare('INSERT INTO assistant_memories(user_id,memory_id,content,is_core,created_at,updated_at,version) VALUES(?,?,?,?,?,?,?)').bind('u1','m-legacy','Pre-migration fact',0,'2026-01-01','2026-01-01',1).run();
   await runSql('0014_assistant_memory_source.sql');
   const raw=await migDb.prepare('SELECT content, source FROM assistant_memories WHERE user_id=? AND memory_id=?').bind('u1','m-legacy').first<{content:string;source:string|null}>();
   expect(raw).toEqual({content:'Pre-migration fact',source:null});
   const mapped=await get(migDb,'u1','m-legacy');
   expect(mapped?.source).toBeUndefined();
   expect('source' in mapped!).toBe(false);
   await expect(
    migDb.prepare('INSERT INTO assistant_memories(user_id,memory_id,content,is_core,created_at,updated_at,version,source) VALUES(?,?,?,?,?,?,?,?)')
     .bind('u1','m-bad','Invalid source',0,'2026-01-01','2026-01-01',1,'bogus').run()
   ).rejects.toThrow();
  }finally{await mf.dispose();}
 });

});
