CREATE TABLE memories (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  memory_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  source_capture_id TEXT,
  version INTEGER NOT NULL CHECK(version > 0),
  PRIMARY KEY(user_id, memory_id)
);
CREATE INDEX idx_memories_chronological ON memories(user_id, recorded_at DESC, memory_id DESC);
CREATE TABLE memory_tags (
  user_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  normalized TEXT NOT NULL,
  label TEXT NOT NULL,
  PRIMARY KEY(user_id, memory_id, normalized),
  FOREIGN KEY(user_id, memory_id) REFERENCES memories(user_id, memory_id) ON DELETE CASCADE
);
CREATE INDEX idx_memory_tags_lookup ON memory_tags(user_id, normalized, memory_id);
CREATE TABLE memory_mutation_replay (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  client_capture_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  operation TEXT NOT NULL,
  claim_token TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY(user_id, client_capture_id, step_key)
);
CREATE INDEX idx_memory_replay_memory ON memory_mutation_replay(user_id, memory_id);
CREATE TABLE memory_index_work (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  memory_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('upsert','delete')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  PRIMARY KEY(user_id, memory_id, version)
);
CREATE INDEX idx_memory_index_work_due ON memory_index_work(next_attempt_at);
CREATE VIRTUAL TABLE memory_fts USING fts5(user_id UNINDEXED, memory_id UNINDEXED, title, content, tags);
