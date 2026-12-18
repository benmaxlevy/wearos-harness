import type {
  Client,
  ClientCapabilities,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  ServerCapabilities,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { OutboundPolicyError } from "../utils/outbound";

export type McpTransportKind = "streamable-http" | "stdio" | "sse";

export type McpProtocolEra = "modern" | "legacy";

export type McpVersionMode = "auto" | "legacy" | "2026-07-28";

export type McpRedirectMode = "reject" | "validate-same-origin";

export type OutboundPolicyErrorCode =
  | "invalid_url"
  | "insecure_scheme"
  | "url_credentials_forbidden"
  | "blocked_hostname"
  | "blocked_ip_literal"
  | "dns_resolution_required"
  | "dns_resolution_failed"
  | "blocked_resolved_ip"
  | "redirect_not_allowed"
  | "redirect_opaque"
  | "redirect_invalid_target"
  | "redirect_cross_origin"
  | "redirect_method_change"
  | "redirect_limit_exceeded"
  | "unsafe_header"
  | "response_too_large"
  | "timeout";

export type OutboundDnsResolver = (hostname: string) => Promise<string[]>;

export type OutboundPolicyOptions = {
  redirectMode?: McpRedirectMode;
  maxRedirects?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  resolveHostIps?: OutboundDnsResolver;
  requireDnsResolution?: boolean;
  onPolicyError?: (error: OutboundPolicyError) => void;
  baseFetch?: typeof fetch;
};

export type McpClientErrorCode =
  | "unsupported_transport"
  | "legacy_sse_rejected"
  | "invalid_endpoint"
  | "timeout"
  | "response_too_large"
  | "authorization_required"
  | "approval_unavailable"
  | "approval_denied"
  | "policy_block"
  | "request_rejected"
  | "upstream_error";

export type McpFormElicitationPrompt = {
  key: string;
  message: string;
  title?: string;
  allowOnce: boolean;
  schema: Record<string, unknown>;
  rawParams: Record<string, unknown>;
};

export type McpElicitationDecision =
  | { action: "accept"; content: Record<string, string | number | boolean | string[]> }
  | { action: "decline" | "cancel" };

export type McpGoogleApprovalChallenge = {
  requestState: string;
  key: string;
  message: string;
  question: string;
  allowOnce: boolean;
  enumValues: string[];
};

export type McpDiscoveredTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

export type McpToolContentBlock = {
  type: string;
  text?: string;
  [key: string]: unknown;
};

export type McpToolCallContinuation = {
  requestState?: string;
  inputResponses?: Record<string, unknown>;
};

export type McpToolCallOutcome =
  | {
      kind: "complete";
      isError: boolean;
      content: McpToolContentBlock[];
      structuredContent?: unknown;
      text: string;
      meta?: Record<string, unknown>;
      googleErrorReasons: string[];
    }
  | {
      kind: "input_required";
      requestState: string;
      inputRequests: Record<string, unknown>;
      googleChallenge?: McpGoogleApprovalChallenge;
    };

export type McpClientOptions = {
  url: string;
  transport?: McpTransportKind;
  protocolMode?: McpVersionMode;
  skipDiscoverProbe?: boolean;
  priorModernCapabilities?: ServerCapabilities;
  clientInfo?: { name: string; version: string };
  capabilities?: ClientCapabilities;
  headers?: Record<string, string>;
  bearerToken?: string;
  authProvider?: OAuthClientProvider;
  sessionId?: string;
  timeoutMs?: number;
  maxToolPages?: number;
  outbound?: OutboundPolicyOptions;
  safeFetch?: typeof fetch;
  inputRequiredAutoFulfill?: boolean;
  elicitationHandler?: (prompt: McpFormElicitationPrompt) => Promise<McpElicitationDecision>;
};

export type McpClientSession = {
  client: Client;
  transport: StreamableHTTPClientTransport;
  url: string;
  era: McpProtocolEra;
  protocolVersion?: string;
  sessionId?: string;
  listTools: (maxPages?: number) => Promise<McpDiscoveredTool[]>;
  callTool: (
    name: string,
    args: Record<string, unknown>,
    continuation?: McpToolCallContinuation,
  ) => Promise<McpToolCallOutcome>;
  terminateSession: () => Promise<void>;
  close: () => Promise<void>;
};

export type McpOAuthStateStore = {
  tokens?: StoredOAuthTokens;
  clientInformation?: StoredOAuthClientInformation;
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
  lastAuthorizationUrl?: string;
  lastState?: string;
};

export type WorkerdDnsCapabilities = {
  hasGlobalDns: boolean;
  hasAbortSignalTimeout: boolean;
  hasAbortSignalAny: boolean;
  manualRedirectSupported: boolean;
};

export type McpSpikeOAuthProviderOptions = {
  redirectUrl: string;
  clientMetadata: OAuthClientMetadata;
  clientMetadataUrl?: string;
  staticClientInformation?: StoredOAuthClientInformation;
  googleOfflineAccess?: boolean;
  store: McpOAuthStateStore;
  onRedirect?: (url: URL) => void | Promise<void>;
  scopeForRefresh?: (tokens: StoredOAuthTokens) => string | undefined | Promise<string | undefined>;
  state?: () => string | Promise<string>;
};
