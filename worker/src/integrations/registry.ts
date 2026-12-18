import { sha256Hex } from "../auth";
import { primaryD1 } from "../db";
import { assertStreamableHttpEndpoint, McpClientError } from "../mcpClient";
import type {
  CatalogRevisionSummary,
  CatalogToolInput,
  ConsumeMcpOAuthTransactionInput,
  ConsumedMcpOAuthTransaction,
  CreateMcpConnectionInput,
  CreateMcpOAuthTransactionInput,
  CreateOAuthProfileInput,
  IntegrationCryptoEnv,
  IntegrationRegistryErrorCode,
  McpAuthMode,
  McpConnectionRow,
  McpConnectionSecretPayload,
  McpConnectionSecretRow,
  McpConnectionStatus,
  McpConnectionToolRow,
  McpConnectionView,
  McpConnectionWithCountsRow,
  McpEnabledCatalogToolRow,
  McpEnabledCatalogToolView,
  McpOAuthGrantSecretPayload,
  McpOAuthTransactionRow,
  McpOAuthTransactionSecretPayload,
  McpOAuthTransactionView,
  McpTokenSecretPayload,
  McpToolPermission,
  McpToolView,
  OAuthProfileRow,
  OAuthProfileSecretPayload,
  OAuthProfileView,
  ResolvedConnectionSecret,
  ResolvedOAuthProfileCredentials,
  SaveConnectionCatalogInput,
  SaveConnectionSecretsInput,
  UpdateMcpConnectionInput,
  UpdateOAuthProfileInput,
} from "../types/integrations";
import {
  OutboundPolicyError,
  validateOutboundHeaders,
  validateOutboundUrlSync,
} from "../utils/outbound";
import { decryptIntegrationJson, encryptIntegrationJson } from "./crypto";

const VALID_AUTH_MODES = new Set<McpAuthMode>(["auto", "none", "token", "oauth"]);
const VALID_CONNECTION_STATUSES = new Set<McpConnectionStatus>([
  "pending",
  "authorization_required",
  "connected",
  "unavailable",
  "disabled",
  "error",
]);
const VALID_PERMISSIONS = new Set<McpToolPermission>(["deny", "ask", "allow"]);
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const LOCAL_DEV_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_NAME_LENGTH = 120;

export class IntegrationRegistryError extends Error {
  constructor(
    public readonly code: IntegrationRegistryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "IntegrationRegistryError";
  }
}

function resolveNowIso(override?: string): string {
  if (override !== undefined) {
    const trimmed = override.trim();
    if (!trimmed || Number.isNaN(Date.parse(trimmed))) {
      throw new IntegrationRegistryError("invalid_input", "Invalid timestamp");
    }
    return new Date(trimmed).toISOString();
  }
  return new Date().toISOString();
}

function requireName(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_NAME_LENGTH) {
    throw new IntegrationRegistryError(
      "invalid_input",
      `${label} must be between 1 and ${MAX_NAME_LENGTH} characters`,
    );
  }
  return trimmed;
}

function requireNonEmpty(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new IntegrationRegistryError("invalid_input", `${label} is required`);
  }
  return trimmed;
}

function maskClientId(clientId: string): string {
  const trimmed = clientId.trim();
  if (trimmed.length <= 4) return "••••";
  if (trimmed.length <= 10) return `${trimmed.slice(0, 2)}••••${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function normalizeEndpoint(rawUrl: string): { endpointUrl: string; endpointHost: string } {
  try {
    const url = assertStreamableHttpEndpoint(rawUrl);
    return { endpointUrl: url.href, endpointHost: url.host };
  } catch (error) {
    if (error instanceof McpClientError || error instanceof OutboundPolicyError) {
      throw new IntegrationRegistryError("invalid_endpoint", error.message);
    }
    throw error;
  }
}

function normalizeIssuer(rawIssuer: string): string {
  let url: URL;
  try {
    url = validateOutboundUrlSync(rawIssuer.trim());
  } catch (error) {
    if (error instanceof OutboundPolicyError) {
      throw new IntegrationRegistryError("invalid_input", `Invalid OAuth issuer: ${error.message}`);
    }
    throw error;
  }
  if (url.search || url.hash) {
    throw new IntegrationRegistryError(
      "invalid_input",
      "OAuth issuer URL must not contain query parameters or fragments",
    );
  }
  return url.pathname === "/" ? url.origin : url.href.replace(/\/+$/, "");
}

function normalizeOptionalHttpsUrl(
  raw: string | null | undefined,
  label: string,
): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return validateOutboundUrlSync(trimmed).href;
  } catch (error) {
    if (error instanceof OutboundPolicyError) {
      throw new IntegrationRegistryError("invalid_input", `Invalid ${label}: ${error.message}`);
    }
    throw error;
  }
}

function normalizeRedirectUri(raw: string): string {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new IntegrationRegistryError("invalid_input", "Invalid OAuth redirect URI");
  }
  if (url.username || url.password) {
    throw new IntegrationRegistryError(
      "invalid_input",
      "OAuth redirect URI must not contain userinfo credentials",
    );
  }
  if (url.protocol === "http:" && LOCAL_DEV_HOSTS.has(url.hostname.toLowerCase())) {
    return url.href;
  }
  try {
    return validateOutboundUrlSync(url).href;
  } catch (error) {
    if (error instanceof OutboundPolicyError) {
      throw new IntegrationRegistryError(
        "invalid_input",
        `Invalid OAuth redirect URI: ${error.message}`,
      );
    }
    throw error;
  }
}

function validateHeaderName(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!HEADER_NAME_PATTERN.test(trimmed)) {
    throw new IntegrationRegistryError("invalid_header", "Custom header name is invalid");
  }
  try {
    validateOutboundHeaders({ [trimmed]: "placeholder" });
  } catch (error) {
    if (error instanceof OutboundPolicyError) {
      throw new IntegrationRegistryError("invalid_header", error.message);
    }
    throw error;
  }
  return trimmed;
}

function normalizeScopes(scopes: string[] | undefined): string[] {
  if (!scopes) return [];
  const unique = new Set<string>();
  for (const scope of scopes) {
    const trimmed = scope.trim();
    if (trimmed) unique.add(trimmed);
  }
  return Array.from(unique).sort();
}

function normalizeScopeString(scope: string | string[] | null | undefined): string | null {
  if (scope === undefined || scope === null) return null;
  const parts = Array.isArray(scope) ? scope : scope.split(/\s+/);
  const normalized = normalizeScopes(parts);
  return normalized.length > 0 ? normalized.join(" ") : null;
}

function parseScopesJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return parsed as Record<string, unknown>;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

function extractBehaviorAnnotations(
  annotations: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!annotations) return {};
  const behavioral: Record<string, unknown> = {};
  for (const key of Object.keys(annotations).sort()) {
    if (key === "title") continue;
    const value = annotations[key];
    if (value !== undefined) {
      behavioral[key] = canonicalizeValue(value);
    }
  }
  return behavioral;
}

/** Computes a deterministic hash over tool identity, normalized inputSchema, and behavioral annotations. */
export async function computeToolMaterialHash(tool: CatalogToolInput): Promise<string> {
  const material = {
    name: tool.name,
    inputSchema: canonicalizeValue(tool.inputSchema ?? {}),
    annotations: extractBehaviorAnnotations(tool.annotations),
  };
  return sha256Hex(JSON.stringify(material));
}

function toOAuthProfileView(row: OAuthProfileRow): OAuthProfileView {
  return {
    id: row.id,
    name: row.name,
    issuer: row.issuer,
    clientIdMasked: row.client_id_masked,
    hasClientSecret: row.has_client_secret === 1,
    keyVersion: row.credentials_key_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMcpConnectionView(row: McpConnectionWithCountsRow): McpConnectionView {
  const enabled = row.enabled === 1;
  return {
    id: row.id,
    name: row.name,
    endpointUrl: row.endpoint_url,
    endpointHost: row.endpoint_host,
    authMode: row.auth_mode,
    status: row.status,
    enabled,
    oauthProfileId: row.oauth_profile_id,
    issuer: row.issuer,
    authorizationUrl: row.authorization_url,
    tokenUrl: row.token_url,
    registrationEndpoint: row.registration_endpoint,
    scopes: parseScopesJson(row.scopes_json),
    customHeaderName: row.custom_header_name,
    protocolVersion: row.protocol_version,
    activeGrantId: row.active_grant_id,
    hasActiveGrant: row.active_grant_id !== null,
    catalogRevision: row.catalog_revision,
    catalogFetchedAt: row.catalog_fetched_at,
    toolCount: Number(row.tool_count ?? 0),
    enabledToolCount: enabled ? Number(row.enabled_tool_count ?? 0) : 0,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMcpToolView(row: McpConnectionToolRow): McpToolView {
  return {
    connectionId: row.connection_id,
    toolName: row.tool_name,
    title: row.title,
    description: row.description,
    inputSchema: parseJsonObject(row.input_schema_json),
    annotations: row.annotations_json ? parseJsonObject(row.annotations_json) : null,
    materialHash: row.material_hash,
    catalogRevision: row.catalog_revision,
    permission: row.permission,
    updatedAt: row.updated_at,
  };
}

function toEnabledCatalogToolView(row: McpEnabledCatalogToolRow): McpEnabledCatalogToolView {
  return {
    ...toMcpToolView(row),
    connectionName: row.connection_name,
    endpointHost: row.endpoint_host,
    activeGrantId: row.active_grant_id,
    connectionStatus: row.connection_status,
    authMode: row.auth_mode,
  };
}

function validateAuthMode(mode: McpAuthMode): McpAuthMode {
  if (!VALID_AUTH_MODES.has(mode)) {
    throw new IntegrationRegistryError("invalid_input", `Unsupported auth mode "${String(mode)}"`);
  }
  return mode;
}

function validateConnectionStatus(status: McpConnectionStatus): McpConnectionStatus {
  if (!VALID_CONNECTION_STATUSES.has(status)) {
    throw new IntegrationRegistryError(
      "invalid_input",
      `Unsupported connection status "${String(status)}"`,
    );
  }
  return status;
}

function validatePermission(permission: McpToolPermission): McpToolPermission {
  if (!VALID_PERMISSIONS.has(permission)) {
    throw new IntegrationRegistryError(
      "invalid_input",
      `Unsupported tool permission "${String(permission)}"`,
    );
  }
  return permission;
}

function statusAfterGrantInvalidation(enabled: number, authMode: McpAuthMode): McpConnectionStatus {
  if (enabled !== 1) return "disabled";
  return authMode === "none" ? "pending" : "authorization_required";
}

function defaultInitialStatus(enabled: number, authMode: McpAuthMode): McpConnectionStatus {
  if (enabled !== 1) return "disabled";
  return authMode === "oauth" || authMode === "token" ? "authorization_required" : "pending";
}

async function getOAuthProfileRow(
  db: D1Database,
  userId: string,
  profileId: string,
): Promise<OAuthProfileRow | null> {
  return primaryD1(db)
    .prepare("SELECT * FROM oauth_profiles WHERE user_id = ? AND id = ?")
    .bind(userId, profileId)
    .first<OAuthProfileRow>();
}

async function getConnectionRow(
  db: D1Database,
  userId: string,
  connectionId: string,
): Promise<McpConnectionRow | null> {
  return primaryD1(db)
    .prepare("SELECT * FROM mcp_connections WHERE user_id = ? AND id = ?")
    .bind(userId, connectionId)
    .first<McpConnectionRow>();
}

function assertProfileCompatibleWithConnection(
  profile: OAuthProfileRow,
  authMode: McpAuthMode,
  issuer: string | null,
): string {
  if (authMode === "none" || authMode === "token") {
    throw new IntegrationRegistryError(
      "invalid_input",
      "OAuth profiles can only be attached to OAuth or auto connections",
    );
  }
  if (issuer !== null && issuer !== profile.issuer) {
    throw new IntegrationRegistryError(
      "issuer_mismatch",
      "OAuth profile issuer does not match the connection issuer",
    );
  }
  return profile.issuer;
}

/** Creates a reusable account-scoped OAuth client registration profile with encrypted credentials. */
export async function createOAuthProfile(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  input: CreateOAuthProfileInput,
): Promise<OAuthProfileView> {
  const name = requireName(input.name, "Profile name");
  const issuer = normalizeIssuer(input.issuer);
  const clientId = requireNonEmpty(input.clientId, "Client ID");
  const clientSecret = input.clientSecret?.trim() || undefined;
  const now = resolveNowIso(input.nowIso);
  const id = `oap_${crypto.randomUUID()}`;

  const payload: OAuthProfileSecretPayload = {
    issuer,
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
  };
  const encrypted = await encryptIntegrationJson(env, payload, {
    kind: "oauth_profile",
    userId,
    profileId: id,
  });

  const row: OAuthProfileRow = {
    id,
    user_id: userId,
    name,
    issuer,
    client_id_masked: maskClientId(clientId),
    has_client_secret: clientSecret ? 1 : 0,
    credentials_key_version: encrypted.keyVersion,
    credentials_ciphertext: encrypted.ciphertext,
    created_at: now,
    updated_at: now,
  };

  await db
    .prepare(
      `INSERT INTO oauth_profiles (
         id, user_id, name, issuer, client_id_masked, has_client_secret,
         credentials_key_version, credentials_ciphertext, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.user_id,
      row.name,
      row.issuer,
      row.client_id_masked,
      row.has_client_secret,
      row.credentials_key_version,
      row.credentials_ciphertext,
      row.created_at,
      row.updated_at,
    )
    .run();

  return toOAuthProfileView(row);
}

/** Lists all reusable OAuth profiles owned by the user (masked view only). */
export async function listOAuthProfiles(
  db: D1Database,
  userId: string,
): Promise<OAuthProfileView[]> {
  const result = await primaryD1(db)
    .prepare("SELECT * FROM oauth_profiles WHERE user_id = ? ORDER BY updated_at DESC, id ASC")
    .bind(userId)
    .all<OAuthProfileRow>();
  return result.results.map(toOAuthProfileView);
}

/** Loads a single reusable OAuth profile owned by the user (masked view only). */
export async function getOAuthProfile(
  db: D1Database,
  userId: string,
  profileId: string,
): Promise<OAuthProfileView | null> {
  const row = await getOAuthProfileRow(db, userId, profileId);
  return row ? toOAuthProfileView(row) : null;
}

/** Decrypts a user's own OAuth profile credentials for internal OAuth execution. */
export async function getOAuthProfileCredentials(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  profileId: string,
): Promise<ResolvedOAuthProfileCredentials | null> {
  const row = await getOAuthProfileRow(db, userId, profileId);
  if (!row) return null;

  const payload = await decryptIntegrationJson<OAuthProfileSecretPayload>(
    env,
    { keyVersion: row.credentials_key_version, ciphertext: row.credentials_ciphertext },
    { kind: "oauth_profile", userId, profileId: row.id },
  );
  if (payload.issuer !== row.issuer || !payload.clientId) {
    throw new IntegrationRegistryError(
      "issuer_mismatch",
      "Stored OAuth profile credentials do not match profile metadata",
    );
  }
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    issuer: row.issuer,
    clientId: payload.clientId,
    ...(payload.clientSecret ? { clientSecret: payload.clientSecret } : {}),
    keyVersion: row.credentials_key_version,
  };
}

/** Updates an OAuth profile; credential or issuer edits revoke dependent connection grants. */
export async function updateOAuthProfile(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  profileId: string,
  input: UpdateOAuthProfileInput,
): Promise<OAuthProfileView | null> {
  const existing = await getOAuthProfileRow(db, userId, profileId);
  if (!existing) return null;

  const now = resolveNowIso(input.nowIso);
  const nextName = input.name !== undefined ? requireName(input.name, "Profile name") : existing.name;
  const nextIssuer = input.issuer !== undefined ? normalizeIssuer(input.issuer) : existing.issuer;

  const touchesCredentials =
    input.issuer !== undefined || input.clientId !== undefined || input.clientSecret !== undefined;

  if (!touchesCredentials) {
    await db
      .prepare("UPDATE oauth_profiles SET name = ?, updated_at = ? WHERE user_id = ? AND id = ?")
      .bind(nextName, now, userId, profileId)
      .run();
    return toOAuthProfileView({ ...existing, name: nextName, updated_at: now });
  }

  const currentPayload = await decryptIntegrationJson<OAuthProfileSecretPayload>(
    env,
    { keyVersion: existing.credentials_key_version, ciphertext: existing.credentials_ciphertext },
    { kind: "oauth_profile", userId, profileId },
  );

  const nextClientId =
    input.clientId !== undefined ? requireNonEmpty(input.clientId, "Client ID") : currentPayload.clientId;
  const nextClientSecret =
    input.clientSecret === undefined
      ? currentPayload.clientSecret
      : input.clientSecret === null
        ? undefined
        : input.clientSecret.trim() || undefined;

  const issuerChanged = nextIssuer !== existing.issuer;
  const credentialsChanged =
    issuerChanged ||
    nextClientId !== currentPayload.clientId ||
    nextClientSecret !== currentPayload.clientSecret;

  const nextPayload: OAuthProfileSecretPayload = {
    issuer: nextIssuer,
    clientId: nextClientId,
    ...(nextClientSecret ? { clientSecret: nextClientSecret } : {}),
  };
  const encrypted = await encryptIntegrationJson(env, nextPayload, {
    kind: "oauth_profile",
    userId,
    profileId,
  });

  const nextClientIdMasked = maskClientId(nextClientId);
  const nextHasClientSecret = nextClientSecret ? 1 : 0;

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE oauth_profiles
         SET name = ?, issuer = ?, client_id_masked = ?, has_client_secret = ?,
             credentials_key_version = ?, credentials_ciphertext = ?, updated_at = ?
         WHERE user_id = ? AND id = ?`,
      )
      .bind(
        nextName,
        nextIssuer,
        nextClientIdMasked,
        nextHasClientSecret,
        encrypted.keyVersion,
        encrypted.ciphertext,
        now,
        userId,
        profileId,
      ),
  ];

  if (credentialsChanged) {
    statements.push(
      db
        .prepare(
          `UPDATE mcp_oauth_transactions
           SET consumed_at = ?
           WHERE user_id = ?
             AND consumed_at IS NULL
             AND connection_id IN (
               SELECT id FROM mcp_connections WHERE user_id = ? AND oauth_profile_id = ?
             )`,
        )
        .bind(now, userId, userId, profileId),
      db
        .prepare(
          `UPDATE mcp_connection_secrets
           SET revoked_at = ?, updated_at = ?
           WHERE user_id = ?
             AND revoked_at IS NULL
             AND connection_id IN (
               SELECT id FROM mcp_connections WHERE user_id = ? AND oauth_profile_id = ?
             )`,
        )
        .bind(now, now, userId, userId, profileId),
      db
        .prepare(
          `UPDATE mcp_connections
           SET active_grant_id = NULL,
               oauth_profile_id = CASE WHEN ? = 1 THEN NULL ELSE oauth_profile_id END,
               status = CASE WHEN enabled = 1 THEN 'authorization_required' ELSE 'disabled' END,
               updated_at = ?
           WHERE user_id = ? AND oauth_profile_id = ?`,
        )
        .bind(issuerChanged ? 1 : 0, now, userId, profileId),
    );
  }

  await db.batch(statements);

  return toOAuthProfileView({
    ...existing,
    name: nextName,
    issuer: nextIssuer,
    client_id_masked: nextClientIdMasked,
    has_client_secret: nextHasClientSecret,
    credentials_key_version: encrypted.keyVersion,
    credentials_ciphertext: encrypted.ciphertext,
    updated_at: now,
  });
}

/** Deletes an OAuth profile and atomically revokes/detaches all dependent connection grants. */
export async function deleteOAuthProfile(
  db: D1Database,
  userId: string,
  profileId: string,
  nowIso?: string,
): Promise<boolean> {
  const existing = await getOAuthProfileRow(db, userId, profileId);
  if (!existing) return false;
  const now = resolveNowIso(nowIso);

  await db.batch([
    db
      .prepare(
        `UPDATE mcp_oauth_transactions
         SET consumed_at = ?
         WHERE user_id = ?
           AND consumed_at IS NULL
           AND connection_id IN (
             SELECT id FROM mcp_connections WHERE user_id = ? AND oauth_profile_id = ?
           )`,
      )
      .bind(now, userId, userId, profileId),
    db
      .prepare(
        `UPDATE mcp_connection_secrets
         SET revoked_at = ?, updated_at = ?
         WHERE user_id = ?
           AND revoked_at IS NULL
           AND connection_id IN (
             SELECT id FROM mcp_connections WHERE user_id = ? AND oauth_profile_id = ?
           )`,
      )
      .bind(now, now, userId, userId, profileId),
    db
      .prepare(
        `UPDATE mcp_connections
         SET oauth_profile_id = NULL,
             active_grant_id = NULL,
             status = CASE WHEN enabled = 1 THEN 'authorization_required' ELSE 'disabled' END,
             updated_at = ?
         WHERE user_id = ? AND oauth_profile_id = ?`,
      )
      .bind(now, userId, profileId),
    db
      .prepare("DELETE FROM oauth_profiles WHERE user_id = ? AND id = ?")
      .bind(userId, profileId),
  ]);

  return true;
}

const CONNECTION_SELECT_WITH_COUNTS = `
  SELECT
    c.*,
    COUNT(CASE WHEN t.present_in_catalog = 1 THEN 1 END) AS tool_count,
    COUNT(CASE WHEN t.present_in_catalog = 1 AND t.permission != 'deny' THEN 1 END) AS enabled_tool_count
  FROM mcp_connections c
  LEFT JOIN mcp_connection_tools t
    ON t.user_id = c.user_id AND t.connection_id = c.id
`;

/** Creates an account-scoped MCP server connection with endpoint and profile validation. */
export async function createConnection(
  db: D1Database,
  userId: string,
  input: CreateMcpConnectionInput,
): Promise<McpConnectionView> {
  const name = requireName(input.name, "Connection name");
  const { endpointUrl, endpointHost } = normalizeEndpoint(input.endpointUrl);
  const authMode = validateAuthMode(input.authMode ?? "auto");
  const enabled = input.enabled === false ? 0 : 1;
  const now = resolveNowIso(input.nowIso);
  const id = `con_${crypto.randomUUID()}`;

  let issuer =
    input.issuer !== undefined && input.issuer !== null && input.issuer.trim()
      ? normalizeIssuer(input.issuer)
      : null;
  const oauthProfileId = input.oauthProfileId?.trim() || null;
  if (oauthProfileId) {
    const profile = await getOAuthProfileRow(db, userId, oauthProfileId);
    if (!profile) {
      throw new IntegrationRegistryError("profile_not_found", "OAuth profile not found");
    }
    issuer = assertProfileCompatibleWithConnection(profile, authMode, issuer);
  }

  const authorizationUrl = normalizeOptionalHttpsUrl(input.authorizationUrl, "authorization URL");
  const tokenUrl = normalizeOptionalHttpsUrl(input.tokenUrl, "token URL");
  const registrationEndpoint = normalizeOptionalHttpsUrl(
    input.registrationEndpoint,
    "registration endpoint",
  );
  const scopes = normalizeScopes(input.scopes);
  const customHeaderName = validateHeaderName(input.customHeaderName);
  const protocolVersion = input.protocolVersion?.trim() || null;
  const lastError = input.lastError?.trim() || null;
  const status = defaultInitialStatus(enabled, authMode);

  await db
    .prepare(
      `INSERT INTO mcp_connections (
         id, user_id, name, endpoint_url, endpoint_host, auth_mode, status, enabled,
         oauth_profile_id, issuer, authorization_url, token_url, registration_endpoint,
         scopes_json, custom_header_name, protocol_version, active_grant_id,
         catalog_revision, catalog_fetched_at, last_error, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?)`,
    )
    .bind(
      id,
      userId,
      name,
      endpointUrl,
      endpointHost,
      authMode,
      status,
      enabled,
      oauthProfileId,
      issuer,
      authorizationUrl,
      tokenUrl,
      registrationEndpoint,
      JSON.stringify(scopes),
      customHeaderName,
      protocolVersion,
      lastError,
      now,
      now,
    )
    .run();

  const created = await getConnection(db, userId, id);
  if (!created) {
    throw new Error("Failed to load created MCP connection");
  }
  return created;
}

/** Lists all MCP connections owned by the user with discovered/enabled tool counts. */
export async function listConnections(
  db: D1Database,
  userId: string,
): Promise<McpConnectionView[]> {
  const result = await primaryD1(db)
    .prepare(
      `${CONNECTION_SELECT_WITH_COUNTS}
       WHERE c.user_id = ?
       GROUP BY c.id
       ORDER BY c.updated_at DESC, c.id ASC`,
    )
    .bind(userId)
    .all<McpConnectionWithCountsRow>();
  return result.results.map(toMcpConnectionView);
}

/** Loads a single MCP connection owned by the user, or null when missing or cross-account. */
export async function getConnection(
  db: D1Database,
  userId: string,
  connectionId: string,
): Promise<McpConnectionView | null> {
  const row = await primaryD1(db)
    .prepare(
      `${CONNECTION_SELECT_WITH_COUNTS}
       WHERE c.user_id = ? AND c.id = ?
       GROUP BY c.id`,
    )
    .bind(userId, connectionId)
    .first<McpConnectionWithCountsRow>();
  return row ? toMcpConnectionView(row) : null;
}

/** Updates connection settings, invalidating grants and/or clearing tool catalogs when required. */
export async function updateConnection(
  db: D1Database,
  userId: string,
  connectionId: string,
  input: UpdateMcpConnectionInput,
): Promise<McpConnectionView | null> {
  const existing = await getConnectionRow(db, userId, connectionId);
  if (!existing) return null;

  const now = resolveNowIso(input.nowIso);
  const nextName =
    input.name !== undefined ? requireName(input.name, "Connection name") : existing.name;
  const endpoint =
    input.endpointUrl !== undefined
      ? normalizeEndpoint(input.endpointUrl)
      : { endpointUrl: existing.endpoint_url, endpointHost: existing.endpoint_host };
  const nextAuthMode =
    input.authMode !== undefined ? validateAuthMode(input.authMode) : existing.auth_mode;

  let nextIssuer =
    input.issuer === undefined
      ? existing.issuer
      : input.issuer === null || !input.issuer.trim()
        ? null
        : normalizeIssuer(input.issuer);

  let nextOAuthProfileId =
    input.oauthProfileId === undefined
      ? existing.oauth_profile_id
      : input.oauthProfileId?.trim() || null;

  if ((nextAuthMode === "none" || nextAuthMode === "token") && input.oauthProfileId === undefined) {
    nextOAuthProfileId = null;
  }

  if (nextOAuthProfileId) {
    const profile = await getOAuthProfileRow(db, userId, nextOAuthProfileId);
    if (!profile) {
      throw new IntegrationRegistryError("profile_not_found", "OAuth profile not found");
    }
    nextIssuer = assertProfileCompatibleWithConnection(profile, nextAuthMode, nextIssuer);
  }

  const nextAuthorizationUrl =
    input.authorizationUrl === undefined
      ? existing.authorization_url
      : normalizeOptionalHttpsUrl(input.authorizationUrl, "authorization URL");
  const nextTokenUrl =
    input.tokenUrl === undefined
      ? existing.token_url
      : normalizeOptionalHttpsUrl(input.tokenUrl, "token URL");
  const nextRegistrationEndpoint =
    input.registrationEndpoint === undefined
      ? existing.registration_endpoint
      : normalizeOptionalHttpsUrl(input.registrationEndpoint, "registration endpoint");
  const nextScopesJson =
    input.scopes === undefined
      ? existing.scopes_json
      : JSON.stringify(normalizeScopes(input.scopes));
  const nextCustomHeaderName =
    input.customHeaderName === undefined
      ? existing.custom_header_name
      : validateHeaderName(input.customHeaderName);
  const nextProtocolVersion =
    input.protocolVersion === undefined
      ? existing.protocol_version
      : input.protocolVersion?.trim() || null;
  const nextLastError =
    input.lastError === undefined ? existing.last_error : input.lastError?.trim() || null;

  const endpointChanged = endpoint.endpointUrl !== existing.endpoint_url;
  const authModeChanged = nextAuthMode !== existing.auth_mode;
  const issuerChanged = nextIssuer !== existing.issuer;
  const scopesChanged = nextScopesJson !== existing.scopes_json;
  const profileChanged = nextOAuthProfileId !== existing.oauth_profile_id;
  const headerChanged = nextCustomHeaderName !== existing.custom_header_name;
  const oauthEndpointsChanged =
    nextAuthorizationUrl !== existing.authorization_url ||
    nextTokenUrl !== existing.token_url ||
    nextRegistrationEndpoint !== existing.registration_endpoint;

  const clearCatalog = endpointChanged || authModeChanged;
  const revokeGrant =
    clearCatalog || issuerChanged || scopesChanged || profileChanged || headerChanged || oauthEndpointsChanged;

  let nextStatus = existing.status;
  if (input.status !== undefined) {
    const requested = validateConnectionStatus(input.status);
    if (requested === "disabled") {
      throw new IntegrationRegistryError(
        "invalid_input",
        "Use setConnectionEnabled to disable or enable a connection",
      );
    }
    if (
      requested === "connected" &&
      (nextAuthMode === "oauth" || nextAuthMode === "token") &&
      (revokeGrant || existing.active_grant_id === null)
    ) {
      throw new IntegrationRegistryError(
        "invalid_input",
        "Cannot mark connection connected without an active credential grant",
      );
    }
    nextStatus = existing.enabled === 1 ? requested : "disabled";
  }

  if (revokeGrant) {
    nextStatus = statusAfterGrantInvalidation(existing.enabled, nextAuthMode);
  }

  const nextGrantId = revokeGrant ? null : existing.active_grant_id;
  const nextCatalogRevision = clearCatalog ? existing.catalog_revision + 1 : existing.catalog_revision;
  const nextCatalogFetchedAt = clearCatalog ? null : existing.catalog_fetched_at;

  const statements: D1PreparedStatement[] = [];
  if (revokeGrant) {
    statements.push(
      db
        .prepare(
          `UPDATE mcp_oauth_transactions
           SET consumed_at = ?
           WHERE user_id = ? AND connection_id = ? AND consumed_at IS NULL`,
        )
        .bind(now, userId, connectionId),
      db
        .prepare(
          `UPDATE mcp_connection_secrets
           SET revoked_at = ?, updated_at = ?
           WHERE user_id = ? AND connection_id = ? AND revoked_at IS NULL`,
        )
        .bind(now, now, userId, connectionId),
    );
  }
  if (clearCatalog) {
    statements.push(
      db
        .prepare("DELETE FROM mcp_connection_tools WHERE user_id = ? AND connection_id = ?")
        .bind(userId, connectionId),
    );
  }
  statements.push(
    db
      .prepare(
        `UPDATE mcp_connections
         SET name = ?, endpoint_url = ?, endpoint_host = ?, auth_mode = ?, status = ?,
             oauth_profile_id = ?, issuer = ?, authorization_url = ?, token_url = ?,
             registration_endpoint = ?, scopes_json = ?, custom_header_name = ?,
             protocol_version = ?, active_grant_id = ?, catalog_revision = ?,
             catalog_fetched_at = ?, last_error = ?, updated_at = ?
         WHERE user_id = ? AND id = ?`,
      )
      .bind(
        nextName,
        endpoint.endpointUrl,
        endpoint.endpointHost,
        nextAuthMode,
        nextStatus,
        nextOAuthProfileId,
        nextIssuer,
        nextAuthorizationUrl,
        nextTokenUrl,
        nextRegistrationEndpoint,
        nextScopesJson,
        nextCustomHeaderName,
        nextProtocolVersion,
        nextGrantId,
        nextCatalogRevision,
        nextCatalogFetchedAt,
        nextLastError,
        now,
        userId,
        connectionId,
      ),
  );

  await db.batch(statements);
  return getConnection(db, userId, connectionId);
}

/** Enables or disables a connection; disabling suppresses all its tools from active catalogs. */
export async function setConnectionEnabled(
  db: D1Database,
  userId: string,
  connectionId: string,
  enabled: boolean,
  nowIso?: string,
): Promise<McpConnectionView | null> {
  const existing = await getConnectionRow(db, userId, connectionId);
  if (!existing) return null;
  const now = resolveNowIso(nowIso);

  if (!enabled) {
    await db
      .prepare(
        `UPDATE mcp_connections
         SET enabled = 0, status = 'disabled', updated_at = ?
         WHERE user_id = ? AND id = ?`,
      )
      .bind(now, userId, connectionId)
      .run();
    return getConnection(db, userId, connectionId);
  }

  let nextStatus: McpConnectionStatus = "authorization_required";
  if (existing.auth_mode === "none") {
    nextStatus = "connected";
  } else if (existing.active_grant_id) {
    const activeSecret = await primaryD1(db)
      .prepare(
        `SELECT grant_id FROM mcp_connection_secrets
         WHERE grant_id = ? AND user_id = ? AND connection_id = ? AND revoked_at IS NULL`,
      )
      .bind(existing.active_grant_id, userId, connectionId)
      .first<{ grant_id: string }>();
    nextStatus = activeSecret ? "connected" : "authorization_required";
  }

  await db
    .prepare(
      `UPDATE mcp_connections
       SET enabled = 1, status = ?, updated_at = ?
       WHERE user_id = ? AND id = ?`,
    )
    .bind(nextStatus, now, userId, connectionId)
    .run();

  return getConnection(db, userId, connectionId);
}

/** Atomically deletes a connection and all of its grants, OAuth transactions, and tool records. */
export async function deleteConnection(
  db: D1Database,
  userId: string,
  connectionId: string,
): Promise<boolean> {
  const existing = await getConnectionRow(db, userId, connectionId);
  if (!existing) return false;

  await db.batch([
    db
      .prepare("DELETE FROM mcp_connection_tools WHERE user_id = ? AND connection_id = ?")
      .bind(userId, connectionId),
    db
      .prepare("DELETE FROM mcp_oauth_transactions WHERE user_id = ? AND connection_id = ?")
      .bind(userId, connectionId),
    db
      .prepare("DELETE FROM mcp_connection_secrets WHERE user_id = ? AND connection_id = ?")
      .bind(userId, connectionId),
    db
      .prepare("DELETE FROM mcp_connections WHERE user_id = ? AND id = ?")
      .bind(userId, connectionId),
  ]);

  return true;
}

/** Encrypts and rotates a connection's active credential grant, revoking all prior grants. */
export async function saveConnectionSecrets(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  input: SaveConnectionSecretsInput,
): Promise<McpConnectionView | null> {
  const existing = await getConnectionRow(db, userId, connectionId);
  if (!existing) return null;

  if (existing.auth_mode === "none") {
    throw new IntegrationRegistryError(
      "invalid_input",
      "Cannot store credentials for a connection with auth_mode 'none'",
    );
  }
  if (existing.auth_mode !== "auto" && existing.auth_mode !== input.kind) {
    throw new IntegrationRegistryError(
      "invalid_input",
      `Credential kind "${input.kind}" does not match connection auth_mode "${existing.auth_mode}"`,
    );
  }

  const now = resolveNowIso(input.nowIso);
  const grantId = `grt_${crypto.randomUUID()}`;

  let payload: McpConnectionSecretPayload;
  let issuer: string | null = existing.issuer;
  let scopes: string | null = null;
  let expiresAt: string | null = null;
  let nextCustomHeaderName = existing.custom_header_name;

  if (input.kind === "token") {
    const token = requireNonEmpty(input.token, "Token");
    const validatedHeader =
      input.customHeaderName === undefined
        ? existing.custom_header_name
        : validateHeaderName(input.customHeaderName);
    nextCustomHeaderName = validatedHeader;
    const tokenPayload: McpTokenSecretPayload = {
      kind: "token",
      token,
      ...(validatedHeader ? { customHeaderName: validatedHeader } : {}),
    };
    payload = tokenPayload;
  } else {
    const normalizedIssuer = normalizeIssuer(input.issuer);
    if (existing.issuer !== null && normalizedIssuer !== existing.issuer) {
      throw new IntegrationRegistryError(
        "issuer_mismatch",
        "Grant issuer does not match the connection issuer",
      );
    }
    issuer = normalizedIssuer;
    const accessToken = requireNonEmpty(input.accessToken, "Access token");
    scopes = normalizeScopeString(input.scope);
    expiresAt =
      input.expiresAt !== undefined && input.expiresAt !== null
        ? resolveNowIso(input.expiresAt)
        : null;
    const oauthPayload: McpOAuthGrantSecretPayload = {
      kind: "oauth",
      issuer: normalizedIssuer,
      accessToken,
      ...(input.refreshToken?.trim() ? { refreshToken: input.refreshToken.trim() } : {}),
      ...(input.tokenType?.trim() ? { tokenType: input.tokenType.trim() } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(scopes ? { scope: scopes } : {}),
      ...(input.clientId?.trim() ? { clientId: input.clientId.trim() } : {}),
      ...(input.clientSecret?.trim() ? { clientSecret: input.clientSecret.trim() } : {}),
    };
    payload = oauthPayload;
  }

  const encrypted = await encryptIntegrationJson(env, payload, {
    kind: "connection_grant",
    userId,
    connectionId,
    grantId,
  });

  await db.batch([
    db
      .prepare(
        `UPDATE mcp_connection_secrets
         SET revoked_at = ?, updated_at = ?
         WHERE user_id = ? AND connection_id = ? AND revoked_at IS NULL`,
      )
      .bind(now, now, userId, connectionId),
    db
      .prepare(
        `INSERT INTO mcp_connection_secrets (
           grant_id, connection_id, user_id, kind, key_version, ciphertext,
           issuer, scopes, expires_at, revoked_at, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .bind(
        grantId,
        connectionId,
        userId,
        input.kind,
        encrypted.keyVersion,
        encrypted.ciphertext,
        issuer,
        scopes,
        expiresAt,
        now,
        now,
      ),
    db
      .prepare(
        `UPDATE mcp_connections
         SET active_grant_id = ?,
             issuer = COALESCE(?, issuer),
             custom_header_name = ?,
             status = CASE WHEN enabled = 1 THEN 'connected' ELSE 'disabled' END,
             last_error = NULL,
             updated_at = ?
         WHERE user_id = ? AND id = ?`,
      )
      .bind(grantId, issuer, nextCustomHeaderName, now, userId, connectionId),
  ]);

  return getConnection(db, userId, connectionId);
}

/** Loads and decrypts the active, unrevoked grant for a user's connection (never stale or cross-user). */
export async function getConnectionSecrets(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  expectedGrantId?: string,
): Promise<ResolvedConnectionSecret | null> {
  const row = expectedGrantId
    ? await primaryD1(db)
        .prepare(
          `SELECT s.*
           FROM mcp_connections c
           INNER JOIN mcp_connection_secrets s
             ON s.grant_id = c.active_grant_id
            AND s.connection_id = c.id
            AND s.user_id = c.user_id
           WHERE c.user_id = ?
             AND c.id = ?
             AND c.active_grant_id = ?
             AND s.revoked_at IS NULL`,
        )
        .bind(userId, connectionId, expectedGrantId)
        .first<McpConnectionSecretRow>()
    : await primaryD1(db)
        .prepare(
          `SELECT s.*
           FROM mcp_connections c
           INNER JOIN mcp_connection_secrets s
             ON s.grant_id = c.active_grant_id
            AND s.connection_id = c.id
            AND s.user_id = c.user_id
           WHERE c.user_id = ?
             AND c.id = ?
             AND s.revoked_at IS NULL`,
        )
        .bind(userId, connectionId)
        .first<McpConnectionSecretRow>();

  if (!row) return null;

  const payload = await decryptIntegrationJson<McpConnectionSecretPayload>(
    env,
    { keyVersion: row.key_version, ciphertext: row.ciphertext },
    { kind: "connection_grant", userId, connectionId, grantId: row.grant_id },
  );

  if (payload.kind !== row.kind) {
    throw new IntegrationRegistryError("invalid_input", "Stored grant kind integrity mismatch");
  }
  if (payload.kind === "oauth" && row.issuer !== null && payload.issuer !== row.issuer) {
    throw new IntegrationRegistryError("issuer_mismatch", "Stored grant issuer integrity mismatch");
  }

  return {
    grantId: row.grant_id,
    connectionId: row.connection_id,
    userId: row.user_id,
    kind: row.kind,
    keyVersion: row.key_version,
    issuer: row.issuer,
    scopes: row.scopes,
    expiresAt: row.expires_at,
    payload,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Revokes the active grant and pending OAuth transactions for a user's connection. */
export async function revokeConnectionGrant(
  db: D1Database,
  userId: string,
  connectionId: string,
  nowIso?: string,
): Promise<boolean> {
  const existing = await getConnectionRow(db, userId, connectionId);
  if (!existing) return false;
  const now = resolveNowIso(nowIso);

  await db.batch([
    db
      .prepare(
        `UPDATE mcp_oauth_transactions
         SET consumed_at = ?
         WHERE user_id = ? AND connection_id = ? AND consumed_at IS NULL`,
      )
      .bind(now, userId, connectionId),
    db
      .prepare(
        `UPDATE mcp_connection_secrets
         SET revoked_at = ?, updated_at = ?
         WHERE user_id = ? AND connection_id = ? AND revoked_at IS NULL`,
      )
      .bind(now, now, userId, connectionId),
    db
      .prepare(
        `UPDATE mcp_connections
         SET active_grant_id = NULL,
             status = ?,
             updated_at = ?
         WHERE user_id = ? AND id = ?`,
      )
      .bind(statusAfterGrantInvalidation(existing.enabled, existing.auth_mode), now, userId, connectionId),
  ]);

  return true;
}

/** Persists a single-use, session-bound, expiring MCP OAuth transaction with encrypted PKCE verifier. */
export async function createMcpOAuthTransaction(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  input: CreateMcpOAuthTransactionInput,
): Promise<McpOAuthTransactionView | null> {
  const connection = await getConnectionRow(db, userId, input.connectionId);
  if (!connection) return null;

  const sessionId = requireNonEmpty(input.sessionId, "Session ID");
  const state = requireNonEmpty(input.state, "OAuth state");
  const issuer = normalizeIssuer(input.issuer);
  if (connection.issuer !== null && issuer !== connection.issuer) {
    throw new IntegrationRegistryError(
      "issuer_mismatch",
      "OAuth transaction issuer does not match the connection issuer",
    );
  }
  const redirectUri = normalizeRedirectUri(input.redirectUri);
  const scopes = normalizeScopeString(input.scopes) ?? "";
  const codeVerifier = requireNonEmpty(input.codeVerifier, "PKCE code verifier");
  const now = resolveNowIso(input.nowIso);
  const expiresAt = resolveNowIso(input.expiresAt);
  if (expiresAt <= now) {
    throw new IntegrationRegistryError("invalid_input", "OAuth transaction expiry must be in the future");
  }

  const id = `otx_${crypto.randomUUID()}`;
  const stateHash = await sha256Hex(state);
  const payload: McpOAuthTransactionSecretPayload = { codeVerifier };
  const encrypted = await encryptIntegrationJson(env, payload, {
    kind: "oauth_transaction",
    userId,
    transactionId: id,
    connectionId: connection.id,
  });

  await db
    .prepare(
      `INSERT INTO mcp_oauth_transactions (
         id, user_id, session_id, connection_id, state_hash, issuer, redirect_uri,
         scopes, key_version, pkce_ciphertext, expires_at, consumed_at, created_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .bind(
      id,
      userId,
      sessionId,
      connection.id,
      stateHash,
      issuer,
      redirectUri,
      scopes,
      encrypted.keyVersion,
      encrypted.ciphertext,
      expiresAt,
      now,
    )
    .run();

  return {
    id,
    connectionId: connection.id,
    issuer,
    redirectUri,
    scopes,
    expiresAt,
    createdAt: now,
  };
}

/** Atomically consumes an unexpired, session-bound MCP OAuth transaction and decrypts its PKCE verifier. */
export async function consumeMcpOAuthTransaction(
  db: D1Database,
  env: IntegrationCryptoEnv,
  input: ConsumeMcpOAuthTransactionInput,
): Promise<ConsumedMcpOAuthTransaction | null> {
  const userId = input.userId.trim();
  const sessionId = input.sessionId.trim();
  const state = input.state.trim();
  if (!userId || !sessionId || !state) return null;

  const now = resolveNowIso(input.nowIso);
  const stateHash = await sha256Hex(state);

  const row = input.connectionId
    ? await db
        .prepare(
          `UPDATE mcp_oauth_transactions
           SET consumed_at = ?
           WHERE state_hash = ?
             AND user_id = ?
             AND session_id = ?
             AND connection_id = ?
             AND consumed_at IS NULL
             AND expires_at > ?
             AND EXISTS (
               SELECT 1 FROM mcp_connections c
               WHERE c.id = mcp_oauth_transactions.connection_id
                 AND c.user_id = mcp_oauth_transactions.user_id
             )
           RETURNING *`,
        )
        .bind(now, stateHash, userId, sessionId, input.connectionId, now)
        .first<McpOAuthTransactionRow>()
    : await db
        .prepare(
          `UPDATE mcp_oauth_transactions
           SET consumed_at = ?
           WHERE state_hash = ?
             AND user_id = ?
             AND session_id = ?
             AND consumed_at IS NULL
             AND expires_at > ?
             AND EXISTS (
               SELECT 1 FROM mcp_connections c
               WHERE c.id = mcp_oauth_transactions.connection_id
                 AND c.user_id = mcp_oauth_transactions.user_id
             )
           RETURNING *`,
        )
        .bind(now, stateHash, userId, sessionId, now)
        .first<McpOAuthTransactionRow>();

  if (!row || !row.consumed_at) return null;

  const payload = await decryptIntegrationJson<McpOAuthTransactionSecretPayload>(
    env,
    { keyVersion: row.key_version, ciphertext: row.pkce_ciphertext },
    {
      kind: "oauth_transaction",
      userId: row.user_id,
      transactionId: row.id,
      connectionId: row.connection_id,
    },
  );

  return {
    id: row.id,
    userId: row.user_id,
    sessionId: row.session_id,
    connectionId: row.connection_id,
    issuer: row.issuer,
    redirectUri: row.redirect_uri,
    scopes: row.scopes,
    codeVerifier: payload.codeVerifier,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
  };
}

/** Saves a refreshed tool catalog revision, defaulting new tools to Ask, resetting Allow on material changes, and preserving Deny. */
export async function saveConnectionCatalog(
  db: D1Database,
  userId: string,
  connectionId: string,
  input: SaveConnectionCatalogInput,
): Promise<CatalogRevisionSummary | null> {
  const connection = await getConnectionRow(db, userId, connectionId);
  if (!connection) return null;

  const seenNames = new Set<string>();
  for (const tool of input.tools) {
    const trimmed = tool.name.trim();
    if (!trimmed) {
      throw new IntegrationRegistryError("invalid_input", "Tool name must be non-empty");
    }
    if (trimmed !== tool.name) {
      throw new IntegrationRegistryError("invalid_input", "Tool name must not have surrounding whitespace");
    }
    if (seenNames.has(trimmed)) {
      throw new IntegrationRegistryError("invalid_input", `Duplicate tool name "${trimmed}" in catalog`);
    }
    seenNames.add(trimmed);
  }

  const fetchedAt = resolveNowIso(input.fetchedAt);
  const nextRevision = connection.catalog_revision + 1;
  const existingRows = await primaryD1(db)
    .prepare("SELECT * FROM mcp_connection_tools WHERE user_id = ? AND connection_id = ?")
    .bind(userId, connectionId)
    .all<McpConnectionToolRow>();
  const existingByName = new Map(existingRows.results.map((row) => [row.tool_name, row]));

  let addedCount = 0;
  let updatedCount = 0;
  let resetToAskCount = 0;
  let removedCount = 0;

  const statements: D1PreparedStatement[] = [];

  for (const tool of input.tools) {
    const materialHash = await computeToolMaterialHash(tool);
    const prev = existingByName.get(tool.name);
    let nextPermission: McpToolPermission = "ask";

    if (!prev) {
      addedCount++;
    } else {
      if (prev.present_in_catalog === 0) {
        addedCount++;
      } else {
        updatedCount++;
      }
      if (prev.permission === "deny") {
        nextPermission = "deny";
      } else if (prev.material_hash !== materialHash) {
        if (prev.permission === "allow") resetToAskCount++;
        nextPermission = "ask";
      } else {
        nextPermission = prev.permission;
      }
    }

    const inputSchemaJson = JSON.stringify(canonicalizeValue(tool.inputSchema ?? {}));
    const annotationsJson = tool.annotations
      ? JSON.stringify(canonicalizeValue(tool.annotations))
      : null;

    statements.push(
      db
        .prepare(
          `INSERT INTO mcp_connection_tools (
             user_id, connection_id, tool_name, title, description, input_schema_json,
             annotations_json, material_hash, catalog_revision, permission, present_in_catalog, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT(user_id, connection_id, tool_name) DO UPDATE SET
             title = excluded.title,
             description = excluded.description,
             input_schema_json = excluded.input_schema_json,
             annotations_json = excluded.annotations_json,
             material_hash = excluded.material_hash,
             catalog_revision = excluded.catalog_revision,
             permission = excluded.permission,
             present_in_catalog = 1,
             updated_at = excluded.updated_at`,
        )
        .bind(
          userId,
          connectionId,
          tool.name,
          tool.title ?? null,
          tool.description ?? null,
          inputSchemaJson,
          annotationsJson,
          materialHash,
          nextRevision,
          nextPermission,
          fetchedAt,
        ),
    );
  }

  for (const prev of existingRows.results) {
    if (prev.present_in_catalog === 1 && !seenNames.has(prev.tool_name)) {
      removedCount++;
      statements.push(
        db
          .prepare(
            `UPDATE mcp_connection_tools
             SET present_in_catalog = 0,
                 permission = CASE WHEN permission = 'deny' THEN 'deny' ELSE 'ask' END,
                 catalog_revision = ?,
                 updated_at = ?
             WHERE user_id = ? AND connection_id = ? AND tool_name = ?`,
          )
          .bind(nextRevision, fetchedAt, userId, connectionId, prev.tool_name),
      );
    }
  }

  const nextProtocolVersion =
    input.protocolVersion === undefined
      ? connection.protocol_version
      : input.protocolVersion?.trim() || null;

  statements.push(
    db
      .prepare(
        `UPDATE mcp_connections
         SET catalog_revision = ?, catalog_fetched_at = ?, protocol_version = ?, updated_at = ?
         WHERE user_id = ? AND id = ?`,
      )
      .bind(nextRevision, fetchedAt, nextProtocolVersion, fetchedAt, userId, connectionId),
  );

  await db.batch(statements);

  return {
    connectionId,
    catalogRevision: nextRevision,
    catalogFetchedAt: fetchedAt,
    totalTools: input.tools.length,
    addedCount,
    updatedCount,
    resetToAskCount,
    removedCount,
  };
}

/** Sets Deny, Ask, or Allow permission for a user's connection tool and bumps catalog revision. */
export async function setToolPermission(
  db: D1Database,
  userId: string,
  connectionId: string,
  toolName: string,
  permission: McpToolPermission,
  nowIso?: string,
): Promise<McpToolView | null> {
  const validPermission = validatePermission(permission);
  const now = resolveNowIso(nowIso);

  const existing = await primaryD1(db)
    .prepare(
      `SELECT tool_name FROM mcp_connection_tools
       WHERE user_id = ? AND connection_id = ? AND tool_name = ? AND present_in_catalog = 1`,
    )
    .bind(userId, connectionId, toolName)
    .first<{ tool_name: string }>();
  if (!existing) return null;

  await db.batch([
    db
      .prepare(
        `UPDATE mcp_connections
         SET catalog_revision = catalog_revision + 1, updated_at = ?
         WHERE user_id = ? AND id = ?`,
      )
      .bind(now, userId, connectionId),
    db
      .prepare(
        `UPDATE mcp_connection_tools
         SET permission = ?,
             catalog_revision = (
               SELECT catalog_revision FROM mcp_connections WHERE user_id = ? AND id = ?
             ),
             updated_at = ?
         WHERE user_id = ? AND connection_id = ? AND tool_name = ? AND present_in_catalog = 1`,
      )
      .bind(validPermission, userId, connectionId, now, userId, connectionId, toolName),
  ]);

  const updated = await primaryD1(db)
    .prepare(
      `SELECT * FROM mcp_connection_tools
       WHERE user_id = ? AND connection_id = ? AND tool_name = ? AND present_in_catalog = 1`,
    )
    .bind(userId, connectionId, toolName)
    .first<McpConnectionToolRow>();
  return updated ? toMcpToolView(updated) : null;
}

/** Lists all currently cataloged tools for a user's connection. */
export async function listConnectionTools(
  db: D1Database,
  userId: string,
  connectionId: string,
): Promise<McpToolView[]> {
  const result = await primaryD1(db)
    .prepare(
      `SELECT t.*
       FROM mcp_connection_tools t
       INNER JOIN mcp_connections c
         ON c.user_id = t.user_id AND c.id = t.connection_id
       WHERE t.user_id = ?
         AND t.connection_id = ?
         AND t.present_in_catalog = 1
       ORDER BY t.tool_name ASC`,
    )
    .bind(userId, connectionId)
    .all<McpConnectionToolRow>();
  return result.results.map(toMcpToolView);
}

/** Lists visible (non-denied) tools across all enabled, non-disabled connections for a user. */
export async function listEnabledCatalogToolsForUser(
  db: D1Database,
  userId: string,
): Promise<McpEnabledCatalogToolView[]> {
  const result = await primaryD1(db)
    .prepare(
      `SELECT
         t.*,
         c.name AS connection_name,
         c.endpoint_host,
         c.active_grant_id,
         c.status AS connection_status,
         c.auth_mode
       FROM mcp_connection_tools t
       INNER JOIN mcp_connections c
         ON c.user_id = t.user_id AND c.id = t.connection_id
       WHERE t.user_id = ?
         AND t.present_in_catalog = 1
         AND t.permission != 'deny'
         AND c.enabled = 1
         AND c.status != 'disabled'
       ORDER BY c.name ASC, t.tool_name ASC`,
    )
    .bind(userId)
    .all<McpEnabledCatalogToolRow>();
  return result.results.map(toEnabledCatalogToolView);
}
