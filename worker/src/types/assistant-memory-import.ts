import type { AssistantMemory } from './assistant-memory';

export type MemoryImportErrorCode =
  | 'invalid_input'
  | 'invalid_response'
  | 'not_found'
  | 'duplicate_candidate'
  | 'duplicate_existing'
  | 'invalid_replacement'
  | 'core_capacity_exceeded'
  | 'snapshot_changed'
  | 'already_confirmed'
  | 'too_many_memories'
  | 'upstream_error'
  | 'internal_error';

export type ImportCandidate = {
  id: string;
  content: string;
  core: boolean;
};

export type ImportRow = ImportCandidate & {
  discard: boolean;
  replace?: { memoryId: string; version: number };
};

export type ImportReview = {
  reviewId: string;
  candidates: ImportCandidate[];
  existing: AssistantMemory[];
  completedCount?: number;
};

export type ImportResult = {
  saved: { memoryId: string; version: number }[];
};

export type StoredImportReview = {
  candidates: string;
  snapshot: string;
  fingerprint: string | null;
  result: string | null;
};
