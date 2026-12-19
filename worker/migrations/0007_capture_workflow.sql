CREATE TABLE capture_state (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  client_capture_id TEXT NOT NULL,
  capture_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  search_nonreplayable INTEGER NOT NULL DEFAULT 0 CHECK (search_nonreplayable IN (0, 1)),
  search_block_json TEXT,
  response_json TEXT,
  response_status INTEGER,
  in_flight_until TEXT,
  lease_token TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (user_id, client_capture_id)
);
CREATE INDEX idx_capture_state_expires_at ON capture_state(expires_at);

CREATE TABLE capture_journal_steps (
  user_id TEXT NOT NULL,
  client_capture_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (user_id, client_capture_id, step_key),
  FOREIGN KEY (user_id, client_capture_id) REFERENCES capture_state(user_id, client_capture_id) ON DELETE CASCADE
);
CREATE INDEX idx_capture_steps_expires_at ON capture_journal_steps(expires_at);

CREATE TABLE mcp_invocation_approvals (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  client_capture_id TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  invocation_id TEXT NOT NULL REFERENCES mcp_execution_invocations(invocation_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, approval_id)
);
CREATE INDEX idx_mcp_invocation_approvals_capture ON mcp_invocation_approvals(user_id, client_capture_id);
