CREATE TABLE IF NOT EXISTS mcp_grant_rotations (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
  old_grant_id TEXT NOT NULL,
  new_grant_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, connection_id, old_grant_id),
  CHECK (old_grant_id != new_grant_id)
);
