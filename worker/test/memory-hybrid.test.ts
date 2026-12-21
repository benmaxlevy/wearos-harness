import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMockD1 } from './helpers/mockD1';
import { createMemory, deleteMemory, updateMemory } from '../src/memories/repository';
import { memoryNamespace, memoryVectorId } from '../src/memory-provider';
import { searchMemories } from '../src/memories/search';
import type { Env } from '../src/types/env';

describe('hybrid retrieval with canonical D1 records', () => {
  let db: D1Database; let dispose: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    ({ db, dispose } = await createMockD1());
    for (const user of ['alice', 'bob']) await db.prepare('INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)').bind(user,user,'2026-01-01','2026-01-01').run();
  });
  afterAll(async () => { await dispose?.(); });
  afterEach(() => vi.unstubAllGlobals());
  it('returns a semantic paraphrase while rejecting stale, deleted and foreign vectors', async () => {
    const identity = (stepKey: string) => ({clientCaptureId:'c',stepKey,fingerprint:stepKey});
    const input = (title: string, content: string) => ({title,content,tags:[],recordedAt:'2026-01-01T00:00:00Z'});
    await createMemory(db,'alice','valid',input('Morning beverage','I prefer green tea'),identity('valid'));
    await createMemory(db,'alice','stale',input('Old preference','Something old'),identity('stale'));
    await updateMemory(db,'alice','stale',1,{content:'Something new'},identity('edit'));
    await createMemory(db,'alice','deleted',input('Forgotten','Removed'),identity('deleted'));
    await deleteMemory(db,'alice','deleted',1,identity('delete'));
    await createMemory(db,'bob','foreign',input('Private','Not yours'),identity('foreign'));
    const match = async (user: string, id: string, version: number) => ({id:await memoryVectorId(user,id,version),score:0.99,metadata:{memoryId:id,version}});
    const matches = await Promise.all([match('alice','valid',1),match('alice','stale',1),match('alice','deleted',1),match('bob','foreign',1)]);
    const query = vi.fn(async (_values: number[], _options: VectorizeQueryOptions) => ({matches,count:matches.length}));
    vi.stubGlobal('fetch',vi.fn(async () => new Response(JSON.stringify({embedding:{values:Array(768).fill(0.1)}}))));
    const env = { DB: db, GEMINI_API_KEY:'key', MEMORY_VECTORS:{query} as unknown as Vectorize } as Env;
    const result = await searchMemories(env,'alice','favorite hot drink');
    expect(result.degraded).toBe(false);
    expect(result.memories.map(memory => memory.memoryId)).toEqual(['valid']);
    expect(query.mock.calls[0]?.[1]).toMatchObject({namespace:await memoryNamespace('alice')});
  });
});
