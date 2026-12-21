CREATE TABLE memory_index_leases (
  user_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  token TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY(user_id, memory_id)
);

ALTER TABLE memory_index_work ADD COLUMN submitted_at TEXT;
ALTER TABLE memory_index_work ADD COLUMN mutation_id TEXT;
