import { sha256Hex } from "../auth";
import { primaryD1 } from "../db";
import type {
  CatalogRevisionSummary,
  ConsumeMcpOAuthTransactionInput,
  ConsumedMcpOAuthTransaction,
  CreateMcpConnectionInput,
  CreateMcpOAuthTransactionInput,
  CreateOAuthProfileInput,
  IntegrationCryptoEnv,
  MarkConnectionStatusInput,
  McpConnectionRow,
  McpConnectionSecretPayload,
  McpConnectionSecretRow,
  McpConnectionToolRow,
  McpConnectionView,
  McpConnectionWithCountsRow,
  McpEnabledCatalogToolRow,
  McpEnabledCatalogToolView,
  McpOAuthGrantSecretPayload,
  McpOAuthTransactionMetadata,
  McpOAuthTransactionRow,
  McpOAuthTransactionSecretPayload,
  McpOAuthTransactionView,
  McpTokenSecretPayload,
  McpToolExecutionState,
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
import { decryptIntegrationJson, encryptIntegrationJson } from "./crypto";
import {
  CONNECTION_CAS_WHERE,
  CONNECTION_SECRET_CAS_WHERE,
  IntegrationRegistryError,
  assertProfileCompatible,
  buildConnectionRevocationStatements,
  buildProfileRevocationStatements,
  canonicalizeValue,
  computeToolMaterialHash,
  connectionCasBindings,
  connectionSecretCasBindings,
  defaultToolPermission,
  grantlessEnabledStatus,
  isReadOnlyHint,
  maskClientId,
  normalizeEndpoint,
  normalizeIssuer,
  normalizeLastError,
  normalizeOptionalHttpsUrl,
  normalizeRedirectUri,
  normalizeScopeString,
  normalizeScopes,
  parseJsonObject,
  requireName,
  requireNonEmpty,
  resolveNowIso,
  toEnabledCatalogToolView,
  toMcpConnectionView,
  toMcpToolView,
  toOAuthProfileView,
  validateAuthMode,
  validateCatalogTools,
  validateConnectionStatus,
  validateHeaderName,
  validatePermission,
} from "./helpers";

export { IntegrationRegistryError, computeToolMaterialHash };

const MAX_CATALOG_CAS_RETRIES = 3;

const CONNECTION_SELECT_WITH_COUNTS = `
  SELECT
    c.*,
    COUNT(CASE WHEN t.present_in_catalog = 1 THEN 1 END) AS tool_count,
    COUNT(CASE WHEN t.present_in_catalog = 1 AND t.permission != 'deny' THEN 1 END) AS enabled_tool_count
  FROM mcp_connections c
  LEFT JOIN mcp_connection_tools t
    ON t.user_id = c.user_id AND t.connection_id = c.id
`;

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

async function decryptValidatedProfilePayload(
  env: IntegrationCryptoEnv,
  userId: string,
  row: OAuthProfileRow,
): Promise<OAuthProfileSecretPayload> {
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
  return payload;
}

async function rethrowProfileConstraintError(
  db: D1Database,
  userId: string,
  profileId: string,
  expectedIssuer: string | null,
): Promise<never> {
  const latestProfile = await getOAuthProfileRow(db, userId, profileId);
  if (!latestProfile) {
    throw new IntegrationRegistryError("profile_not_found", "OAuth profile not found");
  }
  if (expectedIssuer !== null && latestProfile.issuer !== expectedIssuer) {
    throw new IntegrationRegistryError(
      "issuer_mismatch",
      "OAuth profile issuer does not match the connection issuer",
    );
  }
  throw new IntegrationRegistryError(
    "conflict",
    "OAuth profile changed concurrently; please retry",
  );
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
  const payload = await decryptValidatedProfilePayload(env, userId, row);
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

/** Updates an OAuth profile; credential or issuer edits atomically revoke dependent connection grants. */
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
    const result = await db
      .prepare(
        `UPDATE oauth_profiles SET name = ?, updated_at = ?
         WHERE user_id = ? AND id = ? AND updated_at = ? AND issuer = ? AND credentials_ciphertext = ?`,
      )
      .bind(
        nextName,
        now,
        userId,
        profileId,
        existing.updated_at,
        existing.issuer,
        existing.credentials_ciphertext,
      )
      .run();
    if ((result.meta.changes ?? 0) === 0) {
      if (!(await getOAuthProfileRow(db, userId, profileId))) return null;
      throw new IntegrationRegistryError(
        "conflict",
        "OAuth profile changed concurrently; please retry",
      );
    }
    return toOAuthProfileView({ ...existing, name: nextName, updated_at: now });
  }

  const currentPayload = await decryptValidatedProfilePayload(env, userId, existing);
  const nextClientId =
    input.clientId !== undefined
      ? requireNonEmpty(input.clientId, "Client ID")
      : currentPayload.clientId;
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

  const encrypted = await encryptIntegrationJson(
    env,
    {
      issuer: nextIssuer,
      clientId: nextClientId,
      ...(nextClientSecret ? { clientSecret: nextClientSecret } : {}),
    } satisfies OAuthProfileSecretPayload,
    { kind: "oauth_profile", userId, profileId },
  );

  const nextClientIdMasked = maskClientId(nextClientId);
  const nextHasClientSecret = nextClientSecret ? 1 : 0;

  const statements: D1PreparedStatement[] = credentialsChanged
    ? [
        db
          .prepare(
            `UPDATE mcp_execution_invocations
             SET status = 'cancelled', approval_id = NULL, error_code = 'authorization_changed',
                 error_message = 'OAuth profile credentials changed', updated_at = ?
             WHERE user_id = ?
               AND status = 'pending_approval'
               AND connection_id IN (SELECT id FROM mcp_connections WHERE user_id = ? AND oauth_profile_id = ?)
               AND EXISTS (
                 SELECT 1 FROM oauth_profiles
                 WHERE user_id = ? AND id = ? AND updated_at = ? AND issuer = ? AND credentials_ciphertext = ?
               )`,
          )
          .bind(
            now,
            userId,
            userId,
            existing.id,
            userId,
            existing.id,
            existing.updated_at,
            existing.issuer,
            existing.credentials_ciphertext,
          ),
        ...buildProfileRevocationStatements(db, userId, existing, now, issuerChanged),
      ]
    : [];
  statements.push(
    db
      .prepare(
        `UPDATE oauth_profiles
         SET name = ?, issuer = ?, client_id_masked = ?, has_client_secret = ?,
             credentials_key_version = ?, credentials_ciphertext = ?, updated_at = ?
         WHERE user_id = ? AND id = ? AND updated_at = ? AND issuer = ? AND credentials_ciphertext = ?`,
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
        existing.updated_at,
        existing.issuer,
        existing.credentials_ciphertext,
      ),
  );

  const results = await db.batch(statements);
  if ((results[results.length - 1]?.meta.changes ?? 0) === 0) {
    if (!(await getOAuthProfileRow(db, userId, profileId))) return null;
    throw new IntegrationRegistryError(
      "conflict",
      "OAuth profile changed concurrently; please retry",
    );
  }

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

  const results = await db.batch([
    db
      .prepare(
        `UPDATE mcp_execution_invocations
         SET status = 'cancelled', approval_id = NULL, error_code = 'authorization_changed',
             error_message = 'OAuth profile was deleted', updated_at = ?
         WHERE user_id = ?
           AND status = 'pending_approval'
           AND connection_id IN (SELECT id FROM mcp_connections WHERE user_id = ? AND oauth_profile_id = ?)
           AND EXISTS (
             SELECT 1 FROM oauth_profiles
             WHERE user_id = ? AND id = ? AND updated_at = ? AND issuer = ? AND credentials_ciphertext = ?
           )`,
      )
      .bind(
        now,
        userId,
        userId,
        existing.id,
        userId,
        existing.id,
        existing.updated_at,
        existing.issuer,
        existing.credentials_ciphertext,
      ),
    ...buildProfileRevocationStatements(db, userId, existing, now, true),
    db
      .prepare(
        `DELETE FROM oauth_profiles
         WHERE user_id = ? AND id = ? AND updated_at = ? AND issuer = ? AND credentials_ciphertext = ?`,
      )
      .bind(
        userId,
        profileId,
        existing.updated_at,
        existing.issuer,
        existing.credentials_ciphertext,
      ),
  ]);
  if ((results[results.length - 1]?.meta.changes ?? 0) === 0) {
    if (!(await getOAuthProfileRow(db, userId, profileId))) return false;
    throw new IntegrationRegistryError(
      "conflict",
      "OAuth profile changed concurrently; please retry",
    );
  }
  return true;
}

/** Creates an account-scoped MCP server connection with atomic endpoint and profile-issuer validation. */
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
    issuer = assertProfileCompatible(profile, authMode, issuer);
  }

  const authorizationUrl = normalizeOptionalHttpsUrl(input.authorizationUrl, "authorization URL");
  const tokenUrl = normalizeOptionalHttpsUrl(input.tokenUrl, "token URL");
  const registrationEndpoint = normalizeOptionalHttpsUrl(
    input.registrationEndpoint,
    "registration endpoint",
  );
  const scopesJson = JSON.stringify(normalizeScopes(input.scopes));
  const customHeaderName = validateHeaderName(input.customHeaderName);
  const protocolVersion = input.protocolVersion?.trim() || null;
  const lastError = normalizeLastError(input.lastError);
  const status = enabled === 1 ? grantlessEnabledStatus(authMode) : "disabled";

  const baseBindings = [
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
    scopesJson,
    customHeaderName,
    protocolVersion,
    lastError,
    now,
    now,
  ];

  const insertSql = oauthProfileId
    ? `INSERT INTO mcp_connections (
         id, user_id, name, endpoint_url, endpoint_host, auth_mode, status, enabled,
         oauth_profile_id, issuer, authorization_url, token_url, registration_endpoint,
         scopes_json, custom_header_name, protocol_version, active_grant_id,
         catalog_revision, catalog_fetched_at, last_error, created_at, updated_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM oauth_profiles WHERE user_id = ? AND id = ? AND issuer = ?
       )`
    : `INSERT INTO mcp_connections (
         id, user_id, name, endpoint_url, endpoint_host, auth_mode, status, enabled,
         oauth_profile_id, issuer, authorization_url, token_url, registration_endpoint,
         scopes_json, custom_header_name, protocol_version, active_grant_id,
         catalog_revision, catalog_fetched_at, last_error, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?)`;

  const result = await db
    .prepare(insertSql)
    .bind(
      ...(oauthProfileId ? [...baseBindings, userId, oauthProfileId, issuer] : baseBindings),
    )
    .run();

  if (oauthProfileId && (result.meta.changes ?? 0) === 0) {
    await rethrowProfileConstraintError(db, userId, oauthProfileId, issuer);
  }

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

async function resolveConnectionPatch(
  db: D1Database,
  userId: string,
  existing: McpConnectionRow,
  input: UpdateMcpConnectionInput,
) {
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
    nextIssuer = assertProfileCompatible(profile, nextAuthMode, nextIssuer);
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
    input.lastError === undefined ? existing.last_error : normalizeLastError(input.lastError);

  const clearCatalog =
    endpoint.endpointUrl !== existing.endpoint_url || nextAuthMode !== existing.auth_mode;
  const revokeGrant =
    clearCatalog ||
    nextIssuer !== existing.issuer ||
    nextScopesJson !== existing.scopes_json ||
    nextOAuthProfileId !== existing.oauth_profile_id ||
    nextCustomHeaderName !== existing.custom_header_name ||
    nextAuthorizationUrl !== existing.authorization_url ||
    nextTokenUrl !== existing.token_url ||
    nextRegistrationEndpoint !== existing.registration_endpoint;

  let enabledStatus = existing.status;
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
    enabledStatus = requested;
  }
  if (revokeGrant) {
    enabledStatus = grantlessEnabledStatus(nextAuthMode);
  }

  return {
    nextName,
    endpoint,
    nextAuthMode,
    nextIssuer,
    nextOAuthProfileId,
    nextAuthorizationUrl,
    nextTokenUrl,
    nextRegistrationEndpoint,
    nextScopesJson,
    nextCustomHeaderName,
    nextProtocolVersion,
    nextLastError,
    enabledStatus,
    clearCatalog,
    revokeGrant,
  };
}

/** Updates connection settings atomically, invalidating grants and/or clearing catalogs as required. */
export async function updateConnection(
  db: D1Database,
  userId: string,
  connectionId: string,
  input: UpdateMcpConnectionInput,
): Promise<McpConnectionView | null> {
  const existing = await getConnectionRow(db, userId, connectionId);
  if (!existing) return null;

  const now = resolveNowIso(input.nowIso);
  const patch = await resolveConnectionPatch(db, userId, existing, input);

  const profileCheckSql = patch.nextOAuthProfileId
    ? ` AND EXISTS (SELECT 1 FROM oauth_profiles WHERE user_id = ? AND id = ? AND issuer = ?)`
    : "";
  const profileCheckBindings = patch.nextOAuthProfileId
    ? [userId, patch.nextOAuthProfileId, patch.nextIssuer]
    : [];
  const guardSql = `EXISTS (SELECT 1 FROM mcp_connections WHERE ${CONNECTION_CAS_WHERE})${profileCheckSql}`;
  const guardBindings = [...connectionCasBindings(userId, existing), ...profileCheckBindings];

  const statements: D1PreparedStatement[] = [];
  if (patch.revokeGrant || patch.clearCatalog) {
    const reasonCode = patch.clearCatalog ? "approval_invalidated" : "authorization_changed";
    const reasonMessage = patch.clearCatalog
      ? "Connection configuration changed"
      : "Connection authorization changed";
    statements.push(
      db
        .prepare(
          `UPDATE mcp_execution_invocations
           SET status = 'cancelled', approval_id = NULL, error_code = ?, error_message = ?, updated_at = ?
           WHERE user_id = ? AND connection_id = ? AND status = 'pending_approval' AND ${guardSql}`,
        )
        .bind(reasonCode, reasonMessage, now, userId, connectionId, ...guardBindings),
    );
  }
  if (patch.revokeGrant) {
    statements.push(
      ...buildConnectionRevocationStatements(db, userId, connectionId, now, guardSql, guardBindings),
    );
  }
  if (patch.clearCatalog) {
    statements.push(
      db
        .prepare(
          `DELETE FROM mcp_connection_tools WHERE user_id = ? AND connection_id = ? AND ${guardSql}`,
        )
        .bind(userId, connectionId, ...guardBindings),
    );
  }
  statements.push(
    db
      .prepare(
        `UPDATE mcp_connections
         SET name = ?, endpoint_url = ?, endpoint_host = ?, auth_mode = ?,
             status = CASE WHEN enabled = 1 THEN ? ELSE 'disabled' END,
             oauth_profile_id = ?, issuer = ?, authorization_url = ?, token_url = ?,
             registration_endpoint = ?, scopes_json = ?, custom_header_name = ?,
             protocol_version = ?, active_grant_id = ?, catalog_revision = ?,
             catalog_fetched_at = ?, last_error = ?, updated_at = ?
         WHERE ${CONNECTION_CAS_WHERE}${profileCheckSql}`,
      )
      .bind(
        patch.nextName,
        patch.endpoint.endpointUrl,
        patch.endpoint.endpointHost,
        patch.nextAuthMode,
        patch.enabledStatus,
        patch.nextOAuthProfileId,
        patch.nextIssuer,
        patch.nextAuthorizationUrl,
        patch.nextTokenUrl,
        patch.nextRegistrationEndpoint,
        patch.nextScopesJson,
        patch.nextCustomHeaderName,
        patch.nextProtocolVersion,
        patch.revokeGrant ? null : existing.active_grant_id,
        patch.clearCatalog ? existing.catalog_revision + 1 : existing.catalog_revision,
        patch.clearCatalog ? null : existing.catalog_fetched_at,
        patch.nextLastError,
        now,
        ...connectionCasBindings(userId, existing),
        ...profileCheckBindings,
      ),
  );

  const results = await db.batch(statements);
  if ((results[results.length - 1]?.meta.changes ?? 0) === 0) {
    if (!(await getConnectionRow(db, userId, connectionId))) return null;
    if (patch.nextOAuthProfileId) {
      await rethrowProfileConstraintError(db, userId, patch.nextOAuthProfileId, patch.nextIssuer);
    }
    throw new IntegrationRegistryError(
      "conflict",
      "Connection changed concurrently; please retry",
    );
  }
  return getConnection(db, userId, connectionId);
}

/**
 * Enables or disables a connection atomically.
 * When enabled: `none` or an active unrevoked grant -> `connected`; grantless `auto` -> `pending`;
 * grantless `oauth`/`token` -> `authorization_required`.
 */
export async function setConnectionEnabled(
  db: D1Database,
  userId: string,
  connectionId: string,
  enabled: boolean,
  nowIso?: string,
): Promise<McpConnectionView | null> {
  const now = resolveNowIso(nowIso);
  const result = enabled
    ? await db
        .prepare(
          `UPDATE mcp_connections
           SET enabled = 1,
               status = CASE
                 WHEN auth_mode = 'none' THEN 'connected'
                 WHEN active_grant_id IS NOT NULL AND EXISTS (
                   SELECT 1 FROM mcp_connection_secrets s
                   WHERE s.grant_id = mcp_connections.active_grant_id
                     AND s.user_id = mcp_connections.user_id
                     AND s.connection_id = mcp_connections.id
                     AND s.revoked_at IS NULL
                 ) THEN 'connected'
                 WHEN auth_mode = 'auto' THEN 'pending'
                 ELSE 'authorization_required'
               END,
               updated_at = ?
           WHERE user_id = ? AND id = ?`,
        )
        .bind(now, userId, connectionId)
        .run()
    : (
        await db.batch([
          db
            .prepare(
              `UPDATE mcp_connections
               SET enabled = 0, status = 'disabled', updated_at = ?
               WHERE user_id = ? AND id = ?`,
            )
            .bind(now, userId, connectionId),
          db
            .prepare(
              `UPDATE mcp_execution_invocations
               SET status = 'cancelled', approval_id = NULL, error_code = 'connection_disabled',
                   error_message = 'Connection was disabled', updated_at = ?
               WHERE user_id = ? AND connection_id = ? AND status = 'pending_approval'
                 AND EXISTS (SELECT 1 FROM mcp_connections WHERE user_id = ? AND id = ? AND enabled = 0)`,
            )
            .bind(now, userId, connectionId, userId, connectionId),
        ])
      )[0]!;

  if ((result.meta.changes ?? 0) === 0) return null;
  return getConnection(db, userId, connectionId);
}

/** Atomically deletes a connection and all of its grants, OAuth transactions, and tool records. */
export async function deleteConnection(
  db: D1Database,
  userId: string,
  connectionId: string,
): Promise<boolean> {
  const now = resolveNowIso();
  const results = await db.batch([
    db
      .prepare(
        `UPDATE mcp_execution_invocations
         SET status = 'cancelled', approval_id = NULL, error_code = 'connection_disabled',
             error_message = 'Connection was deleted', updated_at = ?
         WHERE user_id = ? AND connection_id = ? AND status = 'pending_approval'`,
      )
      .bind(now, userId, connectionId),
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
  return (results[results.length - 1]?.meta.changes ?? 0) > 0;
}

function buildSecretPayload(
  existing: McpConnectionRow,
  input: SaveConnectionSecretsInput,
): {
  payload: McpConnectionSecretPayload;
  issuer: string | null;
  scopes: string | null;
  expiresAt: string | null;
  nextCustomHeaderName: string | null;
} {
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

  if (input.kind === "token") {
    const token = requireNonEmpty(input.token, "Token");
    const nextCustomHeaderName =
      input.customHeaderName === undefined
        ? existing.custom_header_name
        : validateHeaderName(input.customHeaderName);
    const payload: McpTokenSecretPayload = {
      kind: "token",
      token,
      ...(nextCustomHeaderName ? { customHeaderName: nextCustomHeaderName } : {}),
    };
    return { payload, issuer: existing.issuer, scopes: null, expiresAt: null, nextCustomHeaderName };
  }

  const issuer = normalizeIssuer(input.issuer);
  if (existing.issuer !== null && issuer !== existing.issuer) {
    throw new IntegrationRegistryError(
      "issuer_mismatch",
      "Grant issuer does not match the connection issuer",
    );
  }
  const accessToken = requireNonEmpty(input.accessToken, "Access token");
  const scopes = normalizeScopeString(input.scope);
  const expiresAt =
    input.expiresAt !== undefined && input.expiresAt !== null
      ? resolveNowIso(input.expiresAt)
      : null;
  const payload: McpOAuthGrantSecretPayload = {
    kind: "oauth",
    issuer,
    accessToken,
    ...(input.refreshToken?.trim() ? { refreshToken: input.refreshToken.trim() } : {}),
    ...(input.tokenType?.trim() ? { tokenType: input.tokenType.trim() } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(scopes ? { scope: scopes } : {}),
    ...(input.clientId?.trim() ? { clientId: input.clientId.trim() } : {}),
    ...(input.clientSecret?.trim() ? { clientSecret: input.clientSecret.trim() } : {}),
    ...(input.clientMode ? { clientMode: input.clientMode } : {}),
    ...(input.tokenEndpoint ? { tokenEndpoint: normalizeOptionalHttpsUrl(input.tokenEndpoint, "token URL") ?? undefined } : {}),
    ...(input.revocationEndpoint ? { revocationEndpoint: normalizeOptionalHttpsUrl(input.revocationEndpoint, "revocation URL") ?? undefined } : {}),
    ...(input.tokenEndpointAuthMethodsSupported?.length
      ? { tokenEndpointAuthMethodsSupported: input.tokenEndpointAuthMethodsSupported }
      : {}),
    ...(input.resource ? { resource: input.resource } : {}),
  };
  return { payload, issuer, scopes, expiresAt, nextCustomHeaderName: existing.custom_header_name };
}

/** Encrypts and rotates a connection's active credential grant with CAS guards on the connection snapshot. */
export async function saveConnectionSecrets(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  input: SaveConnectionSecretsInput,
): Promise<McpConnectionView | null> {
  const existing = await getConnectionRow(db, userId, connectionId);
  if (!existing) return null;
  if (
    input.kind === "oauth" &&
    input.expectedGrantId !== undefined &&
    existing.active_grant_id !== input.expectedGrantId
  ) {
    throw new IntegrationRegistryError(
      "conflict",
      "Connection active grant changed concurrently; please re-read",
    );
  }

  const now = resolveNowIso(input.nowIso);
  const grantId = `grt_${crypto.randomUUID()}`;
  const built = buildSecretPayload(existing, input);
  const encrypted = await encryptIntegrationJson(env, built.payload, {
    kind: "connection_grant",
    userId,
    connectionId,
    grantId,
  });

  const casBindings = connectionSecretCasBindings(userId, existing);
  const nextOAuthProfileId =
    input.kind === "oauth" && input.oauthProfileId !== undefined
      ? input.oauthProfileId?.trim() || null
      : existing.oauth_profile_id;
  if (input.kind === "oauth" && nextOAuthProfileId) {
    const profile = await getOAuthProfileRow(db, userId, nextOAuthProfileId);
    if (!profile) {
      throw new IntegrationRegistryError("profile_not_found", "OAuth profile not found");
    }
    if (built.issuer !== null && profile.issuer !== built.issuer) {
      throw new IntegrationRegistryError(
        "issuer_mismatch",
        "OAuth profile issuer does not match the grant issuer",
      );
    }
  }
  const nextAuthorizationUrl =
    input.kind === "oauth" && input.authorizationUrl !== undefined
      ? normalizeOptionalHttpsUrl(input.authorizationUrl, "authorization URL")
      : existing.authorization_url;
  const nextTokenUrl =
    input.kind === "oauth" && input.tokenUrl !== undefined
      ? normalizeOptionalHttpsUrl(input.tokenUrl, "token URL")
      : existing.token_url;
  const nextRegistrationEndpoint =
    input.kind === "oauth" && input.registrationEndpoint !== undefined
      ? normalizeOptionalHttpsUrl(input.registrationEndpoint, "registration endpoint")
      : existing.registration_endpoint;
  const nextScopesJson =
    input.kind === "oauth" && input.connectionScopes !== undefined
      ? JSON.stringify(normalizeScopes(input.connectionScopes))
      : existing.scopes_json;
  const promoteAutoToOAuth = input.kind === "oauth" && input.promoteAutoToOAuth === true ? 1 : 0;

  const profileCheckSql =
    input.kind === "oauth" && nextOAuthProfileId
      ? ` AND EXISTS (SELECT 1 FROM oauth_profiles WHERE user_id = ? AND id = ? AND issuer = ?)`
      : "";
  const profileCheckBindings =
    input.kind === "oauth" && nextOAuthProfileId
      ? [userId, nextOAuthProfileId, built.issuer]
      : [];
  const guardSql = `EXISTS (SELECT 1 FROM mcp_connections WHERE ${CONNECTION_SECRET_CAS_WHERE})${profileCheckSql}`;
  const guardBindings = [...casBindings, ...profileCheckBindings];
  const preservePending = input.kind === "oauth" && input.preservePendingApprovals === true;

  const secretStatements: D1PreparedStatement[] = [];
  if (
    input.kind === "oauth" &&
    input.recordGrantRotation === true &&
    typeof input.expectedGrantId === "string" &&
    input.expectedGrantId !== grantId
  ) {
    secretStatements.push(
      db.prepare(
        `INSERT INTO mcp_grant_rotations (user_id, connection_id, old_grant_id, new_grant_id, created_at)
         SELECT ?, ?, ?, ?, ?
         WHERE ${guardSql}`,
      ).bind(userId, connectionId, input.expectedGrantId, grantId, now, ...guardBindings),
    );
  }
  if (!preservePending) {
    secretStatements.push(
      db
        .prepare(
          `UPDATE mcp_execution_invocations
           SET status = 'cancelled', approval_id = NULL, error_code = 'authorization_changed',
               error_message = 'Connection credentials were replaced', updated_at = ?
           WHERE user_id = ? AND connection_id = ? AND status = 'pending_approval' AND ${guardSql}`,
        )
        .bind(now, userId, connectionId, ...guardBindings),
    );
  }
  secretStatements.push(
    db
      .prepare(
        `UPDATE mcp_connection_secrets
         SET revoked_at = ?, updated_at = ?
         WHERE user_id = ? AND connection_id = ? AND revoked_at IS NULL AND ${guardSql}`,
      )
      .bind(now, now, userId, connectionId, ...guardBindings),
    db
      .prepare(
        `INSERT INTO mcp_connection_secrets (
           grant_id, connection_id, user_id, kind, key_version, ciphertext,
           issuer, scopes, expires_at, revoked_at, created_at, updated_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
         WHERE ${guardSql}`,
      )
      .bind(
        grantId,
        connectionId,
        userId,
        input.kind,
        encrypted.keyVersion,
        encrypted.ciphertext,
        built.issuer,
        built.scopes,
        built.expiresAt,
        now,
        now,
        ...guardBindings,
      ),
    db
      .prepare(
        `UPDATE mcp_connections
         SET active_grant_id = ?,
             auth_mode = CASE WHEN ? = 1 AND auth_mode = 'auto' THEN 'oauth' ELSE auth_mode END,
             oauth_profile_id = ?,
             issuer = COALESCE(issuer, ?),
             authorization_url = ?,
             token_url = ?,
             registration_endpoint = ?,
             scopes_json = ?,
             custom_header_name = ?,
             status = CASE WHEN enabled = 1 THEN 'connected' ELSE 'disabled' END,
             last_error = NULL,
             updated_at = ?
         WHERE ${CONNECTION_SECRET_CAS_WHERE}${profileCheckSql}`,
      )
      .bind(
        grantId,
        promoteAutoToOAuth,
        nextOAuthProfileId,
        built.issuer,
        nextAuthorizationUrl,
        nextTokenUrl,
        nextRegistrationEndpoint,
        nextScopesJson,
        built.nextCustomHeaderName,
        now,
        ...guardBindings,
      ),
  );
  const results = await db.batch(secretStatements);

  if ((results[results.length - 1]?.meta.changes ?? 0) === 0) {
    if (!(await getConnectionRow(db, userId, connectionId))) return null;
    if (input.kind === "oauth" && nextOAuthProfileId) {
      await rethrowProfileConstraintError(db, userId, nextOAuthProfileId, built.issuer);
    }
    throw new IntegrationRegistryError(
      "conflict",
      "Connection changed while saving credentials; please retry",
    );
  }
  return getConnection(db, userId, connectionId);
}

/** Returns true only when the exact grant change is backed by a successful refresh CAS chain. */
export async function isGrantRotation(
  db: D1Database,
  userId: string,
  connectionId: string,
  oldGrantId: string | null,
  newGrantId: string | null,
): Promise<boolean> {
  if (oldGrantId === newGrantId) return true;
  if (!oldGrantId || !newGrantId) return false;
  const row = await db.prepare(
    `WITH RECURSIVE lineage(grant_id) AS (
       SELECT new_grant_id FROM mcp_grant_rotations
       WHERE user_id = ? AND connection_id = ? AND old_grant_id = ?
       UNION
       SELECT rotations.new_grant_id
       FROM mcp_grant_rotations rotations
       INNER JOIN lineage ON rotations.old_grant_id = lineage.grant_id
       WHERE rotations.user_id = ? AND rotations.connection_id = ?
     )
     SELECT 1 AS found FROM lineage WHERE grant_id = ? LIMIT 1`,
  ).bind(userId, connectionId, oldGrantId, userId, connectionId, newGrantId).first<{ found: number }>();
  return row !== null;
}

/** Loads and decrypts the active, unrevoked grant for a user's connection (never stale or cross-user). */
export async function getConnectionSecrets(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  expectedGrantId?: string,
): Promise<ResolvedConnectionSecret | null> {
  const grantFilter = expectedGrantId !== undefined ? expectedGrantId : null;
  const row = await primaryD1(db)
    .prepare(
      `SELECT s.*
       FROM mcp_connections c
       INNER JOIN mcp_connection_secrets s
         ON s.grant_id = c.active_grant_id
        AND s.connection_id = c.id
        AND s.user_id = c.user_id
       WHERE c.user_id = ?
         AND c.id = ?
         AND (? IS NULL OR c.active_grant_id = ?)
         AND s.revoked_at IS NULL`,
    )
    .bind(userId, connectionId, grantFilter, grantFilter)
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

/** Updates connection status atomically, optionally guarded by expectedGrantId so stale failures never downgrade a newer grant. */
export async function markConnectionStatus(
  db: D1Database,
  userId: string,
  connectionId: string,
  input: MarkConnectionStatusInput,
): Promise<McpConnectionView | null> {
  const status = validateConnectionStatus(input.status);
  if (status === "disabled") {
    throw new IntegrationRegistryError(
      "invalid_input",
      "Use setConnectionEnabled to disable a connection",
    );
  }
  const now = resolveNowIso(input.nowIso);
  const lastError = normalizeLastError(input.lastError);
  const hasGrantGuard = input.expectedGrantId !== undefined;
  const result = hasGrantGuard
    ? await db
        .prepare(
          `UPDATE mcp_connections
           SET status = CASE WHEN enabled = 1 THEN ? ELSE 'disabled' END,
               last_error = ?,
               updated_at = ?
           WHERE user_id = ? AND id = ? AND active_grant_id IS ?`,
        )
        .bind(status, lastError, now, userId, connectionId, input.expectedGrantId)
        .run()
    : await db
        .prepare(
          `UPDATE mcp_connections
           SET status = CASE WHEN enabled = 1 THEN ? ELSE 'disabled' END,
               last_error = ?,
               updated_at = ?
           WHERE user_id = ? AND id = ?`,
        )
        .bind(status, lastError, now, userId, connectionId)
        .run();

  if ((result.meta.changes ?? 0) === 0) return null;
  return getConnection(db, userId, connectionId);
}

/** Revokes the active grant and pending OAuth transactions for a user's connection. */
export async function revokeConnectionGrant(
  db: D1Database,
  userId: string,
  connectionId: string,
  nowIso?: string,
): Promise<boolean> {
  const now = resolveNowIso(nowIso);
  const results = await db.batch([
    db
      .prepare(
        `UPDATE mcp_execution_invocations
         SET status = 'cancelled', approval_id = NULL, error_code = 'authorization_changed',
             error_message = 'Connection grant was revoked', updated_at = ?
         WHERE user_id = ? AND connection_id = ? AND status = 'pending_approval'
           AND EXISTS (SELECT 1 FROM mcp_connections WHERE user_id = ? AND id = ?)`,
      )
      .bind(now, userId, connectionId, userId, connectionId),
    ...buildConnectionRevocationStatements(db, userId, connectionId, now),
    db
      .prepare(
        `UPDATE mcp_connections
         SET active_grant_id = NULL,
             status = CASE
               WHEN enabled != 1 THEN 'disabled'
               WHEN auth_mode IN ('oauth', 'token') THEN 'authorization_required'
               ELSE 'pending'
             END,
             updated_at = ?
         WHERE user_id = ? AND id = ?`,
      )
      .bind(now, userId, connectionId),
  ]);
  return (results[results.length - 1]?.meta.changes ?? 0) > 0;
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
  if (connection.auth_mode === "none" || connection.auth_mode === "token") {
    throw new IntegrationRegistryError(
      "invalid_input",
      "OAuth transactions are only valid for oauth or auto connections",
    );
  }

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
    throw new IntegrationRegistryError(
      "invalid_input",
      "OAuth transaction expiry must be in the future",
    );
  }

  const id = `otx_${crypto.randomUUID()}`;
  const stateHash = await sha256Hex(state);
  const encrypted = await encryptIntegrationJson(
    env,
    {
      codeVerifier,
      ...(input.txMetadata ?? {}),
    } satisfies McpOAuthTransactionSecretPayload,
    { kind: "oauth_transaction", userId, transactionId: id, connectionId: connection.id },
  );

  const result = await db
    .prepare(
      `INSERT INTO mcp_oauth_transactions (
         id, user_id, session_id, connection_id, state_hash, issuer, redirect_uri,
         scopes, key_version, pkce_ciphertext, expires_at, consumed_at, created_at
       )
       SELECT ?, c.user_id, ?, c.id, ?, ?, ?, ?, ?, ?, ?, NULL, ?
       FROM mcp_connections c
       WHERE c.user_id = ?
         AND c.id = ?
         AND c.auth_mode IN ('auto', 'oauth')
         AND (c.issuer IS NULL OR c.issuer = ?)`,
    )
    .bind(
      id,
      sessionId,
      stateHash,
      issuer,
      redirectUri,
      scopes,
      encrypted.keyVersion,
      encrypted.ciphertext,
      expiresAt,
      now,
      userId,
      connection.id,
      issuer,
    )
    .run();

  if ((result.meta.changes ?? 0) === 0) {
    const latest = await getConnectionRow(db, userId, connection.id);
    if (!latest) return null;
    if (latest.auth_mode === "none" || latest.auth_mode === "token") {
      throw new IntegrationRegistryError(
        "invalid_input",
        "OAuth transactions are only valid for oauth or auto connections",
      );
    }
    if (latest.issuer !== null && latest.issuer !== issuer) {
      throw new IntegrationRegistryError(
        "issuer_mismatch",
        "OAuth transaction issuer does not match the connection issuer",
      );
    }
    throw new IntegrationRegistryError(
      "conflict",
      "Connection changed while creating OAuth transaction; please retry",
    );
  }

  return { id, connectionId: connection.id, issuer, redirectUri, scopes, expiresAt, createdAt: now };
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
  const connectionFilter = input.connectionId !== undefined ? input.connectionId : null;

  const row = await db
    .prepare(
      `UPDATE mcp_oauth_transactions
       SET consumed_at = ?
       WHERE state_hash = ?
         AND user_id = ?
         AND session_id = ?
         AND (? IS NULL OR connection_id = ?)
         AND consumed_at IS NULL
         AND expires_at > ?
         AND EXISTS (
           SELECT 1 FROM mcp_connections c
           WHERE c.id = mcp_oauth_transactions.connection_id
             AND c.user_id = mcp_oauth_transactions.user_id
         )
       RETURNING *`,
    )
    .bind(now, stateHash, userId, sessionId, connectionFilter, connectionFilter, now)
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

  const { codeVerifier, ...rawTxMetadata } = payload;
  const txMetadata: McpOAuthTransactionMetadata | undefined =
    Object.keys(rawTxMetadata).length > 0 ? rawTxMetadata : undefined;

  return {
    id: row.id,
    userId: row.user_id,
    sessionId: row.session_id,
    connectionId: row.connection_id,
    issuer: row.issuer,
    redirectUri: row.redirect_uri,
    scopes: row.scopes,
    codeVerifier,
    ...(txMetadata ? { txMetadata } : {}),
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
  };
}

/** Saves a refreshed tool catalog with CAS revision guards; auto-allows read-only tools, defaults write/unknown tools to Ask, resets write/unknown Allow on material changes, and preserves Deny. */
export async function saveConnectionCatalog(
  db: D1Database,
  userId: string,
  connectionId: string,
  input: SaveConnectionCatalogInput,
): Promise<CatalogRevisionSummary | null> {
  const seenNames = validateCatalogTools(input.tools);
  const fetchedAt = resolveNowIso(input.fetchedAt);
  const preparedTools = await Promise.all(
    input.tools.map(async (tool) => ({
      tool,
      materialHash: await computeToolMaterialHash(tool),
      inputSchemaJson: JSON.stringify(canonicalizeValue(tool.inputSchema ?? {})),
      annotationsJson: tool.annotations ? JSON.stringify(canonicalizeValue(tool.annotations)) : null,
    })),
  );

  let initialEndpoint: string | undefined;
  let initialAuthMode: string | undefined;

  for (let attempt = 0; attempt < MAX_CATALOG_CAS_RETRIES; attempt++) {
    const connection = await getConnectionRow(db, userId, connectionId);
    if (!connection) return null;
    if (initialEndpoint === undefined) {
      initialEndpoint = connection.endpoint_url;
      initialAuthMode = connection.auth_mode;
    } else if (
      connection.endpoint_url !== initialEndpoint ||
      connection.auth_mode !== initialAuthMode
    ) {
      throw new IntegrationRegistryError(
        "conflict",
        "Connection endpoint or auth mode changed while saving tool catalog",
      );
    }

    const expectedRevision = connection.catalog_revision;
    const nextRevision = expectedRevision + 1;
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

    for (const item of preparedTools) {
      const prev = existingByName.get(item.tool.name);
      const nextTitle = item.tool.title ?? null;
      const nextDescription = item.tool.description ?? null;
      const defaultPermission = defaultToolPermission(item.tool.annotations);
      let nextPermission: McpToolPermission = defaultPermission;

      if (!prev) {
        addedCount++;
      } else {
        const materialChanged = prev.material_hash !== item.materialHash;
        const metadataChanged =
          prev.title !== nextTitle ||
          prev.description !== nextDescription ||
          prev.input_schema_json !== item.inputSchemaJson ||
          prev.annotations_json !== item.annotationsJson;
        if (prev.present_in_catalog === 0) addedCount++;
        else if (materialChanged || metadataChanged) updatedCount++;

        if (prev.permission === "deny") {
          nextPermission = "deny";
        } else if (prev.present_in_catalog === 0) {
          nextPermission = defaultPermission;
        } else if (materialChanged) {
          if (defaultPermission === "allow") {
            const prevAnnotations = prev.annotations_json ? parseJsonObject(prev.annotations_json) : null;
            nextPermission =
              prev.permission === "ask" && isReadOnlyHint(prevAnnotations) ? "ask" : "allow";
          } else {
            if (prev.permission === "allow") resetToAskCount++;
            nextPermission = "ask";
          }
        } else {
          nextPermission = prev.permission;
        }
        if (materialChanged) {
          statements.push(
            db
              .prepare(
                `UPDATE mcp_execution_invocations
                 SET status = 'cancelled', approval_id = NULL, error_code = 'approval_invalidated',
                     error_message = 'Tool definition changed materially', updated_at = ?
                 WHERE user_id = ? AND connection_id = ? AND tool_name = ?
                   AND status = 'pending_approval'
                   AND material_hash != ?
                   AND EXISTS (
                     SELECT 1 FROM mcp_connections
                     WHERE user_id = ? AND id = ? AND catalog_revision = ?
                   )`,
              )
              .bind(
                fetchedAt,
                userId,
                connectionId,
                item.tool.name,
                item.materialHash,
                userId,
                connectionId,
                expectedRevision,
              ),
          );
        }
      }

      statements.push(
        db
          .prepare(
            `INSERT INTO mcp_connection_tools (
               user_id, connection_id, tool_name, title, description, input_schema_json,
               annotations_json, material_hash, catalog_revision, permission, present_in_catalog, updated_at
             )
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?
             FROM mcp_connections
             WHERE user_id = ? AND id = ? AND catalog_revision = ?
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
            item.tool.name,
            nextTitle,
            nextDescription,
            item.inputSchemaJson,
            item.annotationsJson,
            item.materialHash,
            nextRevision,
            nextPermission,
            fetchedAt,
            userId,
            connectionId,
            expectedRevision,
          ),
      );
    }

    for (const prev of existingRows.results) {
      if (prev.present_in_catalog === 1 && !seenNames.has(prev.tool_name)) {
        removedCount++;
        statements.push(
          db
            .prepare(
              `UPDATE mcp_execution_invocations
               SET status = 'cancelled', approval_id = NULL, error_code = 'tool_unavailable',
                   error_message = 'Tool was removed from server catalog', updated_at = ?
               WHERE user_id = ? AND connection_id = ? AND tool_name = ?
                 AND status = 'pending_approval'
                 AND EXISTS (
                   SELECT 1 FROM mcp_connections
                   WHERE user_id = ? AND id = ? AND catalog_revision = ?
                 )`,
            )
            .bind(
              fetchedAt,
              userId,
              connectionId,
              prev.tool_name,
              userId,
              connectionId,
              expectedRevision,
            ),
        );
        statements.push(
          db
            .prepare(
              `UPDATE mcp_connection_tools
               SET present_in_catalog = 0,
                   permission = CASE WHEN permission = 'deny' THEN 'deny' ELSE 'ask' END,
                   catalog_revision = ?,
                   updated_at = ?
               WHERE user_id = ? AND connection_id = ? AND tool_name = ?
                 AND EXISTS (
                   SELECT 1 FROM mcp_connections
                   WHERE user_id = ? AND id = ? AND catalog_revision = ?
                 )`,
            )
            .bind(
              nextRevision,
              fetchedAt,
              userId,
              connectionId,
              prev.tool_name,
              userId,
              connectionId,
              expectedRevision,
            ),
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
           WHERE user_id = ? AND id = ? AND catalog_revision = ?`,
        )
        .bind(nextRevision, fetchedAt, nextProtocolVersion, fetchedAt, userId, connectionId, expectedRevision),
    );

    const results = await db.batch(statements);
    if ((results[results.length - 1]?.meta.changes ?? 0) > 0) {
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
  }

  throw new IntegrationRegistryError(
    "conflict",
    "Concurrent tool catalog updates exceeded retry limit",
  );
}

/** Sets Deny, Ask, or Allow permission for a user's connection tool and atomically bumps catalog revision. */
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

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE mcp_connections
         SET catalog_revision = catalog_revision + 1, updated_at = ?
         WHERE user_id = ? AND id = ?
           AND EXISTS (
             SELECT 1 FROM mcp_connection_tools
             WHERE user_id = ? AND connection_id = ? AND tool_name = ? AND present_in_catalog = 1
           )`,
      )
      .bind(now, userId, connectionId, userId, connectionId, toolName),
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
  ];
  if (validPermission === "deny") {
    statements.push(
      db
        .prepare(
          `UPDATE mcp_execution_invocations
           SET status = 'cancelled', approval_id = NULL, error_code = 'tool_denied',
               error_message = 'Tool permission changed to Deny', updated_at = ?
           WHERE user_id = ? AND connection_id = ? AND tool_name = ?
             AND status = 'pending_approval'
             AND EXISTS (
               SELECT 1 FROM mcp_connection_tools
               WHERE user_id = ? AND connection_id = ? AND tool_name = ? AND present_in_catalog = 1
             )`,
        )
        .bind(now, userId, connectionId, toolName, userId, connectionId, toolName),
    );
  }
  const results = await db.batch(statements);

  if ((results[0]?.meta.changes ?? 0) === 0 || (results[1]?.meta.changes ?? 0) === 0) {
    return null;
  }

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

/** Loads live execution state for a single user/connection/tool from primary D1 (including denied/disabled checks). */
export async function getToolExecutionState(
  db: D1Database,
  userId: string,
  connectionId: string,
  toolName: string,
): Promise<McpToolExecutionState | null> {
  const row = await primaryD1(db)
    .prepare(
      `SELECT
         t.*,
         c.name AS connection_name,
         c.endpoint_url,
         c.endpoint_host,
         c.active_grant_id,
         c.status AS connection_status,
         c.enabled,
         c.auth_mode
       FROM mcp_connection_tools t
       INNER JOIN mcp_connections c
         ON c.user_id = t.user_id AND c.id = t.connection_id
       WHERE t.user_id = ?
         AND t.connection_id = ?
         AND t.tool_name = ?`,
    )
    .bind(userId, connectionId, toolName)
    .first<McpEnabledCatalogToolRow & { endpoint_url: string; enabled: number }>();
  if (!row) return null;
  const view = toEnabledCatalogToolView(row);
  return {
    connectionId: view.connectionId,
    connectionName: view.connectionName,
    endpointUrl: row.endpoint_url,
    endpointHost: view.endpointHost,
    authMode: view.authMode,
    connectionStatus: view.connectionStatus,
    enabled: row.enabled === 1,
    activeGrantId: view.activeGrantId,
    toolName: view.toolName,
    title: view.title,
    description: view.description,
    inputSchema: view.inputSchema,
    annotations: view.annotations,
    materialHash: view.materialHash,
    catalogRevision: view.catalogRevision,
    permission: view.permission,
    presentInCatalog: row.present_in_catalog === 1,
  };
}
