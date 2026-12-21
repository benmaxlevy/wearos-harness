import { expect, it } from 'vitest';
import { createMockD1 } from './helpers/mockD1';
import { processAssistantMemoryIndexWork } from '../src/assistant-memory/indexing';
import { searchAssistantMemories } from '../src/assistant-memory/search';
import { assistantMemoryNamespace, assistantMemoryVectorId, memoryNamespace, memoryVectorId } from '../src/memory-provider';
import type { Env } from '../src/types/env';
it('isolates vector domains and falls back to lexical results', async () => {
  expect(await assistantMemoryNamespace('u')).not.toBe(await memoryNamespace('u'));
  expect(await assistantMemoryNamespace('u')).not.toBe(await assistantMemoryNamespace('v'));
  expect(await assistantMemoryVectorId('u','id',1)).not.toBe(await memoryVectorId('u','id',1));
  const {db,dispose} = await createMockD1();
  try {
    await db.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('u','u','2026','2026')").run();
    await db.prepare("INSERT INTO assistant_memories(user_id,memory_id,content,is_core,created_at,updated_at,version) VALUES ('u','id','green tea',0,'2026','2026',1)").run();
    await db.prepare("INSERT INTO assistant_memory_fts(user_id,memory_id,content) VALUES('u','id','green tea')").run();
    const result = await searchAssistantMemories({DB:db} as Env,'u','green');
    expect(result.degraded).toBe(true);
    expect(result.memories.map(m => m.memoryId)).toEqual(['id']);
    await db.prepare("INSERT INTO assistant_memory_index_work(user_id,memory_id,version,operation,next_attempt_at) VALUES('u','id',1,'upsert','2000')").run();
    await processAssistantMemoryIndexWork({DB:db,MEMORY_VECTORS:{} as Vectorize} as Env);
    expect((await db.prepare('SELECT attempts FROM assistant_memory_index_work').first<{attempts:number}>())?.attempts).toBe(1);
  } finally { await dispose(); }
});

it('rejects stale, deleted, foreign and wrong-type vector matches', async () => {
  const {db,dispose} = await createMockD1();
  const {vi} = await import('vitest');
  try {
    for (const user of ['u','v']) await db.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)").bind(user,user,'2026','2026').run();
    for (const [user,id,version] of [['u','valid',1],['u','stale',2],['v','foreign',1]] as const) await db.prepare('INSERT INTO assistant_memories(user_id,memory_id,content,is_core,created_at,updated_at,version) VALUES(?,?,?,?,?,?,?)').bind(user,id,'content',0,'2026','2026',version).run();
    const match = async (user:string,id:string,version:number,type='assistant-memory') => ({id:await assistantMemoryVectorId(user,id,version),score:1,metadata:{memoryId:id,version,type}});
    const matches = await Promise.all([match('u','valid',1),match('u','stale',1),match('u','deleted',1),match('v','foreign',1),match('u','valid',1,'note')]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({embedding:{values:Array(768).fill(0.1)}}))));
    const query = vi.fn(async () => ({matches,count:matches.length}));
    const result = await searchAssistantMemories({DB:db,GEMINI_API_KEY:'key',MEMORY_VECTORS:{query} as unknown as Vectorize} as Env,'u','unmatched');
    expect(result.memories.map(m => m.memoryId)).toEqual(['valid']);
    expect(result.degraded).toBe(false);
  } finally { vi.unstubAllGlobals(); await dispose(); }
});

it('retries failures and processes a newer version and deletion after submission', async () => {
  const {db,dispose} = await createMockD1();
  const {vi} = await import('vitest');
  const vectors = new Map<string, VectorizeVector>();
  const index = {upsert: async (items:VectorizeVector[]) => {items.forEach(item => vectors.set(item.id,item)); return {mutationId:'m'};}, deleteByIds: async (ids:string[]) => {ids.forEach(id => vectors.delete(id)); return {mutationId:'m'};}, describe: async () => ({processedUpToMutation:'m'}), getByIds: async (ids:string[]) => ids.flatMap(id => vectors.has(id) ? [vectors.get(id)!] : [])} as unknown as Vectorize;
  const env = {DB:db,GEMINI_API_KEY:'key',MEMORY_VECTORS:index} as Env;
  const due = async () => { await db.prepare("UPDATE assistant_memory_index_work SET next_attempt_at='2000'").run(); };
  try {
    await db.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('u','u','2026','2026')").run();
    await db.prepare("INSERT INTO assistant_memories(user_id,memory_id,content,is_core,created_at,updated_at,version) VALUES('u','id','tea',0,'2026','2026',1)").run();
    await db.prepare("INSERT INTO assistant_memory_index_work(user_id,memory_id,version,operation,next_attempt_at) VALUES('u','id',1,'upsert','2000')").run();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('offline')).mockImplementation(async () => new Response(JSON.stringify({embedding:{values:Array(768).fill(0.1)}}))));
    await processAssistantMemoryIndexWork(env);
    expect((await db.prepare('SELECT attempts FROM assistant_memory_index_work').first<{attempts:number}>())?.attempts).toBe(1);
    await due(); await processAssistantMemoryIndexWork(env);
    expect(vectors.has(await assistantMemoryVectorId('u','id',1))).toBe(true);
    await db.prepare("UPDATE assistant_memories SET version=2 WHERE memory_id='id'").run();
    await db.prepare("INSERT INTO assistant_memory_index_work(user_id,memory_id,version,operation,next_attempt_at) VALUES('u','id',2,'upsert','2000')").run();
    await processAssistantMemoryIndexWork(env);
    expect(vectors.has(await assistantMemoryVectorId('u','id',1))).toBe(false);
    expect(vectors.has(await assistantMemoryVectorId('u','id',2))).toBe(true);
    await db.prepare("DELETE FROM assistant_memories WHERE memory_id='id'").run();
    await db.prepare("INSERT INTO assistant_memory_index_work(user_id,memory_id,version,operation,next_attempt_at) VALUES('u','id',3,'delete','2000')").run();
    await processAssistantMemoryIndexWork(env); await due(); await processAssistantMemoryIndexWork(env);
    expect(vectors.size).toBe(0);
    expect((await db.prepare('SELECT * FROM assistant_memory_index_work').all()).results).toHaveLength(0);
  } finally { vi.unstubAllGlobals(); await dispose(); }
});
