import type { AssistantMemory } from './assistant-memory';
import type { GeminiUsageMetadata } from './gemini';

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

export type GeminiExtractionResponse = {
  candidates?: {
    finishReason?: string;
    content?: {
      parts?: { text?: string; thought?: boolean }[];
    };
  }[];
  usageMetadata?: GeminiUsageMetadata;
};

export type ExtractedMemoryCandidate = {
  content: string;
  core: boolean;
};

export type ExtractionParseOptions = {
  maxCandidates?: number;
  maxCandidateLength?: number;
  maxRawResponseLength?: number;
};

export type StructuredMemoryExtractionOptions = ExtractionParseOptions & {
  systemInstruction: string;
  userText: string;
  tagName: string;
  extraTagsToEscape?: string[];
  userPromptPrefix?: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
};

export type StructuredMemoryExtractionResult = {
  candidates: ExtractedMemoryCandidate[];
  promptTokenCount?: number;
  candidatesTokenCount?: number;
};
