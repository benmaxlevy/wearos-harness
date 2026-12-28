import {
  OAuthError,
  auth,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  isHttpsUrl,
  refreshAuthorization,
  selectClientAuthMethod,
  type AuthorizationServerMetadata,
  type OAuthClientInformation,
  type OAuthClientMetadata,
  type OAuthDiscoveryState,
  type OAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/client";
import {
  McpClientError,
  buildOAuthProvider,
  connectMcpClient,
} from "../mcpClient";
import type {
  AuthorizationServerMetadataWithRevocation,
  CapturedAuthChallenge,
  CatalogRevisionSummary,
  InstrumentedSafeFetch,
  IntegrationCryptoEnv,
  McpClientMetadataDocument,
  McpConnectionAuthHeadersResult,
  McpConnectionView,
  McpDiscoveredOAuthSummary,
  McpOAuthCallbackInput,
  McpOAuthCallbackResult,
  McpOAuthClientMode,
  McpOAuthGrantSecretPayload,
  McpOAuthOverridesInput,
  McpOAuthStartInput,
  McpOAuthStartResult,
  McpOAuthTransactionMetadata,
  McpRefreshTokenOptions,
  McpRevokeTokenResult,
  SafeDiscoveredOAuthInfo,
  ValidatedMcpOAuthOverrides,
} from "../types/integrations";
export type { CapturedAuthChallenge, InstrumentedSafeFetch, SafeDiscoveredOAuthInfo };
import type { McpDiscoveredTool, McpOAuthStateStore, OutboundPolicyOptions } from "../types/mcpClient";
import { randomToken } from "../utils/base64";
import {
  OutboundPolicyError,
  createSafeOutboundFetch,
  redactUrlsInMessage,
  validateOutboundHeaders,
  validateOutboundUrl,
  validateOutboundUrlSync,
} from "../utils/outbound";
import {
  IntegrationRegistryError,
  consumeMcpOAuthTransaction,
  createMcpOAuthTransaction,
  createOAuthProfile,
  getConnection,
  getConnectionSecrets,
  getOAuthProfileCredentials,
  isGrantRotation,
  markConnectionStatus,
  saveConnectionCatalog,
  saveConnectionSecrets,
} from "./registry";
import {
  normalizeIssuer,
  normalizeRedirectUri,
  normalizeScopeString,
  normalizeScopes,
} from "./helpers";

export const DEFAULT_AUTH_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_METADATA_BYTES = 256 * 1024;
export const DEFAULT_MAX_MCP_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_TOOL_PAGES = 8;
export const DEFAULT_OAUTH_TX_TTL_SECONDS = 600;
export const DEFAULT_REFRESH_LEEWAY_MS = 60_000;
export const CLIENT_METADATA_PATH = "/oauth/client-metadata.json";
export const INTEGRATION_OAUTH_CALLBACK_PATH = "/setup/integrations/oauth/callback";
const CLIENT_NAME = "Wear OS Harness";
const GOOGLE_AUTH_HOST = "accounts.google.com";
const GOOGLE_OAUTH2_ORIGIN = "https://oauth2.googleapis.com";
const inFlightRefreshes = new Map<string, Promise<McpConnectionAuthHeadersResult>>();

function readRevocationEndpoint(
  meta: AuthorizationServerMetadata | undefined,
): string | undefined {
  if (!meta || !("revocation_endpoint" in meta)) return undefined;
  return typeof meta.revocation_endpoint === "string" && meta.revocation_endpoint.trim()
    ? meta.revocation_endpoint
    : undefined;
}

function isAsMetadataDiscoveryUrl(rawUrl: string): boolean {
  try {
    const { pathname } = new URL(rawUrl);
    return (
      pathname.includes("/.well-known/oauth-authorization-server") ||
      pathname.endsWith("/.well-known/openid-configuration") ||
      pathname.includes("/.well-known/openid-configuration/")
    );
  } catch {
    return false;
  }
}

export function createInstrumentedSafeFetch(
  options: OutboundPolicyOptions & { maxResponseBytes?: number; timeoutMs?: number },
): InstrumentedSafeFetch {
  let lastPolicyError: OutboundPolicyError | undefined;
  let lastAuthChallenge: CapturedAuthChallenge | undefined;
  const discoveredRevocationByIssuer = new Map<string, string>();

  const inner = createSafeOutboundFetch({
    ...options,
    redirectMode: "reject",
    timeoutMs: options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
    maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_METADATA_BYTES,
    onPolicyError: (error) => {
      lastPolicyError = error;
    },
  });

  const wrapped: typeof fetch = async (input, init) => {
    try {
      const response = await inner(input, init);
      const requestUrl = input instanceof Request ? input.url : String(input);
      if (response.status === 401 || response.status === 403) {
        const parsed = extractWWWAuthenticateParams(response);
        if (parsed.resourceMetadataUrl || parsed.scope || parsed.error || response.status === 401) {
          lastAuthChallenge = { ...parsed, status: response.status };
        }
      } else if (
        response.ok &&
        isAsMetadataDiscoveryUrl(requestUrl) &&
        (response.headers.get("content-type")?.toLowerCase() ?? "").includes("json")
      ) {
        const rawJson = (await response.clone().json().catch(() => null)) as
          | Record<string, unknown>
          | null;
        if (
          rawJson &&
          typeof rawJson.issuer === "string" &&
          typeof rawJson.revocation_endpoint === "string" &&
          rawJson.revocation_endpoint.trim()
        ) {
          try {
            discoveredRevocationByIssuer.set(
              normalizeIssuer(rawJson.issuer),
              rawJson.revocation_endpoint.trim(),
            );
          } catch {
            // Ignore unnormalizable issuer strings; SDK discovery validates issuer strictly.
          }
        }
      }
      return response;
    } catch (error) {
      if (error instanceof OutboundPolicyError) {
        lastPolicyError = error;
      }
      throw error;
    }
  };

  return {
    fetch: wrapped,
    getLastPolicyError: () => lastPolicyError,
    getLastAuthChallenge: () => lastAuthChallenge,
    getLastDiscoveredRevocationEndpoint: (issuer: string) => {
      try {
        return discoveredRevocationByIssuer.get(normalizeIssuer(issuer));
      } catch {
        return undefined;
      }
    },
    clearLastPolicyError: () => {
      lastPolicyError = undefined;
    },
  };
}

const AUTH_HEADER_NAME_PATTERN = /authorization|key|token|secret|cookie/i;
const AUTH_SCHEME_PREFIX_PATTERN = /^(?:Bearer|Basic|DPoP|Token)\s+(.+)$/i;

export function extractAuthHeaderSecrets(headers?: Record<string, string>): string[] {
  if (!headers) return [];
  const secrets: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (!value) continue;
    if (!AUTH_HEADER_NAME_PATTERN.test(name)) continue;
    secrets.push(value);
    const match = AUTH_SCHEME_PREFIX_PATTERN.exec(value.trim());
    if (match?.[1]) {
      const credential = match[1].trim();
      if (credential) secrets.push(credential);
    }
  }
  return secrets;
}

const GENERIC_URL_TOKENS = new Set([
  "mcp",
  "api",
  "oauth",
  "server",
  "status",
  "error",
  "token",
  "tools",
  "tasks",
  "health",
  "public",
  "stream",
  "connect",
  "endpoint",
  "remote",
  "service",
  "gateway",
  "proxy",
  "client",
  "default",
  "index",
  "query",
  "search",
  "fetch",
  "list",
  "call",
  "auth",
  "login",
  "callback",
  "setup",
  "admin",
  "prod",
  "production",
  "stage",
  "staging",
  "beta",
  "alpha",
  "data",
  "json",
  "text",
  "html",
  "yaml",
  "http",
  "https",
  "true",
  "false",
  "null",
  "none",
  "test",
  "user",
  "users",
  "time",
  "info",
  "warn",
  "fail",
  "failed",
  "note",
  "pass",
  "mode",
  "type",
  "host",
  "port",
  "format",
  "debug",
  "auto",
  "read",
  "write",
  "open",
  "full",
  "live",
  "main",
  "root",
  "home",
  "ping",
  "sync",
  "init",
  "next",
  "prev",
  "page",
  "size",
  "sort",
  "lang",
  "name",
  "code",
  "role",
  "view",
  "edit",
  "save",
  "send",
  "load",
  "help",
  "docs",
  "spec",
  "rest",
  "grpc",
  "jsonrpc",
  "ok",
]);

function isGenericOrTrivialToken(value: string): boolean {
  const lower = value.trim().toLowerCase();
  if (lower.length < 4) return true;
  if (GENERIC_URL_TOKENS.has(lower)) return true;
  if (/^\d{1,4}$/.test(lower)) return true;
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSecretPattern(secret: string): RegExp {
  const isShortAlnum = secret.length < 8 && /^[a-z0-9]+$/i.test(secret);
  const caseInsensitive =
    /%[0-9a-f]{2}/i.test(secret) ||
    (secret.length >= 8 && /^[0-9a-f]+$/i.test(secret));
  const escaped = escapeRegExp(secret).replace(/\//g, "(?:\\\\\\/|\\/)");
  const pattern = isShortAlnum ? `\\b${escaped}\\b` : escaped;
  return new RegExp(pattern, caseInsensitive ? "gi" : "g");
}

function safeDecodeUriComponent(value: string): string | undefined {
  try {
    const decoded = decodeURIComponent(value);
    return decoded !== value ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function stripUrlQueryAndHash(rawUrl: string | URL): URL {
  const copy = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(rawUrl);
  copy.search = "";
  copy.hash = "";
  return copy;
}

/**
 * Expands an endpoint URL into sensitive substrings (full URL, encoded forms,
 * trailing-slash variant, userinfo, pathname, non-generic path segments, and
 * query parameter strings/values) so error messages never leak endpoint secrets.
 */
export function collectUrlSecrets(rawUrl: string | undefined): string[] {
  if (!rawUrl) return [];
  const trimmed = rawUrl.trim();
  if (!trimmed) return [];
  const secrets = new Set<string>();

  // Compute encoded variants from the decoded value to avoid double-encoding (%252f).
  const addUrlOrSlice = (raw: string | undefined) => {
    if (!raw || raw.length < 4) return;
    secrets.add(raw);
    const decoded = safeDecodeUriComponent(raw);
    if (decoded && decoded.length >= 4) secrets.add(decoded);
    const base = decoded ?? raw;
    try {
      const encoded = encodeURIComponent(base);
      if (encoded.length >= 4) {
        secrets.add(encoded);
        if (encoded.includes("%20")) {
          secrets.add(encoded.replace(/%20/g, "+"));
        }
      }
    } catch {
      // Ignore encode errors on malformed surrogates.
    }
    if (raw.includes("%20")) {
      secrets.add(raw.replace(/%20/g, "+"));
    }
  };

  const addComponent = (raw: string | undefined, isFormValue = false) => {
    if (!raw || raw.length < 4) return;
    const candidate = isFormValue ? raw.replace(/\+/g, " ") : raw;
    const decoded = safeDecodeUriComponent(candidate) ?? candidate;
    secrets.add(raw);
    if (decoded.length >= 4) secrets.add(decoded);
    try {
      const encoded = encodeURIComponent(decoded);
      if (encoded.length >= 4) {
        secrets.add(encoded);
        if (encoded.includes("%20")) {
          secrets.add(encoded.replace(/%20/g, "+"));
        }
      }
    } catch {
      // Ignore encode errors on malformed surrogates.
    }
    if (raw.includes("%20")) {
      secrets.add(raw.replace(/%20/g, "+"));
    }
    if (isFormValue && raw.includes("+")) {
      secrets.add(raw.replace(/\+/g, "%20"));
    }
  };

  addUrlOrSlice(trimmed);
  const noSlash = trimmed.replace(/\/+$/, "");
  if (noSlash !== trimmed) addUrlOrSlice(noSlash);

  try {
    const parsed = new URL(trimmed);
    addUrlOrSlice(parsed.href);
    const parsedNoSlash = parsed.href.replace(/\/+$/, "");
    if (parsedNoSlash !== parsed.href) addUrlOrSlice(parsedNoSlash);

    if (parsed.username) {
      addComponent(parsed.username);
      addComponent(`${parsed.username}@`);
    }
    if (parsed.password) {
      addComponent(parsed.password);
    }
    if (parsed.username || parsed.password) {
      addComponent(`${parsed.username}:${parsed.password}@`);
    }

    if (parsed.pathname && parsed.pathname.length > 1) {
      addUrlOrSlice(parsed.pathname);
      const pathNoSlash = parsed.pathname.replace(/\/+$/, "");
      if (pathNoSlash.length > 1) addUrlOrSlice(pathNoSlash);
      for (const rawSeg of parsed.pathname.split("/")) {
        const seg = rawSeg.trim();
        if (!seg) continue;
        const decodedSeg = safeDecodeUriComponent(seg) ?? seg;
        if (decodedSeg.length >= 4 && !isGenericOrTrivialToken(decodedSeg)) {
          addComponent(seg);
          addComponent(`/${seg}`);
        }
      }
    }

    if (parsed.search && parsed.search.length > 1) {
      addUrlOrSlice(parsed.search);
      addUrlOrSlice(parsed.search.slice(1));
      for (const pair of parsed.search.slice(1).split("&")) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx >= 0) {
          const rawVal = pair.slice(eqIdx + 1);
          addUrlOrSlice(pair);
          const candidateVal = rawVal.replace(/\+/g, " ");
          const decodedVal = safeDecodeUriComponent(candidateVal) ?? candidateVal;
          if (decodedVal.length >= 4 && !isGenericOrTrivialToken(decodedVal)) {
            addComponent(rawVal, true);
          }
        }
      }
      for (const [k, v] of parsed.searchParams.entries()) {
        if (k && v.length >= 4) {
          addUrlOrSlice(`${k}=${v}`);
        }
        if (v.length >= 4 && !isGenericOrTrivialToken(v)) {
          addComponent(v, true);
        }
      }
    }

    if (parsed.hash && parsed.hash.length > 1) {
      addUrlOrSlice(parsed.hash);
      addUrlOrSlice(parsed.hash.slice(1));
    }
  } catch {
    const userinfoMatch = /\/\/([^/\s?#]+)@/.exec(trimmed);
    if (userinfoMatch?.[1]) {
      addComponent(userinfoMatch[1]);
      addComponent(`${userinfoMatch[1]}@`);
    }
  }

  return Array.from(secrets);
}

export function sanitizeSecretMessage(
  raw: string,
  secrets: Array<string | undefined>,
  fallback = "Authentication request failed",
): string {
  let msg = raw.replace(/[\r\n\0]+/g, " ").trim();
  msg = redactUrlsInMessage(msg);

  const uniqueSecrets = Array.from(
    new Set(
      secrets.filter((secret): secret is string => typeof secret === "string" && secret.length >= 4),
    ),
  ).sort((a, b) => b.length - a.length);
  for (const secret of uniqueSecrets) {
    msg = msg.replace(buildSecretPattern(secret), "[redacted]");
  }
  return (msg || fallback).slice(0, 300);
}

export function splitScopes(scope: string | null | undefined): string[] {
  return normalizeScopes(scope ? scope.split(/\s+/) : undefined);
}

export function isGoogleOAuthEndpoint(
  issuer?: string | null,
  authorizationUrl?: string | null,
): boolean {
  for (const raw of [issuer, authorizationUrl]) {
    if (!raw) continue;
    try {
      const host = new URL(raw).hostname.toLowerCase().replace(/\.+$/, "");
      if (
        host === GOOGLE_AUTH_HOST ||
        host.endsWith(".google.com") ||
        host.endsWith(".googleapis.com")
      ) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

export function resolveCimdUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !isHttpsUrl(trimmed)) return undefined;
  try {
    const validated = validateOutboundUrlSync(trimmed);
    if (validated.search || validated.hash) return undefined;
    return validated.href;
  } catch {
    return undefined;
  }
}

export function buildOAuthCallbackUrl(origin: string, configured?: string): string {
  const raw = configured?.trim() || `${origin}${INTEGRATION_OAUTH_CALLBACK_PATH}`;
  return normalizeRedirectUri(raw);
}

export function buildClientMetadataDocument(
  clientMetadataUrl: string,
  redirectUri: string,
): McpClientMetadataDocument {
  const validClientId = resolveCimdUrl(clientMetadataUrl);
  if (!validClientId) {
    throw new IntegrationRegistryError(
      "invalid_input",
      "Client metadata URL must be a valid public HTTPS URL with a non-root path",
    );
  }
  return {
    client_id: validClientId,
    client_name: CLIENT_NAME,
    redirect_uris: [normalizeRedirectUri(redirectUri)],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

function buildOAuthClientMetadata(
  redirectUri: string,
  clientMode?: McpOAuthClientMode,
): OAuthClientMetadata {
  return {
    client_name: CLIENT_NAME,
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    ...(clientMode === "cimd" ? { token_endpoint_auth_method: "none" } : {}),
  };
}

function isAllowedOverrideOrigin(
  overrideUrl: URL,
  issuerUrl: URL,
  kind: "authorization" | "token",
  discoveredEndpoint?: string,
): boolean {
  if (overrideUrl.origin === issuerUrl.origin) return true;
  if (discoveredEndpoint) {
    try {
      if (overrideUrl.origin === new URL(discoveredEndpoint).origin) return true;
    } catch {
      // ignore invalid discovered endpoint
    }
  }
  if (
    issuerUrl.origin === `https://${GOOGLE_AUTH_HOST}` &&
    kind === "token" &&
    overrideUrl.origin === GOOGLE_OAUTH2_ORIGIN
  ) {
    return true;
  }
  return false;
}

async function validateHttpsEndpoint(
  rawUrl: string,
  label: string,
  outbound?: OutboundPolicyOptions,
): Promise<URL> {
  const url = await validateOutboundUrl(rawUrl.trim(), outbound);
  if (url.hash) {
    throw new IntegrationRegistryError(
      "invalid_input",
      `${label} must not contain a URL fragment`,
    );
  }
  return url;
}

export async function validateAndApplyOAuthOverrides(input: {
  discoveredIssuer?: string | null;
  discoveredMetadata?: AuthorizationServerMetadata;
  overrides?: McpOAuthOverridesInput;
  existingIssuer?: string | null;
  outbound?: OutboundPolicyOptions;
}): Promise<ValidatedMcpOAuthOverrides | null> {
  const { discoveredIssuer, discoveredMetadata, overrides, existingIssuer, outbound } = input;
  const hasEndpointOverride = Boolean(
    overrides?.authorizationUrl?.trim() || overrides?.tokenUrl?.trim(),
  );
  const rawIssuer = overrides?.issuer?.trim() || discoveredIssuer?.trim() || existingIssuer?.trim();

  if (!rawIssuer) {
    if (hasEndpointOverride) {
      throw new IntegrationRegistryError(
        "issuer_mismatch",
        "An OAuth issuer is required to bind endpoint overrides",
      );
    }
    return null;
  }

  const normalizedOverrideIssuer = overrides?.issuer?.trim()
    ? normalizeIssuer((await validateHttpsEndpoint(overrides.issuer, "OAuth issuer", outbound)).href)
    : undefined;
  const normalizedDiscoveredIssuer = discoveredIssuer?.trim()
    ? normalizeIssuer(discoveredIssuer)
    : undefined;
  const normalizedExistingIssuer = existingIssuer?.trim()
    ? normalizeIssuer(existingIssuer)
    : undefined;

  if (
    normalizedOverrideIssuer &&
    normalizedDiscoveredIssuer &&
    normalizedOverrideIssuer !== normalizedDiscoveredIssuer
  ) {
    throw new IntegrationRegistryError(
      "issuer_mismatch",
      "OAuth issuer override does not match discovered authorization server issuer",
    );
  }
  if (
    normalizedExistingIssuer &&
    (normalizedOverrideIssuer ?? normalizedDiscoveredIssuer) &&
    normalizedExistingIssuer !== (normalizedOverrideIssuer ?? normalizedDiscoveredIssuer)
  ) {
    throw new IntegrationRegistryError(
      "issuer_mismatch",
      "Authorization server issuer does not match the connection issuer",
    );
  }

  const issuer = normalizedOverrideIssuer ?? normalizedDiscoveredIssuer ?? normalizedExistingIssuer!;
  const issuerUrl = await validateHttpsEndpoint(issuer, "OAuth issuer", outbound);

  async function validateOverride(
    value: string | null | undefined,
    kind: "authorization" | "token",
    discoveredEndpoint: string | undefined,
  ): Promise<string | undefined> {
    if (!value?.trim()) return undefined;
    const parsed = await validateHttpsEndpoint(value, `OAuth ${kind} URL`, outbound);
    if (!isAllowedOverrideOrigin(parsed, issuerUrl, kind, discoveredEndpoint)) {
      throw new IntegrationRegistryError(
        "issuer_mismatch",
        `OAuth ${kind} URL override origin does not match the intended issuer`,
      );
    }
    return parsed.href;
  }
  const authorizationUrl = await validateOverride(
    overrides?.authorizationUrl, "authorization", discoveredMetadata?.authorization_endpoint,
  );
  const tokenUrl = await validateOverride(overrides?.tokenUrl, "token", discoveredMetadata?.token_endpoint);

  let scopes: string[] | undefined;
  if (overrides?.scopes !== undefined) {
    for (const scope of overrides.scopes) {
      if (/[\r\n\0]/.test(scope)) {
        throw new IntegrationRegistryError("invalid_input", "OAuth scope contains invalid characters");
      }
    }
    scopes = normalizeScopes(overrides.scopes.flatMap((entry) => entry.split(/\s+/)));
  }

  return {
    issuer,
    ...(authorizationUrl ? { authorizationUrl } : {}),
    ...(tokenUrl ? { tokenUrl } : {}),
    ...(scopes !== undefined ? { scopes } : {}),
  };
}

async function validateDiscoveredMetadataEndpoints(
  metadata: AuthorizationServerMetadata,
  outbound?: OutboundPolicyOptions,
): Promise<AuthorizationServerMetadataWithRevocation> {
  const next: AuthorizationServerMetadataWithRevocation = { ...metadata };
  await validateOutboundUrl(next.issuer, outbound);
  if (next.authorization_endpoint) {
    next.authorization_endpoint = (
      await validateHttpsEndpoint(next.authorization_endpoint, "Authorization endpoint", outbound)
    ).href;
  }
  if (next.token_endpoint) {
    next.token_endpoint = (
      await validateHttpsEndpoint(next.token_endpoint, "Token endpoint", outbound)
    ).href;
  }
  if (next.registration_endpoint) {
    next.registration_endpoint = (
      await validateHttpsEndpoint(next.registration_endpoint, "Registration endpoint", outbound)
    ).href;
  }
  const revocationEndpoint = readRevocationEndpoint(next);
  if (revocationEndpoint) {
    next.revocation_endpoint = (
      await validateHttpsEndpoint(revocationEndpoint, "Revocation endpoint", outbound)
    ).href;
  }
  return next;
}

export function summarizeOAuthDiscovery(
  info: SafeDiscoveredOAuthInfo,
  clientMetadataUrl?: string,
): McpDiscoveredOAuthSummary {
  const meta = info.effectiveMetadata;
  const cimdSupported = meta?.client_id_metadata_document_supported === true;
  const dcrSupported = Boolean(meta?.registration_endpoint);
  const hasUsableCimd = cimdSupported && Boolean(resolveCimdUrl(clientMetadataUrl));
  const registrationMethod = hasUsableCimd ? "cimd" : dcrSupported ? "dcr" : "manual";
  const scopesSupported = normalizeScopes([
    ...(info.resourceMetadata?.scopes_supported ?? []),
    ...(meta?.scopes_supported ?? []),
  ]);
  const revocationEndpoint = readRevocationEndpoint(meta) ?? null;
  const authMethods = Array.isArray(meta?.token_endpoint_auth_methods_supported)
    ? meta.token_endpoint_auth_methods_supported.filter(
        (item): item is string => typeof item === "string",
      )
    : [];

  return {
    issuer: info.issuer,
    authorizationUrl: meta?.authorization_endpoint ?? null,
    tokenUrl: meta?.token_endpoint ?? null,
    registrationEndpoint: meta?.registration_endpoint ?? null,
    revocationEndpoint,
    resourceMetadataUrl: info.resourceMetadataUrl ?? null,
    resource: info.resourceMetadata?.resource ?? null,
    scopesSupported,
    cimdSupported,
    dcrSupported,
    registrationMethod,
    requiresManualCredentials: registrationMethod === "manual",
    issParameterSupported: meta?.authorization_response_iss_parameter_supported === true,
    tokenEndpointAuthMethodsSupported: authMethods,
    overridesApplied: info.overridesApplied,
  };
}

export async function discoverOAuthInfoSafe(input: {
  endpointUrl: string;
  resourceMetadataUrl?: string | URL;
  existingIssuer?: string | null;
  overrides?: McpOAuthOverridesInput;
  outbound?: OutboundPolicyOptions;
  timeoutMs?: number;
  maxMetadataBytes?: number;
}): Promise<SafeDiscoveredOAuthInfo | null> {
  const serverUrl = await validateOutboundUrl(input.endpointUrl, input.outbound);
  const safe = createInstrumentedSafeFetch({
    ...input.outbound,
    timeoutMs: input.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
    maxResponseBytes: input.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES,
  });

  let resourceMetadataUrl: URL | undefined;
  if (input.resourceMetadataUrl) {
    resourceMetadataUrl = await validateOutboundUrl(input.resourceMetadataUrl, input.outbound);
  }

  let resourceMetadata: OAuthProtectedResourceMetadata | undefined;
  let authorizationServerUrl: string | undefined;
  let discoveredFromServer = false;

  try {
    // Strip query/hash so SDK well-known discovery never forwards endpoint query secrets.
    resourceMetadata = await discoverOAuthProtectedResourceMetadata(
      stripUrlQueryAndHash(serverUrl),
      resourceMetadataUrl ? { resourceMetadataUrl } : undefined,
      safe.fetch,
    );
    const firstAs = resourceMetadata.authorization_servers?.[0];
    if (firstAs) {
      authorizationServerUrl = (await validateOutboundUrl(firstAs, input.outbound)).href;
      discoveredFromServer = true;
    }
  } catch (error) {
    const policyError = safe.getLastPolicyError();
    if (policyError) throw policyError;
    if (error instanceof OutboundPolicyError) throw error;
    // RFC 9728 metadata is optional; fall through to authorization server discovery.
  }

  if (!authorizationServerUrl) {
    authorizationServerUrl =
      input.overrides?.issuer?.trim() ||
      input.existingIssuer?.trim() ||
      new URL("/", serverUrl).href;
  }
  const validatedAsUrl = await validateOutboundUrl(authorizationServerUrl, input.outbound);

  let authorizationServerMetadata: AuthorizationServerMetadataWithRevocation | undefined;
  try {
    safe.clearLastPolicyError();
    authorizationServerMetadata = await discoverAuthorizationServerMetadata(validatedAsUrl, {
      fetchFn: safe.fetch,
    });
    if (authorizationServerMetadata) {
      discoveredFromServer = true;
      const rawRevocation =
        readRevocationEndpoint(authorizationServerMetadata) ??
        safe.getLastDiscoveredRevocationEndpoint(authorizationServerMetadata.issuer);
      const withRevocation: AuthorizationServerMetadataWithRevocation = rawRevocation
        ? { ...authorizationServerMetadata, revocation_endpoint: rawRevocation }
        : authorizationServerMetadata;
      authorizationServerMetadata = await validateDiscoveredMetadataEndpoints(
        withRevocation,
        input.outbound,
      );
    }
  } catch (error) {
    const policyError = safe.getLastPolicyError();
    if (policyError) throw policyError;
    if (error instanceof OutboundPolicyError) throw error;
    if (
      error instanceof IntegrationRegistryError ||
      (error instanceof Error && error.name === "IssuerMismatchError")
    ) {
      throw error;
    }
    // Incomplete or missing metadata may still be supplemented by explicit validated overrides.
  }

  const validatedOverrides = await validateAndApplyOAuthOverrides({
    discoveredIssuer: authorizationServerMetadata?.issuer,
    discoveredMetadata: authorizationServerMetadata,
    overrides: input.overrides,
    existingIssuer: input.existingIssuer,
    outbound: input.outbound,
  });

  const hasOverrideEndpoints = Boolean(
    validatedOverrides?.authorizationUrl || validatedOverrides?.tokenUrl,
  );
  if (!discoveredFromServer && !hasOverrideEndpoints && !input.overrides?.issuer) {
    return null;
  }

  const issuer = normalizeIssuer(
    validatedOverrides?.issuer ?? authorizationServerMetadata?.issuer ?? validatedAsUrl.href,
  );

  let effectiveMetadata: AuthorizationServerMetadataWithRevocation | undefined;
  if (authorizationServerMetadata || validatedOverrides?.authorizationUrl || validatedOverrides?.tokenUrl) {
    const base = authorizationServerMetadata ?? {
      issuer,
      response_types_supported: ["code"],
    };
    const merged: AuthorizationServerMetadata = {
      ...base,
      issuer,
      ...(validatedOverrides?.authorizationUrl
        ? { authorization_endpoint: validatedOverrides.authorizationUrl }
        : {}),
      ...(validatedOverrides?.tokenUrl ? { token_endpoint: validatedOverrides.tokenUrl } : {}),
    } as AuthorizationServerMetadata;
    effectiveMetadata = await validateDiscoveredMetadataEndpoints(merged, input.outbound);
  }

  return {
    authorizationServerUrl: issuer,
    issuer,
    resourceMetadataUrl: resourceMetadataUrl?.href,
    resourceMetadata,
    authorizationServerMetadata,
    effectiveMetadata,
    overridesApplied: Boolean(
      validatedOverrides?.authorizationUrl ||
        validatedOverrides?.tokenUrl ||
        validatedOverrides?.scopes?.length,
    ),
    discoveredFromServer,
  };
}

export async function discoverAndSaveCatalog(input: {
  db: D1Database;
  env: IntegrationCryptoEnv;
  userId: string;
  connectionId: string;
  endpointUrl: string;
  headers?: Record<string, string>;
  outbound?: OutboundPolicyOptions;
  timeoutMs?: number;
  maxMcpResponseBytes?: number;
  maxToolPages?: number;
  nowIso?: string;
}): Promise<
  | {
      ok: true;
      tools: McpDiscoveredTool[];
      catalog: CatalogRevisionSummary;
      protocolVersion: string | null;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
      requiredScopes: string[];
    }
> {
  const safe = createInstrumentedSafeFetch({
    ...input.outbound,
    timeoutMs: input.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
    maxResponseBytes: input.maxMcpResponseBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES,
  });

  let session;
  try {
    session = await connectMcpClient({
      url: input.endpointUrl,
      protocolMode: "auto",
      headers: input.headers,
      timeoutMs: input.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
      maxToolPages: input.maxToolPages ?? DEFAULT_MAX_TOOL_PAGES,
      safeFetch: safe.fetch,
    });
    const tools = await session.listTools(input.maxToolPages ?? DEFAULT_MAX_TOOL_PAGES);
    const catalog = await saveConnectionCatalog(input.db, input.env, input.userId, input.connectionId, {
      tools,
      protocolVersion: session.protocolVersion ?? null,
      fetchedAt: input.nowIso,
    });
    if (!catalog) {
      return {
        ok: false,
        code: "connection_not_found",
        message: "Connection not found",
        requiredScopes: [],
      };
    }
    return { ok: true, tools, catalog, protocolVersion: session.protocolVersion ?? null };
  } catch (error) {
    const challenge = safe.getLastAuthChallenge();
    const policyError = safe.getLastPolicyError();
    const secretsToScrub = [
      ...collectUrlSecrets(input.endpointUrl),
      ...extractAuthHeaderSecrets(input.headers),
    ];
    if (policyError) {
      return {
        ok: false,
        code: policyError.code,
        message: sanitizeSecretMessage(policyError.message, secretsToScrub, "Outbound request blocked"),
        requiredScopes: [],
      };
    }
    if (challenge?.error === "invalid_token") {
      return {
        ok: false,
        code: "authorization_required",
        message: `The MCP server rejected the access token (HTTP ${challenge.status}, invalid_token). Check the OAuth client configuration and authorize again.`,
        status: challenge.status,
        requiredScopes: [],
      };
    }
    if (error instanceof McpClientError) {
      return {
        ok: false,
        code: error.code,
        message: sanitizeSecretMessage(error.message, secretsToScrub, "Failed to discover tools"),
        status: error.status ?? challenge?.status,
        requiredScopes: splitScopes(challenge?.scope),
      };
    }
    return {
      ok: false,
      code: "upstream_error",
      message: sanitizeSecretMessage(
        error instanceof Error ? error.message : "Failed to discover tools",
        secretsToScrub,
        "Failed to discover tools",
      ),
      status: challenge?.status,
      requiredScopes: splitScopes(challenge?.scope),
    };
  } finally {
    await session?.close().catch(() => {});
  }
}

export async function startConnectionOAuth(
  db: D1Database,
  env: IntegrationCryptoEnv & { MCP_OAUTH_CLIENT_METADATA_URL?: string },
  userId: string,
  sessionId: string,
  input: McpOAuthStartInput,
): Promise<McpOAuthStartResult> {
  const connection = await getConnection(db, env, userId, input.connectionId);
  if (!connection) {
    return { status: "error", code: "connection_not_found", message: "Connection not found" };
  }
  if (connection.authMode === "none" || connection.authMode === "token") {
    return {
      status: "error",
      code: "invalid_auth_mode",
      message: `OAuth cannot be started for auth mode "${connection.authMode}"`,
      connectionId: connection.id,
    };
  }

  let redirectUri: string;
  try {
    redirectUri = normalizeRedirectUri(input.redirectUri);
  } catch (error) {
    return {
      status: "error",
      code: "invalid_redirect_uri",
      message: error instanceof Error ? error.message : "Invalid redirect URI",
      connectionId: connection.id,
    };
  }

  const effectiveOverrides: McpOAuthOverridesInput = {
    issuer: input.overrides?.issuer ?? connection.issuer ?? undefined,
    authorizationUrl: input.overrides?.authorizationUrl ?? connection.authorizationUrl ?? undefined,
    tokenUrl: input.overrides?.tokenUrl ?? connection.tokenUrl ?? undefined,
    scopes: input.scopes ?? input.overrides?.scopes,
  };

  let discovered: SafeDiscoveredOAuthInfo | null;
  try {
    discovered = await discoverOAuthInfoSafe({
      endpointUrl: connection.endpointUrl,
      resourceMetadataUrl: input.resourceMetadataUrl,
      existingIssuer: connection.issuer,
      overrides: effectiveOverrides,
      outbound: input.outbound,
      timeoutMs: input.timeoutMs,
      maxMetadataBytes: input.maxMetadataBytes,
    });
  } catch (error) {
    return {
      status: "error",
      code: error instanceof OutboundPolicyError || error instanceof IntegrationRegistryError
        ? error.code
        : "discovery_failed",
      message: sanitizeSecretMessage(
        error instanceof Error ? error.message : "OAuth discovery failed",
        [input.manualCredentials?.clientSecret, ...collectUrlSecrets(connection.endpointUrl)],
      ),
      connectionId: connection.id,
    };
  }

  if (!discovered || !discovered.effectiveMetadata?.authorization_endpoint || !discovered.effectiveMetadata?.token_endpoint) {
    return {
      status: "error",
      code: "incomplete_oauth_metadata",
      message:
        "Authorization server metadata is incomplete. Provide validated issuer, authorization URL, and token URL overrides.",
      connectionId: connection.id,
    };
  }

  const clientMetadataUrl = resolveCimdUrl(
    input.clientMetadataUrl ?? env.MCP_OAUTH_CLIENT_METADATA_URL,
  );
  const summary = summarizeOAuthDiscovery(discovered, clientMetadataUrl);
  const issuer = discovered.issuer;

  let clientMode: McpOAuthClientMode;
  let oauthProfileId: string | undefined;
  let staticClientInformation: (OAuthClientInformation & { issuer: string }) | undefined;

  const requestedProfileId =
    input.oauthProfileId === null
      ? undefined
      : input.oauthProfileId?.trim() || connection.oauthProfileId || undefined;
  if (input.manualCredentials) {
    const clientId = input.manualCredentials.clientId.trim();
    const clientSecret = input.manualCredentials.clientSecret?.trim() || undefined;
    if (!clientId) {
      return {
        status: "error",
        code: "invalid_input",
        message: "Client ID is required",
        connectionId: connection.id,
      };
    }
    if (input.manualCredentials.saveAsProfileName?.trim()) {
      try {
        const createdProfile = await createOAuthProfile(db, env, userId, {
          name: input.manualCredentials.saveAsProfileName.trim(),
          issuer,
          clientId,
          clientSecret,
          nowIso: input.nowIso,
        });
        oauthProfileId = createdProfile.id;
        clientMode = "profile";
      } catch (error) {
        return {
          status: "error",
          code: error instanceof IntegrationRegistryError ? error.code : "profile_error",
          message: sanitizeSecretMessage(
            error instanceof Error ? error.message : "Failed to save OAuth profile",
            [clientSecret, ...collectUrlSecrets(connection.endpointUrl)],
          ),
          connectionId: connection.id,
        };
      }
    } else {
      clientMode = "manual";
    }
    staticClientInformation = {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      issuer,
    };
  } else if (requestedProfileId) {
    const profile = await getOAuthProfileCredentials(db, env, userId, requestedProfileId);
    if (!profile) {
      return {
        status: "error",
        code: "profile_not_found",
        message: "OAuth profile not found",
        connectionId: connection.id,
      };
    }
    if (profile.issuer !== issuer) {
      return {
        status: "error",
        code: "issuer_mismatch",
        message: "Selected OAuth profile issuer does not match the authorization server issuer",
        connectionId: connection.id,
      };
    }
    oauthProfileId = profile.id;
    clientMode = "profile";
    staticClientInformation = {
      client_id: profile.clientId,
      ...(profile.clientSecret ? { client_secret: profile.clientSecret } : {}),
      issuer,
    };
  } else if (summary.cimdSupported && clientMetadataUrl) {
    clientMode = "cimd";
  } else if (summary.dcrSupported) {
    clientMode = "dcr";
  } else {
    return {
      status: "manual_credentials_required",
      connectionId: connection.id,
      oauth: summary,
      message: summary.cimdSupported
        ? "Authorization server supports CIMD, which requires a public HTTPS client metadata URL. Provide a reusable OAuth profile or client credentials."
        : "Authorization server requires a pre-registered OAuth client ID (and optional secret).",
    };
  }

  const effectiveScopes = normalizeScopes(
    input.scopes ??
      input.overrides?.scopes ??
      (connection.scopes.length > 0 ? connection.scopes : summary.scopesSupported),
  );
  const scopeString = normalizeScopeString(effectiveScopes) ?? "";
  const state = randomToken(32);
  const discoveryState: OAuthDiscoveryState = {
    authorizationServerUrl: issuer,
    resourceMetadataUrl: discovered.resourceMetadataUrl,
    resourceMetadata: discovered.resourceMetadata,
    authorizationServerMetadata: discovered.effectiveMetadata,
  };
  const store: McpOAuthStateStore = { discoveryState };
  let capturedAuthUrl: URL | undefined;

  const googleOfflineAccess = isGoogleOAuthEndpoint(
    issuer,
    discovered.effectiveMetadata.authorization_endpoint,
  );

  const provider = buildOAuthProvider({
    redirectUrl: redirectUri,
    clientMetadata: buildOAuthClientMetadata(redirectUri, clientMode),
    clientMetadataUrl: clientMode === "cimd" ? clientMetadataUrl : undefined,
    staticClientInformation,
    googleOfflineAccess,
    store,
    state: () => state,
    onRedirect: (url) => {
      capturedAuthUrl = url;
    },
  });

  const safe = createInstrumentedSafeFetch({
    ...input.outbound,
    timeoutMs: input.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
    maxResponseBytes: input.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES,
  });

  try {
    // Strip query/hash so SDK auth/discovery never leaks endpoint query secrets.
    const result = await auth(provider, {
      serverUrl: stripUrlQueryAndHash(connection.endpointUrl).href,
      scope: scopeString || undefined,
      forceReauthorization: input.forceReauthorization ?? true,
      fetchFn: safe.fetch,
    });
    if (result !== "REDIRECT" || !capturedAuthUrl || !store.codeVerifier) {
      return {
        status: "error",
        code: "oauth_start_failed",
        message: "OAuth provider did not produce an authorization redirect",
        connectionId: connection.id,
      };
    }
    capturedAuthUrl = await validateOutboundUrl(capturedAuthUrl, input.outbound);
  } catch (error) {
    const policyError = safe.getLastPolicyError();
    const activeError = policyError ?? error;
    return {
      status: "error",
      code: activeError instanceof OutboundPolicyError
        ? activeError.code
        : activeError instanceof OAuthError
          ? activeError.code
          : "oauth_start_failed",
      message: sanitizeSecretMessage(
        activeError instanceof Error ? activeError.message : "Failed to start OAuth flow",
        [staticClientInformation?.client_secret, ...collectUrlSecrets(connection.endpointUrl)],
      ),
      connectionId: connection.id,
    };
  }

  const nowIso = input.nowIso ? new Date(input.nowIso).toISOString() : new Date().toISOString();
  const ttlSeconds = Math.max(60, Math.min(3600, input.ttlSeconds ?? DEFAULT_OAUTH_TX_TTL_SECONDS));
  const expiresAt = new Date(Date.parse(nowIso) + ttlSeconds * 1000).toISOString();
  const storedClient = store.clientInformation ?? staticClientInformation;

  const discoveredRevocationEndpoint = readRevocationEndpoint(discovered.effectiveMetadata);
  const txMetadata: McpOAuthTransactionMetadata = {
    clientMode,
    ...(oauthProfileId ? { oauthProfileId } : {}),
    ...(storedClient?.client_id ? { clientId: storedClient.client_id } : {}),
    ...(storedClient?.client_secret ? { clientSecret: storedClient.client_secret } : {}),
    ...(discovered.effectiveMetadata.authorization_endpoint
      ? { authorizationEndpoint: discovered.effectiveMetadata.authorization_endpoint }
      : {}),
    ...(discovered.effectiveMetadata.token_endpoint
      ? { tokenEndpoint: discovered.effectiveMetadata.token_endpoint }
      : {}),
    ...(discoveredRevocationEndpoint
      ? { revocationEndpoint: discoveredRevocationEndpoint }
      : {}),
    ...(discovered.effectiveMetadata.registration_endpoint
      ? { registrationEndpoint: discovered.effectiveMetadata.registration_endpoint }
      : {}),
    ...(summary.tokenEndpointAuthMethodsSupported.length > 0
      ? { tokenEndpointAuthMethodsSupported: summary.tokenEndpointAuthMethodsSupported }
      : {}),
    ...(discovered.resourceMetadata?.resource ? { resource: discovered.resourceMetadata.resource } : {}),
    ...(discovered.resourceMetadataUrl ? { resourceMetadataUrl: discovered.resourceMetadataUrl } : {}),
    authorizationServerUrl: issuer,
    issParameterSupported: summary.issParameterSupported,
    ...(clientMode === "cimd" && clientMetadataUrl ? { clientMetadataUrl } : {}),
    discoveryState,
  };

  const tx = await createMcpOAuthTransaction(db, env, userId, {
    sessionId,
    connectionId: connection.id,
    state,
    issuer,
    redirectUri,
    scopes: scopeString,
    codeVerifier: store.codeVerifier,
    txMetadata,
    expiresAt,
    nowIso,
  });
  if (!tx) {
    return {
      status: "error",
      code: "connection_not_found",
      message: "Connection was removed before OAuth transaction could be saved",
      connectionId: connection.id,
    };
  }

  return {
    status: "redirect",
    transactionId: tx.id,
    connectionId: connection.id,
    authorizationUrl: capturedAuthUrl.href,
    issuer,
    clientMode,
    ...(oauthProfileId ? { oauthProfileId } : {}),
    scopes: effectiveScopes,
    expiresAt,
  };
}

export async function completeConnectionOAuthCallback(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  sessionId: string,
  input: McpOAuthCallbackInput,
): Promise<McpOAuthCallbackResult> {
  const nowIso = input.nowIso ? new Date(input.nowIso).toISOString() : new Date().toISOString();
  const state = input.state?.trim();

  if (input.error) {
    const consumed = state
      ? await consumeMcpOAuthTransaction(db, env, {
          userId,
          sessionId,
          state,
          connectionId: input.connectionId,
          nowIso,
        }).catch(() => null)
      : null;
    const connectionId = consumed?.connectionId ?? input.connectionId;
    const endpointSecrets = connectionId
      ? await getConnection(db, env, userId, connectionId)
          .then((conn) => collectUrlSecrets(conn?.endpointUrl))
          .catch(() => [])
      : [];
    return {
      status: "error",
      code: "oauth_denied",
      message: sanitizeSecretMessage(
        input.errorDescription || `Authorization denied (${input.error})`,
        endpointSecrets,
        "Authorization was cancelled or denied",
      ),
      connectionId,
    };
  }

  const code = input.code?.trim();
  if (!code || !state) {
    return {
      status: "error",
      code: "invalid_callback",
      message: "Missing OAuth authorization code or state",
    };
  }

  const tx = await consumeMcpOAuthTransaction(db, env, {
    userId,
    sessionId,
    state,
    connectionId: input.connectionId,
    nowIso,
  });
  if (!tx) {
    return {
      status: "error",
      code: "invalid_or_expired_state",
      message: "OAuth request expired, was already used, or does not match the active session",
    };
  }

  const connection = await getConnection(db, env, userId, tx.connectionId);
  if (!connection) {
    return {
      status: "error",
      code: "connection_not_found",
      message: "Connection no longer exists",
      connectionId: tx.connectionId,
    };
  }

  if (connection.issuer !== null && connection.issuer !== tx.issuer) {
    return {
      status: "error",
      code: "issuer_mismatch",
      message: "OAuth callback issuer does not match the connection issuer",
      connectionId: connection.id,
    };
  }

  const txMeta = tx.txMetadata;
  if (input.iss !== undefined) {
    let normalizedCallbackIss: string;
    try {
      normalizedCallbackIss = normalizeIssuer(input.iss);
    } catch {
      return {
        status: "error",
        code: "issuer_mismatch",
        message: "OAuth callback included an invalid issuer parameter",
        connectionId: connection.id,
      };
    }
    if (normalizedCallbackIss !== normalizeIssuer(tx.issuer)) {
      return {
        status: "error",
        code: "issuer_mismatch",
        message: "OAuth callback issuer parameter does not match the expected issuer",
        connectionId: connection.id,
      };
    }
  } else if (txMeta?.issParameterSupported) {
    return {
      status: "error",
      code: "issuer_mismatch",
      message: "OAuth callback is missing required issuer parameter",
      connectionId: connection.id,
    };
  }

  if (!txMeta?.discoveryState?.authorizationServerMetadata?.token_endpoint) {
    return {
      status: "error",
      code: "missing_transaction_metadata",
      message: "OAuth transaction is missing token endpoint metadata",
      connectionId: connection.id,
    };
  }

  try {
    await validateDiscoveredMetadataEndpoints(
      txMeta.discoveryState.authorizationServerMetadata,
      input.outbound,
    );
  } catch (error) {
    return {
      status: "error",
      code: error instanceof OutboundPolicyError || error instanceof IntegrationRegistryError
        ? error.code
        : "invalid_endpoint",
      message: sanitizeSecretMessage(
        error instanceof Error ? error.message : "OAuth metadata endpoint blocked by policy",
        collectUrlSecrets(connection.endpointUrl),
      ),
      connectionId: connection.id,
    };
  }

  let clientInformation: (OAuthClientInformation & { issuer: string }) | undefined;
  if (txMeta.clientMode === "profile" && txMeta.oauthProfileId) {
    const profile = await getOAuthProfileCredentials(db, env, userId, txMeta.oauthProfileId);
    if (!profile) {
      return {
        status: "error",
        code: "profile_not_found",
        message: "OAuth profile was removed before authorization completed",
        connectionId: connection.id,
      };
    }
    if (profile.issuer !== tx.issuer) {
      return {
        status: "error",
        code: "issuer_mismatch",
        message: "OAuth profile issuer changed before authorization completed",
        connectionId: connection.id,
      };
    }
    clientInformation = {
      client_id: profile.clientId,
      ...(profile.clientSecret ? { client_secret: profile.clientSecret } : {}),
      issuer: tx.issuer,
    };
  } else if (txMeta.clientId) {
    clientInformation = {
      client_id: txMeta.clientId,
      ...(txMeta.clientSecret ? { client_secret: txMeta.clientSecret } : {}),
      issuer: tx.issuer,
    };
  } else {
    return {
      status: "error",
      code: "missing_client_credentials",
      message: "OAuth transaction is missing client credentials",
      connectionId: connection.id,
    };
  }

  const safe = createInstrumentedSafeFetch({
    ...input.outbound,
    timeoutMs: input.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
    maxResponseBytes: input.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES,
  });

  let exchanged;
  try {
    exchanged = await exchangeAuthorization(
      txMeta.discoveryState.authorizationServerUrl || tx.issuer,
      {
        metadata: txMeta.discoveryState.authorizationServerMetadata,
        clientInformation,
        authorizationCode: code,
        iss: input.iss,
        codeVerifier: tx.codeVerifier,
        redirectUri: tx.redirectUri,
        resource: txMeta.resource ?? txMeta.discoveryState.resourceMetadata?.resource,
        fetchFn: safe.fetch,
      },
    );
  } catch (error) {
    const policyError = safe.getLastPolicyError();
    const activeError = policyError ?? error;
    return {
      status: "error",
      code: activeError instanceof OutboundPolicyError
        ? activeError.code
        : activeError instanceof OAuthError
          ? activeError.code
          : activeError instanceof Error &&
              (activeError.name === "AuthorizationServerMismatchError" ||
                activeError.name === "IssuerMismatchError")
            ? "issuer_mismatch"
            : "token_exchange_failed",
      message: sanitizeSecretMessage(
        activeError instanceof Error ? activeError.message : "OAuth token exchange failed",
        [
          clientInformation.client_secret,
          ...collectUrlSecrets(connection.endpointUrl),
          ...collectUrlSecrets(txMeta.tokenEndpoint),
        ],
      ),
      connectionId: connection.id,
    };
  }

  if (!exchanged.access_token) {
    return {
      status: "error",
      code: "token_exchange_failed",
      message: "OAuth provider did not return an access token",
      connectionId: connection.id,
    };
  }

  const expiresAt =
    typeof exchanged.expires_in === "number" && Number.isFinite(exchanged.expires_in) && exchanged.expires_in > 0
      ? new Date(Date.parse(nowIso) + exchanged.expires_in * 1000).toISOString()
      : null;
  const requestedScopes = splitScopes(tx.scopes);
  const grantedScopes = splitScopes(exchanged.scope);
  const nextConnectionScopes =
    requestedScopes.length > 0
      ? requestedScopes
      : grantedScopes.length > 0
        ? grantedScopes
        : undefined;

  let savedConnection: McpConnectionView | null;
  try {
    savedConnection = await saveConnectionSecrets(db, env, userId, connection.id, {
      kind: "oauth",
      issuer: tx.issuer,
      accessToken: exchanged.access_token,
      refreshToken: exchanged.refresh_token,
      tokenType: exchanged.token_type,
      expiresAt,
      scope: exchanged.scope ?? (tx.scopes || null),
      ...(txMeta.clientMode !== "profile"
        ? {
            clientId: clientInformation.client_id,
            clientSecret: clientInformation.client_secret,
          }
        : {}),
      clientMode: txMeta.clientMode,
      tokenEndpoint: txMeta.tokenEndpoint,
      revocationEndpoint: txMeta.revocationEndpoint,
      tokenEndpointAuthMethodsSupported: txMeta.tokenEndpointAuthMethodsSupported,
      resource: txMeta.resource,
      oauthProfileId: txMeta.oauthProfileId ?? null,
      authorizationUrl: txMeta.authorizationEndpoint ?? connection.authorizationUrl,
      tokenUrl: txMeta.tokenEndpoint ?? connection.tokenUrl,
      registrationEndpoint: txMeta.registrationEndpoint ?? connection.registrationEndpoint,
      ...(nextConnectionScopes ? { connectionScopes: nextConnectionScopes } : {}),
      expectedGrantId: connection.activeGrantId,
      promoteAutoToOAuth: true,
      nowIso,
    });
  } catch (error) {
    return {
      status: "error",
      code: error instanceof IntegrationRegistryError ? error.code : "secret_save_failed",
      message: sanitizeSecretMessage(
        error instanceof Error ? error.message : "Failed to persist OAuth credentials",
        [
          clientInformation.client_secret,
          exchanged.access_token,
          exchanged.refresh_token,
          ...collectUrlSecrets(connection.endpointUrl),
        ],
      ),
      connectionId: connection.id,
    };
  }

  if (!savedConnection || !savedConnection.activeGrantId) {
    return {
      status: "error",
      code: "connection_not_found",
      message: "Connection was removed while completing OAuth",
      connectionId: connection.id,
    };
  }

  const grantId = savedConnection.activeGrantId;
  const tokenType = exchanged.token_type || "Bearer";
  const discovery = await discoverAndSaveCatalog({
    db,
    env,
    userId,
    connectionId: connection.id,
    endpointUrl: savedConnection.endpointUrl,
    headers: { Authorization: `${tokenType} ${exchanged.access_token}` },
    outbound: input.outbound,
    timeoutMs: input.timeoutMs,
    maxMcpResponseBytes: input.maxMcpResponseBytes,
    maxToolPages: input.maxToolPages,
    nowIso,
  });

  if (discovery.ok) {
    const refreshedConn = (await getConnection(db, env, userId, connection.id)) ?? savedConnection;
    return {
      status: "connected",
      connection: refreshedConn,
      grantId,
      catalog: discovery.catalog,
      tools: discovery.tools,
      verified: true,
      stepUpRequired: false,
    };
  }

  if (discovery.code === "authorization_required" || discovery.status === 401 || discovery.status === 403) {
    const msg = sanitizeSecretMessage(
      discovery.message,
      [
        exchanged.access_token,
        exchanged.refresh_token,
        clientInformation.client_secret,
        ...collectUrlSecrets(savedConnection.endpointUrl),
      ],
      "Additional authorization or scopes are required to access tools",
    );
    const updated =
      (await markConnectionStatus(db, env, userId, connection.id, {
        status: "authorization_required",
        lastError: msg,
        expectedGrantId: grantId,
        nowIso,
      })) ?? savedConnection;
    return {
      status: "authorization_required",
      connection: updated,
      grantId,
      verified: false,
      stepUpRequired: true,
      requiredScopes: discovery.requiredScopes,
      message: msg,
    };
  }

  const msg = sanitizeSecretMessage(
    discovery.message,
    [
      exchanged.access_token,
      exchanged.refresh_token,
      clientInformation.client_secret,
      ...collectUrlSecrets(savedConnection.endpointUrl),
    ],
    "Authorized, but tool catalog discovery failed",
  );
  const updated =
    (await markConnectionStatus(db, env, userId, connection.id, {
      status: "unavailable",
      lastError: msg,
      expectedGrantId: grantId,
      nowIso,
    })) ?? savedConnection;
  return {
    status: "connected_unverified",
    connection: updated,
    grantId,
    verified: false,
    stepUpRequired: false,
    errorCode: discovery.code,
    message: msg,
  };
}

export function buildStaticTokenHeaders(
  token: string,
  customHeaderName?: string | null,
): { headerName: string; headers: Record<string, string> } {
  const explicitName = customHeaderName?.trim() || null;
  const headerName = explicitName ?? "Authorization";
  const headerValue = explicitName ? token : `Bearer ${token}`;
  const headers = { [headerName]: headerValue };
  validateOutboundHeaders(headers);
  return { headerName, headers };
}

function buildAuthHeaderMap(payload: McpOAuthGrantSecretPayload): Record<string, string> {
  const tokenType = payload.tokenType?.trim() || "Bearer";
  const headers = { Authorization: `${tokenType} ${payload.accessToken}` };
  validateOutboundHeaders(headers);
  return headers;
}

function isTokenFresh(expiresAt: string | null | undefined, nowMs: number, leewayMs: number): boolean {
  if (!expiresAt) return true;
  const parsed = Date.parse(expiresAt);
  if (Number.isNaN(parsed)) return false;
  return parsed - nowMs > leewayMs;
}

async function resolveLatestActiveOAuthHeaders(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  previousGrantId: string | undefined,
  nowMs: number,
  leewayMs: number,
): Promise<McpConnectionAuthHeadersResult | null> {
  const latest = await getConnectionSecrets(db, env, userId, connectionId);
  if (!latest || latest.payload.kind !== "oauth") return null;
  if (previousGrantId && (latest.grantId === previousGrantId ||
      !await isGrantRotation(db, userId, connectionId, previousGrantId, latest.grantId))) return null;
  if (!isTokenFresh(latest.payload.expiresAt, nowMs, leewayMs)) return null;
  return {
    kind: "headers",
    grantId: latest.grantId,
    headers: buildAuthHeaderMap(latest.payload),
    refreshed: true,
    expiresAt: latest.payload.expiresAt ?? null,
  };
}

async function executeRefreshToken(
  db: D1Database,
  env: IntegrationCryptoEnv & { MCP_OAUTH_CLIENT_METADATA_URL?: string },
  userId: string,
  connectionId: string,
  options: McpRefreshTokenOptions | undefined,
): Promise<McpConnectionAuthHeadersResult> {
  const nowMs = options?.nowMs ?? (options?.nowIso ? Date.parse(options.nowIso) : Date.now());
  const nowIso = options?.nowIso ? new Date(options.nowIso).toISOString() : new Date(nowMs).toISOString();
  const leewayMs = options?.leewayMs ?? DEFAULT_REFRESH_LEEWAY_MS;

  const connection = await getConnection(db, env, userId, connectionId);
  if (!connection) {
    return { kind: "error", code: "connection_not_found", message: "Connection not found" };
  }

  let secret = await getConnectionSecrets(db, env, userId, connectionId, options?.expectedGrantId);
  if (!secret && options?.expectedGrantId) {
    const newer = await resolveLatestActiveOAuthHeaders(
      db,
      env,
      userId,
      connectionId,
      options.expectedGrantId,
      nowMs,
      leewayMs,
    );
    if (newer) return newer;
  }
  if (!secret || secret.payload.kind !== "oauth") {
    return {
      kind: "authorization_required",
      connectionId,
      reason: "missing_grant",
      message: "Connection requires authorization",
    };
  }

  const payload = secret.payload;
  const initialGrantId = secret.grantId;
  if (!options?.force && isTokenFresh(payload.expiresAt, nowMs, leewayMs)) {
    return {
      kind: "headers",
      grantId: initialGrantId,
      headers: buildAuthHeaderMap(payload),
      refreshed: false,
      expiresAt: payload.expiresAt ?? null,
    };
  }

  if (!payload.issuer || !payload.refreshToken) {
    const msg = "Connection requires re-authorization (missing refresh token)";
    await markConnectionStatus(db, env, userId, connectionId, {
      status: "authorization_required",
      lastError: msg,
      expectedGrantId: initialGrantId,
      nowIso,
    });
    return {
      kind: "authorization_required",
      connectionId,
      reason: "missing_refresh_token",
      message: msg,
    };
  }

  let clientInformation: (OAuthClientInformation & { issuer: string }) | undefined;
  if (connection.oauthProfileId) {
    const profile = await getOAuthProfileCredentials(db, env, userId, connection.oauthProfileId);
    if (!profile) {
      const msg = "OAuth profile is missing; reconnect required";
      await markConnectionStatus(db, env, userId, connectionId, {
        status: "authorization_required",
        lastError: msg,
        expectedGrantId: initialGrantId,
        nowIso,
      });
      return {
        kind: "authorization_required",
        connectionId,
        reason: "missing_client_credentials",
        message: msg,
      };
    }
    if (profile.issuer !== payload.issuer) {
      const msg = "OAuth profile issuer does not match the active grant";
      await markConnectionStatus(db, env, userId, connectionId, {
        status: "authorization_required",
        lastError: msg,
        expectedGrantId: initialGrantId,
        nowIso,
      });
      return {
        kind: "authorization_required",
        connectionId,
        reason: "issuer_mismatch",
        message: msg,
      };
    }
    clientInformation = {
      client_id: profile.clientId,
      ...(profile.clientSecret ? { client_secret: profile.clientSecret } : {}),
      issuer: payload.issuer,
    };
  } else if (payload.clientId) {
    clientInformation = {
      client_id: payload.clientId,
      ...(payload.clientSecret ? { client_secret: payload.clientSecret } : {}),
      issuer: payload.issuer,
    };
  } else if (payload.clientMode === "cimd") {
    const cimdUrl = resolveCimdUrl(options?.clientMetadataUrl ?? env.MCP_OAUTH_CLIENT_METADATA_URL);
    if (cimdUrl) {
      clientInformation = { client_id: cimdUrl, issuer: payload.issuer };
    }
  }

  if (!clientInformation) {
    const msg = "Missing OAuth client credentials for token refresh";
    await markConnectionStatus(db, env, userId, connectionId, {
      status: "authorization_required",
      lastError: msg,
      expectedGrantId: initialGrantId,
      nowIso,
    });
    return {
      kind: "authorization_required",
      connectionId,
      reason: "missing_client_credentials",
      message: msg,
    };
  }

  const safe = createInstrumentedSafeFetch({
    ...options?.outbound,
    timeoutMs: options?.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
    maxResponseBytes: options?.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES,
  });

  let tokenEndpoint = payload.tokenEndpoint ?? connection.tokenUrl ?? undefined;
  let revocationEndpoint = payload.revocationEndpoint;
  let authMethods = payload.tokenEndpointAuthMethodsSupported;

  if (!tokenEndpoint) {
    try {
      const discovered = await discoverAuthorizationServerMetadata(
        await validateOutboundUrl(payload.issuer, options?.outbound),
        { fetchFn: safe.fetch },
      );
      if (discovered) {
        const rawRevocation =
          readRevocationEndpoint(discovered) ??
          safe.getLastDiscoveredRevocationEndpoint(discovered.issuer);
        const withRevocation: AuthorizationServerMetadataWithRevocation = rawRevocation
          ? { ...discovered, revocation_endpoint: rawRevocation }
          : discovered;
        const validated = await validateDiscoveredMetadataEndpoints(
          withRevocation,
          options?.outbound,
        );
        tokenEndpoint = validated.token_endpoint;
        revocationEndpoint = readRevocationEndpoint(validated) ?? revocationEndpoint;
        authMethods = Array.isArray(validated.token_endpoint_auth_methods_supported)
          ? validated.token_endpoint_auth_methods_supported.filter(
              (item): item is string => typeof item === "string",
            )
          : authMethods;
      }
    } catch (error) {
      const policyError = safe.getLastPolicyError();
      if (policyError) {
        return {
          kind: "error",
          code: policyError.code,
          message: sanitizeSecretMessage(policyError.message, collectUrlSecrets(connection.endpointUrl)),
        };
      }
      if (error instanceof OutboundPolicyError) {
        return {
          kind: "error",
          code: error.code,
          message: sanitizeSecretMessage(error.message, collectUrlSecrets(connection.endpointUrl)),
        };
      }
    }
  }

  if (!tokenEndpoint) {
    const msg = "Token endpoint unavailable; reconnect required";
    await markConnectionStatus(db, env, userId, connectionId, {
      status: "authorization_required",
      lastError: msg,
      expectedGrantId: initialGrantId,
      nowIso,
    });
    return {
      kind: "authorization_required",
      connectionId,
      reason: "refresh_failed",
      message: msg,
    };
  }

  try {
    tokenEndpoint = (
      await validateHttpsEndpoint(tokenEndpoint, "Token endpoint", options?.outbound)
    ).href;
  } catch (error) {
    return {
      kind: "error",
      code: error instanceof OutboundPolicyError ? error.code : "invalid_endpoint",
      message: sanitizeSecretMessage(
        error instanceof Error ? error.message : "Token endpoint blocked by outbound policy",
        collectUrlSecrets(connection.endpointUrl),
      ),
    };
  }

  const refreshMetadata: AuthorizationServerMetadata = {
    issuer: payload.issuer,
    token_endpoint: tokenEndpoint,
    ...(revocationEndpoint ? { revocation_endpoint: revocationEndpoint } : {}),
    ...(authMethods?.length ? { token_endpoint_auth_methods_supported: authMethods } : {}),
    response_types_supported: ["code"],
  } as AuthorizationServerMetadata;

  let refreshedTokens;
  try {
    const refreshScope = await options?.scopeForRefresh?.(payload);
    refreshedTokens = await refreshAuthorization(payload.issuer, {
      metadata: refreshMetadata,
      clientInformation,
      refreshToken: payload.refreshToken,
      scope: refreshScope,
      resource: payload.resource,
      fetchFn: safe.fetch,
    });
  } catch (error) {
    const endpointSecrets = collectUrlSecrets(connection.endpointUrl);
    const policyError = safe.getLastPolicyError();
    if (policyError) {
      return {
        kind: "error",
        code: policyError.code,
        message: sanitizeSecretMessage(policyError.message, endpointSecrets),
      };
    }
    if (error instanceof OutboundPolicyError) {
      return {
        kind: "error",
        code: error.code,
        message: sanitizeSecretMessage(error.message, endpointSecrets),
      };
    }
    const newer = await resolveLatestActiveOAuthHeaders(
      db,
      env,
      userId,
      connectionId,
      initialGrantId,
      nowMs,
      leewayMs,
    );
    if (newer) return newer;

    const msg = sanitizeSecretMessage(
      error instanceof Error ? error.message : "Token refresh failed",
      [payload.accessToken, payload.refreshToken, clientInformation.client_secret, ...endpointSecrets],
      "Token refresh failed; reconnect required",
    );
    await markConnectionStatus(db, env, userId, connectionId, {
      status: "authorization_required",
      lastError: msg,
      expectedGrantId: initialGrantId,
      nowIso,
    });
    return {
      kind: "authorization_required",
      connectionId,
      reason: "refresh_failed",
      message: msg,
    };
  }

  const sameIssuer = Boolean(
    payload.issuer && secret.issuer && secret.issuer === payload.issuer,
  );
  const nextRefreshToken = refreshedTokens.refresh_token?.trim()
    ? refreshedTokens.refresh_token.trim()
    : sameIssuer
      ? payload.refreshToken
      : undefined;
  const nextExpiresAt =
    typeof refreshedTokens.expires_in === "number" &&
    Number.isFinite(refreshedTokens.expires_in) &&
    refreshedTokens.expires_in > 0
      ? new Date(nowMs + refreshedTokens.expires_in * 1000).toISOString()
      : null;
  const nextTokenType = refreshedTokens.token_type ?? payload.tokenType ?? "Bearer";

  try {
    const updatedConnection = await saveConnectionSecrets(db, env, userId, connectionId, {
      kind: "oauth",
      issuer: payload.issuer,
      accessToken: refreshedTokens.access_token,
      refreshToken: nextRefreshToken,
      tokenType: nextTokenType,
      expiresAt: nextExpiresAt,
      scope: refreshedTokens.scope ?? payload.scope ?? null,
      ...(payload.clientMode !== "profile" && !connection.oauthProfileId
        ? {
            clientId: clientInformation.client_id,
            clientSecret: clientInformation.client_secret,
          }
        : {}),
      clientMode: payload.clientMode,
      tokenEndpoint,
      revocationEndpoint,
      tokenEndpointAuthMethodsSupported: authMethods,
      resource: payload.resource,
      expectedGrantId: initialGrantId,
      preservePendingApprovals: true,
      recordGrantRotation: true,
      nowIso,
    });
    if (!updatedConnection?.activeGrantId) {
      return { kind: "error", code: "connection_not_found", message: "Connection not found" };
    }
    return {
      kind: "headers",
      grantId: updatedConnection.activeGrantId,
      headers: buildAuthHeaderMap({
        kind: "oauth",
        issuer: payload.issuer,
        accessToken: refreshedTokens.access_token,
        tokenType: nextTokenType,
      }),
      refreshed: true,
      expiresAt: nextExpiresAt,
    };
  } catch (error) {
    if (error instanceof IntegrationRegistryError && error.code === "conflict") {
      const newer = await resolveLatestActiveOAuthHeaders(
        db,
        env,
        userId,
        connectionId,
        initialGrantId,
        nowMs,
        leewayMs,
      );
      if (newer) return newer;
    }
    return {
      kind: "error",
      code: error instanceof IntegrationRegistryError ? error.code : "secret_save_failed",
      message: sanitizeSecretMessage(
        error instanceof Error ? error.message : "Failed to persist refreshed token",
        [
          refreshedTokens.access_token,
          nextRefreshToken,
          clientInformation.client_secret,
          ...collectUrlSecrets(connection.endpointUrl),
        ],
      ),
    };
  }
}

export async function refreshConnectionToken(
  db: D1Database,
  env: IntegrationCryptoEnv & { MCP_OAUTH_CLIENT_METADATA_URL?: string },
  userId: string,
  connectionId: string,
  options?: McpRefreshTokenOptions,
): Promise<McpConnectionAuthHeadersResult> {
  if (options?.bypassSingleflight) {
    return executeRefreshToken(db, env, userId, connectionId, options);
  }
  const key = `${userId}:${connectionId}`;
  const existing = inFlightRefreshes.get(key);
  if (existing) return existing;
  const promise = executeRefreshToken(db, env, userId, connectionId, options).finally(() => {
    if (inFlightRefreshes.get(key) === promise) {
      inFlightRefreshes.delete(key);
    }
  });
  inFlightRefreshes.set(key, promise);
  return promise;
}

export async function getValidConnectionAuthHeaders(
  db: D1Database,
  env: IntegrationCryptoEnv & { MCP_OAUTH_CLIENT_METADATA_URL?: string },
  userId: string,
  connectionId: string,
  options?: McpRefreshTokenOptions,
): Promise<McpConnectionAuthHeadersResult> {
  const connection = await getConnection(db, env, userId, connectionId);
  if (!connection) {
    return { kind: "error", code: "connection_not_found", message: "Connection not found" };
  }
  if (!connection.enabled) {
    return { kind: "error", code: "connection_disabled", message: "Connection is disabled" };
  }
  if (connection.authMode === "none") {
    return { kind: "none", headers: {} };
  }

  const secret = await getConnectionSecrets(db, env, userId, connectionId);
  if (!secret) {
    return {
      kind: "authorization_required",
      connectionId,
      reason: "missing_grant",
      message: "Connection requires authorization",
    };
  }

  if (secret.payload.kind === "token") {
    const { headers } = buildStaticTokenHeaders(
      secret.payload.token,
      secret.payload.customHeaderName,
    );
    return {
      kind: "headers",
      grantId: secret.grantId,
      headers,
      refreshed: false,
      expiresAt: null,
    };
  }

  const nowMs = options?.nowMs ?? (options?.nowIso ? Date.parse(options.nowIso) : Date.now());
  const leewayMs = options?.leewayMs ?? DEFAULT_REFRESH_LEEWAY_MS;
  if (!options?.force && isTokenFresh(secret.payload.expiresAt, nowMs, leewayMs)) {
    return {
      kind: "headers",
      grantId: secret.grantId,
      headers: buildAuthHeaderMap(secret.payload),
      refreshed: false,
      expiresAt: secret.payload.expiresAt ?? null,
    };
  }

  return refreshConnectionToken(db, env, userId, connectionId, {
    ...options,
    expectedGrantId: secret.grantId,
    nowMs,
  });
}

export async function revokeConnectionOAuthToken(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  connectionId: string,
  options?: { outbound?: OutboundPolicyOptions; timeoutMs?: number; maxMetadataBytes?: number },
): Promise<McpRevokeTokenResult> {
  const connection = await getConnection(db, env, userId, connectionId);
  const secret = await getConnectionSecrets(db, env, userId, connectionId);
  if (!connection || !secret || secret.payload.kind !== "oauth") {
    return { attempted: false, revoked: false };
  }

  const payload = secret.payload;
  const revocationUrl = payload.revocationEndpoint;
  if (!revocationUrl) {
    return { attempted: false, revoked: false };
  }

  let validatedUrl: URL;
  try {
    validatedUrl = await validateHttpsEndpoint(revocationUrl, "Revocation endpoint", options?.outbound);
  } catch (error) {
    return {
      attempted: false,
      revoked: false,
      error: sanitizeSecretMessage(
        error instanceof Error ? error.message : "Revocation endpoint blocked by policy",
        [...collectUrlSecrets(connection.endpointUrl), ...collectUrlSecrets(revocationUrl)],
      ),
    };
  }

  let clientInformation: OAuthClientInformation | undefined;
  if (connection.oauthProfileId) {
    const profile = await getOAuthProfileCredentials(db, env, userId, connection.oauthProfileId);
    if (profile && profile.issuer === payload.issuer) {
      clientInformation = {
        client_id: profile.clientId,
        ...(profile.clientSecret ? { client_secret: profile.clientSecret } : {}),
      };
    }
  } else if (payload.clientId) {
    clientInformation = {
      client_id: payload.clientId,
      ...(payload.clientSecret ? { client_secret: payload.clientSecret } : {}),
    };
  }

  const tokenToRevoke = payload.refreshToken ?? payload.accessToken;
  const tokenTypeHint = payload.refreshToken ? "refresh_token" : "access_token";
  const body = new URLSearchParams({ token: tokenToRevoke, token_type_hint: tokenTypeHint });
  const headers = new Headers({ "Content-Type": "application/x-www-form-urlencoded" });

  if (clientInformation) {
    const method = selectClientAuthMethod(
      clientInformation,
      payload.tokenEndpointAuthMethodsSupported ?? ["client_secret_basic", "client_secret_post", "none"],
    );
    if (method === "client_secret_basic" && clientInformation.client_secret) {
      const encoded = btoa(
        `${encodeURIComponent(clientInformation.client_id)}:${encodeURIComponent(clientInformation.client_secret)}`,
      );
      headers.set("Authorization", `Basic ${encoded}`);
    } else if (method === "client_secret_post" && clientInformation.client_secret) {
      body.set("client_id", clientInformation.client_id);
      body.set("client_secret", clientInformation.client_secret);
    } else {
      body.set("client_id", clientInformation.client_id);
    }
  }

  const safeFetch = createSafeOutboundFetch({
    ...options?.outbound,
    redirectMode: "reject",
    timeoutMs: options?.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
    maxResponseBytes: options?.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES,
  });

  try {
    const response = await safeFetch(validatedUrl.href, {
      method: "POST",
      headers,
      body: body.toString(),
    });
    await response.body?.cancel().catch(() => {});
    return response.ok
      ? { attempted: true, revoked: true }
      : { attempted: true, revoked: false, error: `HTTP ${response.status}` };
  } catch (error) {
    return {
      attempted: true,
      revoked: false,
      error: sanitizeSecretMessage(
        error instanceof Error ? error.message : "Revocation request failed",
        [
          tokenToRevoke,
          clientInformation?.client_secret,
          ...collectUrlSecrets(connection.endpointUrl),
          ...collectUrlSecrets(revocationUrl),
        ],
      ),
    };
  }
}
