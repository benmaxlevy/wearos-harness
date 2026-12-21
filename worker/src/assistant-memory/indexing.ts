import type { Env } from '../types/env';
import { processIndexWork } from '../index-work';
import { getAssistantMemory } from './repository';
import { upsertAssistantMemoryVector, deleteAssistantMemoryVector, assistantMemoryVectorId } from '../memory-provider';

export function processAssistantMemoryIndexWork(env: Env, limit = 25): Promise<void> {
  return processIndexWork(env, limit, {workTable:'assistant_memory_index_work', leaseTable:'assistant_memory_index_leases', get:getAssistantMemory, upsert:upsertAssistantMemoryVector, remove:deleteAssistantMemoryVector, vectorId:assistantMemoryVectorId});
}
