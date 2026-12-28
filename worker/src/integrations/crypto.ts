import type {
  EncryptedRowEnvelope,
  EncryptedSecretEnvelope,
  EncryptedSecretRecord,
  IntegrationCryptoEnv,
  IntegrationCryptoErrorCode,
  IntegrationKeyring,
  IntegrationRowAad,
  IntegrationSecretAad,
  McpConnectionMetadataPayload,
  McpConnectionSecretV2Payload,
  McpConnectionToolEncryptedPayload,
  McpExecutionInvocationEncryptedPayload,
  McpOAuthClientMode,
  McpOAuthTransactionV2Payload,
  OAuthProfileEncryptedPayload,
} from "../types/integrations";
import { base64UrlDecode, base64UrlEncode } from "../utils/base64";

const KEY_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/_-]+=*$/;
const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const DEFAULT_KEY_VERSION = "v1";
const AAD_DOMAIN = "wearos-mcp-v1";
const AAD_DOMAIN_V2 = "wearos-mcp-v2";
const OAUTH_CLIENT_MODES = new Set<McpOAuthClientMode>(["cimd", "dcr", "profile", "manual"]);

const rawKeyBytesCache = new WeakMap<CryptoKey, Uint8Array>();

export class IntegrationCryptoError extends Error {
  constructor(
    public readonly code: IntegrationCryptoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "IntegrationCryptoError";
  }
}

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function decodeKeyBytes(rawKey: string): Uint8Array<ArrayBuffer> {
  const trimmed = rawKey.trim();
  if (!trimmed || !BASE64_PATTERN.test(trimmed)) {
    throw new IntegrationCryptoError(
      "invalid_encryption_key",
      "Integration encryption key must be valid base64 or base64url",
    );
  }
  const eqIndex = trimmed.indexOf("=");
  if (eqIndex !== -1) {
    const padding = trimmed.slice(eqIndex);
    if (!/^=+$/.test(padding) || padding.length > 2 || trimmed.length % 4 !== 0) {
      throw new IntegrationCryptoError(
        "invalid_encryption_key",
        "Integration encryption key has malformed base64 padding",
      );
    }
  }
  const unpadded = trimmed.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) {
    throw new IntegrationCryptoError(
      "invalid_encryption_key",
      "Integration encryption key has invalid base64 length",
    );
  }

  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = base64UrlDecode(unpadded);
  } catch {
    throw new IntegrationCryptoError(
      "invalid_encryption_key",
      "Integration encryption key could not be decoded",
    );
  }
  if (bytes.byteLength !== AES_KEY_BYTES) {
    throw new IntegrationCryptoError(
      "invalid_encryption_key",
      `Integration encryption key must decode to ${AES_KEY_BYTES} bytes`,
    );
  }
  return bytes;
}

async function importAesKey(bytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const key = await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  rawKeyBytesCache.set(key, bytes);
  return key;
}

function parseVersionedEntry(entry: string): { version: string; keyMaterial: string } {
  const colonIndex = entry.indexOf(":");
  if (colonIndex <= 0 || colonIndex === entry.length - 1) {
    throw new IntegrationCryptoError(
      "invalid_encryption_key",
      "Integration keyring entries must use version:base64 format",
    );
  }
  const version = entry.slice(0, colonIndex).trim();
  const keyMaterial = entry.slice(colonIndex + 1).trim();
  if (!KEY_VERSION_PATTERN.test(version)) {
    throw new IntegrationCryptoError(
      "invalid_encryption_key",
      "Integration encryption key version contains invalid characters",
    );
  }
  return { version, keyMaterial };
}

async function addKeyEntry(
  keys: Map<string, CryptoKey>,
  version: string,
  keyMaterial: string,
): Promise<void> {
  const bytes = decodeKeyBytes(keyMaterial);
  const existing = keys.get(version);
  if (existing) {
    const existingBytes = rawKeyBytesCache.get(existing);
    if (!existingBytes || !constantTimeEqualBytes(existingBytes, bytes)) {
      throw new IntegrationCryptoError(
        "invalid_encryption_key",
        `Conflicting key material configured for version "${version}"`,
      );
    }
    return;
  }
  keys.set(version, await importAesKey(bytes));
}

function buildAadBytes(keyVersion: string, aad: IntegrationSecretAad): Uint8Array<ArrayBuffer> {
  const tuple =
    aad.kind === "oauth_profile"
      ? [AAD_DOMAIN, keyVersion, aad.kind, aad.userId, aad.profileId]
      : aad.kind === "connection_grant"
        ? [AAD_DOMAIN, keyVersion, aad.kind, aad.userId, aad.connectionId, aad.grantId]
        : [AAD_DOMAIN, keyVersion, aad.kind, aad.userId, aad.transactionId, aad.connectionId];
  const encoded = new TextEncoder().encode(JSON.stringify(tuple));
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

/**
 * Loads and validates versioned AES-256-GCM keys from Worker environment bindings.
 *
 * Rotation procedure:
 * 1. Start with `INTEGRATION_ENCRYPTION_KEY=<base64-32-bytes>` (registered as `v1`).
 * 2. Set `INTEGRATION_ENCRYPTION_KEYS=v1:<old>,v2:<new>` — the last entry (`v2`) becomes active
 *    for new encryptions and takes precedence over `INTEGRATION_ENCRYPTION_KEY`, which stays
 *    readable in the decrypt keyring as long as its bytes do not conflict with the same version.
 * 3. Re-encrypt rows flagged by `needsIntegrationReencryption()`, then remove `v1`.
 */
export async function loadIntegrationKeyring(
  env: IntegrationCryptoEnv,
): Promise<IntegrationKeyring> {
  const keys = new Map<string, CryptoKey>();
  let activeVersion: string | undefined;

  const singleRaw = env.INTEGRATION_ENCRYPTION_KEY?.trim();
  if (singleRaw) {
    const { version, keyMaterial } = singleRaw.includes(":")
      ? parseVersionedEntry(singleRaw)
      : { version: DEFAULT_KEY_VERSION, keyMaterial: singleRaw };
    await addKeyEntry(keys, version, keyMaterial);
    activeVersion = version;
  }

  const keyringRaw = env.INTEGRATION_ENCRYPTION_KEYS?.trim();
  if (keyringRaw) {
    const seenInKeyring = new Set<string>();
    const entries = keyringRaw.split(",");
    for (const rawEntry of entries) {
      const entry = rawEntry.trim();
      if (!entry) {
        throw new IntegrationCryptoError(
          "invalid_encryption_key",
          "INTEGRATION_ENCRYPTION_KEYS must not contain empty entries",
        );
      }
      const { version, keyMaterial } = parseVersionedEntry(entry);
      if (seenInKeyring.has(version)) {
        throw new IntegrationCryptoError(
          "invalid_encryption_key",
          `Duplicate integration encryption key version "${version}"`,
        );
      }
      seenInKeyring.add(version);
      await addKeyEntry(keys, version, keyMaterial);
      activeVersion = version;
    }
  }

  if (!activeVersion || keys.size === 0) {
    throw new IntegrationCryptoError(
      "missing_encryption_key",
      "Integration encryption key is not configured",
    );
  }

  return { activeVersion, keys };
}

/** Encrypts plaintext secret material using AES-256-GCM with key versioning and AAD binding. */
export async function encryptIntegrationSecret(
  env: IntegrationCryptoEnv,
  plaintext: string,
  aad: IntegrationSecretAad,
): Promise<EncryptedSecretRecord> {
  const keyring = await loadIntegrationKeyring(env);
  const key = keyring.keys.get(keyring.activeVersion);
  if (!key) {
    throw new IntegrationCryptoError(
      "unknown_key_version",
      "Active integration encryption key could not be loaded",
    );
  }

  const iv = new Uint8Array(new ArrayBuffer(GCM_IV_BYTES));
  crypto.getRandomValues(iv);
  const additionalData = buildAadBytes(keyring.activeVersion, aad);
  const encodedPlaintext = new TextEncoder().encode(plaintext);

  const ciphertextBuffer = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    key,
    encodedPlaintext,
  );

  const envelope: EncryptedSecretEnvelope = {
    v: 1,
    iv: base64UrlEncode(iv.buffer),
    ct: base64UrlEncode(ciphertextBuffer),
  };

  return {
    keyVersion: keyring.activeVersion,
    ciphertext: JSON.stringify(envelope),
  };
}

async function decryptIntegrationSecretWithKeyring(
  keyring: IntegrationKeyring,
  encrypted: EncryptedSecretRecord,
  aad: IntegrationSecretAad,
): Promise<string> {
  const key = keyring.keys.get(encrypted.keyVersion);
  if (!key) {
    throw new IntegrationCryptoError(
      "unknown_key_version",
      `Integration encryption key version "${encrypted.keyVersion}" is unavailable`,
    );
  }

  let parsed: Partial<EncryptedSecretEnvelope>;
  try {
    parsed = JSON.parse(encrypted.ciphertext) as Partial<EncryptedSecretEnvelope>;
  } catch {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Encrypted integration credential envelope is malformed",
    );
  }

  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    typeof parsed.iv !== "string" ||
    typeof parsed.ct !== "string" ||
    !parsed.iv ||
    !parsed.ct ||
    !BASE64_PATTERN.test(parsed.iv) ||
    !BASE64_PATTERN.test(parsed.ct)
  ) {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Encrypted integration credential envelope is invalid",
    );
  }

  let iv: Uint8Array<ArrayBuffer>;
  let ciphertext: Uint8Array<ArrayBuffer>;
  try {
    iv = base64UrlDecode(parsed.iv);
    ciphertext = base64UrlDecode(parsed.ct);
  } catch {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Encrypted integration credential could not be decoded",
    );
  }

  if (iv.byteLength !== GCM_IV_BYTES || ciphertext.byteLength < GCM_TAG_BYTES) {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Encrypted integration credential payload has invalid dimensions",
    );
  }

  const additionalData = buildAadBytes(encrypted.keyVersion, aad);
  try {
    const plaintextBuffer = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData },
      key,
      ciphertext,
    );
    return new TextDecoder().decode(plaintextBuffer);
  } catch {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Failed to decrypt integration credential",
    );
  }
}

/** Decrypts versioned AES-256-GCM secret material, failing closed on key mismatch or AAD tampering. */
export async function decryptIntegrationSecret(
  env: IntegrationCryptoEnv,
  encrypted: EncryptedSecretRecord,
  aad: IntegrationSecretAad,
): Promise<string> {
  const keyring = await loadIntegrationKeyring(env);
  return decryptIntegrationSecretWithKeyring(keyring, encrypted, aad);
}

/** Encrypts a JSON-serializable secret payload with AES-256-GCM and AAD binding. */
export async function encryptIntegrationJson<T>(
  env: IntegrationCryptoEnv,
  payload: T,
  aad: IntegrationSecretAad,
): Promise<EncryptedSecretRecord> {
  return encryptIntegrationSecret(env, JSON.stringify(payload), aad);
}

/** Decrypts and parses a v1 JSON secret payload using a pre-loaded keyring and AAD binding. */
export async function decryptIntegrationJsonWithKeyring<T>(
  keyring: IntegrationKeyring,
  encrypted: EncryptedSecretRecord,
  aad: IntegrationSecretAad,
): Promise<T> {
  const raw = await decryptIntegrationSecretWithKeyring(keyring, encrypted, aad);
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Decrypted integration credential payload is malformed",
    );
  }
}

/** Decrypts and parses a JSON secret payload with AES-256-GCM and AAD binding. */
export async function decryptIntegrationJson<T>(
  env: IntegrationCryptoEnv,
  encrypted: EncryptedSecretRecord,
  aad: IntegrationSecretAad,
): Promise<T> {
  const keyring = await loadIntegrationKeyring(env);
  return decryptIntegrationJsonWithKeyring<T>(keyring, encrypted, aad);
}

/** Returns true when a stored secret uses an older encryption key version than the active key. */
export async function needsIntegrationReencryption(
  env: IntegrationCryptoEnv,
  keyVersion: string,
): Promise<boolean> {
  const keyring = await loadIntegrationKeyring(env);
  return keyVersion !== keyring.activeVersion;
}

/** Returns the active encryption key version and all loaded keyring versions. */
export async function getIntegrationKeyVersions(
  env: IntegrationCryptoEnv,
): Promise<{ activeVersion: string; versions: string[] }> {
  const keyring = await loadIntegrationKeyring(env);
  return {
    activeVersion: keyring.activeVersion,
    versions: Array.from(keyring.keys.keys()),
  };
}

/** Generates an opaque server-side identifier for a remote MCP tool. */
export function createOpaqueToolId(): string {
  return `tol_${crypto.randomUUID()}`;
}

function buildRowAadBytes(keyVersion: string, aad: IntegrationRowAad): Uint8Array<ArrayBuffer> {
  let tuple: string[];
  switch (aad.table) {
    case "oauth_profiles_v2":
      tuple = [AAD_DOMAIN_V2, keyVersion, aad.table, aad.userId, aad.profileId];
      break;
    case "mcp_connections_v2":
      tuple = [AAD_DOMAIN_V2, keyVersion, aad.table, aad.userId, aad.connectionId];
      break;
    case "mcp_connection_secrets_v2":
      tuple = [AAD_DOMAIN_V2, keyVersion, aad.table, aad.userId, aad.connectionId, aad.grantId];
      break;
    case "mcp_oauth_transactions_v2":
      tuple = [
        AAD_DOMAIN_V2,
        keyVersion,
        aad.table,
        aad.userId,
        aad.connectionId,
        aad.transactionId,
      ];
      break;
    case "mcp_connection_tools_v2":
      tuple = [AAD_DOMAIN_V2, keyVersion, aad.table, aad.userId, aad.connectionId, aad.toolId];
      break;
    case "mcp_execution_invocations_v2":
      tuple = [AAD_DOMAIN_V2, keyVersion, aad.table, aad.userId, aad.invocationId];
      break;
  }
  const encoded = new TextEncoder().encode(JSON.stringify(tuple));
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

/** Encrypts a v2 row payload using a pre-loaded keyring, AES-256-GCM, and table/record AAD. */
export async function encryptIntegrationRowJsonWithKeyring<T>(
  keyring: IntegrationKeyring,
  payload: T,
  aad: IntegrationRowAad,
): Promise<EncryptedSecretRecord> {
  const key = keyring.keys.get(keyring.activeVersion);
  if (!key) {
    throw new IntegrationCryptoError(
      "unknown_key_version",
      "Active integration encryption key could not be loaded",
    );
  }

  const iv = new Uint8Array(new ArrayBuffer(GCM_IV_BYTES));
  crypto.getRandomValues(iv);
  const additionalData = buildRowAadBytes(keyring.activeVersion, aad);
  const encodedPlaintext = new TextEncoder().encode(JSON.stringify(payload));

  const ciphertextBuffer = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    key,
    encodedPlaintext,
  );

  const envelope: EncryptedRowEnvelope = {
    v: 2,
    iv: base64UrlEncode(iv.buffer),
    ct: base64UrlEncode(ciphertextBuffer),
  };

  return {
    keyVersion: keyring.activeVersion,
    ciphertext: JSON.stringify(envelope),
  };
}

/** Decrypts and validates a v2 row payload using a pre-loaded keyring and table/record AAD. */
export async function decryptIntegrationRowJsonWithKeyring<T>(
  keyring: IntegrationKeyring,
  encrypted: EncryptedSecretRecord,
  aad: IntegrationRowAad,
  validator: (value: unknown) => T,
): Promise<T> {
  const key = keyring.keys.get(encrypted.keyVersion);
  if (!key) {
    throw new IntegrationCryptoError(
      "unknown_key_version",
      `Integration encryption key version "${encrypted.keyVersion}" is unavailable`,
    );
  }

  let parsed: Partial<EncryptedRowEnvelope>;
  try {
    parsed = JSON.parse(encrypted.ciphertext) as Partial<EncryptedRowEnvelope>;
  } catch {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Encrypted integration row envelope is malformed",
    );
  }

  if (
    !isRecord(parsed) ||
    parsed.v !== 2 ||
    typeof parsed.iv !== "string" ||
    typeof parsed.ct !== "string" ||
    !parsed.iv ||
    !parsed.ct ||
    !BASE64_PATTERN.test(parsed.iv) ||
    !BASE64_PATTERN.test(parsed.ct)
  ) {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Encrypted integration row envelope is invalid",
    );
  }

  let iv: Uint8Array<ArrayBuffer>;
  let ciphertext: Uint8Array<ArrayBuffer>;
  try {
    iv = base64UrlDecode(parsed.iv);
    ciphertext = base64UrlDecode(parsed.ct);
  } catch {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Encrypted integration row payload could not be decoded",
    );
  }

  if (iv.byteLength !== GCM_IV_BYTES || ciphertext.byteLength < GCM_TAG_BYTES) {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Encrypted integration row payload has invalid dimensions",
    );
  }

  const additionalData = buildRowAadBytes(encrypted.keyVersion, aad);
  let raw: string;
  try {
    const plaintextBuffer = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData },
      key,
      ciphertext,
    );
    raw = new TextDecoder().decode(plaintextBuffer);
  } catch {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Failed to decrypt integration row payload",
    );
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Decrypted integration row payload is malformed",
    );
  }

  return validator(decoded);
}

/** Encrypts a v2 row payload with AES-256-GCM and table/record AAD binding. */
export async function encryptIntegrationRowJson<T>(
  env: IntegrationCryptoEnv,
  payload: T,
  aad: IntegrationRowAad,
): Promise<EncryptedSecretRecord> {
  const keyring = await loadIntegrationKeyring(env);
  return encryptIntegrationRowJsonWithKeyring(keyring, payload, aad);
}

/** Decrypts and validates a v2 row payload with AES-256-GCM and table/record AAD binding. */
export async function decryptIntegrationRowJson<T>(
  env: IntegrationCryptoEnv,
  encrypted: EncryptedSecretRecord,
  aad: IntegrationRowAad,
  validator: (value: unknown) => T,
): Promise<T> {
  const keyring = await loadIntegrationKeyring(env);
  return decryptIntegrationRowJsonWithKeyring(keyring, encrypted, aad, validator);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failPayloadValidation(context: string): never {
  throw new IntegrationCryptoError(
    "decryption_failed",
    `Decrypted ${context} payload failed validation`,
  );
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isOptionalClientMode(value: unknown): value is McpOAuthClientMode | undefined {
  return (
    value === undefined ||
    (typeof value === "string" && OAUTH_CLIENT_MODES.has(value as McpOAuthClientMode))
  );
}

/** Validates a decrypted `oauth_profiles_v2` payload. */
export function validateOAuthProfilePayload(value: unknown): OAuthProfileEncryptedPayload {
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    typeof value.name !== "string" ||
    value.name.length === 0 ||
    typeof value.issuer !== "string" ||
    value.issuer.length === 0 ||
    typeof value.clientIdMasked !== "string" ||
    typeof value.hasClientSecret !== "boolean" ||
    typeof value.clientId !== "string" ||
    value.clientId.length === 0 ||
    !isOptionalString(value.clientSecret) ||
    value.hasClientSecret !== Boolean(value.clientSecret)
  ) {
    failPayloadValidation("oauth_profiles_v2");
  }
  return value as OAuthProfileEncryptedPayload;
}

/** Validates a decrypted `mcp_connections_v2` metadata payload. */
export function validateConnectionMetadataPayload(value: unknown): McpConnectionMetadataPayload {
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    typeof value.name !== "string" ||
    typeof value.endpointUrl !== "string" ||
    typeof value.endpointHost !== "string" ||
    !isNullableString(value.issuer) ||
    !isNullableString(value.authorizationUrl) ||
    !isNullableString(value.tokenUrl) ||
    !isNullableString(value.registrationEndpoint) ||
    !isStringArray(value.scopes) ||
    !isNullableString(value.customHeaderName) ||
    !isNullableString(value.protocolVersion) ||
    !isNullableString(value.lastError)
  ) {
    failPayloadValidation("mcp_connections_v2");
  }
  return value as McpConnectionMetadataPayload;
}

/** Validates a decrypted `mcp_connection_secrets_v2` payload. */
export function validateConnectionSecretV2Payload(value: unknown): McpConnectionSecretV2Payload {
  if (!isRecord(value) || value.v !== 1) {
    failPayloadValidation("mcp_connection_secrets_v2");
  }
  if (value.kind === "token") {
    if (
      typeof value.token !== "string" ||
      value.token.length === 0 ||
      !isOptionalString(value.customHeaderName)
    ) {
      failPayloadValidation("mcp_connection_secrets_v2");
    }
    return value as McpConnectionSecretV2Payload;
  }
  if (value.kind === "oauth") {
    if (
      typeof value.issuer !== "string" ||
      value.issuer.length === 0 ||
      typeof value.accessToken !== "string" ||
      value.accessToken.length === 0 ||
      !isOptionalString(value.refreshToken) ||
      !isOptionalString(value.tokenType) ||
      !isOptionalString(value.expiresAt) ||
      !isOptionalString(value.scope) ||
      !isOptionalString(value.clientId) ||
      !isOptionalString(value.clientSecret) ||
      !isOptionalClientMode(value.clientMode) ||
      !isOptionalString(value.tokenEndpoint) ||
      !isOptionalString(value.revocationEndpoint) ||
      (value.tokenEndpointAuthMethodsSupported !== undefined &&
        !isStringArray(value.tokenEndpointAuthMethodsSupported)) ||
      !isOptionalString(value.resource)
    ) {
      failPayloadValidation("mcp_connection_secrets_v2");
    }
    return value as McpConnectionSecretV2Payload;
  }
  failPayloadValidation("mcp_connection_secrets_v2");
}

/** Validates a decrypted `mcp_oauth_transactions_v2` payload. */
export function validateOAuthTransactionV2Payload(value: unknown): McpOAuthTransactionV2Payload {
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    typeof value.codeVerifier !== "string" ||
    value.codeVerifier.length === 0 ||
    typeof value.issuer !== "string" ||
    value.issuer.length === 0 ||
    typeof value.redirectUri !== "string" ||
    value.redirectUri.length === 0 ||
    typeof value.scopes !== "string" ||
    !isOptionalString(value.clientId) ||
    !isOptionalString(value.clientSecret) ||
    !isOptionalClientMode(value.clientMode) ||
    !isOptionalString(value.oauthProfileId) ||
    !isOptionalString(value.authorizationEndpoint) ||
    !isOptionalString(value.tokenEndpoint) ||
    !isOptionalString(value.revocationEndpoint) ||
    !isOptionalString(value.registrationEndpoint) ||
    (value.tokenEndpointAuthMethodsSupported !== undefined &&
      !isStringArray(value.tokenEndpointAuthMethodsSupported)) ||
    !isOptionalString(value.resource) ||
    !isOptionalString(value.resourceMetadataUrl) ||
    !isOptionalString(value.authorizationServerUrl) ||
    (value.issParameterSupported !== undefined &&
      typeof value.issParameterSupported !== "boolean") ||
    !isOptionalString(value.clientMetadataUrl) ||
    (value.discoveryState !== undefined && !isRecord(value.discoveryState))
  ) {
    failPayloadValidation("mcp_oauth_transactions_v2");
  }
  return value as McpOAuthTransactionV2Payload;
}

/** Validates a decrypted `mcp_connection_tools_v2` payload. */
export function validateConnectionToolPayload(value: unknown): McpConnectionToolEncryptedPayload {
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    typeof value.toolName !== "string" ||
    value.toolName.length === 0 ||
    !isNullableString(value.title) ||
    !isNullableString(value.description) ||
    !isRecord(value.inputSchema) ||
    !(value.annotations === null || isRecord(value.annotations))
  ) {
    failPayloadValidation("mcp_connection_tools_v2");
  }
  return value as McpConnectionToolEncryptedPayload;
}

/** Validates a decrypted `mcp_execution_invocations_v2` payload. */
export function validateExecutionInvocationPayload(
  value: unknown,
): McpExecutionInvocationEncryptedPayload {
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    typeof value.connectionName !== "string" ||
    typeof value.toolName !== "string" ||
    typeof value.argumentsJson !== "string" ||
    !isNullableString(value.elicitationJson) ||
    !isNullableString(value.resultJson) ||
    !isNullableString(value.errorCode) ||
    !isNullableString(value.errorMessage)
  ) {
    failPayloadValidation("mcp_execution_invocations_v2");
  }
  return value as McpExecutionInvocationEncryptedPayload;
}
