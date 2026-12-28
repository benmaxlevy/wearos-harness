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
  IntegrationKeyring,
  MarkConnectionStatusInput,
  McpConnectionMetadataPayload,
  McpConnectionSecretPayload,
  McpConnectionSecretV2Payload,
  McpConnectionSecretV2Row,
  McpConnectionToolEncryptedPayload,
  McpConnectionToolV2Row,
  McpConnectionV2Row,
  McpConnectionV2WithCountsRow,
  McpConnectionView,
  McpEnabledCatalogToolV2Row,
  McpEnabledCatalogToolView,
  McpOAuthGrantSecretPayload,
  McpOAuthTransactionMetadata,
  McpOAuthTransactionV2Payload,
  McpOAuthTransactionV2Row,
  McpOAuthTransactionView,
  McpTokenSecretPayload,
  McpToolExecutionState,
  McpToolPermission,
  McpToolView,
  OAuthProfileEncryptedPayload,
  OAuthProfileV2Row,
  OAuthProfileView,
  ResolvedConnectionSecret,
  ResolvedOAuthProfileCredentials,
  SaveConnectionCatalogInput,
  SaveConnectionSecretsInput,
  UpdateMcpConnectionInput,
  UpdateOAuthProfileInput,
} from "../types/integrations";
import {
  createOpaqueToolId,
  decryptIntegrationRowJson,
  decryptIntegrationRowJsonWithKeyring,
  encryptIntegrationRowJson,
  encryptIntegrationRowJsonWithKeyring,
  loadIntegrationKeyring,
  validateConnectionMetadataPayload,
  validateConnectionSecretV2Payload,
  validateConnectionToolPayload,
  validateOAuthProfilePayload,
  validateOAuthTransactionV2Payload,
} from "./crypto";
import {
  CONNECTION_CAS_WHERE,
  CONNECTION_SECRET_CAS_WHERE,
  IntegrationRegistryError,
  assertProfileCompatible,
  buildConnectionRevocationStatements,
  buildProfileRevocationStatements,
  canonicalizeValue,
  compareCodeUnits,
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
import { buildCancelPendingInvocationStatements } from "./journal";

export { IntegrationRegistryError, computeToolMaterialHash };

const MAX_CATALOG_CAS_RETRIES = 3;

const CONNECTION_SELECT_WITH_COUNTS = `
  SELECT
    c.*,
    COUNT(CASE WHEN t.present_in_catalog = 1 THEN 1 END) AS tool_count,
    COUNT(CASE WHEN t.present_in_catalog = 1 AND t.permission != 'deny' THEN 1 END) AS enabled_tool_count
  FROM mcp_connections_v2 c
  LEFT JOIN mcp_connection_tools_v2 t
    ON t.user_id = c.user_id AND t.connection_id = c.id
`;

async function getOAuthProfileRow(
  db: D1Database,
  userId: string,
  profileId: string,
): Promise<OAuthProfileV2Row | null> {
  return primaryD1(db)
    .prepare("SELECT * FROM oauth_profiles_v2 WHERE user_id = ? AND id = ?")
    .bind(userId, profileId)
    .first<OAuthProfileV2Row>();
}

async function getConnectionRow(
  db: D1Database,
  userId: string,
  connectionId: string,
): Promise<McpConnectionV2Row | null> {
  return primaryD1(db)
    .prepare("SELECT * FROM mcp_connections_v2 WHERE user_id = ? AND id = ?")
    .bind(userId, connectionId)
    .first<McpConnectionV2Row>();
}

async function decryptProfileRow(
  keyring: IntegrationKeyring,
  userId: string,
  row: OAuthProfileV2Row,
): Promise<OAuthProfileEncryptedPayload> {
  const payload = await decryptIntegrationRowJsonWithKeyring(
    keyring,
    { keyVersion: row.credentials_key_version, ciphertext: row.credentials_ciphertext },
    { table: "oauth_profiles_v2", userId, profileId: row.id },
    validateOAuthProfilePayload,
  );
  if (!payload.clientId) {
    throw new IntegrationRegistryError(
      "invalid_input",
      "Stored OAuth profile credentials are invalid",
    );
  }
  return payload;
}

async function decryptConnectionMetadata(
  keyring: IntegrationKeyring,
  userId: string,
  row: Pick<McpConnectionV2Row, "id" | "metadata_key_version" | "metadata_ciphertext">,
): Promise<McpConnectionMetadataPayload> {
  return decryptIntegrationRowJsonWithKeyring(
    keyring,
    { keyVersion: row.metadata_key_version, ciphertext: row.metadata_ciphertext },
    { table: "mcp_connections_v2", userId, connectionId: row.id },
    validateConnectionMetadataPayload,
  );
}

async function decryptToolRow(
  keyring: IntegrationKeyring,
  row: McpConnectionToolV2Row,
): Promise<McpConnectionToolEncryptedPayload> {
  return decryptIntegrationRowJsonWithKeyring(
    keyring,
    { keyVersion: row.key_version, ciphertext: row.tool_ciphertext },
    {
      table: "mcp_connection_tools_v2",
      userId: row.user_id,
      connectionId: row.connection_id,
      toolId: row.tool_id,
    },
    validateConnectionToolPayload,
  );
}

async function rethrowProfileConstraintError(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  profileId: string,
  expectedIssuer: string | null,
  expectedProfile?: Pick<
    OAuthProfileV2Row,
    "credentials_key_version" | "credentials_ciphertext"
  > | null,
): Promise<never> {
  const latestProfile = await getOAuthProfileRow(db, userId, profileId);
  if (!latestProfile) {
    throw new IntegrationRegistryError("profile_not_found", "OAuth profile not found");
  }
  const keyring = await loadIntegrationKeyring(env);
  const latestPayload = await decryptProfileRow(keyring, userId, latestProfile);
  if (expectedIssuer !== null && latestPayload.issuer !== expectedIssuer) {
    throw new IntegrationRegistryError(
      "issuer_mismatch",
      "OAuth profile issuer does not match the connection issuer",
    );
  }
  if (
    expectedProfile &&
    latestProfile.credentials_key_version === expectedProfile.credentials_key_version &&
    latestProfile.credentials_ciphertext === expectedProfile.credentials_ciphertext
  ) {
    throw new IntegrationRegistryError(
      "conflict",
      "Connection changed concurrently; please retry",
    );
  }
  throw new IntegrationRegistryError(
    "conflict",
    "OAuth profile changed concurrently; please retry",
  );
}

/** Creates a reusable account-scoped OAuth client registration profile with encrypted payload. */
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

  const payload: OAuthProfileEncryptedPayload = {
    v: 1,
    name,
    issuer,
    clientIdMasked: maskClientId(clientId),
    hasClientSecret: Boolean(clientSecret),
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
  };
  const encrypted = await encryptIntegrationRowJson(env, payload, {
    table: "oauth_profiles_v2",
    userId,
    profileId: id,
  });

  const row: OAuthProfileV2Row = {
    id,
    user_id: userId,
    credentials_key_version: encrypted.keyVersion,
    credentials_ciphertext: encrypted.ciphertext,
    created_at: now,
    updated_at: now,
  };

  await db
    .prepare(
      `INSERT INTO oauth_profiles_v2 (
         id, user_id, credentials_key_version, credentials_ciphertext, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.user_id,
      row.credentials_key_version,
      row.credentials_ciphertext,
      row.created_at,
      row.updated_at,
    )
    .run();

  return toOAuthProfileView(row, payload);
}

/** Lists all reusable OAuth profiles owned by the user (masked view only). */
export async function listOAuthProfiles(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
): Promise<OAuthProfileView[]> {
  const result = await primaryD1(db)
    .prepare("SELECT * FROM oauth_profiles_v2 WHERE user_id = ? ORDER BY updated_at DESC, id ASC")
    .bind(userId)
    .all<OAuthProfileV2Row>();
  if (result.results.length === 0) return [];
  const keyring = await loadIntegrationKeyring(env);
  return Promise.all(
    result.results.map(async (row) => {
      const payload = await decryptProfileRow(keyring, userId, row);
      return toOAuthProfileView(row, payload);
    }),
  );
}

/** Loads a single reusable OAuth profile owned by the user (masked view only). */
export async function getOAuthProfile(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  profileId: string,
): Promise<OAuthProfileView | null> {
  const row = await getOAuthProfileRow(db, userId, profileId);
  if (!row) return null;
  const keyring = await loadIntegrationKeyring(env);
  const payload = await decryptProfileRow(keyring, userId, row);
  return toOAuthProfileView(row, payload);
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
  const keyring = await loadIntegrationKeyring(env);
  const payload = await decryptProfileRow(keyring, userId, row);
  return {
    id: row.id,
    userId: row.user_id,
    name: payload.name,
    issuer: payload.issuer,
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

  const keyring = await loadIntegrationKeyring(env);
  const currentPayload = await decryptProfileRow(keyring, userId, existing);
  const now = resolveNowIso(input.nowIso);

  const nextName =
    input.name !== undefined ? requireName(input.name, "Profile name") : currentPayload.name;
  const nextIssuer =
    input.issuer !== undefined ? normalizeIssuer(input.issuer) : currentPayload.issuer;
  const touchesCredentials =
    input.issuer !== undefined || input.clientId !== undefined || input.clientSecret !== undefined;

  if (!touchesCredentials) {
    const nextPayload: OAuthProfileEncryptedPayload = {
      ...currentPayload,
      v: 1,
      name: nextName,
    };
    const encrypted = await encryptIntegrationRowJsonWithKeyring(keyring, nextPayload, {
      table: "oauth_profiles_v2",
      userId,
      profileId,
    });
    const result = await db
      .prepare(
        `UPDATE oauth_profiles_v2
         SET credentials_key_version = ?, credentials_ciphertext = ?, updated_at = ?
         WHERE user_id = ? AND id = ? AND updated_at = ?
           AND credentials_key_version = ? AND credentials_ciphertext = ?`,
      )
      .bind(
        encrypted.keyVersion,
        encrypted.ciphertext,
        now,
        userId,
        profileId,
        existing.updated_at,
        existing.credentials_key_version,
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
    return toOAuthProfileView(
      {
        ...existing,
        credentials_key_version: encrypted.keyVersion,
        credentials_ciphertext: encrypted.ciphertext,
        updated_at: now,
      },
      nextPayload,
    );
  }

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

  const issuerChanged = nextIssuer !== currentPayload.issuer;
  const credentialsChanged =
    issuerChanged ||
    nextClientId !== currentPayload.clientId ||
    nextClientSecret !== currentPayload.clientSecret;

  const nextPayload: OAuthProfileEncryptedPayload = {
    v: 1,
    name: nextName,
    issuer: nextIssuer,
    clientIdMasked: maskClientId(nextClientId),
    hasClientSecret: Boolean(nextClientSecret),
    clientId: nextClientId,
    ...(nextClientSecret ? { clientSecret: nextClientSecret } : {}),
  };
  const encrypted = await encryptIntegrationRowJsonWithKeyring(keyring, nextPayload, {
    table: "oauth_profiles_v2",
    userId,
    profileId,
  });

  const statements: D1PreparedStatement[] = [];
  if (credentialsChanged) {
    const cancelStmts = await buildCancelPendingInvocationStatements(
      db,
      keyring,
      `user_id = ?
         AND connection_id IN (SELECT id FROM mcp_connections_v2 WHERE user_id = ? AND oauth_profile_id = ?)
         AND EXISTS (
           SELECT 1 FROM oauth_profiles_v2
           WHERE user_id = ? AND id = ? AND updated_at = ? AND credentials_key_version = ? AND credentials_ciphertext = ?
         )`,
      [
        userId,
        userId,
        existing.id,
        userId,
        existing.id,
        existing.updated_at,
        existing.credentials_key_version,
        existing.credentials_ciphertext,
      ],
      "authorization_changed",
      "OAuth profile credentials changed",
      now,
    );
    statements.push(...cancelStmts);
    statements.push(...buildProfileRevocationStatements(db, userId, existing, now, issuerChanged));
  }
  statements.push(
    db
      .prepare(
        `UPDATE oauth_profiles_v2
         SET credentials_key_version = ?, credentials_ciphertext = ?, updated_at = ?
         WHERE user_id = ? AND id = ? AND updated_at = ?
           AND credentials_key_version = ? AND credentials_ciphertext = ?`,
      )
      .bind(
        encrypted.keyVersion,
        encrypted.ciphertext,
        now,
        userId,
        profileId,
        existing.updated_at,
        existing.credentials_key_version,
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

  return toOAuthProfileView(
    {
      ...existing,
      credentials_key_version: encrypted.keyVersion,
      credentials_ciphertext: encrypted.ciphertext,
      updated_at: now,
    },
    nextPayload,
  );
}

/** Deletes an OAuth profile and atomically revokes/detaches all dependent connection grants. */
export async function deleteOAuthProfile(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  profileId: string,
  nowIso?: string,
): Promise<boolean> {
  const existing = await getOAuthProfileRow(db, userId, profileId);
  if (!existing) return false;
  const keyring = await loadIntegrationKeyring(env);
  const now = resolveNowIso(nowIso);

  const cancelStmts = await buildCancelPendingInvocationStatements(
    db,
    keyring,
    `user_id = ?
       AND connection_id IN (SELECT id FROM mcp_connections_v2 WHERE user_id = ? AND oauth_profile_id = ?)
       AND EXISTS (
         SELECT 1 FROM oauth_profiles_v2
         WHERE user_id = ? AND id = ? AND updated_at = ? AND credentials_key_version = ? AND credentials_ciphertext = ?
       )`,
    [
      userId,
      userId,
      existing.id,
      userId,
      existing.id,
      existing.updated_at,
      existing.credentials_key_version,
      existing.credentials_ciphertext,
    ],
    "authorization_changed",
    "OAuth profile was deleted",
    now,
  );

  const results = await db.batch([
    ...cancelStmts,
    ...buildProfileRevocationStatements(db, userId, existing, now, true),
    db
      .prepare(
        `DELETE FROM oauth_profiles_v2
         WHERE user_id = ? AND id = ? AND updated_at = ?
           AND credentials_key_version = ? AND credentials_ciphertext = ?`,
      )
      .bind(
        userId,
        profileId,
        existing.updated_at,
        existing.credentials_key_version,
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

/** Creates an account-scoped MCP server connection with encrypted metadata and profile CAS checks. */
export async function createConnection(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  input: CreateMcpConnectionInput,
): Promise<McpConnectionView> {
  const name = requireName(input.name, "Connection name");
  const { endpointUrl, endpointHost } = normalizeEndpoint(input.endpointUrl);
  const authMode = validateAuthMode(input.authMode ?? "auto");
  const enabled = input.enabled === false ? 0 : 1;
  const now = resolveNowIso(input.nowIso);
  const id = `con_${crypto.randomUUID()}`;
  const keyring = await loadIntegrationKeyring(env);

  let issuer =
    input.issuer !== undefined && input.issuer !== null && input.issuer.trim()
      ? normalizeIssuer(input.issuer)
      : null;
  const oauthProfileId = input.oauthProfileId?.trim() || null;
  let profileRow: OAuthProfileV2Row | null = null;
  if (oauthProfileId) {
    profileRow = await getOAuthProfileRow(db, userId, oauthProfileId);
    if (!profileRow) {
      throw new IntegrationRegistryError("profile_not_found", "OAuth profile not found");
    }
    const profilePayload = await decryptProfileRow(keyring, userId, profileRow);
    issuer = assertProfileCompatible(profilePayload, authMode, issuer);
  }

  const metadata: McpConnectionMetadataPayload = {
    v: 1,
    name,
    endpointUrl,
    endpointHost,
    issuer,
    authorizationUrl: normalizeOptionalHttpsUrl(input.authorizationUrl, "authorization URL"),
    tokenUrl: normalizeOptionalHttpsUrl(input.tokenUrl, "token URL"),
    registrationEndpoint: normalizeOptionalHttpsUrl(
      input.registrationEndpoint,
      "registration endpoint",
    ),
    scopes: normalizeScopes(input.scopes),
    customHeaderName: validateHeaderName(input.customHeaderName),
    protocolVersion: input.protocolVersion?.trim() || null,
    lastError: normalizeLastError(input.lastError),
  };

  const encrypted = await encryptIntegrationRowJsonWithKeyring(keyring, metadata, {
    table: "mcp_connections_v2",
    userId,
    connectionId: id,
  });

  const status = enabled === 1 ? grantlessEnabledStatus(authMode) : "disabled";
  const baseBindings = [
    id,
    userId,
    authMode,
    status,
    enabled,
    oauthProfileId,
    encrypted.keyVersion,
    encrypted.ciphertext,
    now,
    now,
  ];

  const insertSql =
    oauthProfileId && profileRow
      ? `INSERT INTO mcp_connections_v2 (
           id, user_id, auth_mode, status, enabled, oauth_profile_id, active_grant_id,
           catalog_revision, catalog_fetched_at, metadata_key_version, metadata_ciphertext,
           created_at, updated_at
         )
         SELECT ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM oauth_profiles_v2
           WHERE user_id = ? AND id = ? AND credentials_key_version = ? AND credentials_ciphertext = ?
         )`
      : `INSERT INTO mcp_connections_v2 (
           id, user_id, auth_mode, status, enabled, oauth_profile_id, active_grant_id,
           catalog_revision, catalog_fetched_at, metadata_key_version, metadata_ciphertext,
           created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?, ?)`;

  const result = await db
    .prepare(insertSql)
    .bind(
      ...(oauthProfileId && profileRow
        ? [
            ...baseBindings,
            userId,
            oauthProfileId,
            profileRow.credentials_key_version,
            profileRow.credentials_ciphertext,
          ]
        : baseBindings),
    )
    .run();

  if (oauthProfileId && (result.meta.changes ?? 0) === 0) {
    await rethrowProfileConstraintError(db, env, userId, oauthProfileId, issuer, profileRow);
  }

  const created = await getConnection(db, env, userId, id);
  if (!created) {
    throw new Error("Failed to load created MCP connection");
  }
  return created;
}

/** Lists all MCP connections owned by the user with discovered/enabled tool counts. */
export async function listConnections(
  db: D1Database,
  env: IntegrationCryptoEnv,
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
    .all<McpConnectionV2WithCountsRow>();
  if (result.results.length === 0) return [];
  const keyring = await loadIntegrationKeyring(env);
  return Promise.all(
    result.results.map(async (row) => {
      const metadata = await decryptConnectionMetadata(keyring, userId, row);
      return toMcpConnectionView(row, metadata);
    }),
  );
}

/** Loads a single MCP connection owned by the user, or null when missing or cross-account. */
export async function getConnection(
  db: D1Database,
  env: IntegrationCryptoEnv,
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
    .first<McpConnectionV2WithCountsRow>();
  if (!row) return null;
  const keyring = await loadIntegrationKeyring(env);
  const metadata = await decryptConnectionMetadata(keyring, userId, row);
  return toMcpConnectionView(row, metadata);
}

async function resolveConnectionPatch(
  db: D1Database,
  keyring: IntegrationKeyring,
  userId: string,
  existing: McpConnectionV2Row,
  existingMetadata: McpConnectionMetadataPayload,
  input: UpdateMcpConnectionInput,
) {
  const nextName =
    input.name !== undefined
      ? requireName(input.name, "Connection name")
      : existingMetadata.name;
  const endpoint =
    input.endpointUrl !== undefined
      ? normalizeEndpoint(input.endpointUrl)
      : {
          endpointUrl: existingMetadata.endpointUrl,
          endpointHost: existingMetadata.endpointHost,
        };
  const nextAuthMode =
    input.authMode !== undefined ? validateAuthMode(input.authMode) : existing.auth_mode;
  let nextIssuer =
    input.issuer === undefined
      ? existingMetadata.issuer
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
  let profileRow: OAuthProfileV2Row | null = null;
  if (nextOAuthProfileId) {
    profileRow = await getOAuthProfileRow(db, userId, nextOAuthProfileId);
    if (!profileRow) {
      throw new IntegrationRegistryError("profile_not_found", "OAuth profile not found");
    }
    const profilePayload = await decryptProfileRow(keyring, userId, profileRow);
    nextIssuer = assertProfileCompatible(profilePayload, nextAuthMode, nextIssuer);
  }

  const nextAuthorizationUrl =
    input.authorizationUrl === undefined
      ? existingMetadata.authorizationUrl
      : normalizeOptionalHttpsUrl(input.authorizationUrl, "authorization URL");
  const nextTokenUrl =
    input.tokenUrl === undefined
      ? existingMetadata.tokenUrl
      : normalizeOptionalHttpsUrl(input.tokenUrl, "token URL");
  const nextRegistrationEndpoint =
    input.registrationEndpoint === undefined
      ? existingMetadata.registrationEndpoint
      : normalizeOptionalHttpsUrl(input.registrationEndpoint, "registration endpoint");
  const nextScopes =
    input.scopes === undefined ? existingMetadata.scopes : normalizeScopes(input.scopes);
  const nextCustomHeaderName =
    input.customHeaderName === undefined
      ? existingMetadata.customHeaderName
      : validateHeaderName(input.customHeaderName);
  const nextProtocolVersion =
    input.protocolVersion === undefined
      ? existingMetadata.protocolVersion
      : input.protocolVersion?.trim() || null;
  const nextLastError =
    input.lastError === undefined
      ? existingMetadata.lastError
      : normalizeLastError(input.lastError);

  const scopesChanged =
    JSON.stringify(nextScopes) !== JSON.stringify(existingMetadata.scopes);
  const clearCatalog =
    endpoint.endpointUrl !== existingMetadata.endpointUrl || nextAuthMode !== existing.auth_mode;
  const revokeGrant =
    clearCatalog ||
    nextIssuer !== existingMetadata.issuer ||
    scopesChanged ||
    nextOAuthProfileId !== existing.oauth_profile_id ||
    nextCustomHeaderName !== existingMetadata.customHeaderName ||
    nextAuthorizationUrl !== existingMetadata.authorizationUrl ||
    nextTokenUrl !== existingMetadata.tokenUrl ||
    nextRegistrationEndpoint !== existingMetadata.registrationEndpoint;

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

  const nextMetadata: McpConnectionMetadataPayload = {
    v: 1,
    name: nextName,
    endpointUrl: endpoint.endpointUrl,
    endpointHost: endpoint.endpointHost,
    issuer: nextIssuer,
    authorizationUrl: nextAuthorizationUrl,
    tokenUrl: nextTokenUrl,
    registrationEndpoint: nextRegistrationEndpoint,
    scopes: nextScopes,
    customHeaderName: nextCustomHeaderName,
    protocolVersion: nextProtocolVersion,
    lastError: nextLastError,
  };

  return {
    nextMetadata,
    nextAuthMode,
    nextOAuthProfileId,
    profileRow,
    enabledStatus,
    clearCatalog,
    revokeGrant,
  };
}

/** Updates connection settings atomically, invalidating grants and/or clearing catalogs as required. */
export async function updateConnection(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  input: UpdateMcpConnectionInput,
): Promise<McpConnectionView | null> {
  const existing = await getConnectionRow(db, userId, connectionId);
  if (!existing) return null;

  const keyring = await loadIntegrationKeyring(env);
  const existingMetadata = await decryptConnectionMetadata(keyring, userId, existing);
  const now = resolveNowIso(input.nowIso);
  const patch = await resolveConnectionPatch(db, keyring, userId, existing, existingMetadata, input);

  const encrypted = await encryptIntegrationRowJsonWithKeyring(keyring, patch.nextMetadata, {
    table: "mcp_connections_v2",
    userId,
    connectionId,
  });

  const profileCheckSql =
    patch.nextOAuthProfileId && patch.profileRow
      ? ` AND EXISTS (
           SELECT 1 FROM oauth_profiles_v2
           WHERE user_id = ? AND id = ? AND credentials_key_version = ? AND credentials_ciphertext = ?
         )`
      : "";
  const profileCheckBindings =
    patch.nextOAuthProfileId && patch.profileRow
      ? [
          userId,
          patch.nextOAuthProfileId,
          patch.profileRow.credentials_key_version,
          patch.profileRow.credentials_ciphertext,
        ]
      : [];
  const guardSql = `EXISTS (SELECT 1 FROM mcp_connections_v2 WHERE ${CONNECTION_CAS_WHERE})${profileCheckSql}`;
  const guardBindings = [...connectionCasBindings(userId, existing), ...profileCheckBindings];

  const statements: D1PreparedStatement[] = [];
  if (patch.revokeGrant || patch.clearCatalog) {
    const reasonCode = patch.clearCatalog ? "approval_invalidated" : "authorization_changed";
    const reasonMessage = patch.clearCatalog
      ? "Connection configuration changed"
      : "Connection authorization changed";
    statements.push(
      ...(await buildCancelPendingInvocationStatements(
        db,
        keyring,
        `user_id = ? AND connection_id = ? AND ${guardSql}`,
        [userId, connectionId, ...guardBindings],
        reasonCode,
        reasonMessage,
        now,
      )),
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
          `DELETE FROM mcp_connection_tools_v2 WHERE user_id = ? AND connection_id = ? AND ${guardSql}`,
        )
        .bind(userId, connectionId, ...guardBindings),
    );
  }
  statements.push(
    db
      .prepare(
        `UPDATE mcp_connections_v2
         SET auth_mode = ?,
             status = CASE WHEN enabled = 1 THEN ? ELSE 'disabled' END,
             oauth_profile_id = ?,
             active_grant_id = ?,
             catalog_revision = ?,
             catalog_fetched_at = ?,
             metadata_key_version = ?,
             metadata_ciphertext = ?,
             updated_at = ?
         WHERE ${CONNECTION_CAS_WHERE}${profileCheckSql}`,
      )
      .bind(
        patch.nextAuthMode,
        patch.enabledStatus,
        patch.nextOAuthProfileId,
        patch.revokeGrant ? null : existing.active_grant_id,
        patch.clearCatalog ? existing.catalog_revision + 1 : existing.catalog_revision,
        patch.clearCatalog ? null : existing.catalog_fetched_at,
        encrypted.keyVersion,
        encrypted.ciphertext,
        now,
        ...connectionCasBindings(userId, existing),
        ...profileCheckBindings,
      ),
  );

  const results = await db.batch(statements);
  if ((results[results.length - 1]?.meta.changes ?? 0) === 0) {
    if (!(await getConnectionRow(db, userId, connectionId))) return null;
    if (patch.nextOAuthProfileId) {
      await rethrowProfileConstraintError(
        db,
        env,
        userId,
        patch.nextOAuthProfileId,
        patch.nextMetadata.issuer,
        patch.profileRow,
      );
    }
    throw new IntegrationRegistryError(
      "conflict",
      "Connection changed concurrently; please retry",
    );
  }
  return getConnection(db, env, userId, connectionId);
}

/**
 * Enables or disables a connection atomically.
 * When enabled: `none` or an active unrevoked grant -> `connected`; grantless `auto` -> `pending`;
 * grantless `oauth`/`token` -> `authorization_required`.
 */
export async function setConnectionEnabled(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  enabled: boolean,
  nowIso?: string,
): Promise<McpConnectionView | null> {
  const now = resolveNowIso(nowIso);
  let changed = false;
  if (enabled) {
    const result = await db
      .prepare(
        `UPDATE mcp_connections_v2
         SET enabled = 1,
             status = CASE
               WHEN auth_mode = 'none' THEN 'connected'
               WHEN active_grant_id IS NOT NULL AND EXISTS (
                 SELECT 1 FROM mcp_connection_secrets_v2 s
                 WHERE s.grant_id = mcp_connections_v2.active_grant_id
                   AND s.user_id = mcp_connections_v2.user_id
                   AND s.connection_id = mcp_connections_v2.id
                   AND s.revoked_at IS NULL
               ) THEN 'connected'
               WHEN auth_mode = 'auto' THEN 'pending'
               ELSE 'authorization_required'
             END,
             updated_at = ?
         WHERE user_id = ? AND id = ?`,
      )
      .bind(now, userId, connectionId)
      .run();
    changed = (result.meta.changes ?? 0) > 0;
  } else {
    const keyring = await loadIntegrationKeyring(env);
    const cancelStmts = await buildCancelPendingInvocationStatements(
      db,
      keyring,
      `user_id = ? AND connection_id = ?
         AND EXISTS (SELECT 1 FROM mcp_connections_v2 WHERE user_id = ? AND id = ? AND enabled = 0)`,
      [userId, connectionId, userId, connectionId],
      "connection_disabled",
      "Connection was disabled",
      now,
    );
    const results = await db.batch([
      db
        .prepare(
          `UPDATE mcp_connections_v2
           SET enabled = 0, status = 'disabled', updated_at = ?
           WHERE user_id = ? AND id = ?`,
        )
        .bind(now, userId, connectionId),
      ...cancelStmts,
    ]);
    changed = (results[0]?.meta.changes ?? 0) > 0;
  }

  if (!changed) return null;
  return getConnection(db, env, userId, connectionId);
}

/** Atomically deletes a connection and all of its grants, OAuth transactions, and tool records. */
export async function deleteConnection(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
): Promise<boolean> {
  const now = resolveNowIso();
  const keyring = await loadIntegrationKeyring(env);
  const cancelStmts = await buildCancelPendingInvocationStatements(
    db,
    keyring,
    "user_id = ? AND connection_id = ?",
    [userId, connectionId],
    "connection_disabled",
    "Connection was deleted",
    now,
  );
  const results = await db.batch([
    ...cancelStmts,
    db
      .prepare("DELETE FROM mcp_connection_tools_v2 WHERE user_id = ? AND connection_id = ?")
      .bind(userId, connectionId),
    db
      .prepare("DELETE FROM mcp_oauth_transactions_v2 WHERE user_id = ? AND connection_id = ?")
      .bind(userId, connectionId),
    db
      .prepare("DELETE FROM mcp_connection_secrets_v2 WHERE user_id = ? AND connection_id = ?")
      .bind(userId, connectionId),
    db
      .prepare("DELETE FROM mcp_grant_rotations_v2 WHERE user_id = ? AND connection_id = ?")
      .bind(userId, connectionId),
    db
      .prepare("DELETE FROM mcp_connections_v2 WHERE user_id = ? AND id = ?")
      .bind(userId, connectionId),
  ]);
  return (results[results.length - 1]?.meta.changes ?? 0) > 0;
}

function buildSecretPayload(
  existing: McpConnectionV2Row,
  existingMetadata: McpConnectionMetadataPayload,
  input: SaveConnectionSecretsInput,
): {
  payload: McpConnectionSecretV2Payload;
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
        ? existingMetadata.customHeaderName
        : validateHeaderName(input.customHeaderName);
    const payload: McpTokenSecretPayload & { v: 1 } = {
      v: 1,
      kind: "token",
      token,
      ...(nextCustomHeaderName ? { customHeaderName: nextCustomHeaderName } : {}),
    };
    return {
      payload,
      issuer: existingMetadata.issuer,
      scopes: null,
      expiresAt: null,
      nextCustomHeaderName,
    };
  }

  const issuer = normalizeIssuer(input.issuer);
  if (existingMetadata.issuer !== null && issuer !== existingMetadata.issuer) {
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
  const payload: McpOAuthGrantSecretPayload & { v: 1 } = {
    v: 1,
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
    ...(input.tokenEndpoint
      ? {
          tokenEndpoint:
            normalizeOptionalHttpsUrl(input.tokenEndpoint, "token URL") ?? undefined,
        }
      : {}),
    ...(input.revocationEndpoint
      ? {
          revocationEndpoint:
            normalizeOptionalHttpsUrl(input.revocationEndpoint, "revocation URL") ?? undefined,
        }
      : {}),
    ...(input.tokenEndpointAuthMethodsSupported?.length
      ? { tokenEndpointAuthMethodsSupported: input.tokenEndpointAuthMethodsSupported }
      : {}),
    ...(input.resource ? { resource: input.resource } : {}),
  };
  return {
    payload,
    issuer,
    scopes,
    expiresAt,
    nextCustomHeaderName: existingMetadata.customHeaderName,
  };
}

/** Encrypts and rotates a connection's active credential grant with ciphertext CAS guards. */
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

  const keyring = await loadIntegrationKeyring(env);
  const existingMetadata = await decryptConnectionMetadata(keyring, userId, existing);
  const now = resolveNowIso(input.nowIso);
  const grantId = `grt_${crypto.randomUUID()}`;
  const built = buildSecretPayload(existing, existingMetadata, input);
  const encryptedSecret = await encryptIntegrationRowJsonWithKeyring(keyring, built.payload, {
    table: "mcp_connection_secrets_v2",
    userId,
    connectionId,
    grantId,
  });

  const nextOAuthProfileId =
    input.kind === "oauth" && input.oauthProfileId !== undefined
      ? input.oauthProfileId?.trim() || null
      : existing.oauth_profile_id;
  let profileRow: OAuthProfileV2Row | null = null;
  if (input.kind === "oauth" && nextOAuthProfileId) {
    profileRow = await getOAuthProfileRow(db, userId, nextOAuthProfileId);
    if (!profileRow) {
      throw new IntegrationRegistryError("profile_not_found", "OAuth profile not found");
    }
    const profilePayload = await decryptProfileRow(keyring, userId, profileRow);
    if (built.issuer !== null && profilePayload.issuer !== built.issuer) {
      throw new IntegrationRegistryError(
        "issuer_mismatch",
        "OAuth profile issuer does not match the grant issuer",
      );
    }
  }

  const nextMetadata: McpConnectionMetadataPayload = {
    ...existingMetadata,
    v: 1,
    issuer: existingMetadata.issuer ?? built.issuer,
    authorizationUrl:
      input.kind === "oauth" && input.authorizationUrl !== undefined
        ? normalizeOptionalHttpsUrl(input.authorizationUrl, "authorization URL")
        : existingMetadata.authorizationUrl,
    tokenUrl:
      input.kind === "oauth" && input.tokenUrl !== undefined
        ? normalizeOptionalHttpsUrl(input.tokenUrl, "token URL")
        : existingMetadata.tokenUrl,
    registrationEndpoint:
      input.kind === "oauth" && input.registrationEndpoint !== undefined
        ? normalizeOptionalHttpsUrl(input.registrationEndpoint, "registration endpoint")
        : existingMetadata.registrationEndpoint,
    scopes:
      input.kind === "oauth" && input.connectionScopes !== undefined
        ? normalizeScopes(input.connectionScopes)
        : existingMetadata.scopes,
    customHeaderName: built.nextCustomHeaderName,
    lastError: null,
  };
  const encryptedMetadata = await encryptIntegrationRowJsonWithKeyring(keyring, nextMetadata, {
    table: "mcp_connections_v2",
    userId,
    connectionId,
  });

  const casBindings = connectionSecretCasBindings(userId, existing);
  const promoteAutoToOAuth = input.kind === "oauth" && input.promoteAutoToOAuth === true ? 1 : 0;

  const profileCheckSql =
    input.kind === "oauth" && nextOAuthProfileId && profileRow
      ? ` AND EXISTS (
           SELECT 1 FROM oauth_profiles_v2
           WHERE user_id = ? AND id = ? AND credentials_key_version = ? AND credentials_ciphertext = ?
         )`
      : "";
  const profileCheckBindings =
    input.kind === "oauth" && nextOAuthProfileId && profileRow
      ? [
          userId,
          nextOAuthProfileId,
          profileRow.credentials_key_version,
          profileRow.credentials_ciphertext,
        ]
      : [];
  const guardSql = `EXISTS (SELECT 1 FROM mcp_connections_v2 WHERE ${CONNECTION_SECRET_CAS_WHERE})${profileCheckSql}`;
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
      db
        .prepare(
          `INSERT INTO mcp_grant_rotations_v2 (user_id, connection_id, old_grant_id, new_grant_id, created_at)
           SELECT ?, ?, ?, ?, ?
           WHERE ${guardSql}`,
        )
        .bind(userId, connectionId, input.expectedGrantId, grantId, now, ...guardBindings),
    );
  }
  if (!preservePending) {
    secretStatements.push(
      ...(await buildCancelPendingInvocationStatements(
        db,
        keyring,
        `user_id = ? AND connection_id = ? AND ${guardSql}`,
        [userId, connectionId, ...guardBindings],
        "authorization_changed",
        "Connection credentials were replaced",
        now,
      )),
    );
  }
  secretStatements.push(
    db
      .prepare(
        `UPDATE mcp_connection_secrets_v2
         SET revoked_at = ?, updated_at = ?
         WHERE user_id = ? AND connection_id = ? AND revoked_at IS NULL AND ${guardSql}`,
      )
      .bind(now, now, userId, connectionId, ...guardBindings),
    db
      .prepare(
        `INSERT INTO mcp_connection_secrets_v2 (
           grant_id, connection_id, user_id, kind, key_version, ciphertext,
           expires_at, revoked_at, created_at, updated_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
         WHERE ${guardSql}`,
      )
      .bind(
        grantId,
        connectionId,
        userId,
        input.kind,
        encryptedSecret.keyVersion,
        encryptedSecret.ciphertext,
        built.expiresAt,
        now,
        now,
        ...guardBindings,
      ),
    db
      .prepare(
        `UPDATE mcp_connections_v2
         SET active_grant_id = ?,
             auth_mode = CASE WHEN ? = 1 AND auth_mode = 'auto' THEN 'oauth' ELSE auth_mode END,
             oauth_profile_id = ?,
             status = CASE WHEN enabled = 1 THEN 'connected' ELSE 'disabled' END,
             metadata_key_version = ?,
             metadata_ciphertext = ?,
             updated_at = ?
         WHERE ${CONNECTION_SECRET_CAS_WHERE}${profileCheckSql}`,
      )
      .bind(
        grantId,
        promoteAutoToOAuth,
        nextOAuthProfileId,
        encryptedMetadata.keyVersion,
        encryptedMetadata.ciphertext,
        now,
        ...guardBindings,
      ),
  );
  const results = await db.batch(secretStatements);

  if ((results[results.length - 1]?.meta.changes ?? 0) === 0) {
    if (!(await getConnectionRow(db, userId, connectionId))) return null;
    if (input.kind === "oauth" && nextOAuthProfileId) {
      await rethrowProfileConstraintError(
        db,
        env,
        userId,
        nextOAuthProfileId,
        built.issuer,
        profileRow,
      );
    }
    throw new IntegrationRegistryError(
      "conflict",
      "Connection changed while saving credentials; please retry",
    );
  }
  return getConnection(db, env, userId, connectionId);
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
  const row = await db
    .prepare(
      `WITH RECURSIVE lineage(grant_id) AS (
         SELECT new_grant_id FROM mcp_grant_rotations_v2
         WHERE user_id = ? AND connection_id = ? AND old_grant_id = ?
         UNION
         SELECT rotations.new_grant_id
         FROM mcp_grant_rotations_v2 rotations
         INNER JOIN lineage ON rotations.old_grant_id = lineage.grant_id
         WHERE rotations.user_id = ? AND rotations.connection_id = ?
       )
       SELECT 1 AS found FROM lineage WHERE grant_id = ? LIMIT 1`,
    )
    .bind(userId, connectionId, oldGrantId, userId, connectionId, newGrantId)
    .first<{ found: number }>();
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
       FROM mcp_connections_v2 c
       INNER JOIN mcp_connection_secrets_v2 s
         ON s.grant_id = c.active_grant_id
        AND s.connection_id = c.id
        AND s.user_id = c.user_id
       WHERE c.user_id = ?
         AND c.id = ?
         AND (? IS NULL OR c.active_grant_id = ?)
         AND s.revoked_at IS NULL`,
    )
    .bind(userId, connectionId, grantFilter, grantFilter)
    .first<McpConnectionSecretV2Row>();
  if (!row) return null;

  const decoded = await decryptIntegrationRowJson(
    env,
    { keyVersion: row.key_version, ciphertext: row.ciphertext },
    {
      table: "mcp_connection_secrets_v2",
      userId,
      connectionId,
      grantId: row.grant_id,
    },
    validateConnectionSecretV2Payload,
  );
  if (decoded.kind !== row.kind) {
    throw new IntegrationRegistryError("invalid_input", "Stored grant kind integrity mismatch");
  }

  const { v: _v, ...payload } = decoded;
  const issuer = payload.kind === "oauth" ? payload.issuer : null;
  const scopes = payload.kind === "oauth" ? (payload.scope ?? null) : null;

  return {
    grantId: row.grant_id,
    connectionId: row.connection_id,
    userId: row.user_id,
    kind: row.kind,
    keyVersion: row.key_version,
    issuer,
    scopes,
    expiresAt: row.expires_at,
    payload: payload as McpConnectionSecretPayload,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Updates connection status and encrypted lastError atomically with optional grant guard. */
export async function markConnectionStatus(
  db: D1Database,
  env: IntegrationCryptoEnv,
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
  const keyring = await loadIntegrationKeyring(env);

  for (let attempt = 0; attempt < MAX_CATALOG_CAS_RETRIES; attempt++) {
    const existing = await getConnectionRow(db, userId, connectionId);
    if (!existing) return null;
    if (
      input.expectedGrantId !== undefined &&
      existing.active_grant_id !== input.expectedGrantId
    ) {
      return null;
    }

    const metadata = await decryptConnectionMetadata(keyring, userId, existing);
    const nextMetadata: McpConnectionMetadataPayload = {
      ...metadata,
      v: 1,
      lastError,
    };
    const encrypted = await encryptIntegrationRowJsonWithKeyring(keyring, nextMetadata, {
      table: "mcp_connections_v2",
      userId,
      connectionId,
    });

    const expectedGrantId =
      input.expectedGrantId !== undefined ? input.expectedGrantId : existing.active_grant_id;
    const result = await db
      .prepare(
        `UPDATE mcp_connections_v2
         SET status = CASE WHEN enabled = 1 THEN ? ELSE 'disabled' END,
             metadata_key_version = ?,
             metadata_ciphertext = ?,
             updated_at = ?
         WHERE user_id = ?
           AND id = ?
           AND metadata_key_version = ?
           AND metadata_ciphertext = ?
           AND active_grant_id IS ?`,
      )
      .bind(
        status,
        encrypted.keyVersion,
        encrypted.ciphertext,
        now,
        userId,
        connectionId,
        existing.metadata_key_version,
        existing.metadata_ciphertext,
        expectedGrantId,
      )
      .run();

    if ((result.meta.changes ?? 0) > 0) {
      return getConnection(db, env, userId, connectionId);
    }
  }
  throw new IntegrationRegistryError(
    "conflict",
    "Connection status changed concurrently; please retry",
  );
}

/** Revokes the active grant and pending OAuth transactions for a user's connection. */
export async function revokeConnectionGrant(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  nowIso?: string,
): Promise<boolean> {
  const now = resolveNowIso(nowIso);
  const keyring = await loadIntegrationKeyring(env);
  const cancelStmts = await buildCancelPendingInvocationStatements(
    db,
    keyring,
    `user_id = ? AND connection_id = ?
       AND EXISTS (SELECT 1 FROM mcp_connections_v2 WHERE user_id = ? AND id = ?)`,
    [userId, connectionId, userId, connectionId],
    "authorization_changed",
    "Connection grant was revoked",
    now,
  );
  const results = await db.batch([
    ...cancelStmts,
    ...buildConnectionRevocationStatements(db, userId, connectionId, now),
    db
      .prepare(
        `UPDATE mcp_connections_v2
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

/** Persists a single-use, session-bound, expiring MCP OAuth transaction with encrypted payload. */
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

  const keyring = await loadIntegrationKeyring(env);
  const metadata = await decryptConnectionMetadata(keyring, userId, connection);

  const sessionId = requireNonEmpty(input.sessionId, "Session ID");
  const state = requireNonEmpty(input.state, "OAuth state");
  const issuer = normalizeIssuer(input.issuer);
  if (metadata.issuer !== null && issuer !== metadata.issuer) {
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
  const payload: McpOAuthTransactionV2Payload = {
    v: 1,
    codeVerifier,
    issuer,
    redirectUri,
    scopes,
    ...(input.txMetadata ?? {}),
  };
  const encrypted = await encryptIntegrationRowJsonWithKeyring(keyring, payload, {
    table: "mcp_oauth_transactions_v2",
    userId,
    connectionId: connection.id,
    transactionId: id,
  });

  const result = await db
    .prepare(
      `INSERT INTO mcp_oauth_transactions_v2 (
         id, user_id, session_id, connection_id, state_hash,
         key_version, pkce_ciphertext, expires_at, consumed_at, created_at
       )
       SELECT ?, c.user_id, ?, c.id, ?, ?, ?, ?, NULL, ?
       FROM mcp_connections_v2 c
       WHERE c.user_id = ?
         AND c.id = ?
         AND c.auth_mode IN ('auto', 'oauth')
         AND c.metadata_key_version = ?
         AND c.metadata_ciphertext = ?`,
    )
    .bind(
      id,
      sessionId,
      stateHash,
      encrypted.keyVersion,
      encrypted.ciphertext,
      expiresAt,
      now,
      userId,
      connection.id,
      connection.metadata_key_version,
      connection.metadata_ciphertext,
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
    const latestMetadata = await decryptConnectionMetadata(keyring, userId, latest);
    if (latestMetadata.issuer !== null && latestMetadata.issuer !== issuer) {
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

/** Atomically consumes an unexpired, session-bound MCP OAuth transaction and decrypts its payload. */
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
      `UPDATE mcp_oauth_transactions_v2
       SET consumed_at = ?
       WHERE state_hash = ?
         AND user_id = ?
         AND session_id = ?
         AND (? IS NULL OR connection_id = ?)
         AND consumed_at IS NULL
         AND expires_at > ?
         AND EXISTS (
           SELECT 1 FROM mcp_connections_v2 c
           WHERE c.id = mcp_oauth_transactions_v2.connection_id
             AND c.user_id = mcp_oauth_transactions_v2.user_id
         )
       RETURNING *`,
    )
    .bind(now, stateHash, userId, sessionId, connectionFilter, connectionFilter, now)
    .first<McpOAuthTransactionV2Row>();

  if (!row || !row.consumed_at) return null;

  const payload = await decryptIntegrationRowJson(
    env,
    { keyVersion: row.key_version, ciphertext: row.pkce_ciphertext },
    {
      table: "mcp_oauth_transactions_v2",
      userId: row.user_id,
      connectionId: row.connection_id,
      transactionId: row.id,
    },
    validateOAuthTransactionV2Payload,
  );

  const { codeVerifier, issuer, redirectUri, scopes } = payload;
  const pickedTxMetadata: McpOAuthTransactionMetadata = {};
  if (payload.clientId !== undefined) pickedTxMetadata.clientId = payload.clientId;
  if (payload.clientSecret !== undefined) pickedTxMetadata.clientSecret = payload.clientSecret;
  if (payload.clientMode !== undefined) pickedTxMetadata.clientMode = payload.clientMode;
  if (payload.oauthProfileId !== undefined) pickedTxMetadata.oauthProfileId = payload.oauthProfileId;
  if (payload.authorizationEndpoint !== undefined) {
    pickedTxMetadata.authorizationEndpoint = payload.authorizationEndpoint;
  }
  if (payload.tokenEndpoint !== undefined) pickedTxMetadata.tokenEndpoint = payload.tokenEndpoint;
  if (payload.revocationEndpoint !== undefined) {
    pickedTxMetadata.revocationEndpoint = payload.revocationEndpoint;
  }
  if (payload.registrationEndpoint !== undefined) {
    pickedTxMetadata.registrationEndpoint = payload.registrationEndpoint;
  }
  if (payload.tokenEndpointAuthMethodsSupported !== undefined) {
    pickedTxMetadata.tokenEndpointAuthMethodsSupported = payload.tokenEndpointAuthMethodsSupported;
  }
  if (payload.resource !== undefined) pickedTxMetadata.resource = payload.resource;
  if (payload.resourceMetadataUrl !== undefined) {
    pickedTxMetadata.resourceMetadataUrl = payload.resourceMetadataUrl;
  }
  if (payload.authorizationServerUrl !== undefined) {
    pickedTxMetadata.authorizationServerUrl = payload.authorizationServerUrl;
  }
  if (payload.issParameterSupported !== undefined) {
    pickedTxMetadata.issParameterSupported = payload.issParameterSupported;
  }
  if (payload.clientMetadataUrl !== undefined) {
    pickedTxMetadata.clientMetadataUrl = payload.clientMetadataUrl;
  }
  if (payload.discoveryState !== undefined) pickedTxMetadata.discoveryState = payload.discoveryState;
  const txMetadata: McpOAuthTransactionMetadata | undefined =
    Object.keys(pickedTxMetadata).length > 0 ? pickedTxMetadata : undefined;

  return {
    id: row.id,
    userId: row.user_id,
    sessionId: row.session_id,
    connectionId: row.connection_id,
    issuer,
    redirectUri,
    scopes,
    codeVerifier,
    ...(txMetadata ? { txMetadata } : {}),
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
  };
}

/**
 * Saves a refreshed encrypted tool catalog with CAS revision guards.
 * Decrypts existing tools via keyring to preserve opaque `tool_id`, `permission`,
 * and `material_hash` across refreshes and key rotation.
 */
export async function saveConnectionCatalog(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  input: SaveConnectionCatalogInput,
): Promise<CatalogRevisionSummary | null> {
  const seenNames = validateCatalogTools(input.tools);
  const fetchedAt = resolveNowIso(input.fetchedAt);
  const keyring = await loadIntegrationKeyring(env);
  const preparedTools = await Promise.all(
    input.tools.map(async (tool) => ({
      tool,
      materialHash: await computeToolMaterialHash(tool),
      inputSchema: canonicalizeValue(tool.inputSchema ?? {}) as Record<string, unknown>,
      annotations: tool.annotations
        ? (canonicalizeValue(tool.annotations) as Record<string, unknown>)
        : null,
      inputSchemaJson: JSON.stringify(canonicalizeValue(tool.inputSchema ?? {})),
      annotationsJson: tool.annotations
        ? JSON.stringify(canonicalizeValue(tool.annotations))
        : null,
    })),
  );

  let initialEndpoint: string | undefined;
  let initialAuthMode: string | undefined;

  for (let attempt = 0; attempt < MAX_CATALOG_CAS_RETRIES; attempt++) {
    const connection = await getConnectionRow(db, userId, connectionId);
    if (!connection) return null;
    const connectionMetadata = await decryptConnectionMetadata(keyring, userId, connection);
    if (initialEndpoint === undefined) {
      initialEndpoint = connectionMetadata.endpointUrl;
      initialAuthMode = connection.auth_mode;
    } else if (
      connectionMetadata.endpointUrl !== initialEndpoint ||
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
      .prepare("SELECT * FROM mcp_connection_tools_v2 WHERE user_id = ? AND connection_id = ?")
      .bind(userId, connectionId)
      .all<McpConnectionToolV2Row>();

    const existingDecrypted = await Promise.all(
      existingRows.results.map(async (row) => ({
        row,
        payload: await decryptToolRow(keyring, row),
      })),
    );
    const existingByName = new Map<
      string,
      { row: McpConnectionToolV2Row; payload: McpConnectionToolEncryptedPayload }
    >();
    for (const entry of existingDecrypted) {
      if (existingByName.has(entry.payload.toolName)) {
        throw new IntegrationRegistryError(
          "conflict",
          `Duplicate stored tool name "${entry.payload.toolName}" detected`,
        );
      }
      existingByName.set(entry.payload.toolName, entry);
    }

    let addedCount = 0;
    let updatedCount = 0;
    let resetToAskCount = 0;
    let removedCount = 0;
    const statements: D1PreparedStatement[] = [];

    for (const item of preparedTools) {
      const prev = existingByName.get(item.tool.name);
      const toolId = prev ? prev.row.tool_id : createOpaqueToolId();
      const nextTitle = item.tool.title ?? null;
      const nextDescription = item.tool.description ?? null;
      const defaultPermission = defaultToolPermission(item.tool.annotations);
      let nextPermission: McpToolPermission = defaultPermission;

      if (!prev) {
        addedCount++;
      } else {
        const materialChanged = prev.row.material_hash !== item.materialHash;
        const prevSchemaJson = JSON.stringify(canonicalizeValue(prev.payload.inputSchema));
        const prevAnnotationsJson = prev.payload.annotations
          ? JSON.stringify(canonicalizeValue(prev.payload.annotations))
          : null;
        const metadataChanged =
          prev.payload.title !== nextTitle ||
          prev.payload.description !== nextDescription ||
          prevSchemaJson !== item.inputSchemaJson ||
          prevAnnotationsJson !== item.annotationsJson;
        if (prev.row.present_in_catalog === 0) addedCount++;
        else if (materialChanged || metadataChanged) updatedCount++;

        if (prev.row.permission === "deny") {
          nextPermission = "deny";
        } else if (prev.row.present_in_catalog === 0) {
          nextPermission = defaultPermission;
        } else if (materialChanged) {
          if (defaultPermission === "allow") {
            nextPermission =
              prev.row.permission === "ask" && isReadOnlyHint(prev.payload.annotations)
                ? "ask"
                : "allow";
          } else {
            if (prev.row.permission === "allow") resetToAskCount++;
            nextPermission = "ask";
          }
        } else {
          nextPermission = prev.row.permission;
        }

        if (materialChanged) {
          statements.push(
            ...(await buildCancelPendingInvocationStatements(
              db,
              keyring,
              `user_id = ? AND connection_id = ? AND tool_id = ? AND material_hash != ?
                 AND EXISTS (
                   SELECT 1 FROM mcp_connections_v2
                   WHERE user_id = ? AND id = ? AND catalog_revision = ?
                     AND metadata_key_version = ? AND metadata_ciphertext = ?
                 )`,
              [
                userId,
                connectionId,
                toolId,
                item.materialHash,
                userId,
                connectionId,
                expectedRevision,
                connection.metadata_key_version,
                connection.metadata_ciphertext,
              ],
              "approval_invalidated",
              "Tool definition changed materially",
              fetchedAt,
            )),
          );
        }
      }

      const encryptedTool = await encryptIntegrationRowJsonWithKeyring(
        keyring,
        {
          v: 1,
          toolName: item.tool.name,
          title: nextTitle,
          description: nextDescription,
          inputSchema: item.inputSchema,
          annotations: item.annotations,
        } satisfies McpConnectionToolEncryptedPayload,
        {
          table: "mcp_connection_tools_v2",
          userId,
          connectionId,
          toolId,
        },
      );

      statements.push(
        db
          .prepare(
            `INSERT INTO mcp_connection_tools_v2 (
               tool_id, user_id, connection_id, material_hash, catalog_revision,
               permission, present_in_catalog, key_version, tool_ciphertext, updated_at
             )
             SELECT ?, ?, ?, ?, ?, ?, 1, ?, ?, ?
             FROM mcp_connections_v2
             WHERE user_id = ? AND id = ? AND catalog_revision = ?
               AND metadata_key_version = ? AND metadata_ciphertext = ?
             ON CONFLICT(user_id, connection_id, tool_id) DO UPDATE SET
               material_hash = excluded.material_hash,
               catalog_revision = excluded.catalog_revision,
               permission = excluded.permission,
               present_in_catalog = 1,
               key_version = excluded.key_version,
               tool_ciphertext = excluded.tool_ciphertext,
               updated_at = excluded.updated_at`,
          )
          .bind(
            toolId,
            userId,
            connectionId,
            item.materialHash,
            nextRevision,
            nextPermission,
            encryptedTool.keyVersion,
            encryptedTool.ciphertext,
            fetchedAt,
            userId,
            connectionId,
            expectedRevision,
            connection.metadata_key_version,
            connection.metadata_ciphertext,
          ),
      );
    }

    for (const prev of existingDecrypted) {
      if (prev.row.present_in_catalog === 1 && !seenNames.has(prev.payload.toolName)) {
        removedCount++;
        statements.push(
          ...(await buildCancelPendingInvocationStatements(
            db,
            keyring,
            `user_id = ? AND connection_id = ? AND tool_id = ?
               AND EXISTS (
                 SELECT 1 FROM mcp_connections_v2
                 WHERE user_id = ? AND id = ? AND catalog_revision = ?
                   AND metadata_key_version = ? AND metadata_ciphertext = ?
               )`,
            [
              userId,
              connectionId,
              prev.row.tool_id,
              userId,
              connectionId,
              expectedRevision,
              connection.metadata_key_version,
              connection.metadata_ciphertext,
            ],
            "tool_unavailable",
            "Tool was removed from server catalog",
            fetchedAt,
          )),
        );

        const encryptedRemoved =
          prev.row.key_version !== keyring.activeVersion
            ? await encryptIntegrationRowJsonWithKeyring(keyring, prev.payload, {
                table: "mcp_connection_tools_v2",
                userId,
                connectionId,
                toolId: prev.row.tool_id,
              })
            : { keyVersion: prev.row.key_version, ciphertext: prev.row.tool_ciphertext };

        statements.push(
          db
            .prepare(
              `UPDATE mcp_connection_tools_v2
               SET present_in_catalog = 0,
                   permission = CASE WHEN permission = 'deny' THEN 'deny' ELSE 'ask' END,
                   catalog_revision = ?,
                   key_version = ?,
                   tool_ciphertext = ?,
                   updated_at = ?
               WHERE user_id = ? AND connection_id = ? AND tool_id = ?
                 AND EXISTS (
                   SELECT 1 FROM mcp_connections_v2
                   WHERE user_id = ? AND id = ? AND catalog_revision = ?
                     AND metadata_key_version = ? AND metadata_ciphertext = ?
                 )`,
            )
            .bind(
              nextRevision,
              encryptedRemoved.keyVersion,
              encryptedRemoved.ciphertext,
              fetchedAt,
              userId,
              connectionId,
              prev.row.tool_id,
              userId,
              connectionId,
              expectedRevision,
              connection.metadata_key_version,
              connection.metadata_ciphertext,
            ),
        );
      }
    }

    const nextProtocolVersion =
      input.protocolVersion === undefined
        ? connectionMetadata.protocolVersion
        : input.protocolVersion?.trim() || null;
    const shouldReencryptConnection =
      nextProtocolVersion !== connectionMetadata.protocolVersion ||
      connection.metadata_key_version !== keyring.activeVersion;
    const nextConnEncrypted = shouldReencryptConnection
      ? await encryptIntegrationRowJsonWithKeyring(
          keyring,
          {
            ...connectionMetadata,
            v: 1,
            protocolVersion: nextProtocolVersion,
          } satisfies McpConnectionMetadataPayload,
          {
            table: "mcp_connections_v2",
            userId,
            connectionId,
          },
        )
      : {
          keyVersion: connection.metadata_key_version,
          ciphertext: connection.metadata_ciphertext,
        };

    statements.push(
      db
        .prepare(
          `UPDATE mcp_connections_v2
           SET catalog_revision = ?,
               catalog_fetched_at = ?,
               metadata_key_version = ?,
               metadata_ciphertext = ?,
               updated_at = ?
           WHERE user_id = ? AND id = ? AND catalog_revision = ?
             AND metadata_key_version = ? AND metadata_ciphertext = ?`,
        )
        .bind(
          nextRevision,
          fetchedAt,
          nextConnEncrypted.keyVersion,
          nextConnEncrypted.ciphertext,
          fetchedAt,
          userId,
          connectionId,
          expectedRevision,
          connection.metadata_key_version,
          connection.metadata_ciphertext,
        ),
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

/** Sets Deny, Ask, or Allow permission for a user's connection tool ID and atomically bumps catalog revision. */
export async function setToolPermission(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  toolId: string,
  permission: McpToolPermission,
  nowIso?: string,
): Promise<McpToolView | null> {
  const validPermission = validatePermission(permission);
  const now = resolveNowIso(nowIso);
  const keyring = await loadIntegrationKeyring(env);

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE mcp_connections_v2
         SET catalog_revision = catalog_revision + 1, updated_at = ?
         WHERE user_id = ? AND id = ?
           AND EXISTS (
             SELECT 1 FROM mcp_connection_tools_v2
             WHERE user_id = ? AND connection_id = ? AND tool_id = ? AND present_in_catalog = 1
           )`,
      )
      .bind(now, userId, connectionId, userId, connectionId, toolId),
    db
      .prepare(
        `UPDATE mcp_connection_tools_v2
         SET permission = ?,
             catalog_revision = (
               SELECT catalog_revision FROM mcp_connections_v2 WHERE user_id = ? AND id = ?
             ),
             updated_at = ?
         WHERE user_id = ? AND connection_id = ? AND tool_id = ? AND present_in_catalog = 1`,
      )
      .bind(validPermission, userId, connectionId, now, userId, connectionId, toolId),
  ];
  if (validPermission === "deny") {
    statements.push(
      ...(await buildCancelPendingInvocationStatements(
        db,
        keyring,
        `user_id = ? AND connection_id = ? AND tool_id = ?
           AND EXISTS (
             SELECT 1 FROM mcp_connection_tools_v2
             WHERE user_id = ? AND connection_id = ? AND tool_id = ? AND present_in_catalog = 1
           )`,
        [userId, connectionId, toolId, userId, connectionId, toolId],
        "tool_denied",
        "Tool permission changed to Deny",
        now,
      )),
    );
  }
  const results = await db.batch(statements);

  if ((results[0]?.meta.changes ?? 0) === 0 || (results[1]?.meta.changes ?? 0) === 0) {
    return null;
  }

  const updated = await primaryD1(db)
    .prepare(
      `SELECT * FROM mcp_connection_tools_v2
       WHERE user_id = ? AND connection_id = ? AND tool_id = ? AND present_in_catalog = 1`,
    )
    .bind(userId, connectionId, toolId)
    .first<McpConnectionToolV2Row>();
  if (!updated) return null;
  const payload = await decryptToolRow(keyring, updated);
  return toMcpToolView(updated, payload);
}

/** Lists all currently cataloged tools for a user's connection, sorted by decrypted tool name. */
export async function listConnectionTools(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
): Promise<McpToolView[]> {
  const result = await primaryD1(db)
    .prepare(
      `SELECT t.*
       FROM mcp_connection_tools_v2 t
       INNER JOIN mcp_connections_v2 c
         ON c.user_id = t.user_id AND c.id = t.connection_id
       WHERE t.user_id = ?
         AND t.connection_id = ?
         AND t.present_in_catalog = 1`,
    )
    .bind(userId, connectionId)
    .all<McpConnectionToolV2Row>();
  if (result.results.length === 0) return [];
  const keyring = await loadIntegrationKeyring(env);
  const views = await Promise.all(
    result.results.map(async (row) => {
      const payload = await decryptToolRow(keyring, row);
      return toMcpToolView(row, payload);
    }),
  );
  views.sort((a, b) => compareCodeUnits(a.toolName, b.toolName));
  return views;
}

/** Lists visible (non-denied) tools across all enabled connections, sorted by decrypted names. */
export async function listEnabledCatalogToolsForUser(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
): Promise<McpEnabledCatalogToolView[]> {
  const result = await primaryD1(db)
    .prepare(
      `SELECT
         t.*,
         c.metadata_key_version,
         c.metadata_ciphertext,
         c.active_grant_id,
         c.status AS connection_status,
         c.auth_mode
       FROM mcp_connection_tools_v2 t
       INNER JOIN mcp_connections_v2 c
         ON c.user_id = t.user_id AND c.id = t.connection_id
       WHERE t.user_id = ?
         AND t.present_in_catalog = 1
         AND t.permission != 'deny'
         AND c.enabled = 1
         AND c.status != 'disabled'`,
    )
    .bind(userId)
    .all<McpEnabledCatalogToolV2Row>();
  if (result.results.length === 0) return [];
  const keyring = await loadIntegrationKeyring(env);
  const metadataByConn = new Map<string, Promise<McpConnectionMetadataPayload>>();

  const views = await Promise.all(
    result.results.map(async (row) => {
      let metadataPromise = metadataByConn.get(row.connection_id);
      if (!metadataPromise) {
        metadataPromise = decryptConnectionMetadata(keyring, userId, {
          id: row.connection_id,
          metadata_key_version: row.metadata_key_version,
          metadata_ciphertext: row.metadata_ciphertext,
        });
        metadataByConn.set(row.connection_id, metadataPromise);
      }
      const [metadata, payload] = await Promise.all([
        metadataPromise,
        decryptToolRow(keyring, row),
      ]);
      return toEnabledCatalogToolView(row, payload, metadata);
    }),
  );
  views.sort((a, b) => {
    const connCmp = compareCodeUnits(a.connectionName, b.connectionName);
    return connCmp !== 0 ? connCmp : compareCodeUnits(a.toolName, b.toolName);
  });
  return views;
}

/** Loads live execution state for a single user/connection/tool ID from primary D1. */
export async function getToolExecutionState(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  toolId: string,
): Promise<McpToolExecutionState | null> {
  const row = await primaryD1(db)
    .prepare(
      `SELECT
         t.*,
         c.metadata_key_version,
         c.metadata_ciphertext,
         c.active_grant_id,
         c.status AS connection_status,
         c.enabled,
         c.auth_mode
       FROM mcp_connection_tools_v2 t
       INNER JOIN mcp_connections_v2 c
         ON c.user_id = t.user_id AND c.id = t.connection_id
       WHERE t.user_id = ?
         AND t.connection_id = ?
         AND t.tool_id = ?`,
    )
    .bind(userId, connectionId, toolId)
    .first<McpEnabledCatalogToolV2Row & { enabled: number }>();
  if (!row) return null;
  const keyring = await loadIntegrationKeyring(env);
  const [connectionMetadata, payload] = await Promise.all([
    decryptConnectionMetadata(keyring, userId, {
      id: row.connection_id,
      metadata_key_version: row.metadata_key_version,
      metadata_ciphertext: row.metadata_ciphertext,
    }),
    decryptToolRow(keyring, row),
  ]);
  const view = toEnabledCatalogToolView(row, payload, connectionMetadata);
  return {
    toolId: view.toolId,
    connectionId: view.connectionId,
    connectionName: view.connectionName,
    endpointUrl: connectionMetadata.endpointUrl,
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
