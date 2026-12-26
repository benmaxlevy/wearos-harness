import type { Env } from "../types/env";
import type { Memory, MemorySearchOptions, MemorySearchResult } from "../types/memories";
import { queryMemoryVectors, memoryVectorId } from "../memory-provider";
import { getMemory, searchMemoryKeywords } from "./repository";

type RankedMemory = { memory: Memory; score: number };

/** Canonical D1 records are the authority, including for every vector match. */
export async function searchMemories(
  env: Env, userId: string, query: string, options: MemorySearchOptions = {},
): Promise<MemorySearchResult> {
  const limit = Math.min(100, Math.max(1, options.limit ?? 20));
  const tags = (options.tags ?? []).map(tag => tag.trim().toLocaleLowerCase("en-US")).filter(Boolean);
  const eligible = (memory: Memory) =>
    (!options.from || memory.recordedAt >= options.from) &&
    (!options.to || memory.recordedAt <= options.to) &&
    tags.every(tag => memory.tags.some(value => value.toLocaleLowerCase("en-US") === tag));

  const vectorPromise = query.trim() && env.MEMORY_VECTORS
    ? queryMemoryVectors(env.MEMORY_VECTORS, env.GEMINI_API_KEY, userId, query, 50, env.captureFetch).catch(() => null)
    : Promise.resolve(null);
  const lexical = (await searchMemoryKeywords(env.DB, userId, query, 200, {
    tags, from: options.from, to: options.to,
  })).filter(eligible);
  const ranked = new Map<string, RankedMemory>();
  lexical.forEach((memory, index) => ranked.set(memory.memoryId, { memory, score: 1 / (61 + index) }));

  const matches = await vectorPromise;
  const degraded = Boolean(query.trim() && !matches);
  if (matches) {
    const candidates = await Promise.all(matches.matches.map(async (match, index) => {
      const id = match.metadata?.memoryId;
      const version = match.metadata?.version;
      if (typeof id !== "string" || typeof version !== "number" ||
          match.id !== await memoryVectorId(userId, id, version)) return null;
      const memory = await getMemory(env.DB, userId, id);
      if (!memory || memory.version !== version || !eligible(memory)) return null;
      return { memory, score: 1 / (61 + index) };
    }));
    for (const candidate of candidates) {
      if (!candidate) continue;
      const { memory, score } = candidate;
      const old = ranked.get(memory.memoryId);
      ranked.set(memory.memoryId, { memory, score: (old?.score ?? 0) + score });
    }
  }
  return {
    memories: [...ranked.values()]
      .sort((a, b) => b.score - a.score ||
        b.memory.recordedAt.localeCompare(a.memory.recordedAt) ||
        b.memory.memoryId.localeCompare(a.memory.memoryId))
      .slice(0, limit)
      .map(entry => entry.memory),
    degraded,
  };
}
