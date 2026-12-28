-- Additive encrypted-at-rest v2 schema for MCP integrations (WKR-096).
-- Legacy v1 tables remain intact until migration verification and cutover.
-- Keep comments free of semicolons so the D1 migration test splitter executes cleanly.

-- Plaintext exceptions for oauth_profiles_v2:
--   id, user_id: routing keys, uniqueness, and FK integrity
--   credentials_key_version: identifies which keyring entry decrypts credentials_ciphertext
--   created_at, updated_at: deterministic sort order and housekeeping
CREATE TABLE IF NOT EXISTS oauth_profiles_v2 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  credentials_key_version TEXT NOT NULL,
  credentials_ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_oauth_profiles_v2_user_id
  ON oauth_profiles_v2(user_id, updated_at DESC, id);

-- Plaintext exceptions for mcp_connections_v2:
--   id, user_id, oauth_profile_id, active_grant_id: routing keys and FK integrity
--   auth_mode, status, enabled: indexed state filtering and access control checks
--   catalog_revision, catalog_fetched_at: optimistic concurrency and freshness checks
--   metadata_key_version: identifies which keyring entry decrypts metadata_ciphertext
--   created_at, updated_at: deterministic sort order and housekeeping
CREATE TABLE IF NOT EXISTS mcp_connections_v2 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  auth_mode TEXT NOT NULL CHECK (auth_mode IN ('auto', 'none', 'token', 'oauth')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'authorization_required', 'connected', 'unavailable', 'disabled', 'error')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  oauth_profile_id TEXT,
  active_grant_id TEXT,
  catalog_revision INTEGER NOT NULL DEFAULT 0,
  catalog_fetched_at TEXT,
  metadata_key_version TEXT NOT NULL,
  metadata_ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, oauth_profile_id) REFERENCES oauth_profiles_v2(user_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_mcp_connections_v2_user_id
  ON mcp_connections_v2(user_id, updated_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_v2_oauth_profile_id
  ON mcp_connections_v2(oauth_profile_id);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_v2_active_grant_id
  ON mcp_connections_v2(active_grant_id);

-- Plaintext exceptions for mcp_connection_secrets_v2:
--   grant_id, connection_id, user_id: routing keys and FK integrity
--   kind: discriminates token vs oauth grant lifecycle without decrypting
--   key_version: identifies which keyring entry decrypts ciphertext
--   expires_at, revoked_at: active grant filtering and expiry sweeps
--   created_at, updated_at: deterministic sort order and housekeeping
CREATE TABLE IF NOT EXISTS mcp_connection_secrets_v2 (
  grant_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('token', 'oauth')),
  key_version TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, connection_id) REFERENCES mcp_connections_v2(user_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_mcp_connection_secrets_v2_conn
  ON mcp_connection_secrets_v2(user_id, connection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_connection_secrets_v2_active
  ON mcp_connection_secrets_v2(user_id, connection_id, revoked_at);

-- Plaintext exceptions for mcp_oauth_transactions_v2:
--   id, user_id, session_id, connection_id: routing keys, session binding, and FK integrity
--   state_hash: one-way SHA-256 hash for OAuth callback lookup without storing raw state
--   key_version: identifies which keyring entry decrypts pkce_ciphertext
--   expires_at, consumed_at, created_at: replay protection and expiry cleanup
CREATE TABLE IF NOT EXISTS mcp_oauth_transactions_v2 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  state_hash TEXT NOT NULL UNIQUE,
  key_version TEXT NOT NULL,
  pkce_ciphertext TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, connection_id) REFERENCES mcp_connections_v2(user_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_mcp_oauth_transactions_v2_expires_at
  ON mcp_oauth_transactions_v2(expires_at);
CREATE INDEX IF NOT EXISTS idx_mcp_oauth_transactions_v2_connection
  ON mcp_oauth_transactions_v2(user_id, connection_id);

-- Plaintext exceptions for mcp_connection_tools_v2:
--   tool_id: opaque server-generated ID (tol_uuid) hiding remote tool names from DB indexes
--   user_id, connection_id: scoping keys and FK integrity
--   material_hash: opaque hash used to detect tool schema/definition changes across syncs
--   catalog_revision, permission, present_in_catalog: catalog filtering and policy enforcement
--   key_version: identifies which keyring entry decrypts tool_ciphertext
--   updated_at: housekeeping and cache validation
CREATE TABLE IF NOT EXISTS mcp_connection_tools_v2 (
  tool_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  material_hash TEXT NOT NULL,
  catalog_revision INTEGER NOT NULL,
  permission TEXT NOT NULL DEFAULT 'ask' CHECK (permission IN ('deny', 'ask', 'allow')),
  present_in_catalog INTEGER NOT NULL DEFAULT 1 CHECK (present_in_catalog IN (0, 1)),
  key_version TEXT NOT NULL,
  tool_ciphertext TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, connection_id, tool_id),
  UNIQUE (tool_id),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, connection_id) REFERENCES mcp_connections_v2(user_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_mcp_connection_tools_v2_conn
  ON mcp_connection_tools_v2(user_id, connection_id, present_in_catalog, tool_id);
CREATE INDEX IF NOT EXISTS idx_mcp_connection_tools_v2_permission
  ON mcp_connection_tools_v2(user_id, connection_id, permission);

-- Plaintext exceptions for mcp_execution_invocations_v2:
--   invocation_id, user_id, client_capture_id, step_key: idempotency and capture scoping
--   connection_id, grant_id, tool_id: opaque IDs for invalidation and status lookups
--   catalog_revision, material_hash: detects drift between approval and execution
--   is_read_only, local_approved, approval_id, status: atomic approval claim and state machine
--   key_version: identifies which keyring entry decrypts payload_ciphertext
--   created_at, updated_at: ordering and housekeeping
CREATE TABLE IF NOT EXISTS mcp_execution_invocations_v2 (
  invocation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_capture_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  grant_id TEXT,
  catalog_revision INTEGER NOT NULL,
  tool_id TEXT NOT NULL,
  material_hash TEXT NOT NULL,
  is_read_only INTEGER NOT NULL DEFAULT 0 CHECK (is_read_only IN (0, 1)),
  local_approved INTEGER NOT NULL DEFAULT 0 CHECK (local_approved IN (0, 1)),
  approval_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending_approval', 'claimed', 'completed', 'denied', 'cancelled', 'unknown_outcome', 'failed')),
  key_version TEXT NOT NULL,
  payload_ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, client_capture_id, step_key),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_exec_v2_approval_id
  ON mcp_execution_invocations_v2(approval_id)
  WHERE approval_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mcp_exec_v2_user_conn_tool_status
  ON mcp_execution_invocations_v2(user_id, connection_id, tool_id, status);
CREATE INDEX IF NOT EXISTS idx_mcp_exec_v2_user_capture
  ON mcp_execution_invocations_v2(user_id, client_capture_id);

-- Plaintext exceptions for mcp_invocation_approvals_v2:
--   user_id, client_capture_id, approval_id, invocation_id, created_at:
--   All columns are opaque IDs, scoping keys, or timestamps required for FK lookup
CREATE TABLE IF NOT EXISTS mcp_invocation_approvals_v2 (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  client_capture_id TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  invocation_id TEXT NOT NULL REFERENCES mcp_execution_invocations_v2(invocation_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, approval_id)
);

CREATE INDEX IF NOT EXISTS idx_mcp_invocation_approvals_v2_capture
  ON mcp_invocation_approvals_v2(user_id, client_capture_id);

-- Plaintext exceptions for mcp_grant_rotations_v2:
--   user_id, connection_id, old_grant_id, new_grant_id, created_at:
--   All columns are opaque IDs, scoping keys, or timestamps tracking grant rotation lineage
CREATE TABLE IF NOT EXISTS mcp_grant_rotations_v2 (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL,
  old_grant_id TEXT NOT NULL,
  new_grant_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, connection_id, old_grant_id),
  CHECK (old_grant_id != new_grant_id),
  FOREIGN KEY (user_id, connection_id) REFERENCES mcp_connections_v2(user_id, id) ON DELETE CASCADE
);

-- Plaintext exceptions for mcp_encryption_migration_state:
--   Singleton operational metadata for the v1-to-v2 backfill job
--   Stores status, run_id, cursors, counts, timestamps, and sanitized error summary only
CREATE TABLE IF NOT EXISTS mcp_encryption_migration_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL CHECK (status IN ('pending', 'copying', 'verifying', 'verified', 'completed', 'failed')),
  run_id TEXT,
  schema_version INTEGER NOT NULL DEFAULT 1,
  table_cursors_json TEXT NOT NULL DEFAULT '{}',
  source_counts_json TEXT NOT NULL DEFAULT '{}',
  target_counts_json TEXT NOT NULL DEFAULT '{}',
  last_error TEXT,
  started_at TEXT,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
