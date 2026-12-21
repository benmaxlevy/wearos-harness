import { describe, expect, it, vi } from 'vitest';
import { searchMemories } from '../src/memories/search';
import type { Env } from '../src/types/env';
vi.mock('../src/memories/repository', () => ({ searchMemoryKeywords: vi.fn(async () => [{ userId:'u', memoryId:'m', title:'Tea', content:'Green tea', tags:['drink'], createdAt:'2026-01-01', updatedAt:'2026-01-01', recordedAt:'2026-01-01', sourceCaptureId:null, version:1 }]), getMemory: vi.fn() }));
describe('memory search', () => {
  it('returns lexical results and reports degraded when vectors unavailable', async () => {
    const result = await searchMemories({ DB: {} as D1Database, GEMINI_API_KEY:'key' } as Env, 'u', 'tea');
    expect(result.degraded).toBe(true);
    expect(result.memories.map(m => m.memoryId)).toEqual(['m']);
  });
  it('applies tags and dates to lexical results', async () => {
    const result = await searchMemories({ DB: {} as D1Database, GEMINI_API_KEY:'key' } as Env, 'u', 'tea', { tags:['coffee'] });
    expect(result.memories).toEqual([]);
  });
});
