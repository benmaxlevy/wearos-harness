import type { Env } from '../types/env';
import { processTargetIndexWork } from '../index-work';
import { getAssistantMemory } from './repository';
import { upsertAssistantMemoryVector, deleteAssistantMemoryVector, assistantMemoryVectorId } from '../memory-provider';

export function processTargetIndexJob(env: Env, job: import('../types/outbox').OutboxJob, token: string) {
  return processTargetIndexWork(env, job, token, {leaseTable:'assistant_memory_index_leases', get:getAssistantMemory, upsert:upsertAssistantMemoryVector, remove:deleteAssistantMemoryVector, vectorId:assistantMemoryVectorId});
}
