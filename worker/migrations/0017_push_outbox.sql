CREATE TABLE outbox_new (
  job_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  job_type TEXT NOT NULL CHECK(job_type IN ('notes.index','memory.index','memory.extract','memory.notify')),
  dedupe_key TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(length(payload_json) <= 16384),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','published','processing','completed','failed','cancelled')),
  publication_attempts INTEGER NOT NULL DEFAULT 0, processing_attempts INTEGER NOT NULL DEFAULT 0,
  recovery_attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER, lease_token TEXT, lease_expires_at INTEGER, checkpoint_json TEXT,
  last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER,
  UNIQUE(user_id, job_type, dedupe_key)
);
INSERT INTO outbox_new SELECT * FROM outbox;
DROP TABLE outbox;
ALTER TABLE outbox_new RENAME TO outbox;
CREATE INDEX outbox_due ON outbox(job_type,status,next_attempt_at,lease_expires_at);
CREATE TABLE memory_notification_candidates (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  capture_id TEXT NOT NULL, step_key TEXT NOT NULL, memory_id TEXT NOT NULL,
  PRIMARY KEY(user_id,capture_id,step_key)
);
CREATE TABLE memory_notification_events (
  event_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  capture_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  UNIQUE(user_id,capture_id)
);
CREATE INDEX memory_notification_events_expiry ON memory_notification_events(expires_at);
CREATE TABLE memory_notification_items (
  event_id TEXT NOT NULL REFERENCES memory_notification_events(event_id) ON DELETE CASCADE,
  memory_id TEXT NOT NULL, PRIMARY KEY(event_id,memory_id)
);
