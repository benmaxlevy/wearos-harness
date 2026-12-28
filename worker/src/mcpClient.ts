import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  isInputRequiredResult,
  specTypeSchemas,
  withInputRequired,
  type OAuthClientProvider,
  type RequestOptions,
} from "@modelcontextprotocol/client";
import type {
  McpClientErrorCode,
  McpClientOptions,
  McpClientSession,
  McpDiscoveredTool,
  McpFormElicitationPrompt,
  McpGoogleApprovalChallenge,
  McpSpikeOAuthProviderOptions,
  McpToolCallContinuation,
  McpToolCallOutcome,
  McpToolContentBlock,
  McpTransportKind,
} from "./types/mcpClient";
import {
  OutboundPolicyError,
  createSafeOutboundFetch,
  redactUrlForMessage,
  redactUrlsInMessage,
  validateOutboundHeaders,
  validateOutboundUrlSync,
} from "./utils/outbound";

const DEFAULT_CLIENT_INFO = { name: "wearos-harness", version: "1.0.0" };
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_TOOL_PAGES = 8;
const MODERN_VERSION = "2026-07-28";
const MAX_SSE_PROBE_BYTES = 4096;

export class McpClientError extends Error {
  constructor(
    public readonly code: McpClientErrorCode,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "McpClientError";
  }
}

export function assertStreamableHttpEndpoint(
  rawUrl: string,
  transportKind: McpTransportKind = "streamable-http",
): URL {
  if (transportKind === "stdio") {
    throw new McpClientError("unsupported_transport", "stdio transport is not supported");
  }
  if (transportKind === "sse") {
    throw new McpClientError("legacy_sse_rejected", "Legacy HTTP+SSE transport is not supported");
  }
  const trimmed = rawUrl.trim();
  if (/^(stdio|command|exec|ws|wss):/i.test(trimmed)) {
    throw new McpClientError(
      "unsupported_transport",
      `Unsupported MCP endpoint scheme in "${redactUrlForMessage(trimmed)}"`,
    );
  }
  if (/^sse:/i.test(trimmed)) {
    throw new McpClientError("legacy_sse_rejected", "Legacy HTTP+SSE transport is not supported");
  }
  return validateOutboundUrlSync(trimmed);
}

export async function detectLegacySseEndpoint(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<boolean> {
  let endpointUrl: URL;
  try {
    endpointUrl = assertStreamableHttpEndpoint(url);
  } catch (error) {
    throw mapSdkError(error);
  }
  const safeFetch = createSafeOutboundFetch({ baseFetch: fetchFn, timeoutMs });
  const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  let response: Response;
  try {
    response = await safeFetch(endpointUrl.href, {
      method: "GET",
      headers: { Accept: "text/event-stream" },
      signal: timeoutSignal,
    });
  } catch {
    return false;
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!response.ok || !contentType.includes("text/event-stream") || !response.body) {
    await response.body?.cancel().catch(() => {});
    return false;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let bytesRead = 0;

  let onAbort: (() => void) | undefined;
  const abortPromise = timeoutSignal
    ? new Promise<never>((_resolve, reject) => {
        if (timeoutSignal.aborted) {
          reject(timeoutSignal.reason);
          return;
        }
        onAbort = () => reject(timeoutSignal.reason);
        timeoutSignal.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  abortPromise?.catch(() => {});

  try {
    for (;;) {
      const readPromise = reader.read();
      const { done, value } = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise;
      if (done) {
        buffer += decoder.decode();
        return /(?:^|\r?\n)event:\s*endpoint\s*(?:\r?\n|$)/i.test(buffer);
      }
      if (value) {
        const remaining = MAX_SSE_PROBE_BYTES - bytesRead;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        bytesRead += slice.byteLength;
        buffer += decoder.decode(slice, { stream: bytesRead < MAX_SSE_PROBE_BYTES });
      }
      if (/(?:^|\r?\n)event:\s*endpoint\s*\r?\n/i.test(buffer)) return true;

      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const meaningfulLines = frame
          .split(/\r?\n/)
          .filter((line) => line.trim() !== "" && !line.startsWith(":"));
        if (meaningfulLines.length === 0) continue;
        if (meaningfulLines.some((line) => /^event:\s*endpoint\s*$/i.test(line))) return true;
        return false;
      }

      if (bytesRead >= MAX_SSE_PROBE_BYTES) {
        return /(?:^|\r?\n)event:\s*endpoint\s*(?:\r?\n|$)/i.test(buffer);
      }
    }
  } catch {
    return false;
  } finally {
    if (timeoutSignal && onAbort) {
      timeoutSignal.removeEventListener("abort", onAbort);
    }
    await reader.cancel().catch(() => {});
  }
}

export function augmentGoogleAuthorizationUrl(url: URL): URL {
  const next = new URL(url.href);
  if (!next.searchParams.has("access_type")) next.searchParams.set("access_type", "offline");
  if (!next.searchParams.has("prompt")) next.searchParams.set("prompt", "consent");
  return next;
}

export function buildOAuthProvider(options: McpSpikeOAuthProviderOptions): OAuthClientProvider {
  const { store } = options;

  return {
    get redirectUrl() {
      return options.redirectUrl;
    },
    get clientMetadata() {
      return options.clientMetadata;
    },
    clientMetadataUrl: options.clientMetadataUrl,
    state: async () => {
      const value = options.state ? await options.state() : crypto.randomUUID();
      store.lastState = value;
      return value;
    },
    clientInformation: async (ctx) => {
      const stored = store.clientInformation ?? options.staticClientInformation;
      if (!stored) return undefined;
      if (ctx?.issuer && stored.issuer && stored.issuer !== ctx.issuer) return undefined;
      return stored;
    },
    saveClientInformation: async (info, ctx) => {
      store.clientInformation = ctx?.issuer && !info.issuer
        ? { ...info, issuer: ctx.issuer }
        : info;
    },
    tokens: async (ctx) => {
      const stored = store.tokens;
      if (!stored) return undefined;
      if (ctx?.issuer && stored.issuer && stored.issuer !== ctx.issuer) return undefined;
      return stored;
    },
    saveTokens: async (tokens, ctx) => {
      const issuer = tokens.issuer ?? ctx?.issuer;
      const previous = store.tokens;
      const sameIssuer = Boolean(
        previous && issuer && previous.issuer && previous.issuer === issuer,
      );
      store.tokens = {
        ...tokens,
        ...(issuer ? { issuer } : {}),
        ...(!tokens.refresh_token && sameIssuer && previous?.refresh_token
          ? { refresh_token: previous.refresh_token }
          : {}),
      };
    },
    saveCodeVerifier: async (codeVerifier) => {
      store.codeVerifier = codeVerifier;
    },
    codeVerifier: async () => {
      if (!store.codeVerifier) {
        throw new McpClientError("authorization_required", "Missing PKCE code verifier");
      }
      return store.codeVerifier;
    },
    discoveryState: async () => store.discoveryState,
    saveDiscoveryState: async (state) => {
      store.discoveryState = state;
    },
    redirectToAuthorization: async (authorizationUrl) => {
      const target = options.googleOfflineAccess
        ? augmentGoogleAuthorizationUrl(authorizationUrl)
        : new URL(authorizationUrl.href);
      store.lastAuthorizationUrl = target.href;
      await options.onRedirect?.(target);
    },
    scopeForRefresh: options.scopeForRefresh,
    invalidateCredentials: async (scope) => {
      if (scope === "all" || scope === "tokens") store.tokens = undefined;
      if (scope === "all" || scope === "client") store.clientInformation = undefined;
      if (scope === "all" || scope === "verifier") store.codeVerifier = undefined;
      if (scope === "all" || scope === "discovery") store.discoveryState = undefined;
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function extractGoogleErrorReasons(meta: Record<string, unknown> | undefined): string[] {
  const googleError = asRecord(meta?.["google.com/error"]);
  const details = googleError?.details;
  if (!Array.isArray(details)) return [];
  const reasons: string[] = [];
  for (const item of details) {
    const reason = asRecord(item)?.reason;
    if (typeof reason === "string" && reason) reasons.push(reason);
  }
  return reasons;
}

export function parseGoogleApprovalChallenge(
  requestState: string | undefined,
  inputRequests: Record<string, unknown> | undefined,
): McpGoogleApprovalChallenge | undefined {
  if (typeof requestState !== "string" || !requestState || !inputRequests) return undefined;
  const keys = Object.keys(inputRequests);
  if (keys.length !== 1 || keys[0] !== "approval_choice") return undefined;

  const entry = asRecord(inputRequests.approval_choice);
  const params = asRecord(entry?.params);
  const requestedSchema = asRecord(params?.requestedSchema);
  const properties = asRecord(requestedSchema?.properties);
  const choice = asRecord(properties?.approval_choice);
  if (
    entry?.method !== "elicitation/create" ||
    params?.mode !== "form" ||
    typeof params.message !== "string" ||
    !Array.isArray(choice?.enum)
  ) {
    return undefined;
  }

  const enumValues = choice.enum.filter((value): value is string => typeof value === "string");
  return {
    requestState,
    key: "approval_choice",
    message: params.message,
    question: typeof choice.title === "string" ? choice.title : "Allow this Google action?",
    allowOnce: enumValues.includes("ALLOW_ONCE"),
    enumValues,
  };
}

function buildGoogleApprovalInputResponses(allowOnce: boolean): Record<string, unknown> {
  return {
    approval_choice: allowOnce
      ? { action: "accept", content: { approval_choice: "ALLOW_ONCE" } }
      : { action: "decline" },
  };
}

export function createGoogleApprovalContinuation(
  challenge: McpGoogleApprovalChallenge,
  choice: "allow_once" | "deny",
): McpToolCallContinuation {
  if (choice === "allow_once" && !challenge.allowOnce) {
    throw new McpClientError(
      "approval_unavailable",
      "Challenge does not permit ALLOW_ONCE approval",
    );
  }
  return {
    requestState: challenge.requestState,
    inputResponses: buildGoogleApprovalInputResponses(choice === "allow_once"),
  };
}

function redactRedirectErrorMessage(message: string): string {
  return redactUrlsInMessage(message);
}

function mapSdkError(error: unknown): McpClientError {
  if (error instanceof McpClientError) return error;
  const policyError =
    error instanceof OutboundPolicyError
      ? error
      : error instanceof Error && error.cause instanceof OutboundPolicyError
        ? error.cause
        : undefined;
  if (policyError) {
    if (policyError.code === "timeout") return new McpClientError("timeout", policyError.message);
    if (policyError.code === "response_too_large") {
      return new McpClientError("response_too_large", policyError.message);
    }
    return new McpClientError("invalid_endpoint", policyError.message);
  }
  if (error instanceof UnauthorizedError) {
    return new McpClientError("authorization_required", error.message, 401);
  }
  if (error instanceof SdkHttpError) {
    const status = typeof error.data?.status === "number" ? error.data.status : undefined;
    const message = redactRedirectErrorMessage(error.message);
    if (status === 401 || status === 403) {
      return new McpClientError("authorization_required", message, status);
    }
    if (status === 400 || status === 404 || status === 409 || status === 422) {
      return new McpClientError("request_rejected", message, status);
    }
    return new McpClientError("upstream_error", message, status);
  }
  if (error instanceof ProtocolError) {
    if (error.code === -32021) {
      return new McpClientError("approval_unavailable", error.message);
    }
    if (error.code === -32600 || error.code === -32601 || error.code === -32602) {
      return new McpClientError("request_rejected", error.message);
    }
    return new McpClientError("upstream_error", error.message);
  }
  if (error instanceof SdkError) {
    if (error.code === SdkErrorCode.RequestTimeout) {
      return new McpClientError("timeout", error.message);
    }
    return new McpClientError("upstream_error", redactRedirectErrorMessage(error.message));
  }
  return new McpClientError(
    "upstream_error",
    redactRedirectErrorMessage(error instanceof Error ? error.message : String(error)),
  );
}

function toFormElicitationPrompt(
  key: string,
  params: Record<string, unknown>,
): McpFormElicitationPrompt {
  const schema = asRecord(params.requestedSchema) ?? {};
  const properties = asRecord(schema.properties);
  const approvalChoice = asRecord(properties?.approval_choice);
  const enumValues = Array.isArray(approvalChoice?.enum) ? approvalChoice.enum : [];
  return {
    key,
    message: typeof params.message === "string" ? params.message : "Input required",
    title: typeof approvalChoice?.title === "string" ? approvalChoice.title : undefined,
    allowOnce: enumValues.includes("ALLOW_ONCE"),
    schema,
    rawParams: params,
  };
}

function normalizeToolCallOutcome(raw: unknown): McpToolCallOutcome {
  if (isInputRequiredResult(raw)) {
    const inputRequests = asRecord(raw.inputRequests) ?? {};
    const requestState = typeof raw.requestState === "string" ? raw.requestState : "";
    return {
      kind: "input_required",
      requestState,
      inputRequests,
      googleChallenge: parseGoogleApprovalChallenge(requestState, inputRequests),
    };
  }
  const result = asRecord(raw) ?? {};
  const content: McpToolContentBlock[] = Array.isArray(result.content)
    ? result.content.filter((item): item is McpToolContentBlock => asRecord(item) !== undefined)
    : [];
  const text = content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
  const meta = asRecord(result._meta);
  return {
    kind: "complete",
    isError: result.isError === true,
    content,
    structuredContent: result.structuredContent,
    text,
    meta,
    googleErrorReasons: extractGoogleErrorReasons(meta),
  };
}

function normalizeDiscoveredTool(tool: McpDiscoveredTool): McpDiscoveredTool {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
  };
}

export async function connectMcpClient(options: McpClientOptions): Promise<McpClientSession> {
  let endpointUrl: URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxToolPagesDefault = options.maxToolPages ?? DEFAULT_MAX_TOOL_PAGES;
  const protocolMode = options.protocolMode ?? "auto";
  const autoFulfill = Boolean(options.inputRequiredAutoFulfill && options.elicitationHandler);

  try {
    endpointUrl = assertStreamableHttpEndpoint(options.url, options.transport);
    validateOutboundHeaders(options.headers);
  } catch (error) {
    throw mapSdkError(error);
  }

  const safeFetch =
    options.safeFetch ??
    createSafeOutboundFetch({
      ...options.outbound,
      timeoutMs: options.outbound?.timeoutMs ?? timeoutMs,
    });

  const headers = new Headers(options.headers);
  if (options.bearerToken && !options.authProvider) {
    headers.set("Authorization", `Bearer ${options.bearerToken}`);
  }

  const client = new Client(options.clientInfo ?? DEFAULT_CLIENT_INFO, {
    capabilities: options.capabilities ?? { elicitation: { form: {} } },
    versionNegotiation:
      protocolMode === "legacy"
        ? undefined
        : protocolMode === "2026-07-28"
          ? { mode: { pin: MODERN_VERSION }, probe: { timeoutMs } }
          : { mode: "auto", probe: { timeoutMs } },
    inputRequired: { autoFulfill },
    listMaxPages: maxToolPagesDefault,
  });

  if (options.elicitationHandler) {
    const handler = options.elicitationHandler;
    client.setRequestHandler("elicitation/create", async (request) => {
      const params = asRecord(request.params) ?? {};
      const key = asRecord(asRecord(params.requestedSchema)?.properties)?.approval_choice
        ? "approval_choice"
        : "form";
      const decision = await handler(toFormElicitationPrompt(key, params));
      if (decision.action === "accept") {
        return { action: "accept", content: decision.content };
      }
      return { action: decision.action };
    });
  }

  const transport = new StreamableHTTPClientTransport(endpointUrl, {
    fetch: safeFetch,
    requestInit: { headers },
    authProvider: options.authProvider,
    sessionId: options.sessionId,
    redirectPolicy: "same-origin",
    reconnectionOptions: {
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
      maxRetries: 0,
    },
  });

  try {
    if (options.skipDiscoverProbe && protocolMode !== "legacy") {
      await client.connect(transport, {
        timeout: timeoutMs,
        prior: {
          kind: "modern",
          discover: {
            supportedVersions: [MODERN_VERSION],
            capabilities: options.priorModernCapabilities ?? { tools: {} },
            ttlMs: 0,
            cacheScope: "private",
          },
        },
      });
    } else {
      await client.connect(transport, { timeout: timeoutMs });
    }
  } catch (error) {
    await transport.close().catch(() => {});
    throw mapSdkError(error);
  }

  const era = client.getProtocolEra();
  if (!era) {
    await client.close().catch(() => {});
    throw new McpClientError("upstream_error", "MCP client did not negotiate a protocol era");
  }

  return {
    client,
    transport,
    url: endpointUrl.href,
    era,
    protocolVersion: transport.protocolVersion,
    get sessionId() {
      return transport.sessionId;
    },
    listTools: async (maxPages = maxToolPagesDefault): Promise<McpDiscoveredTool[]> => {
      try {
        const tools: McpDiscoveredTool[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < maxPages; page++) {
          const result = await client.request(
            { method: "tools/list", params: cursor !== undefined ? { cursor } : {} },
            { timeout: timeoutMs },
          );
          tools.push(...result.tools.map((tool) => normalizeDiscoveredTool(tool)));
          if (!result.nextCursor) return tools;
          if (seenCursors.has(result.nextCursor)) {
            throw new McpClientError("upstream_error", "Server repeated pagination cursor");
          }
          seenCursors.add(result.nextCursor);
          cursor = result.nextCursor;
        }
        throw new McpClientError("upstream_error", `Tool discovery exceeded ${maxPages} pages`);
      } catch (error) {
        throw mapSdkError(error);
      }
    },
    callTool: async (
      name: string,
      args: Record<string, unknown>,
      continuation?: McpToolCallContinuation,
    ): Promise<McpToolCallOutcome> => {
      try {
        if (era === "modern") {
          const params: Record<string, unknown> = { name, arguments: args };
          if (continuation?.requestState !== undefined) {
            params.requestState = continuation.requestState;
          }
          if (continuation?.inputResponses !== undefined) {
            params.inputResponses = continuation.inputResponses;
          }
          const reqOptions: RequestOptions = {
            timeout: timeoutMs,
            allowInputRequired: !autoFulfill,
          };
          const schema = withInputRequired(specTypeSchemas.CallToolResult);
          const result = await client.request(
            { method: "tools/call", params },
            schema,
            reqOptions,
          );
          return normalizeToolCallOutcome(result);
        }
        const result = await client.callTool({ name, arguments: args }, { timeout: timeoutMs });
        return normalizeToolCallOutcome(result);
      } catch (error) {
        throw mapSdkError(error);
      }
    },
    terminateSession: async (): Promise<void> => {
      try {
        await transport.terminateSession();
      } catch (error) {
        throw mapSdkError(error);
      }
    },
    close: async (): Promise<void> => {
      await client.close();
    },
  };
}
