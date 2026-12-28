import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession, upsertUserByGoogleSub } from "../src/db";
import { sha256Hex } from "../src/auth";
import { app } from "../src/index";
import {
  buildOAuthProvider,
  detectLegacySseEndpoint,
} from "../src/mcpClient";
import {
  configureNoneConnection,
  configureStaticTokenConnection,
  probeMcpConnection,
} from "../src/integrations/authLifecycle";
import {
  completeConnectionOAuthCallback,
  discoverOAuthInfoSafe,
  getValidConnectionAuthHeaders,
  isGoogleOAuthEndpoint,
  refreshConnectionToken,
  resolveCimdUrl,
  revokeConnectionOAuthToken,
  startConnectionOAuth,
} from "../src/integrations/oauth";
import {
  createConnection,
  createOAuthProfile,
  getConnection,
  getConnectionSecrets,
  listConnectionTools,
  markConnectionStatus,
  revokeConnectionGrant,
  saveConnectionSecrets,
} from "../src/integrations/registry";
import type { Env } from "../src/types/env";
import type { IntegrationCryptoEnv } from "../src/types/integrations";
import type { McpOAuthStateStore } from "../src/types/mcpClient";
import {
  OutboundPolicyError,
  createSafeOutboundFetch,
} from "../src/utils/outbound";
import { createMockD1, resetMockD1 } from "./helpers/mockD1";

function makeBase64Key(fillByte: number): string {
  const bytes = new Uint8Array(32).fill(fillByte);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const KEY_V1 = makeBase64Key(0x42);
const MCP_URL = "https://mcp.example.com/mcp";
const AS_ISSUER = "https://auth.example.com";
const GOOGLE_MCP_URL = "https://gmailmcp.googleapis.com/mcp/v1";
const GOOGLE_ISSUER = "https://accounts.google.com";
const CIMD_URL = "https://harness.example.com/oauth/client-metadata.json";
const REDIRECT_URI = "https://harness.example.com/setup/integrations/oauth/callback";
const NOW_ISO = "2026-12-18T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function modernToolsListResponse(id: unknown, tools: Array<Record<string, unknown>>) {
  return Response.json({
    jsonrpc: "2.0",
    id,
    result: {
      resultType: "complete",
      ttlMs: 0,
      cacheScope: "private",
      tools,
    },
  });
}

function modernDiscoverResponse(id: unknown) {
  return Response.json({
    jsonrpc: "2.0",
    id,
    result: {
      ttlMs: 0,
      cacheScope: "private",
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {} },
    },
  });
}

function makeMockEnv(db: D1Database, overrides?: Partial<Env>): Env {
  return {
    DB: db,
    GEMINI_MODEL: "gemini-2.5-flash",
    GEMINI_API_KEY: "test-gemini-key",
    GOOGLE_CLIENT_ID: "test-google-client-id",
    GOOGLE_CLIENT_SECRET: "test-google-client-secret",
    INTEGRATION_ENCRYPTION_KEY: KEY_V1,
    ...overrides,
  };
}

function sseResponse(body: string): Response {
  return new Response(new TextEncoder().encode(body), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

async function createUserAndSession(db: D1Database, sub: string, email: string) {
  const user = await upsertUserByGoogleSub(db, {
    googleSub: sub,
    email,
    nowIso: NOW_ISO,
  });
  const rawToken = `tok_${sub}_${crypto.randomUUID()}`;
  const sessionId = `ses_${crypto.randomUUID()}`;
  await createSession(db, {
    id: sessionId,
    token_hash: await sha256Hex(rawToken),
    user_id: user.user_id,
    csrf_token: `csrf_${crypto.randomUUID()}`,
    expires_at: new Date(Math.max(Date.now(), NOW_MS) + 3600_000).toISOString(),
    created_at: NOW_ISO,
  });
  return { userId: user.user_id, sessionId, sessionCookie: `setup_session=${rawToken}` };
}

describe("WKR-023 spike hygiene carry-overs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("cleans up abort listener in detectLegacySseEndpoint finally block", async () => {
    const removeSpy = vi.spyOn(AbortSignal.prototype, "removeEventListener");
    const fetchFn = vi.fn(async () =>
      sseResponse("event: endpoint\ndata: /messages?sessionId=1\n\n"),
    ) as unknown as typeof fetch;

    const result = await detectLegacySseEndpoint("https://old.example.com/sse", fetchFn, 500);
    expect(result).toBe(true);
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("retains prior refresh_token only when both issuers are non-empty and match", async () => {
    const store: McpOAuthStateStore = {
      tokens: {
        access_token: "old-at",
        token_type: "Bearer",
        refresh_token: "old-rt",
        issuer: "https://auth-a.example.com",
      },
    };
    const provider = buildOAuthProvider({
      redirectUrl: REDIRECT_URI,
      clientMetadata: { client_name: "test", redirect_uris: [REDIRECT_URI] },
      store,
    });

    // Missing issuer must NOT retain prior refresh_token
    await provider.saveTokens({ access_token: "new-at-no-iss", token_type: "Bearer" });
    expect(store.tokens?.refresh_token).toBeUndefined();

    // Seed again with issuer
    store.tokens = {
      access_token: "at-a",
      token_type: "Bearer",
      refresh_token: "rt-a",
      issuer: "https://auth-a.example.com",
    };
    // Mismatched issuer must NOT retain prior refresh_token
    await provider.saveTokens(
      { access_token: "at-b", token_type: "Bearer" },
      { issuer: "https://auth-b.example.com" },
    );
    expect(store.tokens?.refresh_token).toBeUndefined();

    // Matching non-empty issuer MUST retain prior refresh_token
    store.tokens = {
      access_token: "at-a1",
      token_type: "Bearer",
      refresh_token: "rt-a1",
      issuer: "https://auth-a.example.com",
    };
    await provider.saveTokens(
      { access_token: "at-a2", token_type: "Bearer" },
      { issuer: "https://auth-a.example.com" },
    );
    expect(store.tokens).toMatchObject({
      access_token: "at-a2",
      token_type: "Bearer",
      refresh_token: "rt-a1",
      issuer: "https://auth-a.example.com",
    });

    // Previous token without issuer must NOT retain prior refresh_token even when new has issuer
    store.tokens = { access_token: "at-no-iss", token_type: "Bearer", refresh_token: "rt-no-iss" };
    await provider.saveTokens(
      { access_token: "at-c", token_type: "Bearer" },
      { issuer: "https://auth-a.example.com" },
    );
    expect(store.tokens?.refresh_token).toBeUndefined();
  });

  it("preserves explicit body: null and enforces maxResponseBytes in createSafeOutboundFetch", async () => {
    const seenInits: Array<RequestInit | undefined> = [];
    const baseFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenInits.push(init);
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const safeFetch = createSafeOutboundFetch({ baseFetch });

    const req = new Request("https://mcp.example.com/rpc", {
      method: "POST",
      body: JSON.stringify({ hello: "world" }),
    });
    await safeFetch(req, { body: null });
    expect(seenInits[0]?.body).toBeNull();

    // Declared Content-Length exceeding limit fails immediately
    const bigHeaderFetch = createSafeOutboundFetch({
      maxResponseBytes: 16,
      baseFetch: (async () =>
        new Response("12345678901234567890", {
          status: 200,
          headers: { "Content-Length": "20" },
        })) as unknown as typeof fetch,
    });
    await expect(bigHeaderFetch("https://mcp.example.com/big")).rejects.toMatchObject({
      code: "response_too_large",
    });

    // Streaming body without Content-Length exceeding limit errors during read
    const bigStreamFetch = createSafeOutboundFetch({
      maxResponseBytes: 10,
      baseFetch: (async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("123456"));
              controller.enqueue(new TextEncoder().encode("789012"));
              controller.close();
            },
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    const res = await bigStreamFetch("https://mcp.example.com/stream");
    await expect(res.text()).rejects.toMatchObject({ code: "response_too_large" });
  });
});

describe("WKR-023 probe, OAuth lifecycle, static auth, refresh, and SSRF protections", () => {
  let db: D1Database;
  let dispose: () => Promise<void>;
  let env: Env;
  let cryptoEnv: IntegrationCryptoEnv;
  let userA: string;
  let sessionA: string;
  let cookieA: string;
  let userB: string;
  let sessionB: string;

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
    env = makeMockEnv(db);
    cryptoEnv = { INTEGRATION_ENCRYPTION_KEY: KEY_V1 };

    const a = await createUserAndSession(db, "sub-a", "alice@example.com");
    userA = a.userId;
    sessionA = a.sessionId;
    cookieA = a.sessionCookie;
    const b = await createUserAndSession(db, "sub-b", "bob@example.com");
    userB = b.userId;
    sessionB = b.sessionId;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
  });

  describe("auto-detect probe", () => {
    it("discovers CIMD even when registration_endpoint is absent", async () => {
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.hostname === "mcp.example.com" && (init?.method ?? "GET") === "GET" && url.pathname === "/mcp") {
          return new Response(null, { status: 405 });
        }
        if (url.hostname === "mcp.example.com" && url.pathname === "/mcp") {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate": `Bearer resource_metadata="${MCP_URL}/.well-known", scope="read write"`,
            },
          });
        }
        if (url.href === `${MCP_URL}/.well-known`) {
          return Response.json({
            resource: MCP_URL,
            authorization_servers: [AS_ISSUER],
            scopes_supported: ["read", "write"],
          });
        }
        if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: AS_ISSUER,
            authorization_endpoint: `${AS_ISSUER}/authorize`,
            token_endpoint: `${AS_ISSUER}/token`,
            response_types_supported: ["code"],
            client_id_metadata_document_supported: true,
          });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      const result = await probeMcpConnection({
        endpointUrl: MCP_URL,
        authMode: "auto",
        clientMetadataUrl: CIMD_URL,
        outbound: { baseFetch: mockFetch },
      });

      expect(result.kind).toBe("oauth_discovered");
      if (result.kind === "oauth_discovered") {
        expect(result.oauth.registrationMethod).toBe("cimd");
        expect(result.oauth.cimdSupported).toBe(true);
        expect(result.oauth.dcrSupported).toBe(false);
        expect(result.oauth.requiresManualCredentials).toBe(false);
        expect(result.oauth.registrationEndpoint).toBeNull();
        expect(result.oauth.scopesSupported).toEqual(["read", "write"]);
        expect(result.challengeScopes).toEqual(["read", "write"]);
      }

      // Without HTTPS clientMetadataUrl, CIMD is still advertised truthfully and manual fallback is surfaced.
      const localResult = await probeMcpConnection({
        endpointUrl: MCP_URL,
        authMode: "auto",
        outbound: { baseFetch: mockFetch },
      });
      expect(localResult.kind).toBe("manual_credentials_required");
      if (localResult.kind === "manual_credentials_required") {
        expect(localResult.oauth.cimdSupported).toBe(true);
      }
    });

    it("falls back to DCR when CIMD is not supported, and prompts for manual credentials when neither exists", async () => {
      let hasDcr = true;
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/mcp" && (init?.method ?? "GET") === "GET") return new Response(null, { status: 405 });
        if (url.pathname === "/mcp") return new Response(null, { status: 401 });
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: MCP_URL, authorization_servers: [AS_ISSUER] });
        }
        if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: AS_ISSUER,
            authorization_endpoint: `${AS_ISSUER}/authorize`,
            token_endpoint: `${AS_ISSUER}/token`,
            ...(hasDcr ? { registration_endpoint: `${AS_ISSUER}/register` } : {}),
            response_types_supported: ["code"],
          });
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      const dcrResult = await probeMcpConnection({
        endpointUrl: MCP_URL,
        clientMetadataUrl: CIMD_URL,
        outbound: { baseFetch: mockFetch },
      });
      expect(dcrResult.kind).toBe("oauth_discovered");
      if (dcrResult.kind === "oauth_discovered") {
        expect(dcrResult.oauth.registrationMethod).toBe("dcr");
        expect(dcrResult.oauth.requiresManualCredentials).toBe(false);
      }

      hasDcr = false;
      const manualResult = await probeMcpConnection({
        endpointUrl: MCP_URL,
        clientMetadataUrl: CIMD_URL,
        outbound: { baseFetch: mockFetch },
      });
      expect(manualResult.kind).toBe("manual_credentials_required");
      if (manualResult.kind === "manual_credentials_required") {
        expect(manualResult.oauth.registrationMethod).toBe("manual");
        expect(manualResult.oauth.requiresManualCredentials).toBe(true);
      }
    });

    it("returns token_required on 401 without OAuth metadata and rejects stdio and legacy SSE", async () => {
      const tokenOnlyFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") return new Response(null, { status: 405 });
        return new Response(null, { status: 401 });
      }) as unknown as typeof fetch;

      const tokenResult = await probeMcpConnection({
        endpointUrl: MCP_URL,
        outbound: { baseFetch: tokenOnlyFetch },
      });
      expect(tokenResult.kind).toBe("token_required");

      const stdioResult = await probeMcpConnection({
        endpointUrl: "stdio://local-mcp",
        transport: "stdio",
      });
      expect(stdioResult).toMatchObject({ kind: "unsupported_transport", code: "unsupported_transport" });

      const sseFetch = vi.fn(async () =>
        sseResponse("event: endpoint\ndata: /messages?id=1\n\n"),
      ) as unknown as typeof fetch;
      const sseResult = await probeMcpConnection({
        endpointUrl: "https://legacy.example.com/sse",
        outbound: { baseFetch: sseFetch },
      });
      expect(sseResult).toMatchObject({ kind: "unsupported_transport", code: "legacy_sse_rejected" });
    });

    it("supports Google-style anonymous tools/list while still permitting explicit OAuth discovery", async () => {
      const googleFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.hostname === "gmailmcp.googleapis.com") {
          if (url.pathname === "/.well-known/oauth-protected-resource/mcp/v1") {
            return Response.json({
              resource: GOOGLE_MCP_URL,
              authorization_servers: [GOOGLE_ISSUER],
              scopes_supported: ["https://www.googleapis.com/auth/gmail.readonly"],
            });
          }
          if ((init?.method ?? "GET") === "GET") return new Response(null, { status: 405 });
          if (url.pathname === "/mcp/v1") {
            const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
            if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
            if (rpc.method === "tools/list") {
              return modernToolsListResponse(rpc.id, [
                { name: "list_messages", inputSchema: { type: "object" } },
              ]);
            }
          }
        }
        if (url.href === `${GOOGLE_ISSUER}/.well-known/openid-configuration`) {
          return Response.json({
            issuer: GOOGLE_ISSUER,
            authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
            token_endpoint: "https://oauth2.googleapis.com/token",
            revocation_endpoint: "https://oauth2.googleapis.com/revoke",
            jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
            response_types_supported: ["code"],
          });
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      const autoProbe = await probeMcpConnection({
        endpointUrl: GOOGLE_MCP_URL,
        authMode: "auto",
        outbound: { baseFetch: googleFetch },
      });
      expect(autoProbe.kind).toBe("anonymous_ok");
      if (autoProbe.kind === "anonymous_ok") {
        expect(autoProbe.anonymousListingSucceeded).toBe(true);
        expect(autoProbe.oauthAllowed).toBe(true);
        expect(autoProbe.tools.map((t) => t.name)).toEqual(["list_messages"]);
        expect(autoProbe.oauth?.issuer).toBe(GOOGLE_ISSUER);
        expect(autoProbe.oauth?.revocationEndpoint).toBe("https://oauth2.googleapis.com/revoke");
      }

      const explicitOAuthProbe = await probeMcpConnection({
        endpointUrl: GOOGLE_MCP_URL,
        authMode: "oauth",
        outbound: { baseFetch: googleFetch },
      });
      expect(explicitOAuthProbe.kind).toBe("manual_credentials_required");
      if (explicitOAuthProbe.kind === "manual_credentials_required") {
        expect(explicitOAuthProbe.anonymousListingSucceeded).toBe(true);
        expect(explicitOAuthProbe.oauth.issuer).toBe(GOOGLE_ISSUER);
        expect(explicitOAuthProbe.oauth.tokenUrl).toBe("https://oauth2.googleapis.com/token");
        expect(explicitOAuthProbe.oauth.revocationEndpoint).toBe("https://oauth2.googleapis.com/revoke");
      }
    });
  });

  describe("validated OAuth overrides", () => {
    it("accepts issuer-bound overrides including Google token endpoint and rejects mismatches or unsafe URLs", async () => {
      const notFoundFetch = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;

      const okGoogle = await discoverOAuthInfoSafe({
        endpointUrl: GOOGLE_MCP_URL,
        overrides: {
          issuer: GOOGLE_ISSUER,
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
          tokenUrl: "https://oauth2.googleapis.com/token",
          scopes: ["https://www.googleapis.com/auth/tasks"],
        },
        outbound: { baseFetch: notFoundFetch },
      });
      expect(okGoogle?.issuer).toBe(GOOGLE_ISSUER);
      expect(okGoogle?.effectiveMetadata?.token_endpoint).toBe("https://oauth2.googleapis.com/token");

      // Missing issuer binding rejected
      await expect(
        discoverOAuthInfoSafe({
          endpointUrl: MCP_URL,
          overrides: { tokenUrl: "https://auth.example.com/token" },
          outbound: { baseFetch: notFoundFetch },
        }),
      ).rejects.toMatchObject({ code: "issuer_mismatch" });

      // Cross-origin endpoint override rejected
      await expect(
        discoverOAuthInfoSafe({
          endpointUrl: MCP_URL,
          overrides: {
            issuer: AS_ISSUER,
            authorizationUrl: `${AS_ISSUER}/auth`,
            tokenUrl: "https://evil.example.com/token",
          },
          outbound: { baseFetch: notFoundFetch },
        }),
      ).rejects.toMatchObject({ code: "issuer_mismatch" });

      // HTTP override rejected
      await expect(
        discoverOAuthInfoSafe({
          endpointUrl: MCP_URL,
          overrides: {
            issuer: AS_ISSUER,
            tokenUrl: "http://auth.example.com/token",
          },
          outbound: { baseFetch: notFoundFetch },
        }),
      ).rejects.toBeInstanceOf(OutboundPolicyError);

      // Override issuer differing from discovered issuer rejected
      const mismatchFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: MCP_URL, authorization_servers: [AS_ISSUER] });
        }
        if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: AS_ISSUER,
            authorization_endpoint: `${AS_ISSUER}/auth`,
            token_endpoint: `${AS_ISSUER}/token`,
            response_types_supported: ["code"],
          });
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      await expect(
        discoverOAuthInfoSafe({
          endpointUrl: MCP_URL,
          overrides: { issuer: "https://other.example.com" },
          outbound: { baseFetch: mismatchFetch },
        }),
      ).rejects.toMatchObject({ code: "issuer_mismatch" });
    });
  });

  describe("full OAuth start + callback flows and callback security", () => {
    it("completes CIMD flow without calling DCR, stores encrypted grant, and discovers tools", async () => {
      const registerCalls: string[] = [];
      let tokenBody = "";
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: MCP_URL, authorization_servers: [AS_ISSUER] });
        }
        if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: AS_ISSUER,
            authorization_endpoint: `${AS_ISSUER}/authorize`,
            token_endpoint: `${AS_ISSUER}/token`,
            registration_endpoint: `${AS_ISSUER}/register`,
            revocation_endpoint: `${AS_ISSUER}/revoke`,
            client_id_metadata_document_supported: true,
            authorization_response_iss_parameter_supported: true,
            response_types_supported: ["code"],
            scopes_supported: ["notes:read"],
          });
        }
        if (url.href === `${AS_ISSUER}/register`) {
          registerCalls.push(url.href);
          return Response.json({ client_id: "should-not-happen" });
        }
        if (url.href === `${AS_ISSUER}/token`) {
          tokenBody = String(init?.body ?? "");
          return Response.json({
            access_token: "cimd-access-1",
            refresh_token: "cimd-refresh-1",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "notes:read",
          });
        }
        if (url.href === MCP_URL) {
          expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer cimd-access-1");
          const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
          if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
          if (rpc.method === "tools/list") {
            return modernToolsListResponse(rpc.id, [
              { name: "search_notes", inputSchema: { type: "object" } },
            ]);
          }
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Notes MCP",
        endpointUrl: MCP_URL,
        authMode: "oauth",
      });

      const started = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: conn.id,
        redirectUri: REDIRECT_URI,
        clientMetadataUrl: CIMD_URL,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });

      expect(registerCalls).toHaveLength(0);
      expect(started.status).toBe("redirect");
      if (started.status !== "redirect") return;
      expect(started.clientMode).toBe("cimd");

      const authUrl = new URL(started.authorizationUrl);
      expect(authUrl.searchParams.get("client_id")).toBe(CIMD_URL);
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
      expect(authUrl.searchParams.has("access_type")).toBe(false);
      const state = authUrl.searchParams.get("state")!;

      // Cross-user and cross-session callback hijack attempts fail closed
      const wrongUser = await completeConnectionOAuthCallback(db, env, userB, sessionB, {
        code: "auth-code-1",
        state,
        iss: AS_ISSUER,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(wrongUser).toMatchObject({ status: "error", code: "invalid_or_expired_state" });

      // Cross-session (same user, different session) fails closed without consuming state
      const wrongSession = await completeConnectionOAuthCallback(db, env, userA, sessionB, {
        code: "auth-code-1",
        state,
        iss: AS_ISSUER,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(wrongSession).toMatchObject({ status: "error", code: "invalid_or_expired_state" });

      const completed = await completeConnectionOAuthCallback(db, env, userA, sessionA, {
        code: "auth-code-1",
        state,
        iss: AS_ISSUER,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(completed.status).toBe("connected");
      if (completed.status === "connected") {
        expect(completed.verified).toBe(true);
        expect(completed.tools.map((t) => t.name)).toEqual(["search_notes"]);
      }
      expect(tokenBody).toContain(`client_id=${encodeURIComponent(CIMD_URL)}`);
      expect(tokenBody).toContain("code_verifier=");

      // Replaying the same state fails closed
      const replay = await completeConnectionOAuthCallback(db, env, userA, sessionA, {
        code: "auth-code-1",
        state,
        iss: AS_ISSUER,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(replay).toMatchObject({ status: "error", code: "invalid_or_expired_state" });

      const tools = await listConnectionTools(db, cryptoEnv, userA, conn.id);
      expect(tools.map((t) => t.toolName)).toEqual(["search_notes"]);
    });

    it("completes DCR flow and preserves registered client credentials for refresh", async () => {
      let dcrCalls = 0;
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: MCP_URL, authorization_servers: [AS_ISSUER] });
        }
        if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: AS_ISSUER,
            authorization_endpoint: `${AS_ISSUER}/authorize`,
            token_endpoint: `${AS_ISSUER}/token`,
            registration_endpoint: `${AS_ISSUER}/register`,
            token_endpoint_auth_methods_supported: ["client_secret_post"],
            response_types_supported: ["code"],
          });
        }
        if (url.href === `${AS_ISSUER}/register`) {
          dcrCalls++;
          return Response.json(
            {
              client_id: "dcr-cid-1",
              client_secret: "dcr-sec-1",
              redirect_uris: ["http://localhost:8787/setup/integrations/oauth/callback"],
            },
            { status: 201 },
          );
        }
        if (url.href === `${AS_ISSUER}/token`) {
          return Response.json({
            access_token: "dcr-at-1",
            refresh_token: "dcr-rt-1",
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        if (url.href === MCP_URL) {
          const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
          if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
          if (rpc.method === "tools/list") {
            return modernToolsListResponse(rpc.id, [{ name: "ping", inputSchema: { type: "object" } }]);
          }
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "DCR MCP",
        endpointUrl: MCP_URL,
        authMode: "oauth",
      });
      const started = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: conn.id,
        redirectUri: "http://localhost:8787/setup/integrations/oauth/callback",
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(dcrCalls).toBe(1);
      expect(started.status).toBe("redirect");
      if (started.status !== "redirect") return;
      expect(started.clientMode).toBe("dcr");

      const state = new URL(started.authorizationUrl).searchParams.get("state")!;
      const completed = await completeConnectionOAuthCallback(db, env, userA, sessionA, {
        code: "dcr-code",
        state,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(completed.status).toBe("connected");
      const secret = await getConnectionSecrets(db, cryptoEnv, userA, conn.id);
      expect(secret?.payload).toMatchObject({
        kind: "oauth",
        clientId: "dcr-cid-1",
        clientSecret: "dcr-sec-1",
        clientMode: "dcr",
      });
    });

    it("supports reusable profile + Google offline access (access_type=offline, prompt=consent) and step-up insufficient_scope", async () => {
      let stepUpChallenge = false;
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp/v1") {
          return Response.json({
            resource: `${url.origin}/mcp/v1`,
            authorization_servers: [GOOGLE_ISSUER],
            scopes_supported: ["https://www.googleapis.com/auth/gmail.readonly"],
          });
        }
        if (url.href === `${GOOGLE_ISSUER}/.well-known/openid-configuration`) {
          return Response.json({
            issuer: GOOGLE_ISSUER,
            authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
            token_endpoint: "https://oauth2.googleapis.com/token",
            revocation_endpoint: "https://oauth2.googleapis.com/revoke",
            jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
            response_types_supported: ["code"],
          });
        }
        if (url.href === "https://oauth2.googleapis.com/token") {
          return Response.json({
            access_token: "g-access-1",
            refresh_token: "g-refresh-1",
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        if (url.href === GOOGLE_MCP_URL) {
          if (stepUpChallenge) {
            return new Response(null, {
              status: 403,
              headers: {
                "WWW-Authenticate":
                  'Bearer error="insufficient_scope", scope="https://www.googleapis.com/auth/gmail.modify"',
              },
            });
          }
          const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
          if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
          if (rpc.method === "tools/list") {
            return modernToolsListResponse(rpc.id, [{ name: "list_mail", inputSchema: { type: "object" } }]);
          }
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      expect(isGoogleOAuthEndpoint("https://notgoogle.com", "https://notgoogle.com/auth")).toBe(false);
      expect(isGoogleOAuthEndpoint(GOOGLE_ISSUER, null)).toBe(true);
      expect(isGoogleOAuthEndpoint("https://accounts.google.com.", null)).toBe(true);
      expect(isGoogleOAuthEndpoint(null, "https://gmailmcp.googleapis.com./mcp/v1")).toBe(true);

      const conn1 = await createConnection(db, cryptoEnv, userA, {
        name: "Gmail MCP",
        endpointUrl: GOOGLE_MCP_URL,
        authMode: "oauth",
      });

      // Manual credentials saved as reusable profile
      const started1 = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: conn1.id,
        redirectUri: REDIRECT_URI,
        manualCredentials: {
          clientId: "google-cid-1234",
          clientSecret: "google-sec-5678",
          saveAsProfileName: "My Google Workspace",
        },
        scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(started1.status).toBe("redirect");
      if (started1.status !== "redirect") return;
      expect(started1.clientMode).toBe("profile");
      expect(started1.oauthProfileId).toBeTruthy();

      const gAuthUrl = new URL(started1.authorizationUrl);
      expect(gAuthUrl.searchParams.get("access_type")).toBe("offline");
      expect(gAuthUrl.searchParams.get("prompt")).toBe("consent");

      // Step-up scenario: server returns 403 insufficient_scope on tool discovery
      stepUpChallenge = true;
      const stepUp = await completeConnectionOAuthCallback(db, env, userA, sessionA, {
        code: "g-code-1",
        state: gAuthUrl.searchParams.get("state")!,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(stepUp.status).toBe("authorization_required");
      if (stepUp.status === "authorization_required") {
        expect(stepUp.stepUpRequired).toBe(true);
        expect(stepUp.requiredScopes).toEqual(["https://www.googleapis.com/auth/gmail.modify"]);
        expect(stepUp.connection.status).toBe("authorization_required");
        expect(stepUp.connection.activeGrantId).toBe(stepUp.grantId);
      }

      // Reusable profile secret must NOT be duplicated into the connection grant row
      const conn1Secret = await getConnectionSecrets(db, cryptoEnv, userA, conn1.id);
      expect(conn1Secret?.payload.kind).toBe("oauth");
      if (conn1Secret?.payload.kind === "oauth") {
        expect(conn1Secret.payload.clientSecret).toBeUndefined();
        expect(conn1Secret.payload.revocationEndpoint).toBe("https://oauth2.googleapis.com/revoke");
      }

      // Discovered OIDC revocation_endpoint is used when revoking
      const revokedUrls: string[] = [];
      const revokeFetch = vi.fn(async (input: RequestInfo | URL) => {
        revokedUrls.push(String(input));
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch;
      const revRes = await revokeConnectionOAuthToken(db, cryptoEnv, userA, conn1.id, {
        outbound: { baseFetch: revokeFetch },
      });
      expect(revRes).toEqual({ attempted: true, revoked: true });
      expect(revokedUrls).toEqual(["https://oauth2.googleapis.com/revoke"]);

      // Reuse the same profile on a second same-issuer connection with independent scopes
      const conn2 = await createConnection(db, cryptoEnv, userA, {
        name: "Tasks MCP",
        endpointUrl: "https://tasksmcp.googleapis.com/mcp/v1",
        authMode: "oauth",
      });
      const started2 = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: conn2.id,
        redirectUri: REDIRECT_URI,
        oauthProfileId: started1.oauthProfileId,
        scopes: ["https://www.googleapis.com/auth/tasks"],
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(started2.status).toBe("redirect");

      // Mismatched profile issuer rejected
      const otherProfile = await createOAuthProfile(db, cryptoEnv, userA, {
        name: "Other",
        issuer: "https://other.example.com",
        clientId: "other-cid",
      });
      const badProfile = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: conn2.id,
        redirectUri: REDIRECT_URI,
        oauthProfileId: otherProfile.id,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(badProfile).toMatchObject({ status: "error", code: "issuer_mismatch" });
    });

    it("rejects expired state, wrong issuer param, and provider denial without clobbering existing grant", async () => {
      const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: MCP_URL, authorization_servers: [AS_ISSUER] });
        }
        if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: AS_ISSUER,
            authorization_endpoint: `${AS_ISSUER}/authorize`,
            token_endpoint: `${AS_ISSUER}/token`,
            registration_endpoint: `${AS_ISSUER}/register`,
            response_types_supported: ["code"],
          });
        }
        if (url.href === `${AS_ISSUER}/register`) {
          return Response.json({ client_id: "dcr-1", redirect_uris: [REDIRECT_URI] }, { status: 201 });
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Protected",
        endpointUrl: MCP_URL,
        authMode: "oauth",
        issuer: AS_ISSUER,
      });
      const existing = await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: AS_ISSUER,
        accessToken: "keep-me",
        refreshToken: "keep-rt",
        nowIso: NOW_ISO,
      });
      const originalGrantId = existing!.activeGrantId!;

      // Expired state
      const s1 = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: conn.id,
        redirectUri: REDIRECT_URI,
        ttlSeconds: 60,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(s1.status).toBe("redirect");
      if (s1.status === "redirect") {
        const expired = await completeConnectionOAuthCallback(db, env, userA, sessionA, {
          code: "c1",
          state: new URL(s1.authorizationUrl).searchParams.get("state")!,
          nowIso: new Date(NOW_MS + 120_000).toISOString(),
          outbound: { baseFetch: mockFetch },
        });
        expect(expired).toMatchObject({ status: "error", code: "invalid_or_expired_state" });
      }

      // Wrong iss param
      const s2 = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: conn.id,
        redirectUri: REDIRECT_URI,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      if (s2.status === "redirect") {
        const badIss = await completeConnectionOAuthCallback(db, env, userA, sessionA, {
          code: "c2",
          state: new URL(s2.authorizationUrl).searchParams.get("state")!,
          iss: "https://evil-issuer.example.com",
          nowIso: NOW_ISO,
          outbound: { baseFetch: mockFetch },
        });
        expect(badIss).toMatchObject({ status: "error", code: "issuer_mismatch" });
      }

      // Missing iss when authorization_response_iss_parameter_supported=true fails closed
      const sIss = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: conn.id,
        redirectUri: REDIRECT_URI,
        outbound: { baseFetch: vi.fn(async (input: RequestInfo | URL) => {
          const url = new URL(String(input));
          if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
            return Response.json({ resource: MCP_URL, authorization_servers: [AS_ISSUER] });
          }
          if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
            return Response.json({
              issuer: AS_ISSUER,
              authorization_endpoint: `${AS_ISSUER}/authorize`,
              token_endpoint: `${AS_ISSUER}/token`,
              registration_endpoint: `${AS_ISSUER}/register`,
              authorization_response_iss_parameter_supported: true,
              response_types_supported: ["code"],
            });
          }
          if (url.href === `${AS_ISSUER}/register`) {
            return Response.json({ client_id: "dcr-iss", redirect_uris: [REDIRECT_URI] }, { status: 201 });
          }
          return new Response(null, { status: 404 });
        }) as unknown as typeof fetch },
        nowIso: NOW_ISO,
      });
      expect(sIss.status).toBe("redirect");
      if (sIss.status === "redirect") {
        const missingIss = await completeConnectionOAuthCallback(db, env, userA, sessionA, {
          code: "c-iss",
          state: new URL(sIss.authorizationUrl).searchParams.get("state")!,
          nowIso: NOW_ISO,
          outbound: { baseFetch: mockFetch },
        });
        expect(missingIss).toMatchObject({ status: "error", code: "issuer_mismatch" });
      }

      // Provider error=access_denied
      const s3 = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: conn.id,
        redirectUri: REDIRECT_URI,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      if (s3.status === "redirect") {
        const denied = await completeConnectionOAuthCallback(db, env, userA, sessionA, {
          error: "access_denied",
          state: new URL(s3.authorizationUrl).searchParams.get("state")!,
          nowIso: NOW_ISO,
        });
        expect(denied).toMatchObject({ status: "error", code: "oauth_denied" });
      }

      // Original grant remains completely intact
      const after = await getConnection(db, cryptoEnv, userA, conn.id);
      expect(after?.status).toBe("connected");
      expect(after?.activeGrantId).toBe(originalGrantId);
    });

    it("surfaces invalid_client and invalid_grant directly with a single token POST and promotes auto connections to oauth", async () => {
      let tokenError: "invalid_client" | "invalid_grant" | null = "invalid_client";
      let tokenPosts = 0;
      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: MCP_URL, authorization_servers: [AS_ISSUER] });
        }
        if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: AS_ISSUER,
            authorization_endpoint: `${AS_ISSUER}/authorize`,
            token_endpoint: `${AS_ISSUER}/token`,
            registration_endpoint: `${AS_ISSUER}/register`,
            response_types_supported: ["code"],
          });
        }
        if (url.href === `${AS_ISSUER}/register`) {
          return Response.json(
            { client_id: "dcr-single", client_secret: "dcr-secret", redirect_uris: [REDIRECT_URI] },
            { status: 201 },
          );
        }
        if (url.href === `${AS_ISSUER}/token`) {
          tokenPosts++;
          if (tokenError) {
            return Response.json({ error: tokenError, error_description: `${tokenError} detail` }, { status: 400 });
          }
          return Response.json({
            access_token: "auto-at-1",
            refresh_token: "auto-rt-1",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "tools:read tools:write",
          });
        }
        if (url.href === MCP_URL) {
          const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
          if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
          if (rpc.method === "tools/list") {
            return modernToolsListResponse(rpc.id, [{ name: "auto_tool", inputSchema: { type: "object" } }]);
          }
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Auto -> OAuth",
        endpointUrl: MCP_URL,
        authMode: "auto",
      });

      const s1 = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: conn.id,
        redirectUri: REDIRECT_URI,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(s1.status).toBe("redirect");
      if (s1.status !== "redirect") return;
      const errClient = await completeConnectionOAuthCallback(db, env, userA, sessionA, {
        code: "bad-client-code",
        state: new URL(s1.authorizationUrl).searchParams.get("state")!,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(errClient).toMatchObject({ status: "error", code: "invalid_client" });
      expect(tokenPosts).toBe(1);

      tokenError = "invalid_grant";
      tokenPosts = 0;
      const s2 = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: conn.id,
        redirectUri: REDIRECT_URI,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(s2.status).toBe("redirect");
      if (s2.status !== "redirect") return;
      const errGrant = await completeConnectionOAuthCallback(db, env, userA, sessionA, {
        code: "dead-code",
        state: new URL(s2.authorizationUrl).searchParams.get("state")!,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(errGrant).toMatchObject({ status: "error", code: "invalid_grant" });
      expect(tokenPosts).toBe(1);

      // Completing OAuth on an auto connection promotes authMode to oauth and persists granted scope
      tokenError = null;
      const s3 = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: conn.id,
        redirectUri: REDIRECT_URI,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(s3.status).toBe("redirect");
      if (s3.status !== "redirect") return;
      const ok = await completeConnectionOAuthCallback(db, env, userA, sessionA, {
        code: "good-code",
        state: new URL(s3.authorizationUrl).searchParams.get("state")!,
        outbound: { baseFetch: mockFetch },
        nowIso: NOW_ISO,
      });
      expect(ok.status).toBe("connected");
      const promoted = await getConnection(db, cryptoEnv, userA, conn.id);
      expect(promoted?.authMode).toBe("oauth");
      expect(promoted?.scopes).toEqual(["tools:read", "tools:write"]);

      await revokeConnectionGrant(db, cryptoEnv, userA, conn.id);
      expect((await getConnection(db, cryptoEnv, userA, conn.id))?.status).toBe("authorization_required");
    });
  });

  describe("static token and none modes", () => {
    it("verifies and encrypts bearer and custom headers without exposing secret values", async () => {
      const seenAuth: string[] = [];
      const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") return new Response(null, { status: 405 });
        const headers = new Headers(init?.headers);
        const authVal = headers.get("Authorization") ?? headers.get("X-API-Key") ?? "";
        seenAuth.push(authVal);
        if (authVal === "Bearer bad-secret-9999") {
          return new Response(`Rejected token ${authVal}`, { status: 401 });
        }
        const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
        if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
        if (rpc.method === "tools/list") {
          return modernToolsListResponse(rpc.id, [{ name: "lookup", inputSchema: { type: "object" } }]);
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "API MCP",
        endpointUrl: MCP_URL,
        authMode: "token",
      });

      // Rejected unsafe header does not send requests or save secrets
      const unsafe = await configureStaticTokenConnection(db, cryptoEnv, userA, {
        connectionId: conn.id,
        token: "secret-abc-1234",
        customHeaderName: "Host",
        outbound: { baseFetch: mockFetch },
      });
      expect(unsafe.status).toBe("error");
      expect(seenAuth).toHaveLength(0);

      // Rejected 401 masks secret and does not save credentials
      const badToken = await configureStaticTokenConnection(db, cryptoEnv, userA, {
        connectionId: conn.id,
        token: "bad-secret-9999",
        outbound: { baseFetch: mockFetch },
      });
      expect(badToken.status).toBe("authorization_required");
      expect(JSON.stringify(badToken)).not.toContain("bad-secret-9999");
      expect((await getConnection(db, cryptoEnv, userA, conn.id))?.activeGrantId).toBeNull();

      // Valid custom header saves encrypted secret and populates catalog
      const saved = await configureStaticTokenConnection(db, cryptoEnv, userA, {
        connectionId: conn.id,
        token: "good-api-key-7777",
        customHeaderName: "X-API-Key",
        outbound: { baseFetch: mockFetch },
      });
      expect(saved.status).toBe("connected");
      expect(JSON.stringify(saved)).not.toContain("good-api-key-7777");
      const resolved = await getValidConnectionAuthHeaders(db, env, userA, conn.id);
      expect(resolved).toMatchObject({
        kind: "headers",
        headers: { "X-API-Key": "good-api-key-7777" },
      });
    });

    it("verifies none mode and leaves auto connection unchanged when auth is required", async () => {
      let requireAuth = true;
      const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") return new Response(null, { status: 405 });
        if (requireAuth) return new Response(null, { status: 401 });
        const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
        if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
        if (rpc.method === "tools/list") {
          return modernToolsListResponse(rpc.id, [{ name: "public_tool", inputSchema: { type: "object" } }]);
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Public MCP",
        endpointUrl: MCP_URL,
        authMode: "auto",
      });

      const denied = await configureNoneConnection(db, cryptoEnv, userA, {
        connectionId: conn.id,
        outbound: { baseFetch: mockFetch },
      });
      expect(denied.status).toBe("authorization_required");
      expect((await getConnection(db, cryptoEnv, userA, conn.id))?.authMode).toBe("auto");

      requireAuth = false;
      const connected = await configureNoneConnection(db, cryptoEnv, userA, {
        connectionId: conn.id,
        outbound: { baseFetch: mockFetch },
      });
      expect(connected.status).toBe("connected");
      expect((await getConnection(db, cryptoEnv, userA, conn.id))?.authMode).toBe("none");
      expect((await getConnection(db, cryptoEnv, userA, conn.id))?.status).toBe("connected");
    });
  });

  describe("token refresh concurrency, issuer retention, failure, and revocation", () => {
    it("coalesces same-isolate concurrent refreshes and handles cross-isolate CAS conflict without losing rotated refresh token", async () => {
      let refreshCount = 0;
      const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.href === `${AS_ISSUER}/token`) {
          refreshCount++;
          const num = refreshCount;
          await new Promise((r) => setTimeout(r, 15));
          return Response.json({
            access_token: `rotated-at-${num}`,
            refresh_token: `rotated-rt-${num}`,
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Rotate MCP",
        endpointUrl: MCP_URL,
        authMode: "oauth",
        issuer: AS_ISSUER,
      });
      await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: AS_ISSUER,
        accessToken: "expired-at",
        refreshToken: "rt-0",
        expiresAt: new Date(NOW_MS - 10_000).toISOString(),
        clientId: "cid-1",
        clientSecret: "sec-1",
        tokenEndpoint: `${AS_ISSUER}/token`,
        nowIso: NOW_ISO,
      });

      // Same-isolate singleflight: only 1 HTTP call
      const [r1, r2] = await Promise.all([
        getValidConnectionAuthHeaders(db, env, userA, conn.id, {
          outbound: { baseFetch: mockFetch },
          nowMs: NOW_MS,
        }),
        getValidConnectionAuthHeaders(db, env, userA, conn.id, {
          outbound: { baseFetch: mockFetch },
          nowMs: NOW_MS,
        }),
      ]);
      expect(refreshCount).toBe(1);
      expect(r1).toMatchObject({ kind: "headers", headers: { Authorization: "Bearer rotated-at-1" } });
      expect(r2).toMatchObject({ kind: "headers", headers: { Authorization: "Bearer rotated-at-1" } });
      if (r1.kind !== "headers") return;

      // Cross-isolate concurrent race (bypassSingleflight): both start from r1.grantId, winner persists rotated-rt-2, loser re-reads cleanly
      const [isoA, isoB] = await Promise.all([
        refreshConnectionToken(db, env, userA, conn.id, {
          expectedGrantId: r1.grantId,
          force: true,
          bypassSingleflight: true,
          outbound: { baseFetch: mockFetch },
          nowMs: NOW_MS + 1000,
        }),
        refreshConnectionToken(db, env, userA, conn.id, {
          expectedGrantId: r1.grantId,
          force: true,
          bypassSingleflight: true,
          outbound: { baseFetch: mockFetch },
          nowMs: NOW_MS + 1000,
        }),
      ]);
      expect(isoA.kind).toBe("headers");
      expect(isoB.kind).toBe("headers");
      if (isoA.kind === "headers" && isoB.kind === "headers") {
        expect(isoA.grantId).toBe(isoB.grantId);
        expect(isoA.headers.Authorization).toBe(isoB.headers.Authorization);
      }
      const persisted = await getConnectionSecrets(db, cryptoEnv, userA, conn.id);
      expect(persisted?.payload.kind).toBe("oauth");
      if (persisted?.payload.kind === "oauth") {
        expect(persisted.payload.refreshToken).toBe("rotated-rt-2");
      }
    });

    it("persists rotated refresh_token even when another isolate marks authorization_required on the old grant first", async () => {
      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Race With Status Update",
        endpointUrl: MCP_URL,
        authMode: "oauth",
        issuer: AS_ISSUER,
      });
      const seeded = await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: AS_ISSUER,
        accessToken: "at-0",
        refreshToken: "rt-0",
        expiresAt: new Date(NOW_MS - 10_000).toISOString(),
        clientId: "cid-race",
        clientSecret: "sec-race",
        tokenEndpoint: `${AS_ISSUER}/token`,
        nowIso: NOW_ISO,
      });
      const grt0 = seeded!.activeGrantId!;

      let releaseWinner!: () => void;
      const winnerGate = new Promise<void>((resolve) => {
        releaseWinner = resolve;
      });
      let markDone!: () => void;
      const loserMarked = new Promise<void>((resolve) => {
        markDone = resolve;
      });

      const fetchWinner = vi.fn(async () => {
        // Isolate A wins at the AS, but waits until Isolate B calls markConnectionStatus on grt0
        await winnerGate;
        return Response.json({
          access_token: "at-1-winner",
          refresh_token: "rt-1-winner",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }) as unknown as typeof fetch;
      const fetchLoser = vi.fn(async () => {
        // Isolate B fails with invalid_grant and marks grt0 authorization_required
        return Response.json({ error: "invalid_grant", error_description: "already used" }, { status: 400 });
      }) as unknown as typeof fetch;

      const isoA = refreshConnectionToken(db, env, userA, conn.id, {
        expectedGrantId: grt0,
        force: true,
        bypassSingleflight: true,
        outbound: { baseFetch: fetchWinner },
        nowMs: NOW_MS + 1000,
      });
      const isoB = refreshConnectionToken(db, env, userA, conn.id, {
        expectedGrantId: grt0,
        force: true,
        bypassSingleflight: true,
        outbound: { baseFetch: fetchLoser },
        nowMs: NOW_MS + 500,
      }).finally(() => {
        markDone();
      });

      await loserMarked;
      // Confirm Isolate B actually downgraded status and bumped updated_at on grt0
      const mid = await getConnection(db, cryptoEnv, userA, conn.id);
      expect(mid?.status).toBe("authorization_required");
      expect(mid?.activeGrantId).toBe(grt0);

      releaseWinner();
      const [resA, resB] = await Promise.all([isoA, isoB]);
      expect(resB.kind).toBe("authorization_required");
      expect(resA).toMatchObject({
        kind: "headers",
        headers: { Authorization: "Bearer at-1-winner" },
      });

      const finalConn = await getConnection(db, cryptoEnv, userA, conn.id);
      expect(finalConn?.status).toBe("connected");
      expect(finalConn?.lastError).toBeNull();
      const finalSecret = await getConnectionSecrets(db, cryptoEnv, userA, conn.id);
      expect(finalSecret?.payload).toMatchObject({
        kind: "oauth",
        accessToken: "at-1-winner",
        refreshToken: "rt-1-winner",
      });

      // Also verify markConnectionStatus does not abort completeConnectionOAuthCallback after state consumption
      const callbackConn = await createConnection(db, cryptoEnv, userA, {
        name: "Callback Status Race",
        endpointUrl: MCP_URL,
        authMode: "oauth",
        issuer: AS_ISSUER,
      });
      const seededCb = await saveConnectionSecrets(db, cryptoEnv, userA, callbackConn.id, {
        kind: "oauth",
        issuer: AS_ISSUER,
        accessToken: "cb-old",
        refreshToken: "cb-rt-old",
        nowIso: NOW_ISO,
      });
      const cbFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: MCP_URL, authorization_servers: [AS_ISSUER] });
        }
        if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: AS_ISSUER,
            authorization_endpoint: `${AS_ISSUER}/authorize`,
            token_endpoint: `${AS_ISSUER}/token`,
            registration_endpoint: `${AS_ISSUER}/register`,
            response_types_supported: ["code"],
          });
        }
        if (url.href === `${AS_ISSUER}/register`) {
          return Response.json({ client_id: "cb-cid", redirect_uris: [REDIRECT_URI] }, { status: 201 });
        }
        if (url.href === `${AS_ISSUER}/token`) {
          await markConnectionStatus(db, cryptoEnv, userA, callbackConn.id, {
            status: "authorization_required",
            lastError: "concurrent stale failure",
            expectedGrantId: seededCb!.activeGrantId,
            nowIso: new Date(NOW_MS + 2000).toISOString(),
          });
          return Response.json({
            access_token: "cb-new",
            refresh_token: "cb-rt-new",
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        if (url.href === MCP_URL) {
          const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
          if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
          if (rpc.method === "tools/list") {
            return modernToolsListResponse(rpc.id, [{ name: "cb_tool", inputSchema: { type: "object" } }]);
          }
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      const cbStart = await startConnectionOAuth(db, env, userA, sessionA, {
        connectionId: callbackConn.id,
        redirectUri: REDIRECT_URI,
        outbound: { baseFetch: cbFetch },
        nowIso: NOW_ISO,
      });
      expect(cbStart.status).toBe("redirect");
      if (cbStart.status !== "redirect") return;
      const cbDone = await completeConnectionOAuthCallback(db, env, userA, sessionA, {
        code: "cb-code",
        state: new URL(cbStart.authorizationUrl).searchParams.get("state")!,
        outbound: { baseFetch: cbFetch },
        nowIso: NOW_ISO,
      });
      expect(cbDone.status).toBe("connected");
      expect((await getConnection(db, cryptoEnv, userA, callbackConn.id))?.status).toBe("connected");
    });

    it("preserves prior refresh_token when omitted on refresh and marks authorization_required on failure", async () => {
      let failRefresh = false;
      const mockFetch = vi.fn(async () => {
        if (failRefresh) {
          return Response.json({ error: "invalid_grant", error_description: "revoked" }, { status: 400 });
        }
        return Response.json({
          access_token: "fresh-at-no-rt",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }) as unknown as typeof fetch;

      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Google Style",
        endpointUrl: MCP_URL,
        authMode: "oauth",
        issuer: AS_ISSUER,
      });
      await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: AS_ISSUER,
        accessToken: "old-at",
        refreshToken: "keep-rt-123",
        expiresAt: new Date(NOW_MS - 5000).toISOString(),
        clientId: "cid",
        tokenEndpoint: `${AS_ISSUER}/token`,
        nowIso: NOW_ISO,
      });

      const ok = await refreshConnectionToken(db, env, userA, conn.id, {
        outbound: { baseFetch: mockFetch },
        nowMs: NOW_MS,
      });
      expect(ok).toMatchObject({ kind: "headers", headers: { Authorization: "Bearer fresh-at-no-rt" } });
      const stored = await getConnectionSecrets(db, cryptoEnv, userA, conn.id);
      expect(stored?.payload).toMatchObject({ refreshToken: "keep-rt-123" });

      failRefresh = true;
      const failed = await refreshConnectionToken(db, env, userA, conn.id, {
        force: true,
        outbound: { baseFetch: mockFetch },
        nowMs: NOW_MS + 1000,
      });
      expect(failed).toMatchObject({ kind: "authorization_required", reason: "refresh_failed" });
      expect((await getConnection(db, cryptoEnv, userA, conn.id))?.status).toBe("authorization_required");
    });

    it("sends safe RFC 7009 revocation and blocks private revocation endpoints", async () => {
      const revokedBodies: string[] = [];
      const seenAuthHeaders: Array<string | null> = [];
      const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        seenAuthHeaders.push(new Headers(init?.headers).get("Authorization"));
        revokedBodies.push(String(init?.body ?? ""));
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch;

      const conn = await createConnection(db, cryptoEnv, userA, {
        name: "Revokable MCP",
        endpointUrl: MCP_URL,
        authMode: "oauth",
        issuer: AS_ISSUER,
      });
      await saveConnectionSecrets(db, cryptoEnv, userA, conn.id, {
        kind: "oauth",
        issuer: AS_ISSUER,
        accessToken: "at-rev",
        refreshToken: "rt-rev",
        clientId: "cid-rev",
        clientSecret: "sec-rev",
        revocationEndpoint: `${AS_ISSUER}/revoke`,
        tokenEndpointAuthMethodsSupported: ["client_secret_basic"],
        nowIso: NOW_ISO,
      });

      const res = await revokeConnectionOAuthToken(db, cryptoEnv, userA, conn.id, {
        outbound: { baseFetch: mockFetch },
      });
      expect(res).toEqual({ attempted: true, revoked: true });
      expect(revokedBodies[0]).toContain("token=rt-rev");
      expect(revokedBodies[0]).toContain("token_type_hint=refresh_token");
      expect(seenAuthHeaders[0]).toBe(`Basic ${btoa("cid-rev:sec-rev")}`);

      // Revocation endpoint resolving to a private IP fails closed without making an HTTP call
      const blocked = await revokeConnectionOAuthToken(db, cryptoEnv, userA, conn.id, {
        outbound: {
          baseFetch: mockFetch,
          resolveHostIps: async () => ["10.0.0.8"],
        },
      });
      expect(blocked.attempted).toBe(false);
      expect(blocked.revoked).toBe(false);
      expect(blocked.error).toBeTruthy();
      expect(revokedBodies).toHaveLength(1);
    });
  });

  describe("routes and outbound SSRF protections", () => {
    it("serves CIMD metadata document on HTTPS and guards integration OAuth callback route with session cookies", async () => {
      const cimdRes = await app.request(CIMD_URL, undefined, env);
      expect(cimdRes.status).toBe(200);
      expect(await cimdRes.json()).toEqual({
        client_id: CIMD_URL,
        client_name: "Wear OS Harness",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });

      const localCimd = await app.request("http://localhost:8787/oauth/client-metadata.json", undefined, env);
      expect(localCimd.status).toBe(404);

      const unauthCallback = await app.request(
        `https://harness.example.com/setup/integrations/oauth/callback?code=x&state=y`,
        undefined,
        env,
      );
      expect(unauthCallback.status).toBe(401);
      expect(unauthCallback.headers.get("Cache-Control")).toBe("no-store");
      expect(unauthCallback.headers.get("X-Frame-Options")).toBe("DENY");

      const badState = await app.request(
        `https://harness.example.com/setup/integrations/oauth/callback?code=x&state=invalid`,
        { headers: { Cookie: cookieA } },
        env,
      );
      expect(badState.status).toBe(400);

      for (const dupQuery of [
        "code=a&code=b&state=s",
        "code=a&state=s1&state=s2",
        "code=a&state=s&iss=https://a.example.com&iss=https://b.example.com",
        "error=access_denied&error=server_error&state=s",
      ]) {
        const dupRes = await app.request(
          `https://harness.example.com/setup/integrations/oauth/callback?${dupQuery}`,
          { headers: { Cookie: cookieA } },
          env,
        );
        expect(dupRes.status).toBe(400);
      }

      expect(resolveCimdUrl(`${CIMD_URL}?foo=bar`)).toBeUndefined();
      expect(resolveCimdUrl(`${CIMD_URL}#frag`)).toBeUndefined();
      expect(resolveCimdUrl(CIMD_URL)).toBe(CIMD_URL);
    });

    it("fails closed on SSRF targets, private PRM/AS metadata, unsafe redirects, DNS rebinding, and credentials in URLs", async () => {
      let called = 0;
      const countingFetch = vi.fn(async () => {
        called++;
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      for (const badUrl of [
        "http://mcp.example.com/mcp",
        "https://127.0.0.1/mcp",
        "https://10.0.0.5/mcp",
        "https://169.254.169.254/latest/meta-data",
        "https://[::1]/mcp",
        "https://[::ffff:127.0.0.1]/mcp",
        "https://user:pass@mcp.example.com/mcp",
      ]) {
        const res = await probeMcpConnection({
          endpointUrl: badUrl,
          outbound: { baseFetch: countingFetch },
        });
        expect(res.kind).toBe("error");
      }
      expect(called).toBe(0);

      // DNS resolving to private IP fails closed
      const dnsBlocked = await probeMcpConnection({
        endpointUrl: MCP_URL,
        outbound: {
          baseFetch: countingFetch,
          resolveHostIps: async () => ["10.1.2.3"],
        },
      });
      expect(dnsBlocked).toMatchObject({ kind: "error", code: "blocked_resolved_ip" });
      expect(called).toBe(0);

      // PRM WWW-Authenticate resource_metadata pointing to private IP must NOT be swallowed
      const privatePrmFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") return new Response(null, { status: 405 });
        return new Response(null, {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Bearer resource_metadata="https://169.254.169.254/meta"',
          },
        });
      }) as unknown as typeof fetch;
      const prmBlocked = await probeMcpConnection({
        endpointUrl: MCP_URL,
        outbound: { baseFetch: privatePrmFetch },
      });
      expect(prmBlocked).toMatchObject({ kind: "error", code: "blocked_ip_literal" });

      // Redirect from AS metadata endpoint is rejected
      const redirectFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: MCP_URL, authorization_servers: [AS_ISSUER] });
        }
        return new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example.com/.well-known/oauth-authorization-server" },
        });
      }) as unknown as typeof fetch;
      await expect(
        discoverOAuthInfoSafe({
          endpointUrl: MCP_URL,
          outbound: { baseFetch: redirectFetch },
        }),
      ).rejects.toBeInstanceOf(OutboundPolicyError);

      // AS metadata advertising internal token_endpoint fails closed
      const privateTokenFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: MCP_URL, authorization_servers: [AS_ISSUER] });
        }
        if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: AS_ISSUER,
            authorization_endpoint: `${AS_ISSUER}/auth`,
            token_endpoint: "https://127.0.0.1:8443/token",
            response_types_supported: ["code"],
          });
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;
      await expect(
        discoverOAuthInfoSafe({
          endpointUrl: MCP_URL,
          outbound: { baseFetch: privateTokenFetch },
        }),
      ).rejects.toMatchObject({ code: "blocked_ip_literal" });

      // Streaming response exceeding maxResponseBytes (without Content-Length) surfaces response_too_large
      const bigStreamFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") return new Response(null, { status: 405 });
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("a".repeat(64)));
              controller.enqueue(new TextEncoder().encode("b".repeat(64)));
              controller.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch;
      const tooBigProbe = await probeMcpConnection({
        endpointUrl: MCP_URL,
        maxMcpResponseBytes: 32,
        outbound: { baseFetch: bigStreamFetch },
      });
      expect(tooBigProbe).toMatchObject({ kind: "error", code: "response_too_large" });

      const bigMetaStreamFetch = vi.fn(async () => {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(JSON.stringify({ pad: "x".repeat(80) })));
              controller.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch;
      await expect(
        discoverOAuthInfoSafe({
          endpointUrl: MCP_URL,
          maxMetadataBytes: 32,
          outbound: { baseFetch: bigMetaStreamFetch },
        }),
      ).rejects.toMatchObject({ code: "response_too_large" });
    });
  });
});
