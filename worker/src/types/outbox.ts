export type OutboxJobType = 'notes.index' | 'memory.index' | 'memory.extract' | 'memory.notify';
export type OutboxStatus = 'pending' | 'published' | 'processing' | 'completed' | 'failed' | 'cancelled';
export type IndexOutboxPayload = { memoryId: string; version: number; operation: 'upsert' | 'delete' };
export type IndexOutboxCheckpoint = { submittedAt: string; mutationId: string | null; phase?: 'submit' | 'verify'; nextVersion?: number };
export type OutboxPayload = { eventId: string } | IndexOutboxPayload | { captureId: string; threadId?: string; transcript?: string };
export type OutboxMessage = { jobId: string };
export type OutboxJob = {
  job_id: string; user_id: string; job_type: OutboxJobType; dedupe_key: string;
  payload_json: string; status: OutboxStatus; publication_attempts: number;
  processing_attempts: number; recovery_attempts: number; next_attempt_at: number;
  published_at: number | null; lease_token: string | null; lease_expires_at: number | null;
  checkpoint_json: string | null; last_error: string | null; created_at: number;
  updated_at: number; completed_at: number | null;
};
export type OutboxOutcome = { status: 'completed' | 'cancelled' } | { status: 'retry'; delaySeconds: number; reason: string; progress?: boolean; deferred?: boolean; terminal?: boolean };
