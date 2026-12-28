import { sha256Hex } from "../auth";
import { assertStreamableHttpEndpoint, McpClientError } from "../mcpClient";
import type {
  CatalogToolInput,
  IntegrationRegistryErrorCode,
  McpAuthMode,
  McpConnectionMetadataPayload,
  McpConnectionStatus,
  McpConnectionToolEncryptedPayload,
  McpConnectionToolV2Row,
  McpConnectionV2Row,
  McpConnectionV2WithCountsRow,
  McpConnectionView,
  McpEnabledCatalogToolV2Row,
  McpEnabledCatalogToolView,
  McpToolPermission,
  McpToolView,
  OAuthProfileEncryptedPayload,
  OAuthProfileV2Row,
  OAuthProfileView,
} from "../types/integrations";
import {
  OutboundPolicyError,
  validateOutboundHeaders,
  validateOutboundUrlSync,
} from "../utils/outbound";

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
const MAX_LAST_ERROR_LENGTH = 500;

export class IntegrationRegistryError extends Error {
  constructor(
    public readonly code: IntegrationRegistryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "IntegrationRegistryError";
  }
}

export function resolveNowIso(override?: string): string {
  if (override !== undefined) {
    const trimmed = override.trim();
    if (!trimmed || Number.isNaN(Date.parse(trimmed))) {
      throw new IntegrationRegistryError("invalid_input", "Invalid timestamp");
    }
    return new Date(trimmed).toISOString();
  }
  return new Date().toISOString();
}

export function requireName(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_NAME_LENGTH) {
    throw new IntegrationRegistryError(
      "invalid_input",
      `${label} must be between 1 and ${MAX_NAME_LENGTH} characters`,
    );
  }
  return trimmed;
}

export function requireNonEmpty(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new IntegrationRegistryError("invalid_input", `${label} is required`);
  }
  return trimmed;
}

export function normalizeLastError(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, MAX_LAST_ERROR_LENGTH) : null;
}

export function maskClientId(clientId: string): string {
  const trimmed = clientId.trim();
  if (trimmed.length <= 4) return "••••";
  if (trimmed.length <= 10) return `${trimmed.slice(0, 2)}••••${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function normalizeEndpoint(rawUrl: string): { endpointUrl: string; endpointHost: string } {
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

export function normalizeIssuer(rawIssuer: string): string {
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

export function normalizeOptionalHttpsUrl(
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

export function normalizeRedirectUri(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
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

export function validateHeaderName(raw: string | null | undefined): string | null {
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

export function normalizeScopes(scopes: string[] | undefined): string[] {
  if (!scopes) return [];
  const unique = new Set<string>();
  for (const scope of scopes) {
    const trimmed = scope.trim();
    if (trimmed) unique.add(trimmed);
  }
  return Array.from(unique).sort();
}

export function normalizeScopeString(scope: string | string[] | null | undefined): string | null {
  if (scope === undefined || scope === null) return null;
  const normalized = normalizeScopes(Array.isArray(scope) ? scope : scope.split(/\s+/));
  return normalized.length > 0 ? normalized.join(" ") : null;
}

export function validateAuthMode(mode: McpAuthMode): McpAuthMode {
  if (!VALID_AUTH_MODES.has(mode)) {
    throw new IntegrationRegistryError("invalid_input", `Unsupported auth mode "${String(mode)}"`);
  }
  return mode;
}

export function validateConnectionStatus(status: McpConnectionStatus): McpConnectionStatus {
  if (!VALID_CONNECTION_STATUSES.has(status)) {
    throw new IntegrationRegistryError(
      "invalid_input",
      `Unsupported connection status "${String(status)}"`,
    );
  }
  return status;
}

export function validatePermission(permission: McpToolPermission): McpToolPermission {
  if (!VALID_PERMISSIONS.has(permission)) {
    throw new IntegrationRegistryError(
      "invalid_input",
      `Unsupported tool permission "${String(permission)}"`,
    );
  }
  return permission;
}

/**
 * State machine for grantless enabled connections:
 * - `none` -> `pending` initially (and `connected` when explicitly enabled with no auth required)
 * - `auto` -> `pending` until discovery determines whether OAuth/token is required
 * - `oauth` / `token` -> `authorization_required` until a valid active grant exists
 */
export function grantlessEnabledStatus(authMode: McpAuthMode): McpConnectionStatus {
  return authMode === "oauth" || authMode === "token" ? "authorization_required" : "pending";
}

export function assertProfileCompatible(
  profile: { issuer: string },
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

function setOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  target[key] = value;
}

export function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) setOwnDataProperty(sorted, key, canonicalizeValue(entry));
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
    if (value !== undefined) setOwnDataProperty(behavioral, key, canonicalizeValue(value));
  }
  return behavioral;
}

/** Returns true only when MCP annotations explicitly mark the tool read-only (`readOnlyHint === true`). */
export function isReadOnlyHint(annotations: Record<string, unknown> | null | undefined): boolean {
  return annotations?.readOnlyHint === true;
}

/** Auto-allows explicitly read-only tools and defaults write/unknown tools to per-invocation Ask. */
export function defaultToolPermission(
  annotations: Record<string, unknown> | null | undefined,
): McpToolPermission {
  return isReadOnlyHint(annotations) ? "allow" : "ask";
}

/** Computes a deterministic hash over tool identity, normalized inputSchema, and behavioral annotations. */
export async function computeToolMaterialHash(tool: CatalogToolInput): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      name: tool.name,
      inputSchema: canonicalizeValue(tool.inputSchema ?? {}),
      annotations: extractBehaviorAnnotations(tool.annotations),
    }),
  );
}

export function validateCatalogTools(tools: CatalogToolInput[]): Set<string> {
  const seenNames = new Set<string>();
  for (const tool of tools) {
    const trimmed = tool.name.trim();
    if (!trimmed) {
      throw new IntegrationRegistryError("invalid_input", "Tool name must be non-empty");
    }
    if (trimmed !== tool.name) {
      throw new IntegrationRegistryError(
        "invalid_input",
        "Tool name must not have surrounding whitespace",
      );
    }
    if (seenNames.has(trimmed)) {
      throw new IntegrationRegistryError("invalid_input", `Duplicate tool name "${trimmed}" in catalog`);
    }
    seenNames.add(trimmed);
  }
  return seenNames;
}

export function parseJsonObject(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function toOAuthProfileView(
  row: OAuthProfileV2Row,
  payload: OAuthProfileEncryptedPayload,
): OAuthProfileView {
  return {
    id: row.id,
    name: payload.name,
    issuer: payload.issuer,
    clientIdMasked: payload.clientIdMasked,
    hasClientSecret: payload.hasClientSecret,
    keyVersion: row.credentials_key_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toMcpConnectionView(
  row: McpConnectionV2WithCountsRow,
  metadata: McpConnectionMetadataPayload,
): McpConnectionView {
  const enabled = row.enabled === 1;
  return {
    id: row.id,
    name: metadata.name,
    endpointUrl: metadata.endpointUrl,
    endpointHost: metadata.endpointHost,
    authMode: row.auth_mode,
    status: row.status,
    enabled,
    oauthProfileId: row.oauth_profile_id,
    issuer: metadata.issuer,
    authorizationUrl: metadata.authorizationUrl,
    tokenUrl: metadata.tokenUrl,
    registrationEndpoint: metadata.registrationEndpoint,
    scopes: metadata.scopes,
    customHeaderName: metadata.customHeaderName,
    protocolVersion: metadata.protocolVersion,
    activeGrantId: row.active_grant_id,
    hasActiveGrant: row.active_grant_id !== null,
    catalogRevision: row.catalog_revision,
    catalogFetchedAt: row.catalog_fetched_at,
    toolCount: Number(row.tool_count ?? 0),
    enabledToolCount: enabled ? Number(row.enabled_tool_count ?? 0) : 0,
    lastError: metadata.lastError,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toMcpToolView(
  row: McpConnectionToolV2Row,
  payload: McpConnectionToolEncryptedPayload,
): McpToolView {
  return {
    toolId: row.tool_id,
    connectionId: row.connection_id,
    toolName: payload.toolName,
    title: payload.title,
    description: payload.description,
    inputSchema: payload.inputSchema,
    annotations: payload.annotations,
    materialHash: row.material_hash,
    catalogRevision: row.catalog_revision,
    permission: row.permission,
    updatedAt: row.updated_at,
  };
}

export function toEnabledCatalogToolView(
  row: McpEnabledCatalogToolV2Row,
  payload: McpConnectionToolEncryptedPayload,
  connectionMetadata: McpConnectionMetadataPayload,
): McpEnabledCatalogToolView {
  return {
    ...toMcpToolView(row, payload),
    connectionName: connectionMetadata.name,
    endpointHost: connectionMetadata.endpointHost,
    activeGrantId: row.active_grant_id,
    connectionStatus: row.connection_status,
    authMode: row.auth_mode,
  };
}

/** Shared SQL guard matching grant- and ciphertext-bound metadata without exposing plaintext in SQL. */
export const CONNECTION_SECRET_CAS_WHERE = `user_id = ?
  AND id = ?
  AND active_grant_id IS ?
  AND auth_mode = ?
  AND oauth_profile_id IS ?
  AND metadata_key_version = ?
  AND metadata_ciphertext = ?`;

export function connectionSecretCasBindings(userId: string, row: McpConnectionV2Row): unknown[] {
  return [
    userId,
    row.id,
    row.active_grant_id,
    row.auth_mode,
    row.oauth_profile_id,
    row.metadata_key_version,
    row.metadata_ciphertext,
  ];
}

/** Shared SQL guard matching the exact validated connection snapshot (including updated_at) for CAS batches. */
export const CONNECTION_CAS_WHERE = `${CONNECTION_SECRET_CAS_WHERE}
  AND updated_at = ?`;

export function connectionCasBindings(userId: string, row: McpConnectionV2Row): unknown[] {
  return [...connectionSecretCasBindings(userId, row), row.updated_at];
}

/** Builds CAS-guarded statements that consume pending OAuth transactions and revoke active secrets for one connection. */
export function buildConnectionRevocationStatements(
  db: D1Database,
  userId: string,
  connectionId: string,
  now: string,
  guardSql?: string,
  guardBindings: unknown[] = [],
): D1PreparedStatement[] {
  const extra = guardSql ? ` AND ${guardSql}` : "";
  return [
    db
      .prepare(
        `UPDATE mcp_oauth_transactions_v2
         SET consumed_at = ?
         WHERE user_id = ? AND connection_id = ? AND consumed_at IS NULL${extra}`,
      )
      .bind(now, userId, connectionId, ...guardBindings),
    db
      .prepare(
        `UPDATE mcp_connection_secrets_v2
         SET revoked_at = ?, updated_at = ?
         WHERE user_id = ? AND connection_id = ? AND revoked_at IS NULL${extra}`,
      )
      .bind(now, now, userId, connectionId, ...guardBindings),
  ];
}

/** Builds CAS-guarded statements that revoke grants, consume transactions, and optionally detach all connections for a profile. */
export function buildProfileRevocationStatements(
  db: D1Database,
  userId: string,
  profile: OAuthProfileV2Row,
  now: string,
  detachProfile: boolean,
): D1PreparedStatement[] {
  const profileGuard = `EXISTS (
    SELECT 1 FROM oauth_profiles_v2
    WHERE user_id = ? AND id = ? AND updated_at = ? AND credentials_key_version = ? AND credentials_ciphertext = ?
  )`;
  const guardBindings = [
    userId,
    profile.id,
    profile.updated_at,
    profile.credentials_key_version,
    profile.credentials_ciphertext,
  ];
  const dependentConnSubquery = `SELECT id FROM mcp_connections_v2 WHERE user_id = ? AND oauth_profile_id = ?`;

  return [
    db
      .prepare(
        `UPDATE mcp_oauth_transactions_v2
         SET consumed_at = ?
         WHERE user_id = ?
           AND consumed_at IS NULL
           AND connection_id IN (${dependentConnSubquery})
           AND ${profileGuard}`,
      )
      .bind(now, userId, userId, profile.id, ...guardBindings),
    db
      .prepare(
        `UPDATE mcp_connection_secrets_v2
         SET revoked_at = ?, updated_at = ?
         WHERE user_id = ?
           AND revoked_at IS NULL
           AND connection_id IN (${dependentConnSubquery})
           AND ${profileGuard}`,
      )
      .bind(now, now, userId, userId, profile.id, ...guardBindings),
    db
      .prepare(
        `UPDATE mcp_connections_v2
         SET active_grant_id = NULL,
             oauth_profile_id = CASE WHEN ? = 1 THEN NULL ELSE oauth_profile_id END,
             status = CASE
               WHEN enabled != 1 THEN 'disabled'
               WHEN auth_mode IN ('oauth', 'token') THEN 'authorization_required'
               ELSE 'pending'
             END,
             updated_at = ?
         WHERE user_id = ? AND oauth_profile_id = ? AND ${profileGuard}`,
      )
      .bind(detachProfile ? 1 : 0, now, userId, profile.id, ...guardBindings),
  ];
}
