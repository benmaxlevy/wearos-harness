import type {
  AuthorizationServerMetadata,
  OAuthDiscoveryState,
  OAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/client";
import type { OutboundPolicyError } from "../utils/outbound";
import type { Env } from "./env";
import type { GeminiJsonSchemaFunctionDeclaration } from "./gemini";
import type {
  McpClientOptions,
  McpClientSession,
  McpDiscoveredTool,
  McpGoogleApprovalChallenge,
  McpProtocolEra,
  McpTransportKind,
  OutboundPolicyOptions,
} from "./mcpClient";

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

export type McpOAuthClientMode = "cimd" | "dcr" | "profile" | "manual";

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
  clientMode?: McpOAuthClientMode;
  tokenEndpoint?: string;
  revocationEndpoint?: string;
  tokenEndpointAuthMethodsSupported?: string[];
  resource?: string;
};

export type McpConnectionSecretPayload = McpTokenSecretPayload | McpOAuthGrantSecretPayload;

export type McpOAuthTransactionMetadata = {
  clientId?: string;
  clientSecret?: string;
  clientMode?: McpOAuthClientMode;
  oauthProfileId?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  revocationEndpoint?: string;
  registrationEndpoint?: string;
  tokenEndpointAuthMethodsSupported?: string[];
  resource?: string;
  resourceMetadataUrl?: string;
  authorizationServerUrl?: string;
  issParameterSupported?: boolean;
  clientMetadataUrl?: string;
  discoveryState?: OAuthDiscoveryState;
};

export type McpOAuthTransactionSecretPayload = {
  codeVerifier: string;
} & McpOAuthTransactionMetadata;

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
  toolId: string;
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
  txMetadata?: McpOAuthTransactionMetadata;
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
      clientMode?: McpOAuthClientMode;
      tokenEndpoint?: string;
      revocationEndpoint?: string;
      tokenEndpointAuthMethodsSupported?: string[];
      resource?: string;
      oauthProfileId?: string | null;
      authorizationUrl?: string | null;
      tokenUrl?: string | null;
      registrationEndpoint?: string | null;
      connectionScopes?: string[];
      expectedGrantId?: string | null;
      promoteAutoToOAuth?: boolean;
      preservePendingApprovals?: boolean;
      recordGrantRotation?: boolean;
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
  txMetadata?: McpOAuthTransactionMetadata;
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

export type MarkConnectionStatusInput = {
  status: Exclude<McpConnectionStatus, "disabled">;
  lastError?: string | null;
  expectedGrantId?: string | null;
  nowIso?: string;
};

export type McpOAuthOverridesInput = {
  issuer?: string | null;
  authorizationUrl?: string | null;
  tokenUrl?: string | null;
  scopes?: string[];
};

export type ValidatedMcpOAuthOverrides = {
  issuer: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
};

export type McpDiscoveredOAuthSummary = {
  issuer: string;
  authorizationUrl: string | null;
  tokenUrl: string | null;
  registrationEndpoint: string | null;
  revocationEndpoint: string | null;
  resourceMetadataUrl: string | null;
  resource: string | null;
  scopesSupported: string[];
  cimdSupported: boolean;
  dcrSupported: boolean;
  registrationMethod: "cimd" | "dcr" | "manual";
  requiresManualCredentials: boolean;
  issParameterSupported: boolean;
  tokenEndpointAuthMethodsSupported: string[];
  overridesApplied: boolean;
};

export type McpProbeResult =
  | {
      kind: "anonymous_ok";
      endpointUrl: string;
      era: McpProtocolEra;
      protocolVersion: string | null;
      tools: McpDiscoveredTool[];
      anonymousListingSucceeded: true;
      oauthAllowed: true;
      oauth?: McpDiscoveredOAuthSummary;
    }
  | {
      kind: "oauth_discovered";
      endpointUrl: string;
      anonymousListingSucceeded: boolean;
      oauth: McpDiscoveredOAuthSummary;
      challengeScopes: string[];
      message: string;
    }
  | {
      kind: "manual_credentials_required";
      endpointUrl: string;
      anonymousListingSucceeded: boolean;
      oauth: McpDiscoveredOAuthSummary;
      challengeScopes: string[];
      message: string;
    }
  | {
      kind: "token_required";
      endpointUrl: string;
      anonymousListingSucceeded: boolean;
      challengeScopes: string[];
      message: string;
    }
  | {
      kind: "unsupported_transport";
      endpointUrl: string;
      code: "unsupported_transport" | "legacy_sse_rejected";
      message: string;
    }
  | {
      kind: "error";
      endpointUrl: string;
      code: string;
      message: string;
      status?: number;
    };

export type McpProbeInput = {
  endpointUrl: string;
  authMode?: McpAuthMode;
  transport?: McpTransportKind;
  headers?: Record<string, string>;
  clientMetadataUrl?: string;
  overrides?: McpOAuthOverridesInput;
  outbound?: OutboundPolicyOptions;
  timeoutMs?: number;
  maxMetadataBytes?: number;
  maxMcpResponseBytes?: number;
  maxToolPages?: number;
};

export type McpClientMetadataDocument = {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: "none";
};

export type McpManualOAuthCredentialsInput = {
  clientId: string;
  clientSecret?: string;
  saveAsProfileName?: string;
};

export type McpOAuthStartInput = {
  connectionId: string;
  redirectUri: string;
  clientMetadataUrl?: string;
  oauthProfileId?: string | null;
  manualCredentials?: McpManualOAuthCredentialsInput;
  scopes?: string[];
  overrides?: McpOAuthOverridesInput;
  resourceMetadataUrl?: string;
  forceReauthorization?: boolean;
  ttlSeconds?: number;
  outbound?: OutboundPolicyOptions;
  timeoutMs?: number;
  maxMetadataBytes?: number;
  nowIso?: string;
};

export type McpOAuthStartResult =
  | {
      status: "redirect";
      transactionId: string;
      connectionId: string;
      authorizationUrl: string;
      issuer: string;
      clientMode: McpOAuthClientMode;
      oauthProfileId?: string;
      scopes: string[];
      expiresAt: string;
    }
  | {
      status: "manual_credentials_required";
      connectionId: string;
      oauth: McpDiscoveredOAuthSummary;
      message: string;
    }
  | {
      status: "error";
      code: string;
      message: string;
      connectionId?: string;
    };

export type McpOAuthCallbackInput = {
  code?: string;
  state?: string;
  iss?: string;
  error?: string;
  errorDescription?: string;
  connectionId?: string;
  outbound?: OutboundPolicyOptions;
  timeoutMs?: number;
  maxMetadataBytes?: number;
  maxMcpResponseBytes?: number;
  maxToolPages?: number;
  nowIso?: string;
};

export type McpOAuthCallbackResult =
  | {
      status: "connected";
      connection: McpConnectionView;
      grantId: string;
      catalog: CatalogRevisionSummary;
      tools: McpDiscoveredTool[];
      verified: true;
      stepUpRequired: false;
    }
  | {
      status: "authorization_required";
      connection: McpConnectionView;
      grantId: string;
      verified: false;
      stepUpRequired: true;
      requiredScopes: string[];
      message: string;
    }
  | {
      status: "connected_unverified";
      connection: McpConnectionView;
      grantId: string;
      verified: false;
      stepUpRequired: false;
      errorCode: string;
      message: string;
    }
  | {
      status: "error";
      code: string;
      message: string;
      connectionId?: string;
    };

export type McpStaticTokenSetupInput = {
  connectionId: string;
  token: string;
  customHeaderName?: string | null;
  outbound?: OutboundPolicyOptions;
  timeoutMs?: number;
  maxMcpResponseBytes?: number;
  maxToolPages?: number;
  nowIso?: string;
};

export type McpStaticTokenSetupResult =
  | {
      status: "connected";
      connection: McpConnectionView;
      catalog: CatalogRevisionSummary;
      tools: McpDiscoveredTool[];
      headerMasked: string;
    }
  | {
      status: "authorization_required" | "unsupported_transport" | "error";
      code: string;
      message: string;
      statusCode?: number;
    };

export type McpNoneSetupInput = {
  connectionId: string;
  outbound?: OutboundPolicyOptions;
  timeoutMs?: number;
  maxMcpResponseBytes?: number;
  maxToolPages?: number;
  nowIso?: string;
};

export type McpNoneSetupResult =
  | {
      status: "connected";
      connection: McpConnectionView;
      catalog: CatalogRevisionSummary;
      tools: McpDiscoveredTool[];
    }
  | {
      status: "authorization_required" | "unsupported_transport" | "error";
      code: string;
      message: string;
      statusCode?: number;
    };

export type McpRefreshTokenOptions = {
  expectedGrantId?: string;
  clientMetadataUrl?: string;
  force?: boolean;
  leewayMs?: number;
  scopeForRefresh?: (grant: McpOAuthGrantSecretPayload) => string | undefined | Promise<string | undefined>;
  outbound?: OutboundPolicyOptions;
  timeoutMs?: number;
  maxMetadataBytes?: number;
  nowMs?: number;
  nowIso?: string;
  bypassSingleflight?: boolean;
};

export type McpConnectionAuthHeadersResult =
  | {
      kind: "none";
      headers: Record<string, string>;
    }
  | {
      kind: "headers";
      grantId: string;
      headers: Record<string, string>;
      refreshed: boolean;
      expiresAt: string | null;
    }
  | {
      kind: "authorization_required";
      connectionId: string;
      reason:
        | "missing_grant"
        | "missing_refresh_token"
        | "missing_client_credentials"
        | "issuer_mismatch"
        | "refresh_failed"
        | "insufficient_scope";
      message: string;
      requiredScopes?: string[];
    }
  | {
      kind: "error";
      code: string;
      message: string;
    };

export type McpRevokeTokenResult = {
  attempted: boolean;
  revoked: boolean;
  error?: string;
};

export type AuthorizationServerMetadataWithRevocation = AuthorizationServerMetadata & {
  revocation_endpoint?: string;
};

export type CapturedAuthChallenge = {
  resourceMetadataUrl?: URL;
  scope?: string;
  error?: string;
  errorDescription?: string;
  status?: number;
};

export type InstrumentedSafeFetch = {
  fetch: typeof fetch;
  getLastPolicyError: () => OutboundPolicyError | undefined;
  getLastAuthChallenge: () => CapturedAuthChallenge | undefined;
  getLastDiscoveredRevocationEndpoint: (issuer: string) => string | undefined;
  clearLastPolicyError: () => void;
};

export type SafeDiscoveredOAuthInfo = {
  authorizationServerUrl: string;
  issuer: string;
  resourceMetadataUrl?: string;
  resourceMetadata?: OAuthProtectedResourceMetadata;
  authorizationServerMetadata?: AuthorizationServerMetadataWithRevocation;
  effectiveMetadata?: AuthorizationServerMetadataWithRevocation;
  overridesApplied: boolean;
  discoveredFromServer: boolean;
};

export type IntegrationSummaryCounts = {
  total: number;
  connected: number;
  attention: number;
  disabled: number;
  enabledTools: number;
};

export type IntegrationNotice = {
  kind: "success" | "warn" | "error";
  message: string;
};

export type IntegrationToolAnnotationHints = {
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  openWorld: boolean;
};

export type IntegrationToolSchemaDiagnostic = {
  supported: boolean;
  reason?: string;
};

export type IntegrationFormDraft = {
  connectionId?: string;
  name?: string;
  endpointUrl?: string;
  authMode?: McpAuthMode;
  issuer?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  scopes?: string;
  customHeaderName?: string;
  oauthProfileId?: string;
  clientMode?: "auto" | "profile" | "manual";
  clientId?: string;
  saveProfileName?: string;
};

export type IntegrationConsentOutcomeView =
  | {
      kind: "connected";
      connection: McpConnectionView;
      toolCount: number;
    }
  | {
      kind: "authorization_required";
      connection: McpConnectionView;
      requiredScopes: string[];
      message: string;
    }
  | {
      kind: "connected_unverified";
      connection: McpConnectionView;
      message: string;
    }
    | {
      kind: "error";
      message: string;
      connection?: McpConnectionView;
    };

// --- WKR-025: Dynamic MCP tool catalog, schema diagnostics, execution journal & dispatcher ---

export type ToolSchemaDiagnosticReason =
  | "catalog_limit_exceeded"
  | "unsupported_root_schema"
  | "external_ref_unsupported"
  | "unresolved_ref"
  | "circular_ref"
  | "max_depth_exceeded"
  | "schema_too_large"
  | "invalid_schema_node";

export type ToolSchemaDiagnostic = {
  connectionId: string;
  connectionName: string;
  toolName: string;
  reason: ToolSchemaDiagnosticReason;
  message: string;
  path: string;
};

export type DynamicMcpToolBinding = {
  toolId: string;
  functionName: string;
  connectionId: string;
  connectionName: string;
  endpointHost: string;
  toolName: string;
  title: string | null;
  description: string | null;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown> | null;
  materialHash: string;
  catalogRevision: number;
  permission: Exclude<McpToolPermission, "deny">;
  activeGrantId: string | null;
  connectionStatus: McpConnectionStatus;
  authMode: McpAuthMode;
  isReadOnly: boolean;
};

export type DynamicMcpPromptSummary = {
  functionName: string;
  connectionName: string;
  description?: string;
  endpointHost: string;
  toolName: string;
  permission: Exclude<McpToolPermission, "deny">;
  isReadOnly: boolean;
};

export type DynamicToolCatalog = {
  declarations: GeminiJsonSchemaFunctionDeclaration[];
  byFunctionName: Map<string, DynamicMcpToolBinding>;
  promptSummaries: DynamicMcpPromptSummary[];
  diagnostics: ToolSchemaDiagnostic[];
};

export type McpValidationResult =
  | { ok: true }
  | { ok: false; errors: string[] };

export type RedactedApprovalPreview = {
  redactedArgs: Record<string, unknown>;
  summaryText: string;
  truncated: boolean;
};

export type McpExecutionInvocationStatus =
  | "pending_approval"
  | "claimed"
  | "completed"
  | "denied"
  | "cancelled"
  | "unknown_outcome"
  | "failed";

export type McpExecutionErrorCode =
  | "approval_denied"
  | "approval_unavailable"
  | "approval_invalidated"
  | "google_policy_block"
  | "tool_denied"
  | "tool_unavailable"
  | "connection_disabled"
  | "connection_authorization_required"
  | "connection_unavailable"
  | "authorization_changed"
  | "invalid_arguments"
  | "request_rejected"
  | "write_outcome_unknown"
  | "undo_unavailable"
  | "legacy_integration_removed";

export type McpExecutionInvocationRow = {
  invocation_id: string;
  user_id: string;
  client_capture_id: string;
  step_key: string;
  connection_id: string;
  connection_name: string;
  grant_id: string | null;
  catalog_revision: number;
  tool_id: string;
  tool_name: string;
  material_hash: string;
  arguments_json: string;
  is_read_only: number;
  local_approved: number;
  approval_id: string | null;
  elicitation_json: string | null;
  status: McpExecutionInvocationStatus;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
};

export type DecryptedMcpExecutionInvocation = McpExecutionInvocationRow;

export type DynamicMcpApprovalPrompt = {
  id: string;
  kind: "mcp_tool";
  source: "local_permission" | "server_elicitation";
  service: string;
  connection_id: string;
  connection_name: string;
  tool: string;
  action_label: string;
  message: string;
  question: string;
  arguments_preview: string;
  redacted_arguments: Record<string, unknown>;
  allow_once: boolean;
};

export type StoredElicitationState = {
  kind: "google_approval";
  challenge: McpGoogleApprovalChallenge;
  round: number;
  prompt: DynamicMcpApprovalPrompt;
};

export type McpToolExecutionState = {
  toolId: string;
  connectionId: string;
  connectionName: string;
  endpointUrl: string;
  endpointHost: string;
  authMode: McpAuthMode;
  connectionStatus: McpConnectionStatus;
  enabled: boolean;
  activeGrantId: string | null;
  toolName: string;
  title: string | null;
  description: string | null;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown> | null;
  materialHash: string;
  catalogRevision: number;
  permission: McpToolPermission;
  presentInCatalog: boolean;
};

export type DynamicMcpExecutionSummary = {
  invocationId: string;
  connectionId: string;
  connectionName: string;
  toolName: string;
  isReadOnly: boolean;
  isError: boolean;
  summary: string;
  truncated: boolean;
  undoAvailable: false;
};

export type DynamicMcpDispatchResult = {
  summary: DynamicMcpExecutionSummary;
  response: Record<string, unknown>;
};

export type DynamicMcpDispatchOptions = {
  outbound?: OutboundPolicyOptions;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxCatalogTools?: number;
  maxResultChars?: number;
  nowIso?: string;
  checkAdmission?: () => Promise<boolean>;
  leaseToken?: string;
  connectMcpClientFn?: (options: McpClientOptions) => Promise<McpClientSession>;
  getAuthHeadersFn?: (
    db: D1Database,
    env: IntegrationCryptoEnv & { MCP_OAUTH_CLIENT_METADATA_URL?: string },
    userId: string,
    connectionId: string,
    options?: McpRefreshTokenOptions,
  ) => Promise<McpConnectionAuthHeadersResult>;
};

export type ClaimInvocationResult =
  | { claimed: true; invocation: McpExecutionInvocationRow }
  | {
      claimed: false;
      existing: McpExecutionInvocationRow | null;
      reason?:
        | "already_exists"
        | "not_found"
        | "approval_mismatch"
        | "state_changed"
        | "conflict";
    };

// --- WKR-096: Encrypted-at-rest v2 schema, AAD, and payload types ---
// Legacy v1 types remain solely for the one-time WKR-099 migration reader.

export type EncryptedRowEnvelope = {
  v: 2;
  iv: string;
  ct: string;
};

export type IntegrationRowTable =
  | "oauth_profiles_v2"
  | "mcp_connections_v2"
  | "mcp_connection_secrets_v2"
  | "mcp_oauth_transactions_v2"
  | "mcp_connection_tools_v2"
  | "mcp_execution_invocations_v2";

export type IntegrationRowAad =
  | { table: "oauth_profiles_v2"; userId: string; profileId: string }
  | { table: "mcp_connections_v2"; userId: string; connectionId: string }
  | {
      table: "mcp_connection_secrets_v2";
      userId: string;
      connectionId: string;
      grantId: string;
    }
  | {
      table: "mcp_oauth_transactions_v2";
      userId: string;
      connectionId: string;
      transactionId: string;
    }
  | {
      table: "mcp_connection_tools_v2";
      userId: string;
      connectionId: string;
      toolId: string;
    }
  | {
      table: "mcp_execution_invocations_v2";
      userId: string;
      invocationId: string;
    };

export type OAuthProfileEncryptedPayload = {
  v: 1;
  name: string;
  issuer: string;
  clientIdMasked: string;
  hasClientSecret: boolean;
  clientId: string;
  clientSecret?: string;
};

export type McpConnectionMetadataPayload = {
  v: 1;
  name: string;
  endpointUrl: string;
  endpointHost: string;
  issuer: string | null;
  authorizationUrl: string | null;
  tokenUrl: string | null;
  registrationEndpoint: string | null;
  scopes: string[];
  customHeaderName: string | null;
  protocolVersion: string | null;
  lastError: string | null;
};

export type McpConnectionSecretV2Payload =
  | (McpTokenSecretPayload & { v: 1 })
  | (McpOAuthGrantSecretPayload & { v: 1 });

export type McpOAuthTransactionV2Payload = {
  v: 1;
  codeVerifier: string;
  issuer: string;
  redirectUri: string;
  scopes: string;
} & McpOAuthTransactionMetadata;

export type McpConnectionToolEncryptedPayload = {
  v: 1;
  toolName: string;
  title: string | null;
  description: string | null;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown> | null;
};

export type McpExecutionInvocationEncryptedPayload = {
  v: 1;
  connectionName: string;
  toolName: string;
  argumentsJson: string;
  elicitationJson: string | null;
  resultJson: string | null;
  errorCode: string | null;
  errorMessage: string | null;
};

export type OAuthProfileV2Row = {
  id: string;
  user_id: string;
  credentials_key_version: string;
  credentials_ciphertext: string;
  created_at: string;
  updated_at: string;
};

export type McpConnectionV2Row = {
  id: string;
  user_id: string;
  auth_mode: McpAuthMode;
  status: McpConnectionStatus;
  enabled: number;
  oauth_profile_id: string | null;
  active_grant_id: string | null;
  catalog_revision: number;
  catalog_fetched_at: string | null;
  metadata_key_version: string;
  metadata_ciphertext: string;
  created_at: string;
  updated_at: string;
};

export type McpConnectionV2WithCountsRow = McpConnectionV2Row & {
  tool_count: number;
  enabled_tool_count: number;
};

export type McpConnectionSecretV2Row = {
  grant_id: string;
  connection_id: string;
  user_id: string;
  kind: McpGrantKind;
  key_version: string;
  ciphertext: string;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
};

export type McpOAuthTransactionV2Row = {
  id: string;
  user_id: string;
  session_id: string;
  connection_id: string;
  state_hash: string;
  key_version: string;
  pkce_ciphertext: string;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
};

export type McpConnectionToolV2Row = {
  tool_id: string;
  user_id: string;
  connection_id: string;
  material_hash: string;
  catalog_revision: number;
  permission: McpToolPermission;
  present_in_catalog: number;
  key_version: string;
  tool_ciphertext: string;
  updated_at: string;
};

export type McpEnabledCatalogToolV2Row = McpConnectionToolV2Row & {
  metadata_key_version: string;
  metadata_ciphertext: string;
  active_grant_id: string | null;
  connection_status: McpConnectionStatus;
  auth_mode: McpAuthMode;
};

export type McpExecutionInvocationV2Row = {
  invocation_id: string;
  user_id: string;
  client_capture_id: string;
  step_key: string;
  connection_id: string;
  grant_id: string | null;
  catalog_revision: number;
  tool_id: string;
  material_hash: string;
  is_read_only: number;
  local_approved: number;
  approval_id: string | null;
  status: McpExecutionInvocationStatus;
  key_version: string;
  payload_ciphertext: string;
  created_at: string;
  updated_at: string;
};
