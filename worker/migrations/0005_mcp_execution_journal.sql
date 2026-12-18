CREATE TABLE IF NOT EXISTS mcp_execution_invocations (
  invocation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_capture_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  connection_name TEXT NOT NULL,
  grant_id TEXT,
  catalog_revision INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  material_hash TEXT NOT NULL,
  arguments_json TEXT NOT NULL,
  is_read_only INTEGER NOT NULL DEFAULT 0 CHECK (is_read_only IN (0, 1)),
  local_approved INTEGER NOT NULL DEFAULT 0 CHECK (local_approved IN (0, 1)),
  approval_id TEXT,
  elicitation_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending_approval', 'claimed', 'completed', 'denied', 'cancelled', 'unknown_outcome', 'failed')),
  result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, client_capture_id, step_key),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_exec_approval_id
  ON mcp_execution_invocations(approval_id)
  WHERE approval_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_mcp_exec_user_conn_tool_status
  ON mcp_execution_invocations(user_id, connection_id, tool_name, status);

CREATE INDEX IF NOT EXISTS idx_mcp_exec_user_capture
  ON mcp_execution_invocations(user_id, client_capture_id);
