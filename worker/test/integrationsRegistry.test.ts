import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { upsertUserByGoogleSub } from "../src/db";
import {
  IntegrationCryptoError,
  decryptIntegrationSecret,
  encryptIntegrationSecret,
  needsIntegrationReencryption,
} from "../src/integrations/crypto";
import {
  IntegrationRegistryError,
  computeToolMaterialHash,
  consumeMcpOAuthTransaction,
  createConnection,
  createMcpOAuthTransaction,
  createOAuthProfile,
  deleteConnection,
  deleteOAuthProfile,
  getConnection,
  getConnectionSecrets,
  isGrantRotation,
  getOAuthProfile,
  getOAuthProfileCredentials,
  listConnectionTools,
  listConnections,
  listEnabledCatalogToolsForUser,
  listOAuthProfiles,
  markConnectionStatus,
  revokeConnectionGrant,
  saveConnectionCatalog,
  saveConnectionSecrets,
  setConnectionEnabled,
  setToolPermission,
  updateConnection,
  updateOAuthProfile,
} from "../src/integrations/registry";
import { canonicalizeValue } from "../src/integrations/helpers";
import type {
  IntegrationCryptoEnv,
  McpConnectionSecretV2Row,
  McpOAuthTransactionV2Row,
  OAuthProfileV2Row,
} from "../src/types/integrations";
import { createMockD1, resetMockD1 } from "./helpers/mockD1";

function makeBase64Key(fillByte: number): string {
  const bytes = new Uint8Array(32).fill(fillByte);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const KEY_V1 = makeBase64Key(0x11);
const KEY_V2 = makeBase64Key(0x22);
const GOOGLE_ISSUER = "https://accounts.google.com";
const OTHER_ISSUER = "https://auth.other.example.com";

async function findToolId(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  toolName: string,
): Promise<string> {
  const tools = await listConnectionTools(db, env, userId, connectionId);
  const found = tools.find((t) => t.toolName === toolName);
  if (!found) {
    throw new Error(`Tool "${toolName}" not found on connection ${connectionId}`);
  }
  return found.toolId;
}

describe("WKR-022 MCP connection registry and encrypted OAuth profiles", () => {
  let db: D1Database;
  let dispose: () => Promise<void>;
  let userA: string;
  let userB: string;
  let cryptoEnv: IntegrationCryptoEnv;

  it("records only CAS-proven OAuth refresh rotations as grant lineage", async () => {
    const conn = await createConnection(db, cryptoEnv, userA, {
      name: "Lineage MCP",
      endpointUrl: "https://lineage.example.com/mcp",
      authMode: "oauth",
      issuer: GOOGLE_ISSUER,
    });
    const original = await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
      kind: "oauth", issuer: GOOGLE_ISSUER, accessToken: "v1",
    });
    const refreshed = await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
      kind: "oauth", issuer: GOOGLE_ISSUER, accessToken: "v2",
      expectedGrantId: original!.activeGrantId,
      preservePendingApprovals: true,
      recordGrantRotation: true,
    });
    expect(await isGrantRotation(db, userA, conn.id, original!.activeGrantId!, refreshed!.activeGrantId!)).toBe(true);

    const reauthorized = await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
      kind: "oauth", issuer: GOOGLE_ISSUER, accessToken: "v3",
    });
    expect(await isGrantRotation(db, userA, conn.id, refreshed!.activeGrantId!, reauthorized!.activeGrantId!)).toBe(false);
    expect(await isGrantRotation(db, userB, conn.id, original!.activeGrantId!, refreshed!.activeGrantId!)).toBe(false);
  });

  beforeAll(async () => {
    const mock = await createMockD1();
    db = mock.db;
    dispose = mock.dispose;
  });

  afterAll(async () => {
    await dispose?.();
  });

  beforeEach(async () => {
    await resetMockD1(db);
    cryptoEnv = { INTEGRATION_ENCRYPTION_KEY: KEY_V1 };

    const a = await upsertUserByGoogleSub(db, {
      googleSub: "sub-alice",
      email: "alice@example.com",
      nowIso: "2026-12-18T10:00:00.000Z",
    });
    const b = await upsertUserByGoogleSub(db, {
      googleSub: "sub-bob",
      email: "bob@example.com",
      nowIso: "2026-12-18T10:00:00.000Z",
    });
    userA = a.user_id;
    userB = b.user_id;
  });

  describe("credential encryption and key versioning", () => {
    it("round-trips with v1, rotates to v2, and fails closed on missing/invalid/unknown keys", async () => {
      const aad = {
        kind: "connection_grant" as const,
        userId: userA,
        connectionId: "con_1",
        grantId: "grt_1",
      };
      const secret = "super-secret-oauth-token-12345";

      const v1Encrypted = await encryptIntegrationSecret(cryptoEnv, secret, aad);
      expect(v1Encrypted.keyVersion).toBe("v1");
      expect(v1Encrypted.ciphertext).not.toContain(secret);
      expect(await decryptIntegrationSecret(cryptoEnv, v1Encrypted, aad)).toBe(secret);

      const rotatedEnv: IntegrationCryptoEnv = {
        INTEGRATION_ENCRYPTION_KEYS: `v1:${KEY_V1},v2:${KEY_V2}`,
      };
      expect(await decryptIntegrationSecret(rotatedEnv, v1Encrypted, aad)).toBe(secret);
      expect(await needsIntegrationReencryption(rotatedEnv, v1Encrypted.keyVersion)).toBe(true);

      const v2Encrypted = await encryptIntegrationSecret(rotatedEnv, secret, aad);
      expect(v2Encrypted.keyVersion).toBe("v2");
      expect(await needsIntegrationReencryption(rotatedEnv, v2Encrypted.keyVersion)).toBe(false);
      expect(await decryptIntegrationSecret(rotatedEnv, v2Encrypted, aad)).toBe(secret);

      const onlyV2Env: IntegrationCryptoEnv = {
        INTEGRATION_ENCRYPTION_KEYS: `v2:${KEY_V2}`,
      };
      await expect(decryptIntegrationSecret(onlyV2Env, v1Encrypted, aad)).rejects.toMatchObject({
        name: "IntegrationCryptoError",
        code: "unknown_key_version",
      });

      await expect(encryptIntegrationSecret({}, secret, aad)).rejects.toMatchObject({
        code: "missing_encryption_key",
      });
      await expect(
        encryptIntegrationSecret({ INTEGRATION_ENCRYPTION_KEY: "not-32-bytes" }, secret, aad),
      ).rejects.toMatchObject({
        code: "invalid_encryption_key",
      });
      await expect(
        encryptIntegrationSecret(
          { INTEGRATION_ENCRYPTION_KEYS: `v1:${KEY_V1},v1:${KEY_V2}` },
          secret,
          aad,
        ),
      ).rejects.toMatchObject({
        code: "invalid_encryption_key",
      });
      await expect(
        encryptIntegrationSecret(
          {
            INTEGRATION_ENCRYPTION_KEY: `v1:${KEY_V2}`,
            INTEGRATION_ENCRYPTION_KEYS: `v1:${KEY_V1}`,
          },
          secret,
          aad,
        ),
      ).rejects.toBeInstanceOf(IntegrationCryptoError);

      // INTEGRATION_ENCRYPTION_KEYS defines activeVersion even when INTEGRATION_ENCRYPTION_KEY is also set.
      const dualEnv: IntegrationCryptoEnv = {
        INTEGRATION_ENCRYPTION_KEY: KEY_V1,
        INTEGRATION_ENCRYPTION_KEYS: `v1:${KEY_V1},v2:${KEY_V2}`,
      };
      const dualEncrypted = await encryptIntegrationSecret(dualEnv, secret, aad);
      expect(dualEncrypted.keyVersion).toBe("v2");
      expect(await decryptIntegrationSecret(dualEnv, v1Encrypted, aad)).toBe(secret);
      expect(await decryptIntegrationSecret(dualEnv, dualEncrypted, aad)).toBe(secret);

      // Duplicate identical version inside INTEGRATION_ENCRYPTION_KEYS still fails closed.
      await expect(
        encryptIntegrationSecret(
          { INTEGRATION_ENCRYPTION_KEYS: `v1:${KEY_V1},v1:${KEY_V1}` },
          secret,
          aad,
        ),
      ).rejects.toMatchObject({ code: "invalid_encryption_key" });

      // Excess or misaligned base64 '=' padding fails closed.
      await expect(
        encryptIntegrationSecret({ INTEGRATION_ENCRYPTION_KEY: `${KEY_V1}===` }, secret, aad),
      ).rejects.toMatchObject({ code: "invalid_encryption_key" });
      await expect(
        encryptIntegrationSecret(
          { INTEGRATION_ENCRYPTION_KEY: KEY_V1.replace(/=+$/, "") + "==" },
          secret,
          aad,
        ),
      ).rejects.toMatchObject({ code: "invalid_encryption_key" });
    });

    it("prevents cross-user, cross-connection, cross-grant, and version-relabel AAD transplants", async () => {
      const aad = {
        kind: "connection_grant" as const,
        userId: userA,
        connectionId: "con_alpha",
        grantId: "grt_alpha",
      };
      const encrypted = await encryptIntegrationSecret(cryptoEnv, "top-secret-value", aad);

      await expect(
        decryptIntegrationSecret(cryptoEnv, encrypted, { ...aad, userId: userB }),
      ).rejects.toMatchObject({ code: "decryption_failed" });
      await expect(
        decryptIntegrationSecret(cryptoEnv, encrypted, { ...aad, connectionId: "con_beta" }),
      ).rejects.toMatchObject({ code: "decryption_failed" });
      await expect(
        decryptIntegrationSecret(cryptoEnv, encrypted, { ...aad, grantId: "grt_beta" }),
      ).rejects.toMatchObject({ code: "decryption_failed" });

      const multiEnv: IntegrationCryptoEnv = {
        INTEGRATION_ENCRYPTION_KEYS: `v1:${KEY_V1},v2:${KEY_V1}`,
      };
      await expect(
        decryptIntegrationSecret(multiEnv, { ...encrypted, keyVersion: "v2" }, aad),
      ).rejects.toMatchObject({ code: "decryption_failed" });

      // Real D1 transplant attempt: copy User A's profile ciphertext into User B's profile row.
      const profileA = await createOAuthProfile(db, cryptoEnv, userA, {
        name: "Alice Google",
        issuer: GOOGLE_ISSUER,
        clientId: "alice-client-id-9999",
        clientSecret: "alice-client-secret-9999",
      });
      const profileB = await createOAuthProfile(db, cryptoEnv, userB, {
        name: "Bob Google",
        issuer: GOOGLE_ISSUER,
        clientId: "bob-client-id-1111",
        clientSecret: "bob-client-secret-1111",
      });
      const rawA = await db
        .prepare("SELECT credentials_ciphertext FROM oauth_profiles_v2 WHERE id = ?")
        .bind(profileA.id)
        .first<{ credentials_ciphertext: string }>();
      await db
        .prepare("UPDATE oauth_profiles_v2 SET credentials_ciphertext = ? WHERE id = ?")
        .bind(rawA!.credentials_ciphertext, profileB.id)
        .run();

      await expect(
        getOAuthProfileCredentials(db, cryptoEnv, userB, profileB.id),
      ).rejects.toMatchObject({ code: "decryption_failed" });
    });
  });

  describe("cross-account isolation", () => {
    it("isolates profiles, connections, secrets, tools, permissions, and transactions across users", async () => {
      const profileA = await createOAuthProfile(db, cryptoEnv, userA, {
        name: "Alice Workspace",
        issuer: GOOGLE_ISSUER,
        clientId: "1234567890-alice.apps.googleusercontent.com",
        clientSecret: "secret-alice-only",
      });
      const connA = await createConnection(db, cryptoEnv, userA, {
        name: "Alice Tasks",
        endpointUrl: "https://tasksmcp.googleapis.com/mcp/v1",
        authMode: "oauth",
        oauthProfileId: profileA.id,
        scopes: ["https://www.googleapis.com/auth/tasks"],
      });
      await saveConnectionSecrets(db, cryptoEnv, userA, connA.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "ya29.alice-access",
        refreshToken: "1//alice-refresh",
        scope: "https://www.googleapis.com/auth/tasks",
      });
      await saveConnectionCatalog(db, cryptoEnv, userA, connA.id, {
        tools: [
          {
            name: "list_tasks",
            description: "List tasks",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      });
      const listTasksToolId = await findToolId(db, cryptoEnv, userA, connA.id, "list_tasks");
      const txA = await createMcpOAuthTransaction(db, cryptoEnv, userA, {
        sessionId: "sess-alice",
        connectionId: connA.id,
        state: "state-alice-123",
        issuer: GOOGLE_ISSUER,
        redirectUri: "http://localhost:8787/setup/integrations/callback",
        scopes: "https://www.googleapis.com/auth/tasks",
        codeVerifier: "verifier-alice-xyz",
        expiresAt: "2027-01-01T00:00:00.000Z",
        nowIso: "2026-12-18T10:00:00.000Z",
      });
      expect(txA).not.toBeNull();

      // User B cannot see or mutate any of User A's resources using guessed IDs.
      expect(await listOAuthProfiles(db, cryptoEnv, userB)).toEqual([]);
      expect(await getOAuthProfile(db, cryptoEnv, userB, profileA.id)).toBeNull();
      expect(await getOAuthProfileCredentials(db, cryptoEnv, userB, profileA.id)).toBeNull();
      expect(
        await updateOAuthProfile(db, cryptoEnv, userB, profileA.id, { name: "Hijacked" }),
      ).toBeNull();
      expect(await deleteOAuthProfile(db, cryptoEnv, userB, profileA.id)).toBe(false);

      await expect(
        createConnection(db, cryptoEnv, userB, {
          name: "Bob Steals Profile",
          endpointUrl: "https://tasksmcp.googleapis.com/mcp/v1",
          authMode: "oauth",
          oauthProfileId: profileA.id,
        }),
      ).rejects.toMatchObject({ code: "profile_not_found" });

      expect(await listConnections(db, cryptoEnv, userB)).toEqual([]);
      expect(await getConnection(db, cryptoEnv, userB, connA.id)).toBeNull();
      expect(await updateConnection(db, cryptoEnv, userB, connA.id, { name: "Hijacked" })).toBeNull();
      expect(await setConnectionEnabled(db, cryptoEnv, userB, connA.id, false)).toBeNull();
      expect(await deleteConnection(db, cryptoEnv, userB, connA.id)).toBe(false);
      expect(await getConnectionSecrets(db, cryptoEnv, userB, connA.id)).toBeNull();
      expect(
        await saveConnectionSecrets(db, cryptoEnv, userB, connA.id, {
          kind: "oauth",
          issuer: GOOGLE_ISSUER,
          accessToken: "evil",
        }),
      ).toBeNull();
      expect(await revokeConnectionGrant(db, cryptoEnv, userB, connA.id)).toBe(false);
      expect(await listConnectionTools(db, cryptoEnv, userB, connA.id)).toEqual([]);
      expect(await listEnabledCatalogToolsForUser(db, cryptoEnv, userB)).toEqual([]);
      expect(
        await setToolPermission(db, cryptoEnv, userB, connA.id, listTasksToolId, "allow"),
      ).toBeNull();
      expect(
        await saveConnectionCatalog(db, cryptoEnv, userB, connA.id, {
          tools: [{ name: "evil_tool", inputSchema: { type: "object" } }],
        }),
      ).toBeNull();
      expect(
        await consumeMcpOAuthTransaction(db, cryptoEnv, {
          userId: userB,
          sessionId: "sess-alice",
          state: "state-alice-123",
          nowIso: "2026-12-18T10:05:00.000Z",
        }),
      ).toBeNull();

      // User A's records remain intact and masked.
      const profileView = await getOAuthProfile(db, cryptoEnv, userA, profileA.id);
      expect(profileView?.name).toBe("Alice Workspace");
      expect(profileView?.clientIdMasked).not.toContain("alice");
      expect(JSON.stringify(profileView)).not.toContain("secret-alice-only");

      const connView = await getConnection(db, cryptoEnv, userA, connA.id);
      expect(connView?.status).toBe("connected");
      expect(JSON.stringify(connView)).not.toContain("ya29.alice-access");
      expect(JSON.stringify(connView)).not.toContain("1//alice-refresh");
    });
  });

  describe("OAuth profile reuse and invalidation", () => {
    it("shares one profile across same-issuer connections with independent scopes and grants", async () => {
      const profile = await createOAuthProfile(db, cryptoEnv, userA, {
        name: "Google Workspace",
        issuer: `${GOOGLE_ISSUER}/`,
        clientId: "1234567890-shared.apps.googleusercontent.com",
        clientSecret: "shared-secret-value",
      });
      expect(profile.issuer).toBe(GOOGLE_ISSUER);
      expect(profile.hasClientSecret).toBe(true);
      expect(profile.clientIdMasked).toBe("1234••••.com");

      // Mismatched issuer rejected on create and update.
      await expect(
        createConnection(db, cryptoEnv, userA, {
          name: "Wrong Issuer",
          endpointUrl: "https://other.example.com/mcp",
          authMode: "oauth",
          issuer: OTHER_ISSUER,
          oauthProfileId: profile.id,
        }),
      ).rejects.toMatchObject({ code: "issuer_mismatch" });

      const tasksConn = await createConnection(db, cryptoEnv, userA, {
        name: "Google Tasks",
        endpointUrl: "https://tasksmcp.googleapis.com/mcp/v1",
        authMode: "oauth",
        oauthProfileId: profile.id,
        scopes: ["https://www.googleapis.com/auth/tasks"],
      });
      const calConn = await createConnection(db, cryptoEnv, userA, {
        name: "Google Calendar",
        endpointUrl: "https://calendarmcp.googleapis.com/mcp/v1",
        authMode: "oauth",
        oauthProfileId: profile.id,
        scopes: ["https://www.googleapis.com/auth/calendar.events"],
      });
      expect(tasksConn.issuer).toBe(GOOGLE_ISSUER);
      expect(calConn.issuer).toBe(GOOGLE_ISSUER);

      await expect(
        updateConnection(db, cryptoEnv, userA, calConn.id, { issuer: OTHER_ISSUER }),
      ).rejects.toMatchObject({ code: "issuer_mismatch" });

      const tasksAfterGrant = await saveConnectionSecrets(db, cryptoEnv, userA, tasksConn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "tasks-access-token",
        refreshToken: "tasks-refresh-token",
        scope: "https://www.googleapis.com/auth/tasks",
      });
      const calAfterGrant = await saveConnectionSecrets(db, cryptoEnv, userA, calConn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "cal-access-token",
        refreshToken: "cal-refresh-token",
        scope: "https://www.googleapis.com/auth/calendar.events",
      });
      expect(tasksAfterGrant?.activeGrantId).not.toBe(calAfterGrant?.activeGrantId);

      // Revoking Tasks grant leaves Calendar grant active.
      expect(await revokeConnectionGrant(db, cryptoEnv, userA, tasksConn.id)).toBe(true);
      expect(await getConnectionSecrets(db, cryptoEnv, userA, tasksConn.id)).toBeNull();
      const calSecret = await getConnectionSecrets(db, cryptoEnv, userA, calConn.id);
      expect(calSecret?.payload).toMatchObject({
        kind: "oauth",
        accessToken: "cal-access-token",
        refreshToken: "cal-refresh-token",
      });

      // Re-grant Tasks and verify rename-only profile edit preserves active grants.
      await saveConnectionSecrets(db, cryptoEnv, userA, tasksConn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "tasks-access-v2",
      });
      await setConnectionEnabled(db, cryptoEnv, userA, calConn.id, false);
      await updateOAuthProfile(db, cryptoEnv, userA, profile.id, { name: "Renamed Workspace" });
      expect((await getConnection(db, cryptoEnv, userA, tasksConn.id))?.status).toBe("connected");
      expect((await getConnection(db, cryptoEnv, userA, calConn.id))?.status).toBe("disabled");
      expect((await getConnectionSecrets(db, cryptoEnv, userA, tasksConn.id))?.grantId).toBeTruthy();

      // Create a pending OAuth transaction to confirm profile edit invalidates it.
      await createMcpOAuthTransaction(db, cryptoEnv, userA, {
        sessionId: "sess-1",
        connectionId: tasksConn.id,
        state: "pending-state-1",
        issuer: GOOGLE_ISSUER,
        redirectUri: "https://harness.example.com/setup/integrations/callback",
        scopes: "https://www.googleapis.com/auth/tasks",
        codeVerifier: "verifier-1",
        expiresAt: "2027-01-01T00:00:00.000Z",
        nowIso: "2026-12-18T10:00:00.000Z",
      });

      // Secret rotation invalidates dependent grants and pending OAuth transactions.
      const updatedProfile = await updateOAuthProfile(db, cryptoEnv, userA, profile.id, {
        clientSecret: "rotated-secret-value",
        nowIso: "2026-12-18T11:00:00.000Z",
      });
      expect(updatedProfile?.name).toBe("Renamed Workspace");
      expect((await getConnection(db, cryptoEnv, userA, tasksConn.id))?.status).toBe("authorization_required");
      expect((await getConnection(db, cryptoEnv, userA, tasksConn.id))?.activeGrantId).toBeNull();
      expect((await getConnection(db, cryptoEnv, userA, tasksConn.id))?.oauthProfileId).toBe(profile.id);
      expect((await getConnection(db, cryptoEnv, userA, calConn.id))?.status).toBe("disabled");
      expect((await getConnection(db, cryptoEnv, userA, calConn.id))?.activeGrantId).toBeNull();
      expect(await getConnectionSecrets(db, cryptoEnv, userA, tasksConn.id)).toBeNull();
      expect(await getConnectionSecrets(db, cryptoEnv, userA, calConn.id)).toBeNull();
      expect(
        await consumeMcpOAuthTransaction(db, cryptoEnv, {
          userId: userA,
          sessionId: "sess-1",
          state: "pending-state-1",
          nowIso: "2026-12-18T11:05:00.000Z",
        }),
      ).toBeNull();

      // Re-grant Tasks, then change profile issuer -> revokes grant AND detaches oauth_profile_id.
      await saveConnectionSecrets(db, cryptoEnv, userA, tasksConn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "tasks-access-v3",
      });
      await updateOAuthProfile(db, cryptoEnv, userA, profile.id, { issuer: OTHER_ISSUER });
      const detachedTasks = await getConnection(db, cryptoEnv, userA, tasksConn.id);
      expect(detachedTasks?.oauthProfileId).toBeNull();
      expect(detachedTasks?.activeGrantId).toBeNull();
      expect(detachedTasks?.status).toBe("authorization_required");

      // Re-verify raw DB row stores zero plaintext secrets.
      const rawProfile = await db
        .prepare("SELECT * FROM oauth_profiles_v2 WHERE id = ?")
        .bind(profile.id)
        .first<OAuthProfileV2Row>();
      expect(rawProfile?.credentials_ciphertext).not.toContain("rotated-secret-value");
      expect(rawProfile?.credentials_ciphertext).not.toContain("1234567890-shared");
    });

    it("deletes a profile and revokes/detaches dependent connections", async () => {
      const profile = await createOAuthProfile(db, cryptoEnv, userA, {
        name: "Temp Profile",
        issuer: GOOGLE_ISSUER,
        clientId: "temp-client-id-5555",
      });
      expect(profile.hasClientSecret).toBe(false);

      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Tasks",
        endpointUrl: "https://tasksmcp.googleapis.com/mcp/v1",
        authMode: "oauth",
        oauthProfileId: profile.id,
      });
      const granted = await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "active-token",
      });
      const oldGrantId = granted!.activeGrantId!;

      expect(await deleteOAuthProfile(db, cryptoEnv, userA, profile.id)).toBe(true);
      expect(await getOAuthProfile(db, cryptoEnv, userA, profile.id)).toBeNull();

      const afterDelete = await getConnection(db, cryptoEnv, userA, conn.id);
      expect(afterDelete?.oauthProfileId).toBeNull();
      expect(afterDelete?.activeGrantId).toBeNull();
      expect(afterDelete?.status).toBe("authorization_required");
      expect(await getConnectionSecrets(db, cryptoEnv, userA, conn.id, oldGrantId)).toBeNull();

      const secretRow = await db
        .prepare("SELECT revoked_at FROM mcp_connection_secrets_v2 WHERE grant_id = ?")
        .bind(oldGrantId)
        .first<Pick<McpConnectionSecretV2Row, "revoked_at">>();
      expect(secretRow?.revoked_at).not.toBeNull();
    });
  });

  describe("connection validation, edits, disable, and deletion", () => {
    it("enforces outbound URL and custom header rules", async () => {
      await expect(
        createConnection(db, cryptoEnv, userA, {
          name: "Insecure",
          endpointUrl: "http://example.com/mcp",
        }),
      ).rejects.toMatchObject({ code: "invalid_endpoint" });

      await expect(
        createConnection(db, cryptoEnv, userA, {
          name: "Local",
          endpointUrl: "https://127.0.0.1/mcp",
        }),
      ).rejects.toMatchObject({ code: "invalid_endpoint" });

      await expect(
        createConnection(db, cryptoEnv, userA, {
          name: "Bad Header",
          endpointUrl: "https://mcp.example.com/v1",
          authMode: "token",
          customHeaderName: "CF-Connecting-IP",
        }),
      ).rejects.toMatchObject({ code: "invalid_header" });

      await expect(
        createConnection(db, cryptoEnv, userA, {
          name: "Bad Header 2",
          endpointUrl: "https://mcp.example.com/v1",
          authMode: "token",
          customHeaderName: "Cookie",
        }),
      ).rejects.toMatchObject({ code: "invalid_header" });

      const valid = await createConnection(db, cryptoEnv, userA, {
        name: "Custom Header API",
        endpointUrl: "https://mcp.example.com:8443/v1",
        authMode: "token",
        customHeaderName: "X-API-Key",
      });
      expect(valid.endpointHost).toBe("mcp.example.com:8443");
      expect(valid.customHeaderName).toBe("X-API-Key");

      await expect(
        saveConnectionSecrets(db, cryptoEnv, userA, valid.id, {
          kind: "oauth",
          issuer: GOOGLE_ISSUER,
          accessToken: "wrong-kind",
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });
    });

    it("invalidates grants and clears catalogs appropriately on connection edits", async () => {
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Docs MCP",
        endpointUrl: "https://docs.example.com/mcp",
        authMode: "oauth",
        issuer: GOOGLE_ISSUER,
        scopes: ["scope.b", "scope.a"],
      });
      const g1 = await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "token-v1",
      });
      await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [{ name: "read_doc", inputSchema: { type: "object" } }],
      });

      // Reordering scopes or renaming does NOT invalidate grant or catalog.
      const noopEdit = await updateConnection(db, cryptoEnv, userA, conn.id, {
        name: "Docs MCP Renamed",
        scopes: ["scope.a", "scope.b"],
      });
      expect(noopEdit?.activeGrantId).toBe(g1?.activeGrantId);
      expect(noopEdit?.status).toBe("connected");
      expect(noopEdit?.toolCount).toBe(1);

      // Rotating grant assigns new grant_id and revokes previous grant.
      const g2 = await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "token-v2",
      });
      expect(g2?.activeGrantId).not.toBe(g1?.activeGrantId);
      expect(await getConnectionSecrets(db, cryptoEnv, userA, conn.id, g1!.activeGrantId!)).toBeNull();
      expect((await getConnectionSecrets(db, cryptoEnv, userA, conn.id, g2!.activeGrantId!))?.payload).toMatchObject({
        accessToken: "token-v2",
      });

      // Scope change revokes grant while keeping catalog.
      const afterScopeChange = await updateConnection(db, cryptoEnv, userA, conn.id, {
        scopes: ["scope.a", "scope.b", "scope.c"],
      });
      expect(afterScopeChange?.activeGrantId).toBeNull();
      expect(afterScopeChange?.status).toBe("authorization_required");
      expect(afterScopeChange?.toolCount).toBe(1);

      // Re-grant and change endpoint URL -> revokes grant, clears catalog, bumps revision.
      await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "token-v3",
      });
      const prevRev = (await getConnection(db, cryptoEnv, userA, conn.id))!.catalogRevision;
      const afterEndpointChange = await updateConnection(db, cryptoEnv, userA, conn.id, {
        endpointUrl: "https://docs-v2.example.com/mcp",
      });
      expect(afterEndpointChange?.endpointHost).toBe("docs-v2.example.com");
      expect(afterEndpointChange?.activeGrantId).toBeNull();
      expect(afterEndpointChange?.status).toBe("authorization_required");
      expect(afterEndpointChange?.toolCount).toBe(0);
      expect(afterEndpointChange?.catalogRevision).toBe(prevRev + 1);
      expect(await listConnectionTools(db, cryptoEnv, userA, conn.id)).toEqual([]);

      // Re-seed grant + catalog, then switch auth_mode -> revokes grant, clears catalog.
      await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "token-v4",
      });
      await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [{ name: "search_docs", inputSchema: { type: "object" } }],
      });
      const afterModeChange = await updateConnection(db, cryptoEnv, userA, conn.id, {
        authMode: "none",
      });
      expect(afterModeChange?.activeGrantId).toBeNull();
      expect(afterModeChange?.status).toBe("pending");
      expect(afterModeChange?.toolCount).toBe(0);
      expect(afterModeChange?.catalogRevision).toBeGreaterThan(afterEndpointChange!.catalogRevision);
    });

    it("suppresses tools on disable and prevents resolving or rebinding deleted connections", async () => {
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Notes MCP",
        endpointUrl: "https://notes.example.com/mcp",
        authMode: "token",
      });
      const granted = await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "token",
        token: "sk-live-secret-token",
      });
      const cachedGrantId = granted!.activeGrantId!;
      await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [
          { name: "read_note", inputSchema: { type: "object" } },
          { name: "delete_note", inputSchema: { type: "object" } },
        ],
      });
      await setToolPermission(
        db,
        cryptoEnv,
        userA,
        conn.id,
        await findToolId(db, cryptoEnv, userA, conn.id, "delete_note"),
        "deny",
      );

      expect((await getConnection(db, cryptoEnv, userA, conn.id))?.enabledToolCount).toBe(1);
      expect(await listEnabledCatalogToolsForUser(db, cryptoEnv, userA)).toHaveLength(1);

      const disabled = await setConnectionEnabled(db, cryptoEnv, userA, conn.id, false);
      expect(disabled?.enabled).toBe(false);
      expect(disabled?.status).toBe("disabled");
      expect(disabled?.enabledToolCount).toBe(0);
      expect(await listEnabledCatalogToolsForUser(db, cryptoEnv, userA)).toEqual([]);

      const reenabled = await setConnectionEnabled(db, cryptoEnv, userA, conn.id, true);
      expect(reenabled?.enabled).toBe(true);
      expect(reenabled?.status).toBe("connected");
      expect(reenabled?.enabledToolCount).toBe(1);
      expect(await listEnabledCatalogToolsForUser(db, cryptoEnv, userA)).toHaveLength(1);

      const oauthDelConn = await createConnection(db, cryptoEnv, userA, {
        name: "OAuth Delete MCP",
        endpointUrl: "https://oauth-del.example.com/mcp",
        authMode: "oauth",
        issuer: GOOGLE_ISSUER,
      });
      await createMcpOAuthTransaction(db, cryptoEnv, userA, {
        sessionId: "sess-del",
        connectionId: oauthDelConn.id,
        state: "del-state",
        issuer: GOOGLE_ISSUER,
        redirectUri: "https://harness.example.com/cb",
        scopes: "",
        codeVerifier: "verifier-del",
        expiresAt: "2027-01-01T00:00:00.000Z",
        nowIso: "2026-12-18T10:00:00.000Z",
      });
      expect(await deleteConnection(db, cryptoEnv, userA, oauthDelConn.id)).toBe(true);

      expect(await deleteConnection(db, cryptoEnv, userA, conn.id)).toBe(true);
      expect(await getConnection(db, cryptoEnv, userA, conn.id)).toBeNull();
      expect(await getConnectionSecrets(db, cryptoEnv, userA, conn.id)).toBeNull();
      expect(await getConnectionSecrets(db, cryptoEnv, userA, conn.id, cachedGrantId)).toBeNull();
      expect(await listConnectionTools(db, cryptoEnv, userA, conn.id)).toEqual([]);
      expect(await listEnabledCatalogToolsForUser(db, cryptoEnv, userA)).toEqual([]);
      expect(
        await consumeMcpOAuthTransaction(db, cryptoEnv, {
          userId: userA,
          sessionId: "sess-del",
          state: "del-state",
          nowIso: "2026-12-18T10:05:00.000Z",
        }),
      ).toBeNull();

      // Verify zero orphan secret or transaction rows remain.
      const remainingSecrets = await db
        .prepare("SELECT COUNT(*) AS count FROM mcp_connection_secrets_v2 WHERE connection_id = ?")
        .bind(conn.id)
        .first<{ count: number }>();
      expect(remainingSecrets?.count).toBe(0);
      const remainingTxs = await db
        .prepare("SELECT COUNT(*) AS count FROM mcp_oauth_transactions_v2 WHERE connection_id = ?")
        .bind(oauthDelConn.id)
        .first<{ count: number }>();
      expect(remainingTxs?.count).toBe(0);
    });
  });

  describe("single-use session-bound OAuth transactions", () => {
    it("hashes state, encrypts PKCE verifier, enforces session/expiry/single-use, and handles concurrency", async () => {
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Calendar",
        endpointUrl: "https://calendarmcp.googleapis.com/mcp/v1",
        authMode: "oauth",
        issuer: GOOGLE_ISSUER,
      });

      await expect(
        createMcpOAuthTransaction(db, cryptoEnv, userA, {
          sessionId: "sess-1",
          connectionId: conn.id,
          state: "raw-state-http",
          issuer: GOOGLE_ISSUER,
          redirectUri: "http://evil.example.com/callback",
          scopes: "openid",
          codeVerifier: "ver",
          expiresAt: "2027-01-01T00:00:00.000Z",
          nowIso: "2026-12-18T10:00:00.000Z",
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });

      const tx = await createMcpOAuthTransaction(db, cryptoEnv, userA, {
        sessionId: "sess-1",
        connectionId: conn.id,
        state: "opaque-state-token",
        issuer: GOOGLE_ISSUER,
        redirectUri: "http://127.0.0.1:8787/setup/integrations/callback",
        scopes: "https://www.googleapis.com/auth/calendar.events",
        codeVerifier: "pkce-secret-verifier-123",
        expiresAt: "2026-12-18T10:10:00.000Z",
        nowIso: "2026-12-18T10:00:00.000Z",
      });
      expect(tx).not.toBeNull();
      expect(JSON.stringify(tx)).not.toContain("opaque-state-token");
      expect(JSON.stringify(tx)).not.toContain("pkce-secret-verifier-123");

      const rawTx = await db
        .prepare("SELECT * FROM mcp_oauth_transactions_v2 WHERE id = ?")
        .bind(tx!.id)
        .first<McpOAuthTransactionV2Row>();
      expect(rawTx?.state_hash).not.toBe("opaque-state-token");
      expect(rawTx?.pkce_ciphertext).not.toContain("pkce-secret-verifier-123");

      // Wrong session fails.
      expect(
        await consumeMcpOAuthTransaction(db, cryptoEnv, {
          userId: userA,
          sessionId: "sess-other",
          state: "opaque-state-token",
          nowIso: "2026-12-18T10:05:00.000Z",
        }),
      ).toBeNull();

      // Expired fails.
      expect(
        await consumeMcpOAuthTransaction(db, cryptoEnv, {
          userId: userA,
          sessionId: "sess-1",
          state: "opaque-state-token",
          nowIso: "2026-12-18T10:10:00.000Z",
        }),
      ).toBeNull();

      // Concurrent consume succeeds exactly once.
      const [r1, r2] = await Promise.all([
        consumeMcpOAuthTransaction(db, cryptoEnv, {
          userId: userA,
          sessionId: "sess-1",
          state: "opaque-state-token",
          nowIso: "2026-12-18T10:05:00.000Z",
        }),
        consumeMcpOAuthTransaction(db, cryptoEnv, {
          userId: userA,
          sessionId: "sess-1",
          state: "opaque-state-token",
          nowIso: "2026-12-18T10:05:00.000Z",
        }),
      ]);
      const successes = [r1, r2].filter((item) => item !== null);
      expect(successes).toHaveLength(1);
      expect(successes[0]?.codeVerifier).toBe("pkce-secret-verifier-123");
    });
  });

  describe("tool catalog revisioning and Deny/Ask/Allow permissions", () => {
    it("auto-allows read-only tools, defaults write/unknown tools to ask, resets write/unknown allow on material changes, preserves deny, and handles removals", async () => {
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Utility MCP",
        endpointUrl: "https://util.example.com/mcp",
        authMode: "none",
      });
      await setConnectionEnabled(db, cryptoEnv, userA, conn.id, true);

      const rev1 = await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [
          {
            name: "read_item",
            title: "Read",
            description: "Reads an item",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" }, format: { type: "string" } },
              required: ["id"],
            },
            annotations: { title: "Read", readOnlyHint: true, destructiveHint: false },
          },
          {
            name: "write_item",
            description: "Writes an item",
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
            annotations: { readOnlyHint: false },
          },
          {
            name: "delete_item",
            description: "Deletes an item",
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
            annotations: { destructiveHint: true },
          },
          {
            name: "ping",
            description: "Ping",
            inputSchema: { type: "object" },
          },
        ],
        protocolVersion: "2026-07-28",
        fetchedAt: "2026-12-18T10:00:00.000Z",
      });
      expect(rev1).toMatchObject({
        catalogRevision: 1,
        totalTools: 4,
        addedCount: 4,
        resetToAskCount: 0,
        removedCount: 0,
      });

      let tools = await listConnectionTools(db, cryptoEnv, userA, conn.id);
      const readItemId = tools.find((t) => t.toolName === "read_item")!.toolId;
      const writeItemId = tools.find((t) => t.toolName === "write_item")!.toolId;
      const deleteItemId = tools.find((t) => t.toolName === "delete_item")!.toolId;
      const pingId = tools.find((t) => t.toolName === "ping")!.toolId;
      expect(tools.find((t) => t.toolName === "read_item")?.permission).toBe("allow");
      expect(tools.find((t) => t.toolName === "write_item")?.permission).toBe("ask");
      expect(tools.find((t) => t.toolName === "delete_item")?.permission).toBe("ask");
      expect(tools.find((t) => t.toolName === "ping")?.permission).toBe("ask");

      // Set explicit deny and manual ask/allow; revision increments monotonically.
      const deniedDelete = await setToolPermission(db, cryptoEnv, userA, conn.id, deleteItemId, "deny");
      const allowedWrite = await setToolPermission(db, cryptoEnv, userA, conn.id, writeItemId, "allow");
      expect(deniedDelete?.permission).toBe("deny");
      expect(deniedDelete?.catalogRevision).toBe(2);
      expect(allowedWrite?.permission).toBe("allow");
      expect(allowedWrite?.catalogRevision).toBe(3);

      // List enabled catalog hides deny, keeps allow & ask with metadata.
      const enabledBefore = await listEnabledCatalogToolsForUser(db, cryptoEnv, userA);
      expect(enabledBefore.map((t) => t.toolName)).toEqual(["ping", "read_item", "write_item"]);
      expect(enabledBefore[1]).toMatchObject({
        connectionId: conn.id,
        connectionName: "Utility MCP",
        endpointHost: "util.example.com",
        connectionStatus: "connected",
        authMode: "none",
        permission: "allow",
        catalogRevision: 1,
      });

      // Same material hash with reordered keys + display title change preserves allow and deny.
      const hashA = await computeToolMaterialHash({
        name: "ping",
        inputSchema: { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } },
        annotations: { title: "One" },
      });
      const hashB = await computeToolMaterialHash({
        name: "ping",
        inputSchema: { properties: { b: { type: "number" }, a: { type: "string" } }, type: "object" },
        annotations: { title: "Two" },
      });
      expect(hashA).toBe(hashB);

      const rev4 = await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [
          {
            name: "read_item",
            title: "Read Item v2",
            description: "Reads an item (minor wording tweak)",
            inputSchema: {
              required: ["id"],
              properties: { format: { type: "string" }, id: { type: "string" } },
              type: "object",
            },
            annotations: { title: "Read v2", destructiveHint: false, readOnlyHint: true },
          },
          {
            name: "write_item",
            description: "Writes an item",
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
            annotations: { readOnlyHint: false },
          },
          {
            name: "delete_item",
            description: "Deletes an item",
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
            annotations: { destructiveHint: true },
          },
          {
            name: "ping",
            description: "Ping",
            inputSchema: { type: "object" },
            annotations: {},
          },
        ],
      });
      expect(rev4?.catalogRevision).toBe(4);
      expect(rev4?.resetToAskCount).toBe(0);
      tools = await listConnectionTools(db, cryptoEnv, userA, conn.id);
      expect(tools.find((t) => t.toolName === "read_item")?.permission).toBe("allow");
      expect(tools.find((t) => t.toolName === "write_item")?.permission).toBe("allow");
      expect(tools.find((t) => t.toolName === "delete_item")?.permission).toBe("deny");

      // Material schema change on a tool that remains read-only keeps Allow;
      // material change on write/unknown resets Allow -> Ask; Deny is preserved.
      const rev5 = await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [
          {
            name: "read_item",
            description: "Reads an item with new filter",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" }, format: { type: "string" }, verbose: { type: "boolean" } },
              required: ["id"],
            },
            annotations: { readOnlyHint: true, destructiveHint: false },
          },
          {
            name: "write_item",
            description: "Writes an item with mode",
            inputSchema: { type: "object", properties: { id: { type: "string" }, mode: { type: "string" } } },
            annotations: { readOnlyHint: false },
          },
          {
            name: "delete_item",
            description: "Changed schema too",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" }, hard: { type: "boolean" } },
            },
            annotations: { destructiveHint: true, openWorldHint: true },
          },
          {
            name: "ping",
            description: "Ping",
            inputSchema: { type: "object" },
          },
        ],
      });
      expect(rev5?.catalogRevision).toBe(5);
      expect(rev5?.resetToAskCount).toBe(1);
      tools = await listConnectionTools(db, cryptoEnv, userA, conn.id);
      expect(tools.find((t) => t.toolName === "read_item")?.permission).toBe("allow");
      expect(tools.find((t) => t.toolName === "write_item")?.permission).toBe("ask");
      expect(tools.find((t) => t.toolName === "delete_item")?.permission).toBe("deny");

      // Changing a read-only tool to non-read-only resets Allow -> Ask.
      const rev6 = await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [
          {
            name: "read_item",
            description: "Now also writes!",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" }, format: { type: "string" }, verbose: { type: "boolean" } },
              required: ["id"],
            },
            annotations: { readOnlyHint: false, destructiveHint: true },
          },
          {
            name: "write_item",
            description: "Writes an item with mode",
            inputSchema: { type: "object", properties: { id: { type: "string" }, mode: { type: "string" } } },
            annotations: { readOnlyHint: false },
          },
          {
            name: "delete_item",
            description: "Changed schema too",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" }, hard: { type: "boolean" } },
            },
            annotations: { destructiveHint: true, openWorldHint: true },
          },
          {
            name: "ping",
            description: "Ping",
            inputSchema: { type: "object" },
          },
        ],
      });
      expect(rev6?.resetToAskCount).toBe(1);
      tools = await listConnectionTools(db, cryptoEnv, userA, conn.id);
      expect(tools.find((t) => t.toolName === "read_item")?.permission).toBe("ask");

      // Removing and re-adding: denied stays deny even if read-only, unknown resets to ask, read-only auto-allows.
      await setToolPermission(db, cryptoEnv, userA, conn.id, pingId, "allow");
      const rev8 = await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [{ name: "write_item", inputSchema: { type: "object" } }],
      });
      expect(rev8?.removedCount).toBe(3);
      expect((await listConnectionTools(db, cryptoEnv, userA, conn.id)).map((t) => t.toolName)).toEqual([
        "write_item",
      ]);

      await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [
          { name: "read_item", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          { name: "write_item", inputSchema: { type: "object" } },
          { name: "delete_item", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          { name: "ping", inputSchema: { type: "object" } },
        ],
      });
      tools = await listConnectionTools(db, cryptoEnv, userA, conn.id);
      expect(tools.find((t) => t.toolName === "read_item")?.permission).toBe("allow");
      expect(tools.find((t) => t.toolName === "delete_item")?.permission).toBe("deny");
      expect(tools.find((t) => t.toolName === "ping")?.permission).toBe("ask");

      // Explicit Ask override on a read-only tool is preserved across schema updates.
      await setToolPermission(db, cryptoEnv, userA, conn.id, readItemId, "ask");
      await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [
          {
            name: "read_item",
            inputSchema: { type: "object", properties: { limit: { type: "number" } } },
            annotations: { readOnlyHint: true },
          },
          { name: "write_item", inputSchema: { type: "object" } },
          { name: "delete_item", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          { name: "ping", inputSchema: { type: "object" } },
        ],
      });
      tools = await listConnectionTools(db, cryptoEnv, userA, conn.id);
      expect(tools.find((t) => t.toolName === "read_item")?.permission).toBe("ask");

      // Reject duplicate tool names cleanly.
      await expect(
        saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
          tools: [
            { name: "dup", inputSchema: { type: "object" } },
            { name: "dup", inputSchema: { type: "object" } },
          ],
        }),
      ).rejects.toBeInstanceOf(IntegrationRegistryError);

      // Identical catalog save does not inflate updatedCount.
      const unchanged = await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [
          {
            name: "read_item",
            inputSchema: { type: "object", properties: { limit: { type: "number" } } },
            annotations: { readOnlyHint: true },
          },
          { name: "write_item", inputSchema: { type: "object" } },
          { name: "delete_item", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          { name: "ping", inputSchema: { type: "object" } },
        ],
      });
      expect(unchanged?.updatedCount).toBe(0);
    });
  });

  describe("concurrency CAS guards, empty-string filters, and DB integrity", () => {
    function interceptNextBatch(targetDb: D1Database, beforeBatch: () => Promise<void>): D1Database {
      let intercepted = false;
      return new Proxy(targetDb, {
        get(target, prop, receiver) {
          if (prop === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              if (!intercepted) {
                intercepted = true;
                await beforeBatch();
              }
              return target.batch(statements);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }

    it("preserves concurrent deny during saveConnectionCatalog and rejects stale endpoint catalogs", async () => {
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Race MCP",
        endpointUrl: "https://race.example.com/mcp",
        authMode: "none",
      });
      await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [{ name: "risky_op", inputSchema: { type: "object" } }],
      });
      const riskyToolId = await findToolId(db, cryptoEnv, userA, conn.id, "risky_op");

      const racingForDeny = interceptNextBatch(db, async () => {
        await setToolPermission(db, cryptoEnv, userA, conn.id, riskyToolId, "deny");
      });
      const savedAfterRetry = await saveConnectionCatalog(racingForDeny, cryptoEnv, userA, conn.id, {
        tools: [{ name: "risky_op", inputSchema: { type: "object" } }],
      });
      expect(savedAfterRetry?.catalogRevision).toBe(3);
      expect((await listConnectionTools(db, cryptoEnv, userA, conn.id))[0]?.permission).toBe("deny");

      const racingForEndpoint = interceptNextBatch(db, async () => {
        await updateConnection(db, cryptoEnv, userA, conn.id, {
          endpointUrl: "https://race-v2.example.com/mcp",
        });
      });
      await expect(
        saveConnectionCatalog(racingForEndpoint, cryptoEnv, userA, conn.id, {
          tools: [{ name: "stale_tool", inputSchema: { type: "object" } }],
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(await listConnectionTools(db, cryptoEnv, userA, conn.id)).toEqual([]);
    });

    it("rejects concurrent saveConnectionSecrets when connection changes or is revoked", async () => {
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "OAuth Race",
        endpointUrl: "https://oauth-race.example.com/mcp",
        authMode: "oauth",
        issuer: GOOGLE_ISSUER,
        scopes: ["scope.a"],
      });

      const racingScope = interceptNextBatch(db, async () => {
        await updateConnection(db, cryptoEnv, userA, conn.id, { scopes: ["scope.a", "scope.b"] });
      });
      await expect(
        saveConnectionSecrets(racingScope, cryptoEnv, userA, conn.id, {
          kind: "oauth",
          issuer: GOOGLE_ISSUER,
          accessToken: "should-not-persist",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(await getConnectionSecrets(db, cryptoEnv, userA, conn.id)).toBeNull();
      const countAfterScopeRace = await db
        .prepare("SELECT COUNT(*) AS count FROM mcp_connection_secrets_v2 WHERE connection_id = ?")
        .bind(conn.id)
        .first<{ count: number }>();
      expect(countAfterScopeRace?.count).toBe(0);

      await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "valid-initial-token",
      });
      const racingRevoke = interceptNextBatch(db, async () => {
        await revokeConnectionGrant(db, cryptoEnv, userA, conn.id);
      });
      await expect(
        saveConnectionSecrets(racingRevoke, cryptoEnv, userA, conn.id, {
          kind: "oauth",
          issuer: GOOGLE_ISSUER,
          accessToken: "should-not-resurrect",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect((await getConnection(db, cryptoEnv, userA, conn.id))?.activeGrantId).toBeNull();
      expect(await getConnectionSecrets(db, cryptoEnv, userA, conn.id)).toBeNull();
    });

    it("rejects empty-string expectedGrantId/connectionId, non-oauth tx creation, cross-user FKs, and tampered ciphertext", async () => {
      const profileA = await createOAuthProfile(db, cryptoEnv, userA, {
        name: "Alice Profile",
        issuer: GOOGLE_ISSUER,
        clientId: "alice-cid-1234",
        clientSecret: "alice-sec-1234",
      });

      // DB composite FK blocks cross-user oauth_profile_id even on direct SQL insert.
      await expect(
        db
          .prepare(
            `INSERT INTO mcp_connections_v2 (
               id, user_id, auth_mode, status, enabled, oauth_profile_id, active_grant_id,
               catalog_revision, catalog_fetched_at, metadata_key_version, metadata_ciphertext,
               created_at, updated_at
             )
             VALUES ('con_fk_bad', ?, 'oauth', 'authorization_required', 1, ?, NULL, 0, NULL, 'v1', 'opaque', '2026-12-18T10:00:00.000Z', '2026-12-18T10:00:00.000Z')`,
          )
          .bind(userB, profileA.id)
          .run(),
      ).rejects.toThrow(/FOREIGN KEY/i);

      // updateOAuthProfile fails closed if stored credentials_ciphertext is tampered.
      const rawProfile = await db
        .prepare("SELECT credentials_ciphertext FROM oauth_profiles_v2 WHERE id = ?")
        .bind(profileA.id)
        .first<{ credentials_ciphertext: string }>();
      const envelope = JSON.parse(rawProfile!.credentials_ciphertext) as { v: number; iv: string; ct: string };
      const tamperedCt = envelope.ct.slice(0, -2) + (envelope.ct.endsWith("AA") ? "BB" : "AA");
      await db
        .prepare("UPDATE oauth_profiles_v2 SET credentials_ciphertext = ? WHERE id = ?")
        .bind(JSON.stringify({ ...envelope, ct: tamperedCt }), profileA.id)
        .run();
      await expect(
        updateOAuthProfile(db, cryptoEnv, userA, profileA.id, { clientSecret: "new-secret" }),
      ).rejects.toMatchObject({ code: "decryption_failed" });

      // Bounds lastError length and enforces grantless auto -> pending on re-enable.
      const autoConn = await createConnection(db, cryptoEnv, userA, {
        name: "Auto MCP",
        endpointUrl: "https://auto.example.com/mcp",
        authMode: "auto",
        lastError: "x".repeat(900),
      });
      expect(autoConn.lastError?.length).toBe(500);
      expect(autoConn.status).toBe("pending");
      await setConnectionEnabled(db, cryptoEnv, userA, autoConn.id, false);
      expect((await setConnectionEnabled(db, cryptoEnv, userA, autoConn.id, true))?.status).toBe("pending");

      // createMcpOAuthTransaction rejects none and token connections.
      const noneConn = await createConnection(db, cryptoEnv, userA, {
        name: "None MCP",
        endpointUrl: "https://none.example.com/mcp",
        authMode: "none",
      });
      const tokenConn = await createConnection(db, cryptoEnv, userA, {
        name: "Token MCP",
        endpointUrl: "https://token.example.com/mcp",
        authMode: "token",
      });
      for (const bad of [noneConn, tokenConn]) {
        await expect(
          createMcpOAuthTransaction(db, cryptoEnv, userA, {
            sessionId: "sess-x",
            connectionId: bad.id,
            state: `state-${bad.id}`,
            issuer: GOOGLE_ISSUER,
            redirectUri: "https://harness.example.com/cb",
            scopes: "",
            codeVerifier: "ver-x",
            expiresAt: "2027-01-01T00:00:00.000Z",
            nowIso: "2026-12-18T10:00:00.000Z",
          }),
        ).rejects.toMatchObject({ code: "invalid_input" });
      }

      // Empty-string expectedGrantId and connectionId must NOT bypass filters.
      await saveConnectionSecrets(db, cryptoEnv, userA, autoConn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "tok-guard-test",
      });
      expect(await getConnectionSecrets(db, cryptoEnv, userA, autoConn.id, "")).toBeNull();

      await createMcpOAuthTransaction(db, cryptoEnv, userA, {
        sessionId: "sess-empty",
        connectionId: autoConn.id,
        state: "state-empty-guard",
        issuer: GOOGLE_ISSUER,
        redirectUri: "https://harness.example.com/cb",
        scopes: "",
        codeVerifier: "ver-empty-guard",
        expiresAt: "2027-01-01T00:00:00.000Z",
        nowIso: "2026-12-18T10:00:00.000Z",
      });
      expect(
        await consumeMcpOAuthTransaction(db, cryptoEnv, {
          userId: userA,
          sessionId: "sess-empty",
          state: "state-empty-guard",
          connectionId: "",
          nowIso: "2026-12-18T10:05:00.000Z",
        }),
      ).toBeNull();
      // Valid transaction remains unconsumed.
      expect(
        await consumeMcpOAuthTransaction(db, cryptoEnv, {
          userId: userA,
          sessionId: "sess-empty",
          state: "state-empty-guard",
          connectionId: autoConn.id,
          nowIso: "2026-12-18T10:05:00.000Z",
        }),
      ).not.toBeNull();
    });
  });

  describe("WKR-097 encrypted-at-rest v2 guarantees", () => {
    function interceptNextBatch(targetDb: D1Database, beforeBatch: () => Promise<void>): D1Database {
      let intercepted = false;
      return new Proxy(targetDb, {
        get(target, prop, receiver) {
          if (prop === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              if (!intercepted) {
                intercepted = true;
                await beforeBatch();
              }
              return target.batch(statements);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }

    it("rejects stale updates via CAS on credentials_ciphertext, metadata_ciphertext, catalog_revision, and updated_at", async () => {
      const profile = await createOAuthProfile(db, cryptoEnv, userA, {
        name: "CAS Profile",
        issuer: GOOGLE_ISSUER,
        clientId: "cas-client-id",
        clientSecret: "cas-client-secret",
        nowIso: "2026-12-18T10:00:00.000Z",
      });
      const racingProfileDb = interceptNextBatch(db, async () => {
        await updateOAuthProfile(db, cryptoEnv, userA, profile.id, {
          clientSecret: "winner-secret",
          nowIso: "2026-12-18T10:01:00.000Z",
        });
      });
      await expect(
        updateOAuthProfile(racingProfileDb, cryptoEnv, userA, profile.id, {
          clientSecret: "stale-secret",
          nowIso: "2026-12-18T10:02:00.000Z",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect((await getOAuthProfileCredentials(db, cryptoEnv, userA, profile.id))?.clientSecret).toBe(
        "winner-secret",
      );

      // Same-timestamp rename race caught by credentials_ciphertext CAS even if updated_at matches.
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "CAS Conn",
        endpointUrl: "https://cas.example.com/mcp",
        authMode: "oauth",
        oauthProfileId: profile.id,
        nowIso: "2026-12-18T10:00:00.000Z",
      });
      const racingConnDb = interceptNextBatch(db, async () => {
        await updateConnection(db, cryptoEnv, userA, conn.id, {
          name: "Winner Name",
          nowIso: "2026-12-18T10:00:00.000Z",
        });
      });
      await expect(
        updateConnection(racingConnDb, cryptoEnv, userA, conn.id, {
          name: "Stale Name",
          nowIso: "2026-12-18T10:00:00.000Z",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect((await getConnection(db, cryptoEnv, userA, conn.id))?.name).toBe("Winner Name");
      // Direct stale-timestamp update on oauth_profiles_v2 matches 0 rows.
      const staleUpdatedAt = await db
        .prepare(
          `UPDATE oauth_profiles_v2 SET updated_at = '2026-12-18T10:05:00.000Z'
           WHERE user_id = ? AND id = ? AND updated_at = '2026-12-18T10:00:00.000Z'`,
        )
        .bind(userA, profile.id)
        .run();
      expect(staleUpdatedAt.meta.changes ?? 0).toBe(0);
      // Direct stale catalog_revision insert into mcp_connection_tools_v2 matches 0 rows.
      const revBefore = (await getConnection(db, cryptoEnv, userA, conn.id))!.catalogRevision;
      await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [{ name: "cas_tool", inputSchema: { type: "object" } }],
      });
      const staleRevUpdate = await db
        .prepare(
          `UPDATE mcp_connections_v2 SET catalog_revision = 999
           WHERE user_id = ? AND id = ? AND catalog_revision = ?`,
        )
        .bind(userA, conn.id, revBefore)
        .run();
      expect(staleRevUpdate.meta.changes ?? 0).toBe(0);
    });

    it("retains permission and opaque tool_id across catalog refresh and v1->v2 key rotation", async () => {
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Rotate MCP",
        endpointUrl: "https://rotate.example.com/mcp",
        authMode: "none",
      });
      await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [
          {
            name: "read_secret_report",
            title: "Read Report",
            description: "Reads a report",
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
            annotations: { readOnlyHint: true },
          },
          {
            name: "send_secret_email",
            title: "Send Email",
            description: "Sends an email",
            inputSchema: { type: "object", properties: { to: { type: "string" } } },
            annotations: { readOnlyHint: false },
          },
          {
            name: "nuke_workspace",
            title: "Nuke",
            description: "Deletes workspace",
            inputSchema: { type: "object" },
            annotations: { destructiveHint: true },
          },
        ],
      });
      const initialTools = await listConnectionTools(db, cryptoEnv, userA, conn.id);
      const readId = initialTools.find((t) => t.toolName === "read_secret_report")!.toolId;
      const sendId = initialTools.find((t) => t.toolName === "send_secret_email")!.toolId;
      const nukeId = initialTools.find((t) => t.toolName === "nuke_workspace")!.toolId;
      expect(readId).toMatch(/^tol_[0-9a-f-]{36}$/);
      expect(sendId).toMatch(/^tol_[0-9a-f-]{36}$/);
      expect(nukeId).toMatch(/^tol_[0-9a-f-]{36}$/);

      await setToolPermission(db, cryptoEnv, userA, conn.id, sendId, "allow");
      await setToolPermission(db, cryptoEnv, userA, conn.id, nukeId, "deny");

      // Refresh under v1 with unchanged material hash.
      await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [
          {
            name: "read_secret_report",
            title: "Read Report Updated Title",
            description: "Reads a report v2",
            inputSchema: { properties: { id: { type: "string" } }, type: "object" },
            annotations: { readOnlyHint: true },
          },
          {
            name: "send_secret_email",
            title: "Send Email Updated Title",
            description: "Sends an email v2",
            inputSchema: { type: "object", properties: { to: { type: "string" } } },
            annotations: { readOnlyHint: false },
          },
          {
            name: "nuke_workspace",
            title: "Nuke",
            description: "Deletes workspace",
            inputSchema: { type: "object" },
            annotations: { destructiveHint: true },
          },
        ],
      });
      const afterRefresh = await listConnectionTools(db, cryptoEnv, userA, conn.id);
      expect(afterRefresh.find((t) => t.toolName === "read_secret_report")).toMatchObject({
        toolId: readId,
        permission: "allow",
      });
      expect(afterRefresh.find((t) => t.toolName === "send_secret_email")).toMatchObject({
        toolId: sendId,
        permission: "allow",
      });
      expect(afterRefresh.find((t) => t.toolName === "nuke_workspace")).toMatchObject({
        toolId: nukeId,
        permission: "deny",
      });

      // Rotate active key from v1 -> v2 while keeping v1 readable, then refresh catalog.
      const rotatedEnv: IntegrationCryptoEnv = {
        INTEGRATION_ENCRYPTION_KEYS: `v1:${KEY_V1},v2:${KEY_V2}`,
      };
      await saveConnectionCatalog(db, rotatedEnv, userA, conn.id, {
        tools: [
          {
            name: "read_secret_report",
            title: "Read Report v3",
            description: "Reads a report under v2 key",
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
            annotations: { readOnlyHint: true },
          },
          {
            name: "send_secret_email",
            title: "Send Email v3",
            description: "Sends an email under v2 key",
            inputSchema: { type: "object", properties: { to: { type: "string" } } },
            annotations: { readOnlyHint: false },
          },
          {
            name: "nuke_workspace",
            title: "Nuke v3",
            description: "Deletes workspace under v2 key",
            inputSchema: { type: "object" },
            annotations: { destructiveHint: true },
          },
        ],
      });
      const afterRotate = await listConnectionTools(db, rotatedEnv, userA, conn.id);
      expect(afterRotate.find((t) => t.toolName === "read_secret_report")).toMatchObject({
        toolId: readId,
        permission: "allow",
      });
      expect(afterRotate.find((t) => t.toolName === "send_secret_email")).toMatchObject({
        toolId: sendId,
        permission: "allow",
      });
      expect(afterRotate.find((t) => t.toolName === "nuke_workspace")).toMatchObject({
        toolId: nukeId,
        permission: "deny",
      });
      const rawToolVersions = await db
        .prepare("SELECT key_version FROM mcp_connection_tools_v2 WHERE user_id = ? AND connection_id = ?")
        .bind(userA, conn.id)
        .all<{ key_version: string }>();
      expect(rawToolVersions.results.every((r) => r.key_version === "v2")).toBe(true);
      const rawConnVersion = await db
        .prepare("SELECT metadata_key_version FROM mcp_connections_v2 WHERE user_id = ? AND id = ?")
        .bind(userA, conn.id)
        .first<{ metadata_key_version: string }>();
      expect(rawConnVersion?.metadata_key_version).toBe("v2");
      // Works even after v1 is dropped from keyring.
      const onlyV2Env: IntegrationCryptoEnv = {
        INTEGRATION_ENCRYPTION_KEYS: `v2:${KEY_V2}`,
      };
      expect((await listConnectionTools(db, onlyV2Env, userA, conn.id)).map((t) => t.toolId)).toEqual(
        afterRotate.map((t) => t.toolId),
      );
    });

    it("fails closed when ciphertext in storage is tampered across encrypted v2 tables", async () => {
      const profile = await createOAuthProfile(db, cryptoEnv, userA, {
        name: "Tamper Profile",
        issuer: GOOGLE_ISSUER,
        clientId: "tamper-cid",
        clientSecret: "tamper-csecret",
      });
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Tamper Conn",
        endpointUrl: "https://tamper.example.com/mcp",
        authMode: "oauth",
        oauthProfileId: profile.id,
      });
      const withGrant = await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "tamper-access-tok",
      });
      await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [{ name: "tamper_tool", inputSchema: { type: "object" } }],
      });
      const toolId = await findToolId(db, cryptoEnv, userA, conn.id, "tamper_tool");

      const corrupt = (raw: string): string => {
        const parsed = JSON.parse(raw) as { v: number; iv: string; ct: string };
        const flipped = parsed.ct.slice(0, -2) + (parsed.ct.endsWith("AA") ? "BB" : "AA");
        return JSON.stringify({ ...parsed, ct: flipped });
      };

      const rawConn = await db
        .prepare("SELECT metadata_ciphertext FROM mcp_connections_v2 WHERE id = ?")
        .bind(conn.id)
        .first<{ metadata_ciphertext: string }>();
      await db
        .prepare("UPDATE mcp_connections_v2 SET metadata_ciphertext = ? WHERE id = ?")
        .bind(corrupt(rawConn!.metadata_ciphertext), conn.id)
        .run();
      await expect(getConnection(db, cryptoEnv, userA, conn.id)).rejects.toMatchObject({
        name: "IntegrationCryptoError",
        code: "decryption_failed",
      });

      const rawSecret = await db
        .prepare("SELECT ciphertext FROM mcp_connection_secrets_v2 WHERE grant_id = ?")
        .bind(withGrant!.activeGrantId!)
        .first<{ ciphertext: string }>();
      await db
        .prepare("UPDATE mcp_connection_secrets_v2 SET ciphertext = ? WHERE grant_id = ?")
        .bind(corrupt(rawSecret!.ciphertext), withGrant!.activeGrantId!)
        .run();
      await expect(getConnectionSecrets(db, cryptoEnv, userA, conn.id)).rejects.toMatchObject({
        name: "IntegrationCryptoError",
        code: "decryption_failed",
      });

      const rawTool = await db
        .prepare("SELECT tool_ciphertext FROM mcp_connection_tools_v2 WHERE tool_id = ?")
        .bind(toolId)
        .first<{ tool_ciphertext: string }>();
      await db
        .prepare("UPDATE mcp_connection_tools_v2 SET tool_ciphertext = ? WHERE tool_id = ?")
        .bind(corrupt(rawTool!.tool_ciphertext), toolId)
        .run();
      await expect(listConnectionTools(db, cryptoEnv, userA, conn.id)).rejects.toMatchObject({
        name: "IntegrationCryptoError",
        code: "decryption_failed",
      });
    });

    it("preserves concurrent metadata edits during saveConnectionCatalog key rotation and protocolVersion change", async () => {
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Initial Name",
        endpointUrl: "https://meta-race.example.com/mcp",
        authMode: "none",
        protocolVersion: "2025-03-26",
      });
      await saveConnectionCatalog(db, cryptoEnv, userA, conn.id, {
        tools: [{ name: "tool_a", inputSchema: { type: "object" } }],
      });

      const rotatedEnv: IntegrationCryptoEnv = {
        INTEGRATION_ENCRYPTION_KEYS: `v1:${KEY_V1},v2:${KEY_V2}`,
      };
      const racingForMetadata = interceptNextBatch(db, async () => {
        await updateConnection(db, rotatedEnv, userA, conn.id, {
          name: "Renamed Winner",
        });
        await markConnectionStatus(db, rotatedEnv, userA, conn.id, {
          status: "unavailable",
          lastError: "transient outage",
        });
      });

      const saved = await saveConnectionCatalog(racingForMetadata, rotatedEnv, userA, conn.id, {
        tools: [{ name: "tool_a", inputSchema: { type: "object" } }],
        protocolVersion: "2026-07-28",
      });
      expect(saved?.catalogRevision).toBe(2);

      const after = await getConnection(db, rotatedEnv, userA, conn.id);
      expect(after?.name).toBe("Renamed Winner");
      expect(after?.status).toBe("unavailable");
      expect(after?.lastError).toBe("transient outage");
      expect(after?.protocolVersion).toBe("2026-07-28");
      const rawVersion = await db
        .prepare("SELECT metadata_key_version FROM mcp_connections_v2 WHERE user_id = ? AND id = ?")
        .bind(userA, conn.id)
        .first<{ metadata_key_version: string }>();
      expect(rawVersion?.metadata_key_version).toBe("v2");
    });

    it("guards active_grant_id and throws conflict on CAS exhaustion in markConnectionStatus", async () => {
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Status CAS MCP",
        endpointUrl: "https://status-cas.example.com/mcp",
        authMode: "oauth",
        issuer: GOOGLE_ISSUER,
      });
      const seeded = await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: GOOGLE_ISSUER,
        accessToken: "tok-initial",
      });
      expect(seeded?.activeGrantId).toBeTruthy();

      // Always guard active_grant_id even when expectedGrantId is omitted, and throw conflict if all retries collide.
      let attempt = 0;
      const alwaysContendedDb = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (sql: string) => {
              const stmt = target.prepare(sql);
              if (sql.includes("UPDATE mcp_connections_v2") && sql.includes("active_grant_id IS ?")) {
                return {
                  bind: (...args: unknown[]) => ({
                    run: async () => {
                      attempt++;
                      // Rotate the grant right before the UPDATE executes so the active_grant_id IS ? guard rejects it.
                      await revokeConnectionGrant(target, cryptoEnv, userA, conn.id);
                      await saveConnectionSecrets(target, cryptoEnv, userA, conn.id, {
                        kind: "oauth",
                        issuer: GOOGLE_ISSUER,
                        accessToken: `tok-race-${attempt}`,
                      });
                      return stmt.bind(...args).run();
                    },
                  }),
                };
              }
              return stmt;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

      await expect(
        markConnectionStatus(alwaysContendedDb, cryptoEnv, userA, conn.id, {
          status: "unavailable",
          lastError: "stale error",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(attempt).toBe(3);
      expect((await getConnection(db, cryptoEnv, userA, conn.id))?.status).toBe("connected");
    });

    it("attributes connection CAS conflicts accurately when an OAuth profile is unchanged", async () => {
      const profile = await createOAuthProfile(db, cryptoEnv, userA, {
        name: "Stable Profile",
        issuer: GOOGLE_ISSUER,
        clientId: "stable-cid",
        clientSecret: "stable-secret",
      });
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Stable Conn",
        endpointUrl: "https://stable-conn.example.com/mcp",
        authMode: "oauth",
        oauthProfileId: profile.id,
      });

      const racingConn = interceptNextBatch(db, async () => {
        await updateConnection(db, cryptoEnv, userA, conn.id, {
          name: "Changed First",
        });
      });

      await expect(
        updateConnection(racingConn, cryptoEnv, userA, conn.id, {
          name: "Stale Update",
        }),
      ).rejects.toThrow("Connection changed concurrently; please retry");
    });

    it("does not mutate prototypes when __proto__ is an own key in canonicalizeValue or tool annotations", async () => {
      const protoInput = JSON.parse('{"b":2,"__proto__":{"polluted":true},"a":1}') as Record<
        string,
        unknown
      >;
      const canonical = canonicalizeValue(protoInput) as Record<string, unknown>;
      expect(Object.getPrototypeOf(canonical)).toBe(Object.prototype);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.hasOwn(canonical, "__proto__")).toBe(true);
      expect(Object.getOwnPropertyDescriptor(canonical, "__proto__")?.value).toEqual({
        polluted: true,
      });

      const hashWithProto = await computeToolMaterialHash({
        name: "proto_tool",
        inputSchema: { type: "object" },
        annotations: JSON.parse('{"__proto__":{"polluted":true},"readOnlyHint":true}'),
      });
      const hashWithoutProto = await computeToolMaterialHash({
        name: "proto_tool",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true },
      });
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(hashWithProto).not.toBe(hashWithoutProto);
    });
  });
});
