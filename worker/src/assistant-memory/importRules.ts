import type { MemoryImportErrorCode } from '../types/assistant-memory-import';

export const MAX_IMPORT_TEXT_LENGTH = 30000;
export const MAX_IMPORT_CANDIDATE_LENGTH = 2000;
export const MAX_IMPORT_CANDIDATES = 20;
export const MAX_IMPORT_RAW_RESPONSE_LENGTH = 100000;
export const MAX_IMPORT_SNAPSHOT_RECORDS = 1000;
export const MAX_IMPORT_SNAPSHOT_BYTES = 250000;
export const MAX_IMPORT_CONCURRENCY_PARAM_BYTES = 90000;

export class MemoryImportError extends Error {
  constructor(
    public readonly code: MemoryImportErrorCode,
    public readonly status: 400 | 404 | 409 | 502 | 503,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'MemoryImportError';
  }
}

export function normalizeMemoryText(text: string): string {
  return text.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function tokenizeMemoryText(text: string): string[] {
  return normalizeMemoryText(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function estimateCoreTokens(content: string): number {
  return Math.ceil(new TextEncoder().encode(content).length / 3) + 4;
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}
