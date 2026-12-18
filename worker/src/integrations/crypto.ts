import type {
  EncryptedSecretEnvelope,
  EncryptedSecretRecord,
  IntegrationCryptoEnv,
  IntegrationCryptoErrorCode,
  IntegrationKeyring,
  IntegrationSecretAad,
} from "../types/integrations";
import { base64UrlDecode, base64UrlEncode } from "../utils/base64";

const KEY_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/_-]+=*$/;
const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const DEFAULT_KEY_VERSION = "v1";
const AAD_DOMAIN = "wearos-mcp-v1";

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

/** Decrypts versioned AES-256-GCM secret material, failing closed on key mismatch or AAD tampering. */
export async function decryptIntegrationSecret(
  env: IntegrationCryptoEnv,
  encrypted: EncryptedSecretRecord,
  aad: IntegrationSecretAad,
): Promise<string> {
  const keyring = await loadIntegrationKeyring(env);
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

  if (iv.byteLength !== GCM_IV_BYTES || ciphertext.byteLength === 0) {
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

/** Encrypts a JSON-serializable secret payload with AES-256-GCM and AAD binding. */
export async function encryptIntegrationJson<T>(
  env: IntegrationCryptoEnv,
  payload: T,
  aad: IntegrationSecretAad,
): Promise<EncryptedSecretRecord> {
  return encryptIntegrationSecret(env, JSON.stringify(payload), aad);
}

/** Decrypts and parses a JSON secret payload with AES-256-GCM and AAD binding. */
export async function decryptIntegrationJson<T>(
  env: IntegrationCryptoEnv,
  encrypted: EncryptedSecretRecord,
  aad: IntegrationSecretAad,
): Promise<T> {
  const raw = await decryptIntegrationSecret(env, encrypted, aad);
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new IntegrationCryptoError(
      "decryption_failed",
      "Decrypted integration credential payload is malformed",
    );
  }
}

/** Returns true when a stored secret uses an older encryption key version than the active key. */
export async function needsIntegrationReencryption(
  env: IntegrationCryptoEnv,
  keyVersion: string,
): Promise<boolean> {
  const keyring = await loadIntegrationKeyring(env);
  return keyVersion !== keyring.activeVersion;
}
