import type { Env } from '../types/env';
import { processTargetIndexWork } from '../index-work';
import { getMemory } from './repository';
import { upsertMemoryVector, deleteMemoryVector, memoryVectorId } from '../memory-provider';

export function processTargetIndexJob(env: Env, job: import('../types/outbox').OutboxJob, token: string) {
  return processTargetIndexWork(env, job, token, {leaseTable:'memory_index_leases', get:getMemory, upsert:upsertMemoryVector, remove:deleteMemoryVector, vectorId:memoryVectorId});
}
