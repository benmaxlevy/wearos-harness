import type { Env } from '../types/env';
import { processIndexWork } from '../index-work';
import { getMemory } from './repository';
import { upsertMemoryVector, deleteMemoryVector, memoryVectorId } from '../memory-provider';

export function processMemoryIndexWork(env: Env, limit = 25): Promise<void> {
  return processIndexWork(env, limit, {workTable:'memory_index_work', leaseTable:'memory_index_leases', get:getMemory, upsert:upsertMemoryVector, remove:deleteMemoryVector, vectorId:memoryVectorId});
}
