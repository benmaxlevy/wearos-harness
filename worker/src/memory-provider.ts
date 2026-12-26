import type { Memory } from './types/memories';

const MODEL = 'gemini-embedding-2';
const DIMENSIONS = 768;

/** Hash the user and memory IDs because Vectorize deletion is global by ID. */
async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}
export async function memoryNamespace(userId: string): Promise<string> {
  return await digest(JSON.stringify(userId));
}
export async function memoryVectorId(userId: string, memoryId: string, version: number): Promise<string> {
  return await digest(JSON.stringify([userId, memoryId, version]));
}

async function embed(apiKey: string, text: string, transport: typeof fetch = fetch): Promise<number[]> {
  const response = await transport(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:embedContent`, {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({ model: `models/${MODEL}`, content: { parts: [{ text }] }, outputDimensionality: DIMENSIONS }),
  });
  if (!response.ok) throw new Error(`Embedding request failed (${response.status})`);
  const data = await response.json() as { embedding?: { values?: unknown } };
  const values = data.embedding?.values;
  if (!Array.isArray(values) || values.length !== DIMENSIONS || !values.every(v => typeof v === 'number' && Number.isFinite(v))) {
    throw new Error('Invalid embedding response');
  }
  return values as number[];
}
export function embedMemoryQuery(apiKey: string, query: string, transport?: typeof fetch): Promise<number[]> {
  return embed(apiKey, `task: search result | query: ${query}`, transport);
}
export function embedMemoryDocument(apiKey: string, memory: Pick<Memory, 'title' | 'content' | 'tags'>): Promise<number[]> {
  return embed(apiKey, `title: ${memory.title || 'none'} | text: ${memory.content}\nTags: ${memory.tags.join(', ')}`);
}
export async function upsertMemoryVector(index: Vectorize, apiKey: string, memory: Memory): Promise<string> {
  const values = await embedMemoryDocument(apiKey, memory);
  return (await index.upsert([{ id: await memoryVectorId(memory.userId, memory.memoryId, memory.version), namespace: await memoryNamespace(memory.userId), values, metadata: { memoryId: memory.memoryId, version: memory.version } }])).mutationId;
}
export async function deleteMemoryVector(index: Vectorize, userId: string, memoryId: string, versions: number[]): Promise<string | null> {
  return versions.length ? (await index.deleteByIds(await Promise.all(versions.map(version => memoryVectorId(userId, memoryId, version))))).mutationId : null;
}
export async function queryMemoryVectors(index: Vectorize, apiKey: string, userId: string, query: string, topK = 50, transport?: typeof fetch): Promise<VectorizeMatches> {
  const values = await embedMemoryQuery(apiKey, query, transport);
  return index.query(values, { namespace: await memoryNamespace(userId), topK: Math.min(50, Math.max(1, topK)), returnMetadata: 'all' });
}

/** Assistant memories use a distinct domain for both namespaces and global vector IDs. */
export async function assistantMemoryNamespace(userId: string): Promise<string> {
  return digest(JSON.stringify(['assistant-memory', userId]));
}
export async function assistantMemoryVectorId(userId: string, memoryId: string, version: number): Promise<string> {
  return digest(JSON.stringify(['assistant-memory', userId, memoryId, version]));
}
export async function upsertAssistantMemoryVector(index: Vectorize, apiKey: string, memory: {userId: string; memoryId: string; version: number; content: string}): Promise<string> {
  const values = await embed(apiKey, `text: ${memory.content}`);
  return (await index.upsert([{ id: await assistantMemoryVectorId(memory.userId, memory.memoryId, memory.version), namespace: await assistantMemoryNamespace(memory.userId), values, metadata: { memoryId: memory.memoryId, version: memory.version, type: 'assistant-memory' } }])).mutationId;
}
export async function deleteAssistantMemoryVector(index: Vectorize, userId: string, memoryId: string, versions: number[]): Promise<string | null> {
  return versions.length ? (await index.deleteByIds(await Promise.all(versions.map(version => assistantMemoryVectorId(userId, memoryId, version))))).mutationId : null;
}
export async function queryAssistantMemoryVectors(index: Vectorize, apiKey: string, userId: string, query: string, topK = 50, transport?: typeof fetch): Promise<VectorizeMatches> {
  return index.query(await embedMemoryQuery(apiKey, query, transport), { namespace: await assistantMemoryNamespace(userId), topK: Math.min(50, Math.max(1, topK)), returnMetadata: 'all' });
}
