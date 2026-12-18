CREATE TABLE IF NOT EXISTS oauth_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  issuer TEXT NOT NULL,
  client_id_masked TEXT NOT NULL,
  has_client_secret INTEGER NOT NULL DEFAULT 0 CHECK (has_client_secret IN (0, 1)),
  credentials_key_version TEXT NOT NULL,
  credentials_ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_oauth_profiles_user_id ON oauth_profiles(user_id, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS mcp_connections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  endpoint_url TEXT NOT NULL,
  endpoint_host TEXT NOT NULL,
  auth_mode TEXT NOT NULL CHECK (auth_mode IN ('auto', 'none', 'token', 'oauth')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'authorization_required', 'connected', 'unavailable', 'disabled', 'error')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  oauth_profile_id TEXT,
  issuer TEXT,
  authorization_url TEXT,
  token_url TEXT,
  registration_endpoint TEXT,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  custom_header_name TEXT,
  protocol_version TEXT,
  active_grant_id TEXT,
  catalog_revision INTEGER NOT NULL DEFAULT 0,
  catalog_fetched_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, oauth_profile_id) REFERENCES oauth_profiles(user_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_mcp_connections_user_id ON mcp_connections(user_id, updated_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_oauth_profile_id ON mcp_connections(oauth_profile_id);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_active_grant_id ON mcp_connections(active_grant_id);

CREATE TABLE IF NOT EXISTS mcp_connection_secrets (
  grant_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('token', 'oauth')),
  key_version TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  issuer TEXT,
  scopes TEXT,
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, connection_id) REFERENCES mcp_connections(user_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_mcp_connection_secrets_conn ON mcp_connection_secrets(user_id, connection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_connection_secrets_active ON mcp_connection_secrets(user_id, connection_id, revoked_at);

CREATE TABLE IF NOT EXISTS mcp_oauth_transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  state_hash TEXT NOT NULL UNIQUE,
  issuer TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scopes TEXT NOT NULL,
  key_version TEXT NOT NULL,
  pkce_ciphertext TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, connection_id) REFERENCES mcp_connections(user_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_mcp_oauth_transactions_expires_at ON mcp_oauth_transactions(expires_at);
CREATE INDEX IF NOT EXISTS idx_mcp_oauth_transactions_connection ON mcp_oauth_transactions(user_id, connection_id);

CREATE TABLE IF NOT EXISTS mcp_connection_tools (
  user_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  title TEXT,
  description TEXT,
  input_schema_json TEXT NOT NULL,
  annotations_json TEXT,
  material_hash TEXT NOT NULL,
  catalog_revision INTEGER NOT NULL,
  permission TEXT NOT NULL DEFAULT 'ask' CHECK (permission IN ('deny', 'ask', 'allow')),
  present_in_catalog INTEGER NOT NULL DEFAULT 1 CHECK (present_in_catalog IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, connection_id, tool_name),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, connection_id) REFERENCES mcp_connections(user_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_mcp_connection_tools_conn ON mcp_connection_tools(user_id, connection_id, present_in_catalog, tool_name);
CREATE INDEX IF NOT EXISTS idx_mcp_connection_tools_permission ON mcp_connection_tools(user_id, connection_id, permission);
