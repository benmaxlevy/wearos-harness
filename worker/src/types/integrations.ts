import type { Env } from "./env";

export type McpAuthMode = "auto" | "none" | "token" | "oauth";

export type McpConnectionStatus =
  | "pending"
  | "authorization_required"
  | "connected"
  | "unavailable"
  | "disabled"
  | "error";

export type McpToolPermission = "deny" | "ask" | "allow";

export type McpGrantKind = "token" | "oauth";

export type IntegrationCryptoErrorCode =
  | "missing_encryption_key"
  | "invalid_encryption_key"
  | "unknown_key_version"
  | "decryption_failed";

export type IntegrationRegistryErrorCode =
  | "invalid_input"
  | "invalid_endpoint"
  | "invalid_header"
  | "issuer_mismatch"
  | "profile_not_found"
  | "connection_not_found"
  | "tool_not_found"
  | "conflict";

export type IntegrationCryptoEnv = Pick<
  Env,
  "INTEGRATION_ENCRYPTION_KEY" | "INTEGRATION_ENCRYPTION_KEYS"
>;

export type EncryptedSecretEnvelope = {
  v: 1;
  iv: string;
  ct: string;
};

export type EncryptedSecretRecord = {
  keyVersion: string;
  ciphertext: string;
};

export type IntegrationSecretAad =
  | { kind: "oauth_profile"; userId: string; profileId: string }
  | { kind: "connection_grant"; userId: string; connectionId: string; grantId: string }
  | { kind: "oauth_transaction"; userId: string; transactionId: string; connectionId: string };

export type IntegrationKeyring = {
  activeVersion: string;
  keys: Map<string, CryptoKey>;
};

export type OAuthProfileRow = {
  id: string;
  user_id: string;
  name: string;
  issuer: string;
  client_id_masked: string;
  has_client_secret: number;
  credentials_key_version: string;
  credentials_ciphertext: string;
  created_at: string;
  updated_at: string;
};

export type McpConnectionRow = {
  id: string;
  user_id: string;
  name: string;
  endpoint_url: string;
  endpoint_host: string;
  auth_mode: McpAuthMode;
  status: McpConnectionStatus;
  enabled: number;
  oauth_profile_id: string | null;
  issuer: string | null;
  authorization_url: string | null;
  token_url: string | null;
  registration_endpoint: string | null;
  scopes_json: string;
  custom_header_name: string | null;
  protocol_version: string | null;
  active_grant_id: string | null;
  catalog_revision: number;
  catalog_fetched_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

export type McpConnectionWithCountsRow = McpConnectionRow & {
  tool_count: number;
  enabled_tool_count: number;
};

export type McpConnectionSecretRow = {
  grant_id: string;
  connection_id: string;
  user_id: string;
  kind: McpGrantKind;
  key_version: string;
  ciphertext: string;
  issuer: string | null;
  scopes: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
};

export type McpOAuthTransactionRow = {
  id: string;
  user_id: string;
  session_id: string;
  connection_id: string;
  state_hash: string;
  issuer: string;
  redirect_uri: string;
  scopes: string;
  key_version: string;
  pkce_ciphertext: string;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
};

export type McpConnectionToolRow = {
  user_id: string;
  connection_id: string;
  tool_name: string;
  title: string | null;
  description: string | null;
  input_schema_json: string;
  annotations_json: string | null;
  material_hash: string;
  catalog_revision: number;
  permission: McpToolPermission;
  present_in_catalog: number;
  updated_at: string;
};

export type McpEnabledCatalogToolRow = McpConnectionToolRow & {
  connection_name: string;
  endpoint_host: string;
  active_grant_id: string | null;
  connection_status: McpConnectionStatus;
  auth_mode: McpAuthMode;
};

export type OAuthProfileSecretPayload = {
  issuer: string;
  clientId: string;
  clientSecret?: string;
};

export type McpTokenSecretPayload = {
  kind: "token";
  token: string;
  customHeaderName?: string;
};

export type McpOAuthGrantSecretPayload = {
  kind: "oauth";
  issuer: string;
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt?: string;
  scope?: string;
  clientId?: string;
  clientSecret?: string;
};

export type McpConnectionSecretPayload = McpTokenSecretPayload | McpOAuthGrantSecretPayload;

export type McpOAuthTransactionSecretPayload = {
  codeVerifier: string;
};

export type OAuthProfileView = {
  id: string;
  name: string;
  issuer: string;
  clientIdMasked: string;
  hasClientSecret: boolean;
  keyVersion: string;
  createdAt: string;
  updatedAt: string;
};

export type McpConnectionView = {
  id: string;
  name: string;
  endpointUrl: string;
  endpointHost: string;
  authMode: McpAuthMode;
  status: McpConnectionStatus;
  enabled: boolean;
  oauthProfileId: string | null;
  issuer: string | null;
  authorizationUrl: string | null;
  tokenUrl: string | null;
  registrationEndpoint: string | null;
  scopes: string[];
  customHeaderName: string | null;
  protocolVersion: string | null;
  activeGrantId: string | null;
  hasActiveGrant: boolean;
  catalogRevision: number;
  catalogFetchedAt: string | null;
  toolCount: number;
  enabledToolCount: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type McpToolView = {
  connectionId: string;
  toolName: string;
  title: string | null;
  description: string | null;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown> | null;
  materialHash: string;
  catalogRevision: number;
  permission: McpToolPermission;
  updatedAt: string;
};

export type McpEnabledCatalogToolView = McpToolView & {
  connectionName: string;
  endpointHost: string;
  activeGrantId: string | null;
  connectionStatus: McpConnectionStatus;
  authMode: McpAuthMode;
};

export type ResolvedOAuthProfileCredentials = {
  id: string;
  userId: string;
  name: string;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  keyVersion: string;
};

export type ResolvedConnectionSecret = {
  grantId: string;
  connectionId: string;
  userId: string;
  kind: McpGrantKind;
  keyVersion: string;
  issuer: string | null;
  scopes: string | null;
  expiresAt: string | null;
  payload: McpConnectionSecretPayload;
  createdAt: string;
  updatedAt: string;
};

export type McpOAuthTransactionView = {
  id: string;
  connectionId: string;
  issuer: string;
  redirectUri: string;
  scopes: string;
  expiresAt: string;
  createdAt: string;
};

export type ConsumedMcpOAuthTransaction = McpOAuthTransactionView & {
  userId: string;
  sessionId: string;
  codeVerifier: string;
  consumedAt: string;
};

export type CatalogRevisionSummary = {
  connectionId: string;
  catalogRevision: number;
  catalogFetchedAt: string;
  totalTools: number;
  addedCount: number;
  updatedCount: number;
  resetToAskCount: number;
  removedCount: number;
};

export type CreateOAuthProfileInput = {
  name: string;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  nowIso?: string;
};

export type UpdateOAuthProfileInput = {
  name?: string;
  issuer?: string;
  clientId?: string;
  clientSecret?: string | null;
  nowIso?: string;
};

export type CreateMcpConnectionInput = {
  name: string;
  endpointUrl: string;
  authMode?: McpAuthMode;
  enabled?: boolean;
  oauthProfileId?: string | null;
  issuer?: string | null;
  authorizationUrl?: string | null;
  tokenUrl?: string | null;
  registrationEndpoint?: string | null;
  scopes?: string[];
  customHeaderName?: string | null;
  protocolVersion?: string | null;
  lastError?: string | null;
  nowIso?: string;
};

export type UpdateMcpConnectionInput = {
  name?: string;
  endpointUrl?: string;
  authMode?: McpAuthMode;
  status?: McpConnectionStatus;
  oauthProfileId?: string | null;
  issuer?: string | null;
  authorizationUrl?: string | null;
  tokenUrl?: string | null;
  registrationEndpoint?: string | null;
  scopes?: string[];
  customHeaderName?: string | null;
  protocolVersion?: string | null;
  lastError?: string | null;
  nowIso?: string;
};

export type SaveConnectionSecretsInput =
  | {
      kind: "token";
      token: string;
      customHeaderName?: string | null;
      nowIso?: string;
    }
  | {
      kind: "oauth";
      issuer: string;
      accessToken: string;
      refreshToken?: string;
      tokenType?: string;
      expiresAt?: string | null;
      scope?: string | string[] | null;
      clientId?: string;
      clientSecret?: string;
      nowIso?: string;
    };

export type CreateMcpOAuthTransactionInput = {
  sessionId: string;
  connectionId: string;
  state: string;
  issuer: string;
  redirectUri: string;
  scopes: string;
  codeVerifier: string;
  expiresAt: string;
  nowIso?: string;
};

export type ConsumeMcpOAuthTransactionInput = {
  userId: string;
  sessionId: string;
  state: string;
  connectionId?: string;
  nowIso?: string;
};

export type CatalogToolInput = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

export type SaveConnectionCatalogInput = {
  tools: CatalogToolInput[];
  protocolVersion?: string | null;
  fetchedAt?: string;
};
