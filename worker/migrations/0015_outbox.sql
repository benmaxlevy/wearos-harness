-- Durable queue intent. Identity is retained after completion for replay protection.
CREATE TABLE outbox (
  job_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  job_type TEXT NOT NULL CHECK(job_type IN ('notes.index','memory.index','memory.extract')),
  dedupe_key TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(length(payload_json) <= 16384),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','published','processing','completed','failed','cancelled')),
  publication_attempts INTEGER NOT NULL DEFAULT 0, processing_attempts INTEGER NOT NULL DEFAULT 0,
  recovery_attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER, lease_token TEXT, lease_expires_at INTEGER, checkpoint_json TEXT,
  last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER,
  UNIQUE(user_id, job_type, dedupe_key)
);
CREATE INDEX outbox_due ON outbox(job_type, status, next_attempt_at, lease_expires_at);
ALTER TABLE capture_state ADD COLUMN extraction_transcript TEXT;
