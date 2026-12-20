import { afterEach, describe, expect, it, vi } from 'vitest';
import { embedMemoryDocument, embedMemoryQuery, memoryNamespace, memoryVectorId } from '../src/memory-provider';

afterEach(() => vi.unstubAllGlobals());
describe('memory embedding provider', () => {
  it('uses documented retrieval formatting and dimensions', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ embedding: { values: Array(768).fill(0.1) } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await embedMemoryQuery('key', 'my preference');
    await embedMemoryDocument('key', { title: 'Tea', content: 'Green', tags: ['drinks'] });
    const query = JSON.parse(fetchMock.mock.calls[0]![1].body);
    const doc = JSON.parse(fetchMock.mock.calls[1]![1].body);
    expect(query.content.parts[0].text).toBe('task: search result | query: my preference');
    expect(query.outputDimensionality).toBe(768);
    expect(doc.content.parts[0].text).toBe('title: Tea | text: Green\nTags: drinks');
  });
  it('rejects malformed embeddings and isolates vector IDs by user', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ embedding: { values: [1] } }))));
    await expect(embedMemoryQuery('key', 'test')).rejects.toThrow('Invalid embedding');
    expect(await memoryVectorId('a', 'x', 1)).not.toBe(await memoryVectorId('b', 'x', 1));
    expect(await memoryNamespace('a')).not.toBe(await memoryNamespace('b'));
    expect((await memoryVectorId('a', 'x', 1)).length).toBe(64);
  });
});
