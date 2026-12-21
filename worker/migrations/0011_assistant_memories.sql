-- Notes retain their existing tables, IDs and indexes.
CREATE TABLE assistant_memories (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  memory_id TEXT NOT NULL,
  content TEXT NOT NULL,
  is_core INTEGER NOT NULL DEFAULT 0 CHECK(is_core IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  PRIMARY KEY(user_id, memory_id)
);
CREATE VIRTUAL TABLE assistant_memory_fts USING fts5(user_id UNINDEXED, memory_id UNINDEXED, content);
CREATE TABLE assistant_memory_index_work (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  memory_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('upsert','delete')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  submitted_at TEXT,
  mutation_id TEXT,
  PRIMARY KEY(user_id, memory_id, version)
);
CREATE INDEX idx_assistant_memory_work_due ON assistant_memory_index_work(next_attempt_at);
CREATE TABLE assistant_memory_index_leases (
  user_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  token TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY(user_id, memory_id)
);
CREATE TABLE assistant_memory_mutation_replay (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  client_capture_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  operation TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  claim_token TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY(user_id, client_capture_id, step_key)
);
CREATE INDEX idx_assistant_memory_replay_memory ON assistant_memory_mutation_replay(user_id, memory_id);
