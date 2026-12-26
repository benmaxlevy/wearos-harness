import type { Env } from '../types/env';
import { assistantMemoryVectorId, queryAssistantMemoryVectors } from '../memory-provider';
import { getAssistantMemory, searchAssistantMemoryKeywords } from './repository';

/** Search canonical assistant memories, using lexical results when the vector service is unavailable. */
export async function searchAssistantMemories(env: Env, userId: string, query: string, limit = 20) {
  limit = Math.min(100, Math.max(1, limit));
  const vectors = query.trim() && env.MEMORY_VECTORS
    ? queryAssistantMemoryVectors(env.MEMORY_VECTORS, env.GEMINI_API_KEY, userId, query, 50, env.captureFetch).catch(() => null)
    : Promise.resolve(null);
  const lexical = await searchAssistantMemoryKeywords(env.DB, userId, query, 200);
  type Memory = NonNullable<Awaited<ReturnType<typeof getAssistantMemory>>>;
  const ranked = new Map<string, {memory: Memory; score: number}>();
  lexical.forEach((memory, index) => ranked.set(memory.memoryId, { memory, score: 1 / (61 + index) }));
  const matches = await vectors;
  const semanticIds = new Set<string>();
  if (matches) {
    const candidates = await Promise.all(matches.matches.map(async (match, index) => {
      const id = match.metadata?.memoryId;
      const version = match.metadata?.version;
      if (match.metadata?.type !== 'assistant-memory' || typeof id !== 'string' || typeof version !== 'number' ||
          match.id !== await assistantMemoryVectorId(userId, id, version)) return null;
      const memory = await getAssistantMemory(env.DB, userId, id);
      if (!memory || memory.version !== version) return null;
      if (typeof match.score === "number" && match.score >= 0.8) semanticIds.add(memory.memoryId);
      return {memory, score: 1 / (61 + index)};
    }));
    for (const candidate of candidates) {
      if (!candidate) continue;
      const old = ranked.get(candidate.memory.memoryId);
      ranked.set(candidate.memory.memoryId, {memory: candidate.memory, score: (old?.score ?? 0) + candidate.score});
    }
  }
  return {
    memories: [...ranked.values()].sort((a, b) => b.score - a.score || b.memory.updatedAt.localeCompare(a.memory.updatedAt) || b.memory.memoryId.localeCompare(a.memory.memoryId)).slice(0, limit).map(entry => entry.memory),
    degraded: Boolean(query.trim() && !matches),
    semanticCandidateIds: [...semanticIds],
  };
}
