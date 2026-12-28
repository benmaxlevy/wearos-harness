import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { upsertUserByGoogleSub } from "../src/db";
import {
  IntegrationCryptoError,
  createOpaqueToolId,
  decryptIntegrationJsonWithKeyring,
  decryptIntegrationRowJson,
  decryptIntegrationRowJsonWithKeyring,
  decryptIntegrationSecret,
  encryptIntegrationJson,
  encryptIntegrationRowJson,
  encryptIntegrationRowJsonWithKeyring,
  getIntegrationKeyVersions,
  loadIntegrationKeyring,
  validateConnectionMetadataPayload,
  validateConnectionSecretV2Payload,
  validateConnectionToolPayload,
  validateExecutionInvocationPayload,
  validateOAuthProfilePayload,
  validateOAuthTransactionV2Payload,
} from "../src/integrations/crypto";
import type {
  EncryptedRowEnvelope,
  IntegrationCryptoEnv,
  IntegrationRowAad,
  McpConnectionMetadataPayload,
  McpConnectionSecretV2Payload,
  McpConnectionToolEncryptedPayload,
  McpExecutionInvocationEncryptedPayload,
  McpOAuthTransactionV2Payload,
  OAuthProfileEncryptedPayload,
} from "../src/types/integrations";
import { base64UrlDecode, base64UrlEncode } from "../src/utils/base64";
import { createMockD1, resetMockD1 } from "./helpers/mockD1";

function makeBase64Key(fillByte: number): string {
  const bytes = new Uint8Array(32).fill(fillByte);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const KEY_V1 = makeBase64Key(0x11);
const KEY_V2 = makeBase64Key(0x22);
const ENV_V1: IntegrationCryptoEnv = { INTEGRATION_ENCRYPTION_KEY: KEY_V1 };
const ENV_V1_V2: IntegrationCryptoEnv = {
  INTEGRATION_ENCRYPTION_KEYS: `v1:${KEY_V1},v2:${KEY_V2}`,
};
const ENV_V2_ONLY: IntegrationCryptoEnv = {
  INTEGRATION_ENCRYPTION_KEYS: `v2:${KEY_V2}`,
};

const NOW_ISO = "2026-12-28T05:00:00.000Z";
const LATER_ISO = "2026-12-28T06:00:00.000Z";

function flipFirstByte(base64url: string): string {
  const bytes = base64UrlDecode(base64url);
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  return base64UrlEncode(bytes.buffer);
}

function sampleProfilePayload(): OAuthProfileEncryptedPayload {
  return {
    v: 1,
    name: "Google Workspace OAuth",
    issuer: "https://accounts.google.com",
    clientIdMasked: "1234...abcd",
    hasClientSecret: true,
    clientId: "1234567890-sensitive.apps.googleusercontent.com",
    clientSecret: "GOCSPX-super-secret",
  };
}

function sampleConnectionMetadataPayload(): McpConnectionMetadataPayload {
  return {
    v: 1,
    name: "Private Calendar MCP",
    endpointUrl: "https://calendar.example.com/mcp",
    endpointHost: "calendar.example.com",
    issuer: "https://auth.example.com",
    authorizationUrl: "https://auth.example.com/authorize",
    tokenUrl: "https://auth.example.com/token",
    registrationEndpoint: "https://auth.example.com/register",
    scopes: ["calendar.read", "calendar.write"],
    customHeaderName: "X-Custom-Auth",
    protocolVersion: "2026-07-28",
    lastError: "temporary timeout",
  };
}

function sampleTokenSecretPayload(): McpConnectionSecretV2Payload {
  return {
    v: 1,
    kind: "token",
    token: "tok_secret_value_123",
    customHeaderName: "X-API-Key",
  };
}

function sampleOAuthSecretPayload(): McpConnectionSecretV2Payload {
  return {
    v: 1,
    kind: "oauth",
    issuer: "https://auth.example.com",
    accessToken: "atk_secret_value",
    refreshToken: "rtk_secret_value",
    tokenType: "Bearer",
    expiresAt: LATER_ISO,
    scope: "calendar.read",
    clientId: "client-123",
    clientSecret: "client-secret-456",
    clientMode: "dcr",
    tokenEndpoint: "https://auth.example.com/token",
    revocationEndpoint: "https://auth.example.com/revoke",
    tokenEndpointAuthMethodsSupported: ["client_secret_basic", "none"],
    resource: "https://calendar.example.com/mcp",
  };
}

function sampleTransactionPayload(): McpOAuthTransactionV2Payload {
  return {
    v: 1,
    codeVerifier: "pkce-verifier-secret-value",
    issuer: "https://auth.example.com",
    redirectUri: "https://harness.example.com/setup/integrations/oauth/callback",
    scopes: "calendar.read calendar.write",
    clientId: "client-123",
    clientSecret: "client-secret-456",
    clientMode: "profile",
    oauthProfileId: "prf_1",
    authorizationEndpoint: "https://auth.example.com/authorize",
    tokenEndpoint: "https://auth.example.com/token",
    revocationEndpoint: "https://auth.example.com/revoke",
    registrationEndpoint: "https://auth.example.com/register",
    tokenEndpointAuthMethodsSupported: ["client_secret_post"],
    resource: "https://calendar.example.com/mcp",
    resourceMetadataUrl: "https://calendar.example.com/.well-known/oauth-protected-resource",
    authorizationServerUrl: "https://auth.example.com",
    issParameterSupported: true,
    clientMetadataUrl: "https://harness.example.com/oauth/client-metadata.json",
  };
}

function sampleToolPayload(): McpConnectionToolEncryptedPayload {
  return {
    v: 1,
    toolName: "calendar_create_event",
    title: "Create Calendar Event",
    description: "Creates an event on the user's primary calendar.",
    inputSchema: {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
    },
  };
}

function sampleInvocationPayload(): McpExecutionInvocationEncryptedPayload {
  return {
    v: 1,
    connectionName: "Private Calendar MCP",
    toolName: "calendar_create_event",
    argumentsJson: JSON.stringify({ summary: "Dentist appointment" }),
    elicitationJson: JSON.stringify({ kind: "google_approval" }),
    resultJson: JSON.stringify({ ok: true, id: "evt_1" }),
    errorCode: null,
    errorMessage: null,
  };
}

async function tableColumns(db: D1Database, tableName: string): Promise<string[]> {
  const { results } = await db.prepare(`PRAGMA table_info(${tableName})`).all<{ name: string }>();
  return results.map((row) => row.name);
}

describe("WKR-096 integration row crypto v2", () => {
  it("generates unique opaque tool IDs with tol_ prefix", () => {
    const a = createOpaqueToolId();
    const b = createOpaqueToolId();
    expect(a).toMatch(/^tol_[0-9a-f-]{36}$/);
    expect(b).toMatch(/^tol_[0-9a-f-]{36}$/);
    expect(a).not.toBe(b);
  });

  it("reports active and loaded key versions", async () => {
    expect(await getIntegrationKeyVersions(ENV_V1)).toEqual({
      activeVersion: "v1",
      versions: ["v1"],
    });
    expect(await getIntegrationKeyVersions(ENV_V1_V2)).toEqual({
      activeVersion: "v2",
      versions: ["v1", "v2"],
    });
  });

  it("round-trips all 6 encrypted v2 payload types and hides plaintext", async () => {
    const cases: Array<{
      aad: IntegrationRowAad;
      payload: unknown;
      validator: (value: unknown) => unknown;
      secretNeedle: string;
    }> = [
      {
        aad: { table: "oauth_profiles_v2", userId: "u1", profileId: "prf_1" },
        payload: sampleProfilePayload(),
        validator: validateOAuthProfilePayload,
        secretNeedle: "GOCSPX-super-secret",
      },
      {
        aad: { table: "mcp_connections_v2", userId: "u1", connectionId: "con_1" },
        payload: sampleConnectionMetadataPayload(),
        validator: validateConnectionMetadataPayload,
        secretNeedle: "calendar.example.com",
      },
      {
        aad: {
          table: "mcp_connection_secrets_v2",
          userId: "u1",
          connectionId: "con_1",
          grantId: "grt_tok",
        },
        payload: sampleTokenSecretPayload(),
        validator: validateConnectionSecretV2Payload,
        secretNeedle: "tok_secret_value_123",
      },
      {
        aad: {
          table: "mcp_connection_secrets_v2",
          userId: "u1",
          connectionId: "con_1",
          grantId: "grt_oauth",
        },
        payload: sampleOAuthSecretPayload(),
        validator: validateConnectionSecretV2Payload,
        secretNeedle: "rtk_secret_value",
      },
      {
        aad: {
          table: "mcp_oauth_transactions_v2",
          userId: "u1",
          connectionId: "con_1",
          transactionId: "tx_1",
        },
        payload: sampleTransactionPayload(),
        validator: validateOAuthTransactionV2Payload,
        secretNeedle: "pkce-verifier-secret-value",
      },
      {
        aad: {
          table: "mcp_connection_tools_v2",
          userId: "u1",
          connectionId: "con_1",
          toolId: "tol_1",
        },
        payload: sampleToolPayload(),
        validator: validateConnectionToolPayload,
        secretNeedle: "calendar_create_event",
      },
      {
        aad: {
          table: "mcp_execution_invocations_v2",
          userId: "u1",
          invocationId: "inv_1",
        },
        payload: sampleInvocationPayload(),
        validator: validateExecutionInvocationPayload,
        secretNeedle: "Dentist appointment",
      },
    ];

    for (const entry of cases) {
      const encrypted = await encryptIntegrationRowJson(ENV_V1, entry.payload, entry.aad);
      expect(encrypted.keyVersion).toBe("v1");
      expect(encrypted.ciphertext).not.toContain(entry.secretNeedle);
      const envelope = JSON.parse(encrypted.ciphertext) as EncryptedRowEnvelope;
      expect(envelope.v).toBe(2);
      expect(typeof envelope.iv).toBe("string");
      expect(typeof envelope.ct).toBe("string");

      const decrypted = await decryptIntegrationRowJson(
        ENV_V1,
        encrypted,
        entry.aad,
        entry.validator,
      );
      expect(decrypted).toEqual(entry.payload);
    }
  });

  it("supports keyring reuse for bulk encryption and decryption", async () => {
    const keyring = await loadIntegrationKeyring(ENV_V1_V2);
    const aad: IntegrationRowAad = {
      table: "mcp_connection_tools_v2",
      userId: "u1",
      connectionId: "con_1",
      toolId: "tol_bulk",
    };
    const payload = sampleToolPayload();
    const encrypted = await encryptIntegrationRowJsonWithKeyring(keyring, payload, aad);
    expect(encrypted.keyVersion).toBe("v2");
    const decrypted = await decryptIntegrationRowJsonWithKeyring(
      keyring,
      encrypted,
      aad,
      validateConnectionToolPayload,
    );
    expect(decrypted).toEqual(payload);
  });

  it("supports key rotation and rejects removed key versions", async () => {
    const aad: IntegrationRowAad = {
      table: "mcp_connections_v2",
      userId: "u1",
      connectionId: "con_rot",
    };
    const payload = sampleConnectionMetadataPayload();

    const encryptedV1 = await encryptIntegrationRowJson(ENV_V1, payload, aad);
    const encryptedV2 = await encryptIntegrationRowJson(ENV_V1_V2, payload, aad);
    expect(encryptedV1.keyVersion).toBe("v1");
    expect(encryptedV2.keyVersion).toBe("v2");

    expect(
      await decryptIntegrationRowJson(
        ENV_V1_V2,
        encryptedV1,
        aad,
        validateConnectionMetadataPayload,
      ),
    ).toEqual(payload);
    expect(
      await decryptIntegrationRowJson(
        ENV_V1_V2,
        encryptedV2,
        aad,
        validateConnectionMetadataPayload,
      ),
    ).toEqual(payload);

    await expect(
      decryptIntegrationRowJson(
        ENV_V2_ONLY,
        encryptedV1,
        aad,
        validateConnectionMetadataPayload,
      ),
    ).rejects.toMatchObject({
      name: "IntegrationCryptoError",
      code: "unknown_key_version",
    });

    // Swapping keyVersion label from v1 to v2 must fail AAD/key check.
    await expect(
      decryptIntegrationRowJson(
        ENV_V1_V2,
        { keyVersion: "v2", ciphertext: encryptedV1.ciphertext },
        aad,
        validateConnectionMetadataPayload,
      ),
    ).rejects.toMatchObject({ code: "decryption_failed" });
  });

  it("fails closed on missing or invalid encryption keys", async () => {
    const aad: IntegrationRowAad = {
      table: "oauth_profiles_v2",
      userId: "u1",
      profileId: "prf_1",
    };
    await expect(
      encryptIntegrationRowJson({}, sampleProfilePayload(), aad),
    ).rejects.toMatchObject({ code: "missing_encryption_key" });

    await expect(
      encryptIntegrationRowJson({ INTEGRATION_ENCRYPTION_KEY: "not-a-valid-key!" }, sampleProfilePayload(), aad),
    ).rejects.toMatchObject({ code: "invalid_encryption_key" });

    await expect(
      getIntegrationKeyVersions({}),
    ).rejects.toMatchObject({ code: "missing_encryption_key" });
  });

  it("rejects tampered envelopes, v1 envelopes, malformed JSON, and invalid payloads", async () => {
    const aad: IntegrationRowAad = {
      table: "oauth_profiles_v2",
      userId: "u1",
      profileId: "prf_1",
    };
    const encrypted = await encryptIntegrationRowJson(ENV_V1, sampleProfilePayload(), aad);
    const envelope = JSON.parse(encrypted.ciphertext) as EncryptedRowEnvelope;

    // Flipped IV byte
    await expect(
      decryptIntegrationRowJson(
        ENV_V1,
        {
          keyVersion: "v1",
          ciphertext: JSON.stringify({ ...envelope, iv: flipFirstByte(envelope.iv) }),
        },
        aad,
        validateOAuthProfilePayload,
      ),
    ).rejects.toMatchObject({ code: "decryption_failed" });

    // Flipped CT byte
    await expect(
      decryptIntegrationRowJson(
        ENV_V1,
        {
          keyVersion: "v1",
          ciphertext: JSON.stringify({ ...envelope, ct: flipFirstByte(envelope.ct) }),
        },
        aad,
        validateOAuthProfilePayload,
      ),
    ).rejects.toMatchObject({ code: "decryption_failed" });

    // Wrong envelope version
    await expect(
      decryptIntegrationRowJson(
        ENV_V1,
        {
          keyVersion: "v1",
          ciphertext: JSON.stringify({ ...envelope, v: 1 }),
        },
        aad,
        validateOAuthProfilePayload,
      ),
    ).rejects.toMatchObject({ code: "decryption_failed" });

    // Malformed JSON envelope
    await expect(
      decryptIntegrationRowJson(
        ENV_V1,
        { keyVersion: "v1", ciphertext: "{broken-json" },
        aad,
        validateOAuthProfilePayload,
      ),
    ).rejects.toMatchObject({ code: "decryption_failed" });

    // Real v1 envelope passed to v2 decryptor must fail
    const v1Encrypted = await encryptIntegrationJson(ENV_V1, sampleProfilePayload(), {
      kind: "oauth_profile",
      userId: "u1",
      profileId: "prf_1",
    });
    await expect(
      decryptIntegrationRowJson(ENV_V1, v1Encrypted, aad, validateOAuthProfilePayload),
    ).rejects.toMatchObject({ code: "decryption_failed" });

    // Decrypted non-JSON plaintext fails closed
    const badJsonRecord = await encryptIntegrationRowJson(ENV_V1, { ...sampleProfilePayload(), v: 2 }, aad);
    await expect(
      decryptIntegrationRowJson(ENV_V1, badJsonRecord, aad, validateOAuthProfilePayload),
    ).rejects.toBeInstanceOf(IntegrationCryptoError);

    // Validator rejections across all 6 payload shapes
    const invalidCases: Array<[unknown, (value: unknown) => unknown]> = [
      [{ ...sampleProfilePayload(), hasClientSecret: "yes" }, validateOAuthProfilePayload],
      [{ ...sampleProfilePayload(), name: "" }, validateOAuthProfilePayload],
      [{ ...sampleProfilePayload(), issuer: "" }, validateOAuthProfilePayload],
      [{ ...sampleProfilePayload(), clientId: "" }, validateOAuthProfilePayload],
      [{ ...sampleProfilePayload(), hasClientSecret: true, clientSecret: undefined }, validateOAuthProfilePayload],
      [{ ...sampleProfilePayload(), hasClientSecret: false, clientSecret: "secret" }, validateOAuthProfilePayload],
      [{ ...sampleProfilePayload(), v: 2 }, validateOAuthProfilePayload],
      [{ ...sampleConnectionMetadataPayload(), scopes: [123] }, validateConnectionMetadataPayload],
      [{ ...sampleTokenSecretPayload(), token: "" }, validateConnectionSecretV2Payload],
      [{ ...sampleOAuthSecretPayload(), issuer: "" }, validateConnectionSecretV2Payload],
      [{ ...sampleOAuthSecretPayload(), accessToken: "" }, validateConnectionSecretV2Payload],
      [{ ...sampleOAuthSecretPayload(), clientMode: "unknown" }, validateConnectionSecretV2Payload],
      [{ v: 1, kind: "basic", token: "abc" }, validateConnectionSecretV2Payload],
      [{ ...sampleTransactionPayload(), codeVerifier: "" }, validateOAuthTransactionV2Payload],
      [{ ...sampleTransactionPayload(), issuer: "" }, validateOAuthTransactionV2Payload],
      [{ ...sampleTransactionPayload(), redirectUri: "" }, validateOAuthTransactionV2Payload],
      [{ ...sampleTransactionPayload(), issParameterSupported: "true" }, validateOAuthTransactionV2Payload],
      [{ ...sampleTransactionPayload(), discoveryState: "not-an-object" }, validateOAuthTransactionV2Payload],
      [{ ...sampleToolPayload(), toolName: "" }, validateConnectionToolPayload],
      [{ ...sampleToolPayload(), inputSchema: [] }, validateConnectionToolPayload],
      [{ ...sampleToolPayload(), annotations: "invalid" }, validateConnectionToolPayload],
      [{ ...sampleInvocationPayload(), argumentsJson: {} }, validateExecutionInvocationPayload],
    ];
    for (const [badPayload, validator] of invalidCases) {
      expect(() => validator(badPayload)).toThrowError(IntegrationCryptoError);
      const encryptedBad = await encryptIntegrationRowJson(ENV_V1, badPayload, aad);
      await expect(
        decryptIntegrationRowJson(ENV_V1, encryptedBad, aad, validator),
      ).rejects.toMatchObject({ code: "decryption_failed" });
    }
  });

  it("rejects v1 null envelopes, short GCM ciphertexts, and supports decryptIntegrationJsonWithKeyring", async () => {
    const v1Aad = { kind: "oauth_profile" as const, userId: "u1", profileId: "prf_1" };
    await expect(
      decryptIntegrationSecret(ENV_V1, { keyVersion: "v1", ciphertext: "null" }, v1Aad),
    ).rejects.toMatchObject({ name: "IntegrationCryptoError", code: "decryption_failed" });

    const shortIv = base64UrlEncode(new Uint8Array(12).fill(1).buffer);
    const shortCt = base64UrlEncode(new Uint8Array(15).fill(2).buffer);
    await expect(
      decryptIntegrationSecret(
        ENV_V1,
        { keyVersion: "v1", ciphertext: JSON.stringify({ v: 1, iv: shortIv, ct: shortCt }) },
        v1Aad,
      ),
    ).rejects.toMatchObject({ name: "IntegrationCryptoError", code: "decryption_failed" });
    await expect(
      decryptIntegrationRowJson(
        ENV_V1,
        { keyVersion: "v1", ciphertext: JSON.stringify({ v: 2, iv: shortIv, ct: shortCt }) },
        { table: "oauth_profiles_v2", userId: "u1", profileId: "prf_1" },
        validateOAuthProfilePayload,
      ),
    ).rejects.toMatchObject({ name: "IntegrationCryptoError", code: "decryption_failed" });

    const v1Payload = { issuer: "https://accounts.google.com", clientId: "cid-v1" };
    const v1Encrypted = await encryptIntegrationJson(ENV_V1, v1Payload, v1Aad);
    const keyring = await loadIntegrationKeyring(ENV_V1_V2);
    expect(await decryptIntegrationJsonWithKeyring(keyring, v1Encrypted, v1Aad)).toEqual(v1Payload);
  });

  it("blocks ciphertext swaps across users, tables, and record IDs", async () => {
    const swapCases: Array<{
      label: string;
      source: IntegrationRowAad;
      targets: IntegrationRowAad[];
      payload: unknown;
      validator: (value: unknown) => unknown;
    }> = [
      {
        label: "oauth_profiles_v2",
        source: { table: "oauth_profiles_v2", userId: "u1", profileId: "prf_1" },
        targets: [
          { table: "oauth_profiles_v2", userId: "u2", profileId: "prf_1" },
          { table: "oauth_profiles_v2", userId: "u1", profileId: "prf_2" },
          { table: "mcp_connections_v2", userId: "u1", connectionId: "prf_1" },
        ],
        payload: sampleProfilePayload(),
        validator: validateOAuthProfilePayload,
      },
      {
        label: "mcp_connections_v2",
        source: { table: "mcp_connections_v2", userId: "u1", connectionId: "con_1" },
        targets: [
          { table: "mcp_connections_v2", userId: "u2", connectionId: "con_1" },
          { table: "mcp_connections_v2", userId: "u1", connectionId: "con_2" },
          { table: "oauth_profiles_v2", userId: "u1", profileId: "con_1" },
        ],
        payload: sampleConnectionMetadataPayload(),
        validator: validateConnectionMetadataPayload,
      },
      {
        label: "mcp_connection_secrets_v2",
        source: {
          table: "mcp_connection_secrets_v2",
          userId: "u1",
          connectionId: "con_1",
          grantId: "grt_1",
        },
        targets: [
          {
            table: "mcp_connection_secrets_v2",
            userId: "u2",
            connectionId: "con_1",
            grantId: "grt_1",
          },
          {
            table: "mcp_connection_secrets_v2",
            userId: "u1",
            connectionId: "con_2",
            grantId: "grt_1",
          },
          {
            table: "mcp_connection_secrets_v2",
            userId: "u1",
            connectionId: "con_1",
            grantId: "grt_2",
          },
        ],
        payload: sampleTokenSecretPayload(),
        validator: validateConnectionSecretV2Payload,
      },
      {
        label: "mcp_oauth_transactions_v2",
        source: {
          table: "mcp_oauth_transactions_v2",
          userId: "u1",
          connectionId: "con_1",
          transactionId: "tx_1",
        },
        targets: [
          {
            table: "mcp_oauth_transactions_v2",
            userId: "u2",
            connectionId: "con_1",
            transactionId: "tx_1",
          },
          {
            table: "mcp_oauth_transactions_v2",
            userId: "u1",
            connectionId: "con_2",
            transactionId: "tx_1",
          },
          {
            table: "mcp_oauth_transactions_v2",
            userId: "u1",
            connectionId: "con_1",
            transactionId: "tx_2",
          },
        ],
        payload: sampleTransactionPayload(),
        validator: validateOAuthTransactionV2Payload,
      },
      {
        label: "mcp_connection_tools_v2",
        source: {
          table: "mcp_connection_tools_v2",
          userId: "u1",
          connectionId: "con_1",
          toolId: "tol_1",
        },
        targets: [
          {
            table: "mcp_connection_tools_v2",
            userId: "u2",
            connectionId: "con_1",
            toolId: "tol_1",
          },
          {
            table: "mcp_connection_tools_v2",
            userId: "u1",
            connectionId: "con_2",
            toolId: "tol_1",
          },
          {
            table: "mcp_connection_tools_v2",
            userId: "u1",
            connectionId: "con_1",
            toolId: "tol_2",
          },
        ],
        payload: sampleToolPayload(),
        validator: validateConnectionToolPayload,
      },
      {
        label: "mcp_execution_invocations_v2",
        source: { table: "mcp_execution_invocations_v2", userId: "u1", invocationId: "inv_1" },
        targets: [
          { table: "mcp_execution_invocations_v2", userId: "u2", invocationId: "inv_1" },
          { table: "mcp_execution_invocations_v2", userId: "u1", invocationId: "inv_2" },
          { table: "oauth_profiles_v2", userId: "u1", profileId: "inv_1" },
        ],
        payload: sampleInvocationPayload(),
        validator: validateExecutionInvocationPayload,
      },
    ];

    for (const swap of swapCases) {
      const encrypted = await encryptIntegrationRowJson(ENV_V1, swap.payload, swap.source);
      for (const target of swap.targets) {
        await expect(
          decryptIntegrationRowJson(ENV_V1, encrypted, target, swap.validator),
          `${swap.label} swap to ${JSON.stringify(target)}`,
        ).rejects.toMatchObject({ code: "decryption_failed" });
      }
    }
  });
});

describe("WKR-096 D1 migration 0022_mcp_encrypted_schema.sql", () => {
  let db: D1Database;
  let dispose: () => Promise<void>;

  beforeAll(async () => {
    ({ db, dispose } = await createMockD1());
  });

  afterAll(async () => {
    await dispose();
  });

  beforeEach(async () => {
    await resetMockD1(db);
  });

  async function seedUser(sub: string): Promise<string> {
    const user = await upsertUserByGoogleSub(db, {
      googleSub: sub,
      email: `${sub}@example.com`,
      nowIso: NOW_ISO,
    });
    return user.user_id;
  }

  async function seedFullGraph(userId: string, suffix: string) {
    const profileId = `prf_${suffix}`;
    const connId = `con_${suffix}`;
    const grantId = `grt_${suffix}`;
    const txId = `tx_${suffix}`;
    const toolId = `tol_${suffix}`;
    const invId = `inv_${suffix}`;
    const approvalId = `apr_${suffix}`;

    await db
      .prepare(
        `INSERT INTO oauth_profiles_v2 (
           id, user_id, credentials_key_version, credentials_ciphertext, created_at, updated_at
         ) VALUES (?, ?, 'v1', '{"v":2,"iv":"a","ct":"b"}', ?, ?)`,
      )
      .bind(profileId, userId, NOW_ISO, NOW_ISO)
      .run();

    await db
      .prepare(
        `INSERT INTO mcp_connections_v2 (
           id, user_id, auth_mode, status, enabled, oauth_profile_id, active_grant_id,
           catalog_revision, catalog_fetched_at, metadata_key_version, metadata_ciphertext,
           created_at, updated_at
         ) VALUES (?, ?, 'oauth', 'connected', 1, ?, ?, 1, ?, 'v1', '{"v":2,"iv":"a","ct":"b"}', ?, ?)`,
      )
      .bind(connId, userId, profileId, grantId, NOW_ISO, NOW_ISO, NOW_ISO)
      .run();

    await db
      .prepare(
        `INSERT INTO mcp_connection_secrets_v2 (
           grant_id, connection_id, user_id, kind, key_version, ciphertext,
           expires_at, revoked_at, created_at, updated_at
         ) VALUES (?, ?, ?, 'oauth', 'v1', '{"v":2,"iv":"a","ct":"b"}', ?, NULL, ?, ?)`,
      )
      .bind(grantId, connId, userId, LATER_ISO, NOW_ISO, NOW_ISO)
      .run();

    await db
      .prepare(
        `INSERT INTO mcp_oauth_transactions_v2 (
           id, user_id, session_id, connection_id, state_hash, key_version,
           pkce_ciphertext, expires_at, consumed_at, created_at
         ) VALUES (?, ?, 'sess_1', ?, ?, 'v1', '{"v":2,"iv":"a","ct":"b"}', ?, NULL, ?)`,
      )
      .bind(txId, userId, connId, `hash_${suffix}`, LATER_ISO, NOW_ISO)
      .run();

    await db
      .prepare(
        `INSERT INTO mcp_connection_tools_v2 (
           tool_id, user_id, connection_id, material_hash, catalog_revision,
           permission, present_in_catalog, key_version, tool_ciphertext, updated_at
         ) VALUES (?, ?, ?, 'mat_1', 1, 'ask', 1, 'v1', '{"v":2,"iv":"a","ct":"b"}', ?)`,
      )
      .bind(toolId, userId, connId, NOW_ISO)
      .run();

    await db
      .prepare(
        `INSERT INTO mcp_grant_rotations_v2 (
           user_id, connection_id, old_grant_id, new_grant_id, created_at
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(userId, connId, `old_${suffix}`, grantId, NOW_ISO)
      .run();

    await db
      .prepare(
        `INSERT INTO mcp_execution_invocations_v2 (
           invocation_id, user_id, client_capture_id, step_key, connection_id,
           grant_id, catalog_revision, tool_id, material_hash, is_read_only,
           local_approved, approval_id, status, key_version, payload_ciphertext,
           created_at, updated_at
         ) VALUES (?, ?, 'cap_1', ?, ?, ?, 1, ?, 'mat_1', 0, 0, ?, 'pending_approval', 'v1', '{"v":2,"iv":"a","ct":"b"}', ?, ?)`,
      )
      .bind(invId, userId, `step_${suffix}`, connId, grantId, toolId, approvalId, NOW_ISO, NOW_ISO)
      .run();

    await db
      .prepare(
        `INSERT INTO mcp_invocation_approvals_v2 (
           user_id, client_capture_id, approval_id, invocation_id, created_at
         ) VALUES (?, 'cap_1', ?, ?, ?)`,
      )
      .bind(userId, approvalId, invId, NOW_ISO)
      .run();

    return { profileId, connId, grantId, txId, toolId, invId, approvalId };
  }

  it("is strictly additive and keeps legacy v1 tables intact", async () => {
    const { results } = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all<{ name: string }>();
    const names = new Set(results.map((r) => r.name));
    for (const legacy of [
      "oauth_profiles",
      "mcp_connections",
      "mcp_connection_secrets",
      "mcp_oauth_transactions",
      "mcp_connection_tools",
      "mcp_execution_invocations",
      "mcp_invocation_approvals",
      "mcp_grant_rotations",
    ]) {
      expect(names.has(legacy)).toBe(true);
    }
    for (const v2 of [
      "oauth_profiles_v2",
      "mcp_connections_v2",
      "mcp_connection_secrets_v2",
      "mcp_oauth_transactions_v2",
      "mcp_connection_tools_v2",
      "mcp_execution_invocations_v2",
      "mcp_invocation_approvals_v2",
      "mcp_grant_rotations_v2",
      "mcp_encryption_migration_state",
    ]) {
      expect(names.has(v2)).toBe(true);
    }
  });

  it("omits plaintext sensitive columns from all 6 encrypted v2 tables", async () => {
    const forbiddenByTable: Record<string, string[]> = {
      oauth_profiles_v2: ["name", "issuer", "client_id_masked", "has_client_secret"],
      mcp_connections_v2: [
        "name",
        "endpoint_url",
        "endpoint_host",
        "issuer",
        "authorization_url",
        "token_url",
        "registration_endpoint",
        "scopes_json",
        "custom_header_name",
        "protocol_version",
        "last_error",
      ],
      mcp_connection_secrets_v2: ["issuer", "scopes"],
      mcp_oauth_transactions_v2: ["issuer", "redirect_uri", "scopes"],
      mcp_connection_tools_v2: [
        "tool_name",
        "title",
        "description",
        "input_schema_json",
        "annotations_json",
      ],
      mcp_execution_invocations_v2: [
        "connection_name",
        "tool_name",
        "arguments_json",
        "elicitation_json",
        "result_json",
        "error_code",
        "error_message",
      ],
    };

    for (const [table, forbidden] of Object.entries(forbiddenByTable)) {
      const cols = await tableColumns(db, table);
      for (const col of forbidden) {
        expect(cols, `${table}.${col} should not exist`).not.toContain(col);
      }
    }
  });

  it("passes foreign_key_check and enforces RESTRICT, CASCADE, and user CASCADE", async () => {
    const userId = await seedUser("fk-user");
    const ids = await seedFullGraph(userId, "1");

    const fkCheck = await db.prepare("PRAGMA foreign_key_check").all();
    expect(fkCheck.results).toEqual([]);

    // ON DELETE RESTRICT on oauth_profiles_v2 referenced by mcp_connections_v2
    await expect(
      db.prepare("DELETE FROM oauth_profiles_v2 WHERE id = ?").bind(ids.profileId).run(),
    ).rejects.toThrow();

    // Deleting invocation cascades to mcp_invocation_approvals_v2
    await db
      .prepare("DELETE FROM mcp_execution_invocations_v2 WHERE invocation_id = ?")
      .bind(ids.invId)
      .run();
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM mcp_invocation_approvals_v2").first<{ n: number }>(),
    ).toEqual({ n: 0 });

    // Deleting connection cascades to secrets, transactions, tools, and grant_rotations
    await db.prepare("DELETE FROM mcp_connections_v2 WHERE id = ?").bind(ids.connId).run();
    for (const child of [
      "mcp_connection_secrets_v2",
      "mcp_oauth_transactions_v2",
      "mcp_connection_tools_v2",
      "mcp_grant_rotations_v2",
    ]) {
      expect(
        await db.prepare(`SELECT COUNT(*) AS n FROM ${child}`).first<{ n: number }>(),
        `${child} should cascade on connection delete`,
      ).toEqual({ n: 0 });
    }

    // Now profile delete succeeds
    await db.prepare("DELETE FROM oauth_profiles_v2 WHERE id = ?").bind(ids.profileId).run();
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM oauth_profiles_v2").first<{ n: number }>(),
    ).toEqual({ n: 0 });

    // Deleting user cascades across all 8 v2 tables
    const user2 = await seedUser("cascade-user");
    await seedFullGraph(user2, "2");
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(user2).run();
    for (const table of [
      "oauth_profiles_v2",
      "mcp_connections_v2",
      "mcp_connection_secrets_v2",
      "mcp_oauth_transactions_v2",
      "mcp_connection_tools_v2",
      "mcp_grant_rotations_v2",
      "mcp_execution_invocations_v2",
      "mcp_invocation_approvals_v2",
    ]) {
      expect(
        await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>(),
        `${table} should cascade on user delete`,
      ).toEqual({ n: 0 });
    }
  });

  it("enforces UNIQUE(tool_id) and partial unique index on approval_id", async () => {
    const user1 = await seedUser("uniq-u1");
    const user2 = await seedUser("uniq-u2");
    const g1 = await seedFullGraph(user1, "u1");
    const g2 = await seedFullGraph(user2, "u2");

    // Duplicate opaque tool_id across users/connections is rejected
    await expect(
      db
        .prepare(
          `INSERT INTO mcp_connection_tools_v2 (
             tool_id, user_id, connection_id, material_hash, catalog_revision,
             permission, present_in_catalog, key_version, tool_ciphertext, updated_at
           ) VALUES (?, ?, ?, 'mat_2', 1, 'ask', 1, 'v1', '{"v":2,"iv":"a","ct":"b"}', ?)`,
        )
        .bind(g1.toolId, user2, g2.connId, NOW_ISO)
        .run(),
    ).rejects.toThrow();

    // Multiple NULL approval_ids are allowed
    for (const step of ["null_a", "null_b"]) {
      await db
        .prepare(
          `INSERT INTO mcp_execution_invocations_v2 (
             invocation_id, user_id, client_capture_id, step_key, connection_id,
             grant_id, catalog_revision, tool_id, material_hash, is_read_only,
             local_approved, approval_id, status, key_version, payload_ciphertext,
             created_at, updated_at
           ) VALUES (?, ?, 'cap_1', ?, ?, NULL, 1, ?, 'mat_1', 1, 0, NULL, 'completed', 'v1', '{"v":2,"iv":"a","ct":"b"}', ?, ?)`,
        )
        .bind(`inv_${step}`, user1, step, g1.connId, g1.toolId, NOW_ISO, NOW_ISO)
        .run();
    }

    // Duplicate non-NULL approval_id is rejected
    await expect(
      db
        .prepare(
          `INSERT INTO mcp_execution_invocations_v2 (
             invocation_id, user_id, client_capture_id, step_key, connection_id,
             grant_id, catalog_revision, tool_id, material_hash, is_read_only,
             local_approved, approval_id, status, key_version, payload_ciphertext,
             created_at, updated_at
           ) VALUES ('inv_dup_apr', ?, 'cap_1', 'step_dup', ?, NULL, 1, ?, 'mat_1', 0, 0, ?, 'pending_approval', 'v1', '{"v":2,"iv":"a","ct":"b"}', ?, ?)`,
        )
        .bind(user1, g1.connId, g1.toolId, g1.approvalId, NOW_ISO, NOW_ISO)
        .run(),
    ).rejects.toThrow();
  });

  it("enforces CHECK constraints across v2 tables and migration state singleton", async () => {
    const userId = await seedUser("chk-user");
    const ids = await seedFullGraph(userId, "chk");

    // mcp_grant_rotations_v2 old_grant_id != new_grant_id
    await expect(
      db
        .prepare(
          `INSERT INTO mcp_grant_rotations_v2 (
             user_id, connection_id, old_grant_id, new_grant_id, created_at
           ) VALUES (?, ?, 'same_g', 'same_g', ?)`,
        )
        .bind(userId, ids.connId, NOW_ISO)
        .run(),
    ).rejects.toThrow();

    // mcp_connections_v2 invalid auth_mode & status
    await expect(
      db
        .prepare(
          `INSERT INTO mcp_connections_v2 (
             id, user_id, auth_mode, status, enabled, metadata_key_version,
             metadata_ciphertext, created_at, updated_at
           ) VALUES ('bad_auth', ?, 'basic', 'connected', 1, 'v1', '{}', ?, ?)`,
        )
        .bind(userId, NOW_ISO, NOW_ISO)
        .run(),
    ).rejects.toThrow();
    await expect(
      db
        .prepare(
          `INSERT INTO mcp_connections_v2 (
             id, user_id, auth_mode, status, enabled, metadata_key_version,
             metadata_ciphertext, created_at, updated_at
           ) VALUES ('bad_status', ?, 'none', 'unknown', 1, 'v1', '{}', ?, ?)`,
        )
        .bind(userId, NOW_ISO, NOW_ISO)
        .run(),
    ).rejects.toThrow();

    // mcp_connection_secrets_v2 invalid kind
    await expect(
      db
        .prepare(
          `INSERT INTO mcp_connection_secrets_v2 (
             grant_id, connection_id, user_id, kind, key_version, ciphertext, created_at, updated_at
           ) VALUES ('bad_kind', ?, ?, 'basic', 'v1', '{}', ?, ?)`,
        )
        .bind(ids.connId, userId, NOW_ISO, NOW_ISO)
        .run(),
    ).rejects.toThrow();

    // mcp_connection_tools_v2 invalid permission
    await expect(
      db
        .prepare(
          `INSERT INTO mcp_connection_tools_v2 (
             tool_id, user_id, connection_id, material_hash, catalog_revision,
             permission, present_in_catalog, key_version, tool_ciphertext, updated_at
           ) VALUES ('tol_bad_perm', ?, ?, 'mat', 1, 'always', 1, 'v1', '{}', ?)`,
        )
        .bind(userId, ids.connId, NOW_ISO)
        .run(),
    ).rejects.toThrow();

    // mcp_execution_invocations_v2 invalid status
    await expect(
      db
        .prepare(
          `INSERT INTO mcp_execution_invocations_v2 (
             invocation_id, user_id, client_capture_id, step_key, connection_id,
             catalog_revision, tool_id, material_hash, status, key_version,
             payload_ciphertext, created_at, updated_at
           ) VALUES ('inv_bad_status', ?, 'cap', 'step', ?, 1, 'tol', 'mat', 'running', 'v1', '{}', ?, ?)`,
        )
        .bind(userId, ids.connId, NOW_ISO, NOW_ISO)
        .run(),
    ).rejects.toThrow();

    // mcp_encryption_migration_state singleton id = 1 and valid status
    await db
      .prepare(
        `INSERT INTO mcp_encryption_migration_state (id, status, updated_at) VALUES (1, 'pending', ?)`,
      )
      .bind(NOW_ISO)
      .run();
    await expect(
      db
        .prepare(
          `INSERT INTO mcp_encryption_migration_state (id, status, updated_at) VALUES (2, 'pending', ?)`,
        )
        .bind(NOW_ISO)
        .run(),
    ).rejects.toThrow();
    await expect(
      db
        .prepare(
          `UPDATE mcp_encryption_migration_state SET status = 'invalid' WHERE id = 1`,
        )
        .run(),
    ).rejects.toThrow();
  });
});
