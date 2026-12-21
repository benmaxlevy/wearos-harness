export type AssistantMemory = {
  userId: string;
  memoryId: string;
  content: string;
  core: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
};

export type AssistantMemoryInput = {
  content: string;
  core: boolean;
};

export type BackgroundMemoryExtractionInput = {
  userId: string;
  clientCaptureId: string;
  transcript: string;
  expiresAt?: string;
};

export type BackgroundMemoryExtractionOutcome =
  | 'completed'
  | 'empty_transcript'
  | 'already_claimed'
  | 'missing_capture_state'
  | 'deleted_capture'
  | 'failed';

export type BackgroundMemoryExtractionResult = {
  outcome: BackgroundMemoryExtractionOutcome;
  savedCount: number;
  skippedCount: number;
  ambiguousCount: number;
  errorCount: number;
  promptTokenCount?: number;
  indexed: boolean;
};
