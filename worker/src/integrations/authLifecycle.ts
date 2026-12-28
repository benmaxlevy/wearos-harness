import {
  McpClientError,
  assertStreamableHttpEndpoint,
  connectMcpClient,
  detectLegacySseEndpoint,
} from "../mcpClient";
import type {
  IntegrationCryptoEnv,
  McpDiscoveredOAuthSummary,
  McpNoneSetupInput,
  McpNoneSetupResult,
  McpProbeInput,
  McpProbeResult,
  McpStaticTokenSetupInput,
  McpStaticTokenSetupResult,
} from "../types/integrations";
import type { McpDiscoveredTool, OutboundPolicyOptions } from "../types/mcpClient";
import {
  OutboundPolicyError,
  redactUrlForMessage,
  validateOutboundHeaders,
  validateOutboundUrl,
} from "../utils/outbound";
import { IntegrationRegistryError, validateHeaderName } from "./helpers";
import {
  DEFAULT_AUTH_TIMEOUT_MS,
  DEFAULT_MAX_MCP_RESPONSE_BYTES,
  DEFAULT_MAX_METADATA_BYTES,
  DEFAULT_MAX_TOOL_PAGES,
  buildStaticTokenHeaders,
  collectUrlSecrets,
  createInstrumentedSafeFetch,
  discoverOAuthInfoSafe,
  sanitizeSecretMessage,
  splitScopes,
  summarizeOAuthDiscovery,
} from "./oauth";
import {
  getConnection,
  saveConnectionCatalog,
  saveConnectionSecrets,
  setConnectionEnabled,
  updateConnection,
} from "./registry";

type ProbeErrorResult = Extract<McpProbeResult, { kind: "unsupported_transport" | "error" }>;

function mapProbeError(endpointUrl: string, error: unknown): ProbeErrorResult {
  const safeEndpointUrl = redactUrlForMessage(endpointUrl);
  const urlSecrets = collectUrlSecrets(endpointUrl);
  if (error instanceof McpClientError) {
    const safeMessage = sanitizeSecretMessage(error.message, urlSecrets, "Failed to probe MCP endpoint");
    if (error.code === "unsupported_transport" || error.code === "legacy_sse_rejected") {
      return {
        kind: "unsupported_transport",
        endpointUrl: safeEndpointUrl,
        code: error.code,
        message: safeMessage,
      };
    }
    return {
      kind: "error",
      endpointUrl: safeEndpointUrl,
      code: error.code,
      message: safeMessage,
      ...(error.status !== undefined ? { status: error.status } : {}),
    };
  }
  if (error instanceof OutboundPolicyError || error instanceof IntegrationRegistryError) {
    return {
      kind: "error",
      endpointUrl: safeEndpointUrl,
      code: error.code,
      message: sanitizeSecretMessage(error.message, urlSecrets, "Failed to probe MCP endpoint"),
    };
  }
  return {
    kind: "error",
    endpointUrl: safeEndpointUrl,
    code: "upstream_error",
    message: sanitizeSecretMessage(
      error instanceof Error ? error.message : "Failed to probe MCP endpoint",
      urlSecrets,
      "Failed to probe MCP endpoint",
    ),
  };
}

async function validateProbeTransport(
  endpointUrl: string,
  transport: McpProbeInput["transport"],
  headers: Record<string, string> | undefined,
  outbound: OutboundPolicyOptions | undefined,
  timeoutMs: number,
  maxResponseBytes: number,
): Promise<{ url: string } | ProbeErrorResult> {
  let validatedUrl: URL;
  try {
    validatedUrl = assertStreamableHttpEndpoint(endpointUrl, transport);
    validateOutboundHeaders(headers);
    validatedUrl = await validateOutboundUrl(validatedUrl, outbound);
  } catch (error) {
    return mapProbeError(endpointUrl, error);
  }

  const safe = createInstrumentedSafeFetch({
    ...outbound,
    timeoutMs,
    maxResponseBytes,
  });
  let isLegacySse = false;
  try {
    isLegacySse = await detectLegacySseEndpoint(validatedUrl.href, safe.fetch, timeoutMs);
  } catch (error) {
    return mapProbeError(validatedUrl.href, error);
  }
  if (safe.getLastPolicyError()) {
    return mapProbeError(validatedUrl.href, safe.getLastPolicyError());
  }
  if (isLegacySse) {
    return {
      kind: "unsupported_transport",
      endpointUrl: redactUrlForMessage(validatedUrl.href),
      code: "legacy_sse_rejected",
      message:
        "Legacy HTTP+SSE endpoints are not supported. Use a Streamable HTTP MCP endpoint URL.",
    };
  }

  return { url: validatedUrl.href };
}

async function attemptAnonymousList(input: {
  url: string;
  headers?: Record<string, string>;
  outbound?: OutboundPolicyOptions;
  timeoutMs: number;
  maxMcpResponseBytes: number;
  maxToolPages: number;
}): Promise<
  | {
      ok: true;
      era: "modern" | "legacy";
      protocolVersion: string | null;
      tools: McpDiscoveredTool[];
    }
  | {
      ok: false;
      error: unknown;
      policyError?: OutboundPolicyError;
      challengeScopes: string[];
      resourceMetadataUrl?: URL;
      authRequired: boolean;
      status?: number;
    }
> {
  const safe = createInstrumentedSafeFetch({
    ...input.outbound,
    timeoutMs: input.timeoutMs,
    maxResponseBytes: input.maxMcpResponseBytes,
  });

  let session;
  try {
    session = await connectMcpClient({
      url: input.url,
      protocolMode: "auto",
      headers: input.headers,
      timeoutMs: input.timeoutMs,
      maxToolPages: input.maxToolPages,
      safeFetch: safe.fetch,
    });
    const tools = await session.listTools(input.maxToolPages);
    return {
      ok: true,
      era: session.era,
      protocolVersion: session.protocolVersion ?? null,
      tools,
    };
  } catch (error) {
    const challenge = safe.getLastAuthChallenge();
    const policyError = safe.getLastPolicyError();
    const status = error instanceof McpClientError ? error.status : challenge?.status;
    const authRequired =
      (error instanceof McpClientError && error.code === "authorization_required") ||
      status === 401 ||
      status === 403;
    return {
      ok: false,
      error,
      policyError,
      challengeScopes: splitScopes(challenge?.scope),
      resourceMetadataUrl: challenge?.resourceMetadataUrl,
      authRequired,
      status,
    };
  } finally {
    await session?.close().catch(() => {});
  }
}

function buildOAuthProbeOutcome(
  endpointUrl: string,
  anonymousListingSucceeded: boolean,
  oauth: McpDiscoveredOAuthSummary,
  challengeScopes: string[],
): McpProbeResult {
  if (oauth.requiresManualCredentials) {
    return {
      kind: "manual_credentials_required",
      endpointUrl,
      anonymousListingSucceeded,
      oauth,
      challengeScopes,
      message: oauth.cimdSupported
        ? "Authorization server advertises CIMD, which requires a public HTTPS client metadata URL. Select or create an OAuth profile or supply client credentials."
        : "Authorization server requires a pre-registered OAuth client ID (and optional secret).",
    };
  }
  const methodLabel =
    oauth.registrationMethod === "cimd"
      ? "client metadata document identification (CIMD)"
      : "dynamic client registration (DCR)";
  return {
    kind: "oauth_discovered",
    endpointUrl,
    anonymousListingSucceeded,
    oauth,
    challengeScopes,
    message: `Discovered OAuth 2.0 metadata using ${methodLabel}.`,
  };
}

/**
 * Probes a remote Streamable HTTP MCP endpoint for transport compatibility,
 * anonymous listing capability, and OAuth/static-token requirements.
 */
export async function probeMcpConnection(input: McpProbeInput): Promise<McpProbeResult> {
  const authMode = input.authMode ?? "auto";
  const timeoutMs = input.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  const maxMetadataBytes = input.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES;
  const maxMcpResponseBytes = input.maxMcpResponseBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES;
  const maxToolPages = input.maxToolPages ?? DEFAULT_MAX_TOOL_PAGES;

  const validated = await validateProbeTransport(
    input.endpointUrl,
    input.transport,
    input.headers,
    input.outbound,
    timeoutMs,
    maxMetadataBytes,
  );
  if ("kind" in validated) return validated;

  const url = validated.url;
  const listResult = await attemptAnonymousList({
    url,
    headers: input.headers,
    outbound: input.outbound,
    timeoutMs,
    maxMcpResponseBytes,
    maxToolPages,
  });

  if (!listResult.ok && listResult.policyError) {
    return mapProbeError(url, listResult.policyError);
  }
  if (!listResult.ok && listResult.error instanceof OutboundPolicyError) {
    return mapProbeError(url, listResult.error);
  }
  if (
    !listResult.ok &&
    listResult.error instanceof McpClientError &&
    (listResult.error.code === "unsupported_transport" ||
      listResult.error.code === "legacy_sse_rejected" ||
      listResult.error.code === "invalid_endpoint" ||
      listResult.error.code === "timeout")
  ) {
    return mapProbeError(url, listResult.error);
  }

  if (authMode === "none") {
    if (listResult.ok) {
      return {
        kind: "anonymous_ok",
        endpointUrl: url,
        era: listResult.era,
        protocolVersion: listResult.protocolVersion,
        tools: listResult.tools,
        anonymousListingSucceeded: true,
        oauthAllowed: true,
      };
    }
    if (listResult.authRequired) {
      return {
        kind: "token_required",
        endpointUrl: url,
        anonymousListingSucceeded: false,
        challengeScopes: listResult.challengeScopes,
        message: "Server requires authentication and cannot be connected in None mode.",
      };
    }
    return mapProbeError(url, listResult.error);
  }

  if (authMode === "token") {
    return {
      kind: "token_required",
      endpointUrl: url,
      anonymousListingSucceeded: listResult.ok,
      challengeScopes: listResult.ok ? [] : listResult.challengeScopes,
      message: listResult.ok
        ? "Server allows anonymous tool listing; enter a bearer token or custom header to authenticate calls."
        : "Enter a bearer token or validated custom authentication header to verify this server.",
    };
  }

  // `auto` and `oauth`: discover OAuth metadata even when anonymous tools/list succeeds (e.g. Google MCP).
  let oauthSummary: McpDiscoveredOAuthSummary | undefined;
  try {
    const discovered = await discoverOAuthInfoSafe({
      endpointUrl: url,
      resourceMetadataUrl: listResult.ok ? undefined : listResult.resourceMetadataUrl,
      overrides: input.overrides,
      outbound: input.outbound,
      timeoutMs,
      maxMetadataBytes,
    });
    if (discovered) {
      oauthSummary = summarizeOAuthDiscovery(discovered, input.clientMetadataUrl);
    }
  } catch (error) {
    return mapProbeError(url, error);
  }

  if (authMode === "oauth") {
    if (oauthSummary) {
      return buildOAuthProbeOutcome(
        url,
        listResult.ok,
        oauthSummary,
        listResult.ok ? [] : listResult.challengeScopes,
      );
    }
    return {
      kind: "error",
      endpointUrl: redactUrlForMessage(url),
      code: "incomplete_oauth_metadata",
      message:
        "Could not discover OAuth metadata. Provide validated issuer, authorization URL, and token URL overrides.",
    };
  }

  // `auto` mode
  if (listResult.ok) {
    return {
      kind: "anonymous_ok",
      endpointUrl: url,
      era: listResult.era,
      protocolVersion: listResult.protocolVersion,
      tools: listResult.tools,
      anonymousListingSucceeded: true,
      oauthAllowed: true,
      ...(oauthSummary ? { oauth: oauthSummary } : {}),
    };
  }

  if (listResult.authRequired) {
    if (oauthSummary) {
      return buildOAuthProbeOutcome(url, false, oauthSummary, listResult.challengeScopes);
    }
    return {
      kind: "token_required",
      endpointUrl: url,
      anonymousListingSucceeded: false,
      challengeScopes: listResult.challengeScopes,
      message:
        "Server requires authentication and did not advertise OAuth metadata. Provide a bearer token or API key header, or switch to OAuth 2.0.",
    };
  }

  return mapProbeError(url, listResult.error);
}

/** Validates, verifies against the remote server, encrypts, and stores static token/API key auth. */
export async function configureStaticTokenConnection(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  input: McpStaticTokenSetupInput,
): Promise<McpStaticTokenSetupResult> {
  const connection = await getConnection(db, env, userId, input.connectionId);
  if (!connection) {
    return { status: "error", code: "connection_not_found", message: "Connection not found" };
  }
  if (connection.authMode !== "token" && connection.authMode !== "auto") {
    return {
      status: "error",
      code: "invalid_auth_mode",
      message: `Static token authentication cannot be configured for auth mode "${connection.authMode}"`,
    };
  }

  const token = input.token.trim();
  if (!token || /[\r\n\0]/.test(token)) {
    return {
      status: "error",
      code: "invalid_token",
      message: "Token value must be non-empty and must not contain control characters",
    };
  }

  const endpointSecrets = collectUrlSecrets(connection.endpointUrl);
  const secretsToScrub = [token, ...endpointSecrets];
  const tokenSecrets = secretsToScrub;
  let customHeaderName: string | null = null;
  let headerName = "Authorization";
  let headers: Record<string, string>;
  try {
    customHeaderName = validateHeaderName(input.customHeaderName);
    const built = buildStaticTokenHeaders(token, customHeaderName);
    headerName = built.headerName;
    headers = built.headers;
  } catch (error) {
    return {
      status: "error",
      code: error instanceof OutboundPolicyError || error instanceof IntegrationRegistryError
        ? error.code
        : "invalid_header",
      message: sanitizeSecretMessage(
        error instanceof Error ? error.message : "Invalid authentication header",
        tokenSecrets,
      ),
    };
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  const maxMcpResponseBytes = input.maxMcpResponseBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES;
  const transportCheck = await validateProbeTransport(
    connection.endpointUrl,
    "streamable-http",
    headers,
    input.outbound,
    timeoutMs,
    DEFAULT_MAX_METADATA_BYTES,
  );
  if ("kind" in transportCheck) {
    if (transportCheck.kind === "unsupported_transport") {
      return {
        status: "unsupported_transport",
        code: transportCheck.code,
        message: sanitizeSecretMessage(transportCheck.message, tokenSecrets),
      };
    }
    return {
      status: "error",
      code: transportCheck.code,
      message: sanitizeSecretMessage(transportCheck.message, tokenSecrets),
      statusCode: transportCheck.status,
    };
  }

  const safe = createInstrumentedSafeFetch({
    ...input.outbound,
    timeoutMs,
    maxResponseBytes: maxMcpResponseBytes,
  });

  let tools: McpDiscoveredTool[];
  let protocolVersion: string | null = null;
  let session;
  try {
    session = await connectMcpClient({
      url: transportCheck.url,
      protocolMode: "auto",
      headers,
      timeoutMs,
      maxToolPages: input.maxToolPages ?? DEFAULT_MAX_TOOL_PAGES,
      safeFetch: safe.fetch,
    });
    tools = await session.listTools(input.maxToolPages ?? DEFAULT_MAX_TOOL_PAGES);
    protocolVersion = session.protocolVersion ?? null;
  } catch (error) {
    const policyError = safe.getLastPolicyError();
    const challenge = safe.getLastAuthChallenge();
    const activeError = policyError ?? error;
    const statusCode = activeError instanceof McpClientError ? activeError.status : challenge?.status;
    if (
      activeError instanceof McpClientError &&
      (activeError.code === "unsupported_transport" || activeError.code === "legacy_sse_rejected")
    ) {
      return {
        status: "unsupported_transport",
        code: activeError.code,
        message: sanitizeSecretMessage(activeError.message, tokenSecrets),
      };
    }
    if (
      (activeError instanceof McpClientError && activeError.code === "authorization_required") ||
      statusCode === 401 ||
      statusCode === 403
    ) {
      return {
        status: "authorization_required",
        code: "authorization_required",
        message: sanitizeSecretMessage(
          activeError instanceof Error ? activeError.message : "Authentication failed",
          tokenSecrets,
          "Server rejected the provided token or API key",
        ),
        statusCode,
      };
    }
    return {
      status: "error",
      code: activeError instanceof OutboundPolicyError || activeError instanceof McpClientError
        ? activeError.code
        : "upstream_error",
      message: sanitizeSecretMessage(
        activeError instanceof Error ? activeError.message : "Failed to verify token",
        tokenSecrets,
      ),
      statusCode,
    };
  } finally {
    await session?.close().catch(() => {});
  }

  let savedConnection;
  try {
    savedConnection = await saveConnectionSecrets(db, env, userId, connection.id, {
      kind: "token",
      token,
      customHeaderName,
      nowIso: input.nowIso,
    });
  } catch (error) {
    return {
      status: "error",
      code: error instanceof IntegrationRegistryError ? error.code : "secret_save_failed",
      message: sanitizeSecretMessage(
        error instanceof Error ? error.message : "Failed to save credentials",
        tokenSecrets,
      ),
    };
  }
  if (!savedConnection) {
    return { status: "error", code: "connection_not_found", message: "Connection not found" };
  }

  const catalog = await saveConnectionCatalog(db, env, userId, connection.id, {
    tools,
    protocolVersion,
    fetchedAt: input.nowIso,
  });
  if (!catalog) {
    return { status: "error", code: "connection_not_found", message: "Connection not found" };
  }

  return {
    status: "connected",
    connection: (await getConnection(db, env, userId, connection.id)) ?? savedConnection,
    catalog,
    tools,
    headerMasked: headerName,
  };
}

/** Verifies an unauthenticated Streamable HTTP connection and populates its tool catalog. */
export async function configureNoneConnection(
  db: D1Database,
  env: IntegrationCryptoEnv,
  userId: string,
  input: McpNoneSetupInput,
): Promise<McpNoneSetupResult> {
  const connection = await getConnection(db, env, userId, input.connectionId);
  if (!connection) {
    return { status: "error", code: "connection_not_found", message: "Connection not found" };
  }
  if (connection.authMode !== "none" && connection.authMode !== "auto") {
    return {
      status: "error",
      code: "invalid_auth_mode",
      message: `Unauthenticated mode cannot be configured for auth mode "${connection.authMode}"`,
    };
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  const maxMcpResponseBytes = input.maxMcpResponseBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES;
  const transportCheck = await validateProbeTransport(
    connection.endpointUrl,
    "streamable-http",
    undefined,
    input.outbound,
    timeoutMs,
    DEFAULT_MAX_METADATA_BYTES,
  );
  if ("kind" in transportCheck) {
    if (transportCheck.kind === "unsupported_transport") {
      return {
        status: "unsupported_transport",
        code: transportCheck.code,
        message: transportCheck.message,
      };
    }
    return {
      status: "error",
      code: transportCheck.code,
      message: transportCheck.message,
      statusCode: transportCheck.status,
    };
  }

  const listResult = await attemptAnonymousList({
    url: transportCheck.url,
    outbound: input.outbound,
    timeoutMs,
    maxMcpResponseBytes,
    maxToolPages: input.maxToolPages ?? DEFAULT_MAX_TOOL_PAGES,
  });

  if (!listResult.ok) {
    const endpointSecrets = collectUrlSecrets(connection.endpointUrl);
    if (listResult.policyError) {
      return {
        status: "error",
        code: listResult.policyError.code,
        message: sanitizeSecretMessage(
          listResult.policyError.message,
          endpointSecrets,
          "Failed to verify connection",
        ),
      };
    }
    if (listResult.authRequired) {
      return {
        status: "authorization_required",
        code: "authorization_required",
        message: "Server requires authentication and cannot be connected without credentials.",
        statusCode: listResult.status,
      };
    }
    if (
      listResult.error instanceof McpClientError &&
      (listResult.error.code === "unsupported_transport" ||
        listResult.error.code === "legacy_sse_rejected")
    ) {
      return {
        status: "unsupported_transport",
        code: listResult.error.code,
        message: sanitizeSecretMessage(
          listResult.error.message,
          endpointSecrets,
          "Unsupported MCP transport",
        ),
      };
    }
    return {
      status: "error",
      code: listResult.error instanceof OutboundPolicyError || listResult.error instanceof McpClientError
        ? listResult.error.code
        : "upstream_error",
      message: sanitizeSecretMessage(
        listResult.error instanceof Error ? listResult.error.message : "Failed to verify connection",
        endpointSecrets,
        "Failed to verify connection",
      ),
      statusCode: listResult.status,
    };
  }

  if (connection.authMode === "auto") {
    await updateConnection(db, env, userId, connection.id, {
      authMode: "none",
      nowIso: input.nowIso,
    });
  }

  const catalog = await saveConnectionCatalog(db, env, userId, connection.id, {
    tools: listResult.tools,
    protocolVersion: listResult.protocolVersion,
    fetchedAt: input.nowIso,
  });
  if (!catalog) {
    return { status: "error", code: "connection_not_found", message: "Connection not found" };
  }

  const enabled = await setConnectionEnabled(db, env, userId, connection.id, true, input.nowIso);
  if (!enabled) {
    return { status: "error", code: "connection_not_found", message: "Connection not found" };
  }

  return {
    status: "connected",
    connection: enabled,
    catalog,
    tools: listResult.tools,
  };
}
