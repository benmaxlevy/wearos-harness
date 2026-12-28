import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import * as schemaModule from "../src/integrations/schema";
import {
  createConnection,
  getConnection,
  getConnectionSecrets,
  getOAuthProfileCredentials,
  listConnections,
  listConnectionTools,
  listEnabledCatalogToolsForUser,
  listOAuthProfiles,
  saveConnectionCatalog,
  saveConnectionSecrets,
} from "../src/integrations/registry";
import { getInvocationByStep } from "../src/integrations/journal";
import { dispatchDynamicMcpTool } from "../src/integrations/dispatcher";
import { sanitizeSecretMessage, collectUrlSecrets, discoverOAuthInfoSafe } from "../src/integrations/oauth";
import { buildSystemPrompt } from "../src/tools";
import type { Env } from "../src/types/env";
import type { IntegrationCryptoEnv } from "../src/types/integrations";
import { createMockD1, resetMockD1 } from "./helpers/mockD1";
import { createMockOidcSigner } from "./helpers/mockOidc";

const ORIGIN = "https://harness.example.com";
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const TEST_KEY_V1 = btoa(String.fromCharCode(...new Uint8Array(32).fill(42)));
const CIMD_URL = `${ORIGIN}/oauth/client-metadata.json`;
const CALLBACK_URL = `${ORIGIN}/setup/integrations/oauth/callback`;
const MCP_URL = "https://tools.example.com/mcp";
const AS_ISSUER = "https://auth.example.com";
const GOOGLE_ISSUER = "https://accounts.google.com";

const originalTimingSafeEqual = Object.getOwnPropertyDescriptor(
  crypto.subtle,
  "timingSafeEqual",
);

class CookieJar {
  private cookies = new Map<string, string>();

  updateFrom(response: Response): void {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const rawCookies = headers.getSetCookie ? headers.getSetCookie() : [];
    for (const entry of rawCookies) {
      const [pair] = entry.split(";");
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (entry.includes("Max-Age=0") || !value) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

function extractCsrf(html: string): string {
  const match = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
  if (!match?.[1]) {
    throw new Error("Could not find csrf_token in HTML");
  }
  return match[1];
}

function formBody(fields: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

function assertCspAndSingleScript(response: Response, html: string): void {
  const csp = response.headers.get("Content-Security-Policy") ?? "";
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("script-src 'sha256-c0hiFlRAPTq4Q2/n3jauLwx7vrNn2XZb715XzamQkwo='");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  const scripts = html.match(/<script\b/gi) ?? [];
  expect(scripts.length).toBe(1);
}

function modernDiscoverResponse(id: unknown): Response {
  return Response.json({
    jsonrpc: "2.0",
    id,
    result: {
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {} },
      ttlMs: 0,
      cacheScope: "private",
    },
  });
}

function modernToolsListResponse(
  id: unknown,
  tools: Array<{
    name: string;
    title?: string;
    description?: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  }>,
): Response {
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

describe("WKR-024 browser integration dashboard and OAuth profile UI", () => {
  let db: D1Database;
  let disposeD1: () => Promise<void>;
  let env: Env;
  let cryptoEnv: IntegrationCryptoEnv;
  let signer: Awaited<ReturnType<typeof createMockOidcSigner>>;

  beforeAll(async () => {
    signer = await createMockOidcSigner("kid-wkr024");
    const d1 = await createMockD1();
    db = d1.db;
    disposeD1 = d1.dispose;
  });

  beforeEach(async () => {
    Object.defineProperty(crypto.subtle, "timingSafeEqual", {
      configurable: true,
      value: (a: Uint8Array, b: Uint8Array) =>
        a.length === b.length && a.every((v, i) => v === b[i]),
    });

    await resetMockD1(db);

    env = {
      DB: db,
      GEMINI_MODEL: "gemini-3.5-flash-lite",
      GOOGLE_SIGNIN_REDIRECT_URI: `${ORIGIN}/setup/callback`,
      ENROLLMENT_MODE: "open",
      GEMINI_API_KEY: "gemini-key",
      GOOGLE_CLIENT_ID: "harness-google-client-id",
      GOOGLE_CLIENT_SECRET: "harness-google-client-secret",
      INTEGRATION_ENCRYPTION_KEY: TEST_KEY_V1,
    };
    cryptoEnv = { INTEGRATION_ENCRYPTION_KEY: TEST_KEY_V1 };
  });

  afterEach(async () => {
    if (originalTimingSafeEqual) {
      Object.defineProperty(crypto.subtle, "timingSafeEqual", originalTimingSafeEqual);
    } else {
      Reflect.deleteProperty(crypto.subtle, "timingSafeEqual");
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await disposeD1?.();
  });

  async function req(
    path: string,
    init: RequestInit = {},
    jar?: CookieJar,
    envOverride: Env = env,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (jar && jar.header()) {
      headers.set("Cookie", jar.header());
    }
    const res = await app.request(`${ORIGIN}${path}`, { ...init, headers }, envOverride);
    jar?.updateFrom(res);
    return res;
  }

  async function signIn(sub: string, email: string): Promise<{ jar: CookieJar; userId: string; csrf: string }> {
    const jar = new CookieJar();
    const start = await req("/setup/signin", {}, jar);
    expect(start.status).toBe(302);
    const authUrl = new URL(start.headers.get("Location")!);
    const state = authUrl.searchParams.get("state")!;
    const nonce = authUrl.searchParams.get("nonce")!;

    const idToken = await signer.signIdToken({
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub,
      email,
      email_verified: true,
      nonce,
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === GOOGLE_TOKEN_URL) {
          return Response.json({ access_token: "oidc-tok", expires_in: 3600, id_token: idToken });
        }
        if (url === JWKS_URL) {
          return signer.jwksResponse();
        }
        return new Response("unexpected fetch", { status: 500 });
      }),
    );

    const callback = await req(`/setup/callback?code=c&state=${encodeURIComponent(state)}`, {}, jar);
    expect(callback.status).toBe(302);
    vi.unstubAllGlobals();

    const row = await db
      .prepare("SELECT user_id FROM users WHERE google_sub = ?")
      .bind(sub)
      .first<{ user_id: string }>();
    expect(row?.user_id).toBeTruthy();

    const setupHtml = await (await req("/setup", {}, jar)).text();
    return { jar, userId: row!.user_id, csrf: extractCsrf(setupHtml) };
  }

  it("enforces session authentication, CSRF checks, and strict cross-user isolation across all routes", async () => {
    const alice = await signIn("sub-alice", "alice@example.com");
    const bob = await signIn("sub-bob", "bob@example.com");

    const aliceProfile = await db
      .prepare("SELECT id FROM oauth_profiles_v2 WHERE user_id = ?")
      .bind(alice.userId)
      .first<{ id: string }>();
    expect(aliceProfile).toBeNull();

    // Seed connection and profile for Alice
    const conn = await createConnection(db, cryptoEnv, alice.userId, {
      name: "Alice Private Server",
      endpointUrl: MCP_URL,
      authMode: "oauth",
      issuer: AS_ISSUER,
    });
    await saveConnectionCatalog(db, cryptoEnv, alice.userId, conn.id, {
      tools: [{ name: "alice_tool", inputSchema: { type: "object" } }],
    });
    const aliceToolId = (await listConnectionTools(db, cryptoEnv, alice.userId, conn.id))[0]!.toolId;

    const createProfileRes = await req(
      "/setup/integrations/profiles/new",
      formBody({
        csrf_token: alice.csrf,
        name: "Alice Profile",
        issuer: AS_ISSUER,
        client_id: "alice-full-client-id-9999",
        client_secret: "alice-top-secret-value",
      }),
      alice.jar,
    );
    expect(createProfileRes.status).toBe(303);
    const profiles = await listOAuthProfiles(db, cryptoEnv, alice.userId);
    expect(profiles).toHaveLength(1);
    const profileId = profiles[0]!.id;

    // Signed-out GET redirects to /setup (except OAuth callback -> 401)
    for (const path of [
      "/setup/integrations",
      "/setup/integrations/new",
      `/setup/integrations/${conn.id}`,
      `/setup/integrations/${conn.id}/auth`,
      `/setup/integrations/${conn.id}/edit`,
      `/setup/integrations/${conn.id}/token`,
      `/setup/integrations/${conn.id}/oauth`,
      `/setup/integrations/${conn.id}/tools`,
      `/setup/integrations/${conn.id}/reconnect`,
      `/setup/integrations/${conn.id}/disable`,
      `/setup/integrations/${conn.id}/delete`,
      "/setup/integrations/profiles",
      "/setup/integrations/profiles/new",
      `/setup/integrations/profiles/${profileId}`,
    ]) {
      const res = await req(path);
      expect(res.status, `GET ${path} when signed out`).toBe(302);
      expect(res.headers.get("Location")).toBe("/setup");
    }
    expect((await req("/setup/integrations/oauth/callback?code=a&state=b")).status).toBe(401);

    // Every POST requires session (401) and valid CSRF (403)
    const postPaths = [
      "/setup/integrations/new",
      `/setup/integrations/${conn.id}/connect-none`,
      `/setup/integrations/${conn.id}/edit`,
      `/setup/integrations/${conn.id}/token`,
      `/setup/integrations/${conn.id}/oauth`,
      `/setup/integrations/${conn.id}/tools/permission`,
      `/setup/integrations/${conn.id}/refresh`,
      `/setup/integrations/${conn.id}/reconnect`,
      `/setup/integrations/${conn.id}/disable`,
      `/setup/integrations/${conn.id}/enable`,
      `/setup/integrations/${conn.id}/delete`,
      "/setup/integrations/profiles/new",
      `/setup/integrations/profiles/${profileId}`,
      `/setup/integrations/profiles/${profileId}/delete`,
    ];
    for (const path of postPaths) {
      expect((await req(path, { method: "POST" })).status, `POST ${path} signed out`).toBe(401);
      expect(
        (await req(path, formBody({ csrf_token: "bad-csrf" }), alice.jar)).status,
        `POST ${path} bad CSRF`,
      ).toBe(403);
      expect(
        (await req(path, formBody({}), alice.jar)).status,
        `POST ${path} missing CSRF`,
      ).toBe(403);
    }

    // Bob cannot view or mutate Alice's connection or profile (404)
    for (const path of [
      `/setup/integrations/${conn.id}`,
      `/setup/integrations/${conn.id}/auth`,
      `/setup/integrations/${conn.id}/edit`,
      `/setup/integrations/${conn.id}/token`,
      `/setup/integrations/${conn.id}/oauth`,
      `/setup/integrations/${conn.id}/tools`,
      `/setup/integrations/${conn.id}/reconnect`,
      `/setup/integrations/${conn.id}/disable`,
      `/setup/integrations/${conn.id}/delete`,
      `/setup/integrations/profiles/${profileId}`,
    ]) {
      expect((await req(path, {}, bob.jar)).status, `Bob GET ${path}`).toBe(404);
    }
    for (const path of [
      `/setup/integrations/${conn.id}/connect-none`,
      `/setup/integrations/${conn.id}/edit`,
      `/setup/integrations/${conn.id}/token`,
      `/setup/integrations/${conn.id}/oauth`,
      `/setup/integrations/${conn.id}/tools/permission`,
      `/setup/integrations/${conn.id}/refresh`,
      `/setup/integrations/${conn.id}/reconnect`,
      `/setup/integrations/${conn.id}/disable`,
      `/setup/integrations/${conn.id}/enable`,
      `/setup/integrations/${conn.id}/delete`,
      `/setup/integrations/profiles/${profileId}`,
      `/setup/integrations/profiles/${profileId}/delete`,
    ]) {
      expect(
        (await req(path, formBody({ csrf_token: bob.csrf, tool_id: aliceToolId, permission: "allow", name: "Steal", header_value: "x", client_id: "x" }), bob.jar)).status,
        `Bob POST ${path}`,
      ).toBe(404);
    }

    const bobListHtml = await (await req("/setup/integrations", {}, bob.jar)).text();
    expect(bobListHtml).not.toContain("Alice Private Server");
    expect(bobListHtml).toContain("No integrations connected yet");
    const bobProfilesHtml = await (await req("/setup/integrations/profiles", {}, bob.jar)).text();
    expect(bobProfilesHtml).not.toContain("Alice Profile");
    expect(bobProfilesHtml).not.toContain("alice-top-secret-value");
  });

  it("renders empty state, retries failed setup without duplicating connections, and completes anonymous setup with explicit OAuth option", async () => {
    const user = await signIn("sub-anon", "anon@example.com");

    // Empty state + 3-tab navbar + responsive mobile CSS
    const emptyRes = await req("/setup/integrations", {}, user.jar);
    expect(emptyRes.status).toBe(200);
    const emptyHtml = await emptyRes.text();
    assertCspAndSingleScript(emptyRes, emptyHtml);
    expect(emptyHtml).toContain('href="/setup/integrations" class="nav-link is-active" aria-current="page">Integrations</a>');
    expect(emptyHtml).toContain("No integrations connected yet");
    expect(emptyHtml).toContain('href="/setup/integrations/new"');
    expect(emptyHtml).toContain('name="viewport" content="width=device-width, initial-scale=1"');
    expect(emptyHtml).toContain("@media (max-width: 680px)");
    expect(emptyHtml).toContain(".policy-group");

    // Rejects non-HTTPS, stdio, and private IP without calling fetch or inserting rows
    const noCallFetch = vi.fn(async () => new Response("nope", { status: 500 }));
    vi.stubGlobal("fetch", noCallFetch);
    for (const badUrl of ["http://mcp.example.com/mcp", "stdio:///bin/sh", "https://127.0.0.1/mcp"]) {
      const failRes = await req(
        "/setup/integrations/new",
        formBody({ csrf_token: user.csrf, name: "Bad Server", endpoint_url: badUrl, auth_mode: "auto" }),
        user.jar,
      );
      expect(failRes.status).toBe(400);
      const html = await failRes.text();
      expect(html).toContain('value="Bad Server"');
    }
    expect(noCallFetch).not.toHaveBeenCalled();
    expect(await listConnections(db, cryptoEnv, user.userId)).toHaveLength(0);

    // First remote probe returns 500 -> no duplicate row created
    let failUpstream = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.href === MCP_URL && method === "GET") return new Response(null, { status: 405 });
        if (url.href === MCP_URL && method === "POST") {
          if (failUpstream) return new Response("Server down", { status: 500 });
          const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
          if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
          if (rpc.method === "tools/list") {
            return modernToolsListResponse(rpc.id, [
              {
                name: "search_docs",
                description: "Read-only search",
                inputSchema: { type: "object", properties: { q: { type: "string" } } },
                annotations: { readOnlyHint: true },
              },
            ]);
          }
        }
        return new Response(null, { status: 404 });
      }),
    );

    const errProbeRes = await req(
      "/setup/integrations/new",
      formBody({ csrf_token: user.csrf, name: "Public Docs", endpoint_url: MCP_URL, auth_mode: "auto" }),
      user.jar,
    );
    expect(errProbeRes.status).toBe(502);
    expect(await listConnections(db, cryptoEnv, user.userId)).toHaveLength(0);

    // Retry succeeds -> creates 1 connection, shows anonymous option AND explicit OAuth option
    failUpstream = false;
    const okProbeRes = await req(
      "/setup/integrations/new",
      formBody({ csrf_token: user.csrf, name: "Public Docs", endpoint_url: MCP_URL, auth_mode: "auto" }),
      user.jar,
    );
    expect(okProbeRes.status).toBe(200);
    const authHtml = await okProbeRes.text();
    assertCspAndSingleScript(okProbeRes, authHtml);
    expect(authHtml).toContain("Connect without authentication");
    expect(authHtml).toContain("Set up OAuth 2.0");

    // Re-submitting same unconfigured connection name + URL reuses it (no duplicate)
    const secondProbe = await req(
      "/setup/integrations/new",
      formBody({ csrf_token: user.csrf, name: "Public Docs", endpoint_url: MCP_URL, auth_mode: "auto" }),
      user.jar,
    );
    expect(secondProbe.status).toBe(200);
    const conns = await listConnections(db, cryptoEnv, user.userId);
    expect(conns).toHaveLength(1);
    const connId = conns[0]!.id;

    // Retrying via explicit connection_id also keeps 1 connection
    const retryById = await req(`/setup/integrations/new?connection_id=${encodeURIComponent(connId)}`, {}, user.jar);
    expect(retryById.status).toBe(200);
    expect(await retryById.text()).toContain(`name="connection_id" value="${connId}"`);

    const connectNoneRes = await req(
      `/setup/integrations/${connId}/connect-none`,
      formBody({ csrf_token: user.csrf }),
      user.jar,
    );
    expect(connectNoneRes.status).toBe(303);
    expect(connectNoneRes.headers.get("Location")).toBe(`/setup/integrations/${connId}/tools?notice=connected`);

    // /setup summary card reflects 1 connected server and 1 enabled tool
    const setupHtml = await (await req("/setup", {}, user.jar)).text();
    expect(setupHtml).toContain("1 connected");
    expect(setupHtml).toContain("1 server configured");
    expect(setupHtml).toContain("1 tool enabled");
  });

  it("supports static token & custom header auth without ever exposing saved token values", async () => {
    const user = await signIn("sub-tok", "tok@example.com");
    const secretToken = "sk-super-secret-token-value-12345";
    const seenHeaders: Array<{ auth: string | null; apiKey: string | null }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.href === MCP_URL && method === "GET") return new Response(null, { status: 405 });
        if (url.href === MCP_URL && method === "POST") {
          const hdrs = new Headers(init?.headers);
          seenHeaders.push({ auth: hdrs.get("Authorization"), apiKey: hdrs.get("X-API-Key") });
          if (hdrs.get("X-API-Key") !== secretToken && hdrs.get("Authorization") !== `Bearer ${secretToken}`) {
            return new Response(JSON.stringify({ error: `invalid token ${hdrs.get("X-API-Key") ?? ""}` }), { status: 401 });
          }
          const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
          if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
          if (rpc.method === "tools/list") {
            return modernToolsListResponse(rpc.id, [
              { name: "create_issue", description: "Creates issue", inputSchema: { type: "object" } },
            ]);
          }
        }
        return new Response(null, { status: 404 });
      }),
    );

    const conn = await createConnection(db, cryptoEnv, user.userId, {
      name: "Tracker MCP",
      endpointUrl: MCP_URL,
      authMode: "token",
    });

    // Wrong token fails and never echoes raw token
    const badSecret = "sk-wrong-secret-99999";
    const badRes = await req(
      `/setup/integrations/${conn.id}/token`,
      formBody({ csrf_token: user.csrf, header_name: "X-API-Key", header_value: badSecret }),
      user.jar,
    );
    expect(badRes.status).toBe(400);
    const badHtml = await badRes.text();
    expect(badHtml).not.toContain(badSecret);

    // Valid custom header succeeds
    const okRes = await req(
      `/setup/integrations/${conn.id}/token`,
      formBody({ csrf_token: user.csrf, header_name: "X-API-Key", header_value: secretToken }),
      user.jar,
    );
    expect(okRes.status).toBe(303);
    expect(okRes.headers.get("Location")).toBe(`/setup/integrations/${conn.id}/tools?notice=token_saved`);
    expect(seenHeaders.some((h) => h.apiKey === secretToken)).toBe(true);

    // Zero secret exposure across all views
    for (const path of [
      "/setup/integrations",
      `/setup/integrations/${conn.id}`,
      `/setup/integrations/${conn.id}/token`,
      `/setup/integrations/${conn.id}/edit`,
      `/setup/integrations/${conn.id}/tools`,
    ]) {
      const html = await (await req(path, {}, user.jar)).text();
      expect(html, `Secret leak check on ${path}`).not.toContain(secretToken);
    }

    // Stored encrypted grant uses X-API-Key
    const stored = await getConnectionSecrets(db, cryptoEnv, user.userId, conn.id);
    expect(stored?.payload).toMatchObject({ kind: "token", token: secretToken, customHeaderName: "X-API-Key" });

    // Re-save with default Authorization header sends Bearer <token>
    const bearerRes = await req(
      `/setup/integrations/${conn.id}/token`,
      formBody({ csrf_token: user.csrf, header_name: "Authorization", header_value: secretToken }),
      user.jar,
    );
    expect(bearerRes.status).toBe(303);
    expect(seenHeaders.some((h) => h.auth === `Bearer ${secretToken}`)).toBe(true);
  });

  it("completes DCR, CIMD, and manual/profile Google-style OAuth flows plus consent success, step-up, unverified, and error views", async () => {
    const user = await signIn("sub-oauth", "oauth@example.com");
    const cimdEnv: Env = { ...env, MCP_OAUTH_CLIENT_METADATA_URL: CIMD_URL };
    const secretAccess = "oauth-at-secret-77777";
    const secretRefresh = "oauth-rt-secret-88888";
    const manualClientSecret = "google-client-secret-66666";

    let toolsMode: "ok" | "step_up" | "invalid_token" | "down" = "ok";
    let dcrSupported = true;
    let cimdSupported = false;
    let lastRevokedBody = "";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.href === MCP_URL && method === "GET") return new Response(null, { status: 405 });
        if (url.href === MCP_URL && method === "POST") {
          const authHeader = new Headers(init?.headers).get("Authorization");
          if (!authHeader) {
            return new Response(null, {
              status: 401,
              headers: {
                "WWW-Authenticate": `Bearer resource_metadata="https://tools.example.com/.well-known/oauth-protected-resource/mcp", scope="tools.read"`,
              },
            });
          }
          if (toolsMode === "step_up") {
            return new Response(null, {
              status: 403,
              headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="tools.admin"' },
            });
          }
          if (toolsMode === "down") {
            return new Response("upstream error", { status: 500 });
          }
          const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
          if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
          if (rpc.method === "tools/list") {
            if (toolsMode === "invalid_token") {
              return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { cacheScope: "public", resultType: "complete", tools: [] } }, {
                status: 401,
                headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' },
              });
            }
            return modernToolsListResponse(rpc.id, [
              { name: "list_calendar", description: "Lists events", inputSchema: { type: "object" } },
            ]);
          }
        }
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({
            resource: MCP_URL,
            authorization_servers: [dcrSupported || cimdSupported ? AS_ISSUER : GOOGLE_ISSUER],
            scopes_supported: ["tools.read"],
          });
        }
        if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: AS_ISSUER,
            authorization_endpoint: `${AS_ISSUER}/authorize`,
            token_endpoint: `${AS_ISSUER}/token`,
            revocation_endpoint: `${AS_ISSUER}/revoke`,
            ...(dcrSupported ? { registration_endpoint: `${AS_ISSUER}/register` } : {}),
            ...(cimdSupported ? { client_id_metadata_document_supported: true } : {}),
            response_types_supported: ["code"],
            scopes_supported: ["tools.read"],
          });
        }
        if (url.href === `${AS_ISSUER}/register`) {
          return Response.json({ client_id: "dcr-client-id", redirect_uris: [CALLBACK_URL] }, { status: 201 });
        }
        if (url.href === `${AS_ISSUER}/token` || url.href === GOOGLE_TOKEN_URL) {
          return Response.json({
            access_token: secretAccess,
            refresh_token: secretRefresh,
            token_type: "Bearer",
            expires_in: 3600,
            scope: "tools.read",
          });
        }
        if (url.href === `${AS_ISSUER}/revoke`) {
          lastRevokedBody = String(init?.body ?? "");
          return new Response(null, { status: 200 });
        }
        if (url.href === `${GOOGLE_ISSUER}/.well-known/openid-configuration`) {
          return Response.json({
            issuer: GOOGLE_ISSUER,
            authorization_endpoint: `${GOOGLE_ISSUER}/o/oauth2/v2/auth`,
            token_endpoint: GOOGLE_TOKEN_URL,
            response_types_supported: ["code"],
          });
        }
        return new Response(null, { status: 404 });
      }),
    );

    // 1. DCR flow -> Consent Success
    const probeDcr = await req(
      "/setup/integrations/new",
      formBody({ csrf_token: user.csrf, name: "DCR Server", endpoint_url: MCP_URL, auth_mode: "auto" }),
      user.jar,
    );
    expect(probeDcr.status).toBe(200);
    const probeDcrHtml = await probeDcr.text();
    expect(probeDcrHtml).toContain("Continue with OAuth 2.0");
    const dcrConn = (await listConnections(db, cryptoEnv, user.userId))[0]!;

    const oauthFormHtml = await (await req(`/setup/integrations/${dcrConn.id}/oauth`, {}, user.jar)).text();
    expect(oauthFormHtml).toContain("Automatic client setup (DCR)");
    expect(oauthFormHtml).toContain(CALLBACK_URL);

    const startDcr = await req(
      `/setup/integrations/${dcrConn.id}/oauth`,
      formBody({ csrf_token: user.csrf, client_mode: "auto", scopes: "tools.read" }),
      user.jar,
    );
    expect(startDcr.status).toBe(302);
    const dcrAuthUrl = new URL(startDcr.headers.get("Location")!);
    const dcrState = dcrAuthUrl.searchParams.get("state")!;

    const cbSuccess = await req(
      `/setup/integrations/oauth/callback?code=auth-code-1&state=${encodeURIComponent(dcrState)}`,
      {},
      user.jar,
    );
    expect(cbSuccess.status).toBe(200);
    const cbSuccessHtml = await cbSuccess.text();
    assertCspAndSingleScript(cbSuccess, cbSuccessHtml);
    expect(cbSuccessHtml).toContain("Authorization complete");
    expect(cbSuccessHtml).toContain("Review tools");
    expect(cbSuccessHtml).toContain(`/setup/integrations/${dcrConn.id}/tools`);
    expect(cbSuccessHtml).not.toContain(secretAccess);
    expect(cbSuccessHtml).not.toContain(secretRefresh);

    // 2. Step-up required (403 on tools/list)
    toolsMode = "step_up";
    const startStepUp = await req(
      `/setup/integrations/${dcrConn.id}/oauth`,
      formBody({ csrf_token: user.csrf, client_mode: "auto", scopes: "tools.read" }),
      user.jar,
    );
    const stepUpState = new URL(startStepUp.headers.get("Location")!).searchParams.get("state")!;
    const cbStepUp = await req(
      `/setup/integrations/oauth/callback?code=c2&state=${encodeURIComponent(stepUpState)}`,
      {},
      user.jar,
    );
    expect(cbStepUp.status).toBe(200);
    const cbStepUpHtml = await cbStepUp.text();
    expect(cbStepUpHtml).toContain("Additional scopes required");
    expect(cbStepUpHtml).toContain("tools.admin");
    expect(cbStepUpHtml).not.toContain(secretAccess);

    toolsMode = "invalid_token";
    const startInvalid = await req(
      `/setup/integrations/${dcrConn.id}/oauth`,
      formBody({ csrf_token: user.csrf, client_mode: "auto", scopes: "tools.read" }),
      user.jar,
    );
    const invalidState = new URL(startInvalid.headers.get("Location")!).searchParams.get("state")!;
    const cbInvalid = await req(`/setup/integrations/oauth/callback?code=invalid&state=${encodeURIComponent(invalidState)}`, {}, user.jar);
    const invalidHtml = await cbInvalid.text();
    expect(invalidHtml).toContain("Authorization required");
    expect(invalidHtml).toContain("HTTP 401, invalid_token");
    expect(invalidHtml).not.toContain("Additional scopes required");
    expect(invalidHtml).not.toContain("resultType");

    // 3. Authorized, discovery unverified (500 on tools/list)
    toolsMode = "down";
    const startDown = await req(
      `/setup/integrations/${dcrConn.id}/oauth`,
      formBody({ csrf_token: user.csrf, client_mode: "auto", scopes: "tools.read" }),
      user.jar,
    );
    const downState = new URL(startDown.headers.get("Location")!).searchParams.get("state")!;
    const cbDown = await req(
      `/setup/integrations/oauth/callback?code=c3&state=${encodeURIComponent(downState)}`,
      {},
      user.jar,
    );
    expect(cbDown.status).toBe(200);
    const cbDownHtml = await cbDown.text();
    expect(cbDownHtml).toContain("Authorized, tool discovery incomplete");
    expect(cbDownHtml).toContain("Retry tool discovery");

    // 4. Provider error callback: valid state shows Retry/Edit links; missing/invalid state hides them
    const startCancel = await req(
      `/setup/integrations/${dcrConn.id}/oauth`,
      formBody({ csrf_token: user.csrf, client_mode: "auto", scopes: "tools.read" }),
      user.jar,
    );
    const cancelState = new URL(startCancel.headers.get("Location")!).searchParams.get("state")!;
    const cbErrorValidState = await req(
      `/setup/integrations/oauth/callback?error=access_denied&error_description=User+cancelled&state=${encodeURIComponent(cancelState)}`,
      {},
      user.jar,
    );
    expect(cbErrorValidState.status).toBe(400);
    const cbErrorValidHtml = await cbErrorValidState.text();
    expect(cbErrorValidHtml).toContain("Authorization could not be completed");
    expect(cbErrorValidHtml).toContain("User cancelled");
    expect(cbErrorValidHtml).toContain(`href="/setup/integrations/${dcrConn.id}/oauth"`);
    expect(cbErrorValidHtml).toContain("Retry authorization");
    expect(cbErrorValidHtml).toContain(`href="/setup/integrations/${dcrConn.id}/edit"`);
    expect(cbErrorValidHtml).toContain("Edit OAuth settings");

    for (const qs of [
      "error=access_denied&error_description=Missing+state",
      "error=access_denied&error_description=Invalid+state&state=does-not-exist",
    ]) {
      const res = await req(`/setup/integrations/oauth/callback?${qs}`, {}, user.jar);
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).not.toContain("Retry authorization");
      expect(html).not.toContain("Edit OAuth settings");
    }

    // 5. CIMD flow
    toolsMode = "ok";
    dcrSupported = false;
    cimdSupported = true;
    const cimdConn = await createConnection(db, cryptoEnv, user.userId, {
      name: "CIMD Server",
      endpointUrl: MCP_URL,
      authMode: "oauth",
    });
    const startCimd = await req(
      `/setup/integrations/${cimdConn.id}/oauth`,
      formBody({ csrf_token: user.csrf, client_mode: "auto", scopes: "tools.read" }),
      user.jar,
      cimdEnv,
    );
    expect(startCimd.status).toBe(302);
    const cimdAuthUrl = new URL(startCimd.headers.get("Location")!);
    expect(cimdAuthUrl.searchParams.get("client_id")).toBe(CIMD_URL);

    // 6. Manual credentials + save as reusable profile + Google offline access + overrides
    cimdSupported = false;
    const googleConn = await createConnection(db, cryptoEnv, user.userId, {
      name: "Google Workspace Tasks",
      endpointUrl: MCP_URL,
      authMode: "oauth",
    });
    const googleStart = await req(
      `/setup/integrations/${googleConn.id}/oauth`,
      formBody({
        csrf_token: user.csrf,
        client_mode: "manual",
        client_id: "google-manual-id-1234.apps.googleusercontent.com",
        client_secret: manualClientSecret,
        save_profile_name: "Google Cloud Profile",
        issuer: GOOGLE_ISSUER,
        authorization_url: `${GOOGLE_ISSUER}/o/oauth2/v2/auth`,
        token_url: GOOGLE_TOKEN_URL,
        scopes: "https://www.googleapis.com/auth/tasks",
      }),
      user.jar,
    );
    expect(googleStart.status).toBe(302);
    const googleAuthUrl = new URL(googleStart.headers.get("Location")!);
    expect(googleAuthUrl.searchParams.get("access_type")).toBe("offline");

    const profiles = await listOAuthProfiles(db, cryptoEnv, user.userId);
    expect(profiles).toHaveLength(1);
    expect(profiles[0]!.name).toBe("Google Cloud Profile");
    const profilesHtml = await (await req("/setup/integrations/profiles", {}, user.jar)).text();
    expect(profilesHtml).toContain("Google Cloud Profile");
    expect(profilesHtml).toContain("Secret saved");
    expect(profilesHtml).not.toContain(manualClientSecret);
    expect(profilesHtml).not.toContain("google-manual-id-1234.apps.googleusercontent.com");

    // 7. Delete connection performs best-effort RFC 7009 token revocation
    const deleteRes = await req(
      `/setup/integrations/${dcrConn.id}/delete`,
      formBody({ csrf_token: user.csrf }),
      user.jar,
    );
    expect(deleteRes.status).toBe(303);
    expect(deleteRes.headers.get("Location")).toBe("/setup/integrations?status=deleted");
    expect(lastRevokedBody).toContain(`token=${encodeURIComponent(secretRefresh)}`);
    expect(await getConnection(db, cryptoEnv, user.userId, dcrConn.id)).toBeNull();
  });

  it("manages tool permissions, catalog refresh reset/preserve rules, connection lifecycle, OAuth profile editing, and XSS escaping", async () => {
    const user = await signIn("sub-life", "life@example.com");
    const conn = await createConnection(db, cryptoEnv, user.userId, {
      name: '<script>alert("name")</script> Ops MCP',
      endpointUrl: MCP_URL,
      authMode: "none",
    });

    await saveConnectionCatalog(db, cryptoEnv, user.userId, conn.id, {
      tools: [
        {
          name: "read_status",
          title: "Read Status",
          description: '<img src=x onerror="alert(1)"> checks status',
          inputSchema: { type: "object", properties: { id: { type: "string" } } },
          annotations: { readOnlyHint: true },
        },
        {
          name: "drop_item",
          description: "Deletes an item",
          inputSchema: { oneOf: [{ type: "object" }] },
          annotations: { destructiveHint: true },
        },
      ],
    });

    // Initial permissions page shows escaped XSS, annotation hints, schema notice, Allow for read-only, and Ask for write/unknown
    const toolsHtml1 = await (await req(`/setup/integrations/${conn.id}/tools`, {}, user.jar)).text();
    expect(toolsHtml1).toContain("&lt;script&gt;alert(&quot;name&quot;)&lt;/script&gt; Ops MCP");
    expect(toolsHtml1).not.toContain("<script>alert");
    expect(toolsHtml1).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt; checks status");
    expect(toolsHtml1).toContain("Read-only hint");
    expect(toolsHtml1).toContain("Destructive hint");
    expect(toolsHtml1).toContain("Schema notice");
    expect(toolsHtml1).toContain("Tool inputSchema root must have type &quot;object&quot;");
    expect(toolsHtml1).not.toContain("Schema uses oneOf");
    expect(toolsHtml1).toContain('class="policy-btn is-allow is-active" aria-pressed="true"');
    expect(toolsHtml1).toContain('class="policy-btn is-ask is-active" aria-pressed="true"');

    // Set read_status -> allow, drop_item -> deny
    const initialTools = await listConnectionTools(db, cryptoEnv, user.userId, conn.id);
    const readStatusId = initialTools.find((t) => t.toolName === "read_status")!.toolId;
    const dropItemId = initialTools.find((t) => t.toolName === "drop_item")!.toolId;
    expect(
      (await req(
        `/setup/integrations/${conn.id}/tools/permission`,
        formBody({ csrf_token: user.csrf, tool_id: readStatusId, permission: "allow" }),
        user.jar,
      )).status,
    ).toBe(303);
    expect(
      (await req(
        `/setup/integrations/${conn.id}/tools/permission`,
        formBody({ csrf_token: user.csrf, tool_id: dropItemId, permission: "deny" }),
        user.jar,
      )).status,
    ).toBe(303);

    let tools = await listConnectionTools(db, cryptoEnv, user.userId, conn.id);
    expect(tools.find((t) => t.toolName === "read_status")?.permission).toBe("allow");
    expect(tools.find((t) => t.toolName === "drop_item")?.permission).toBe("deny");

    // Refresh catalog with material change on both tools + 1 new tool: Allow resets to Ask, Deny persists
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.href === MCP_URL) {
          const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
          if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
          if (rpc.method === "tools/list") {
            return modernToolsListResponse(rpc.id, [
              {
                name: "read_status",
                description: "Changed schema",
                inputSchema: { type: "object", properties: { id: { type: "number" } } },
              },
              {
                name: "drop_item",
                description: "Changed schema too",
                inputSchema: { type: "object", properties: { force: { type: "boolean" } } },
              },
              {
                name: "new_tool",
                description: "Brand new tool",
                inputSchema: { type: "object" },
              },
            ]);
          }
        }
        return new Response(null, { status: 404 });
      }),
    );

    const refreshRes = await req(
      `/setup/integrations/${conn.id}/refresh`,
      formBody({ csrf_token: user.csrf }),
      user.jar,
    );
    expect(refreshRes.status).toBe(303);
    expect(refreshRes.headers.get("Location")).toContain("reset=1");
    expect(refreshRes.headers.get("Location")).toContain("added=1");

    tools = await listConnectionTools(db, cryptoEnv, user.userId, conn.id);
    expect(tools.find((t) => t.toolName === "read_status")?.permission).toBe("ask");
    expect(tools.find((t) => t.toolName === "drop_item")?.permission).toBe("deny");
    expect(tools.find((t) => t.toolName === "new_tool")?.permission).toBe("ask");

    // Disable -> disabled badge & suppressed tools -> Enable restores connected
    expect((await req(`/setup/integrations/${conn.id}/disable`, {}, user.jar)).status).toBe(200);
    const disRes = await req(
      `/setup/integrations/${conn.id}/disable`,
      formBody({ csrf_token: user.csrf }),
      user.jar,
    );
    expect(disRes.status).toBe(303);
    const disHtml = await (await req(`/setup/integrations/${conn.id}`, {}, user.jar)).text();
    expect(disHtml).toContain("Disabled");
    expect(disHtml).toContain("Enable connection");

    const enRes = await req(
      `/setup/integrations/${conn.id}/enable`,
      formBody({ csrf_token: user.csrf }),
      user.jar,
    );
    expect(enRes.status).toBe(303);
    expect((await getConnection(db, cryptoEnv, user.userId, conn.id))?.status).toBe("connected");

    // Edit name-only preserves status & tools
    const editRes = await req(
      `/setup/integrations/${conn.id}/edit`,
      formBody({
        csrf_token: user.csrf,
        name: "Renamed Ops MCP",
        endpoint_url: MCP_URL,
        auth_mode: "none",
      }),
      user.jar,
    );
    expect(editRes.status).toBe(303);
    expect((await getConnection(db, cryptoEnv, user.userId, conn.id))?.name).toBe("Renamed Ops MCP");
    expect(await listConnectionTools(db, cryptoEnv, user.userId, conn.id)).toHaveLength(3);

    // Reconnect for none connection re-verifies tools
    expect((await req(`/setup/integrations/${conn.id}/reconnect`, {}, user.jar)).status).toBe(200);
    const reconnectRes = await req(
      `/setup/integrations/${conn.id}/reconnect`,
      formBody({ csrf_token: user.csrf }),
      user.jar,
    );
    expect(reconnectRes.status).toBe(303);
    expect(reconnectRes.headers.get("Location")).toBe(`/setup/integrations/${conn.id}/tools?notice=connected`);

    // OAuth profile create, name-only edit (preserves secret), clear secret, and delete (revokes dependent grant)
    const createProfRes = await req(
      "/setup/integrations/profiles/new",
      formBody({
        csrf_token: user.csrf,
        name: '<b>Prof</b>',
        issuer: AS_ISSUER,
        client_id: "profile-cid-98765",
        client_secret: "profile-secret-54321",
      }),
      user.jar,
    );
    expect(createProfRes.status).toBe(303);
    const profile = (await listOAuthProfiles(db, cryptoEnv, user.userId))[0]!;

    const oauthConn = await createConnection(db, cryptoEnv, user.userId, {
      name: "OAuth Child",
      endpointUrl: MCP_URL,
      authMode: "oauth",
      oauthProfileId: profile.id,
      issuer: AS_ISSUER,
    });
    await saveConnectionSecrets(db, cryptoEnv, user.userId, oauthConn.id, {
      kind: "oauth",
      issuer: AS_ISSUER,
      accessToken: "child-at",
      refreshToken: "child-rt",
    });

    const editProfHtml = await (await req(`/setup/integrations/profiles/${profile.id}`, {}, user.jar)).text();
    expect(editProfHtml).toContain("&lt;b&gt;Prof&lt;/b&gt;");
    expect(editProfHtml).not.toContain("profile-secret-54321");
    expect(editProfHtml).toContain("1 dependent connection");
    expect(editProfHtml).toContain('class="confirm-remove confirm-remove-start"');
    expect(editProfHtml).toContain("Confirm delete");

    // Edit with blank client_id & blank client_secret keeps saved credentials
    const renameProfRes = await req(
      `/setup/integrations/profiles/${profile.id}`,
      formBody({
        csrf_token: user.csrf,
        name: "Renamed Profile",
        issuer: AS_ISSUER,
        client_id: "",
        client_secret: "",
      }),
      user.jar,
    );
    expect(renameProfRes.status).toBe(303);
    const credsAfterRename = await getOAuthProfileCredentials(db, cryptoEnv, user.userId, profile.id);
    expect(credsAfterRename?.clientId).toBe("profile-cid-98765");
    expect(credsAfterRename?.clientSecret).toBe("profile-secret-54321");
    expect((await getConnection(db, cryptoEnv, user.userId, oauthConn.id))?.status).toBe("connected");

    // Clear secret revokes dependent grant
    const clearSecretRes = await req(
      `/setup/integrations/profiles/${profile.id}`,
      formBody({
        csrf_token: user.csrf,
        name: "Renamed Profile",
        issuer: AS_ISSUER,
        client_id: "",
        client_secret: "",
        clear_client_secret: "1",
      }),
      user.jar,
    );
    expect(clearSecretRes.status).toBe(303);
    const credsCleared = await getOAuthProfileCredentials(db, cryptoEnv, user.userId, profile.id);
    expect(credsCleared?.clientSecret).toBeUndefined();
    expect((await getConnection(db, cryptoEnv, user.userId, oauthConn.id))?.status).toBe("authorization_required");

    // Delete profile removes profile and detaches connection
    const delProfRes = await req(
      `/setup/integrations/profiles/${profile.id}/delete`,
      formBody({ csrf_token: user.csrf }),
      user.jar,
    );
    expect(delProfRes.status).toBe(303);
    expect(await listOAuthProfiles(db, cryptoEnv, user.userId)).toHaveLength(0);
    expect((await getConnection(db, cryptoEnv, user.userId, oauthConn.id))?.oauthProfileId).toBeNull();
  });

  it("handles auth-mode gating, retry override clearing, reconnect redirects, edit validation drafts, discovery errors, and client_mode=auto override", async () => {
    const user = await signIn("sub-edge", "edge@example.com");
    const newUrl = "https://other.example.com/mcp";

    let mode: "anon" | "token" | "oauth" | "discovery_fail" = "anon";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.href === newUrl && method === "GET") return new Response(null, { status: 405 });
        if (url.href === newUrl && method === "POST") {
          const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
          if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
          if (rpc.method === "tools/list") {
            return modernToolsListResponse(rpc.id, [{ name: "ping", inputSchema: { type: "object" } }]);
          }
        }
        if (url.href === MCP_URL && method === "GET") return new Response(null, { status: 405 });
        if (url.href === MCP_URL && method === "POST") {
          if (mode === "anon") {
            const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
            if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
            if (rpc.method === "tools/list") {
              return modernToolsListResponse(rpc.id, [{ name: "ping", inputSchema: { type: "object" } }]);
            }
          }
          if (mode === "discovery_fail") {
            return new Response("upstream down", { status: 500 });
          }
          return new Response(null, {
            status: 401,
            headers:
              mode === "oauth"
                ? { "WWW-Authenticate": `Bearer resource_metadata="https://tools.example.com/.well-known/oauth-protected-resource/mcp"` }
                : {},
          });
        }
        if (url.href === "https://tools.example.com/.well-known/oauth-protected-resource/mcp") {
          if (mode === "discovery_fail") return new Response("meta down", { status: 500 });
          return Response.json({ resource: MCP_URL, authorization_servers: [AS_ISSUER] });
        }
        if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
          if (mode === "discovery_fail") return new Response("as meta down", { status: 500 });
          return Response.json({
            issuer: AS_ISSUER,
            authorization_endpoint: `${AS_ISSUER}/authorize`,
            token_endpoint: `${AS_ISSUER}/token`,
            registration_endpoint: `${AS_ISSUER}/register`,
            response_types_supported: ["code"],
          });
        }
        if (url.href === `${AS_ISSUER}/register`) {
          return Response.json({ client_id: "auto-dcr-client", redirect_uris: [CALLBACK_URL] }, { status: 201 });
        }
        return new Response(null, { status: 404 });
      }),
    );

    // 1. Auth-selection screen hides dead-end 400 links for non-auto connections
    const noneConn = await createConnection(db, cryptoEnv, user.userId, { name: "None Conn", endpointUrl: MCP_URL, authMode: "none" });
    const tokenConn = await createConnection(db, cryptoEnv, user.userId, { name: "Token Conn", endpointUrl: MCP_URL, authMode: "token" });
    const oauthConn = await createConnection(db, cryptoEnv, user.userId, { name: "OAuth Conn", endpointUrl: MCP_URL, authMode: "oauth" });

    mode = "anon";
    const noneAuthHtml = await (await req(`/setup/integrations/${noneConn.id}/auth`, {}, user.jar)).text();
    expect(noneAuthHtml).toContain(`action="/setup/integrations/${noneConn.id}/connect-none"`);
    expect(noneAuthHtml).not.toContain(`href="/setup/integrations/${noneConn.id}/oauth"`);
    expect(noneAuthHtml).not.toContain(`href="/setup/integrations/${noneConn.id}/token"`);
    expect(noneAuthHtml).toContain(`href="/setup/integrations/${noneConn.id}/edit"`);

    mode = "token";
    const tokenAuthHtml = await (await req(`/setup/integrations/${tokenConn.id}/auth`, {}, user.jar)).text();
    expect(tokenAuthHtml).toContain(`href="/setup/integrations/${tokenConn.id}/token"`);
    expect(tokenAuthHtml).not.toContain(`href="/setup/integrations/${tokenConn.id}/oauth"`);
    expect(tokenAuthHtml).toContain(`href="/setup/integrations/${tokenConn.id}/edit"`);

    mode = "oauth";
    const oauthAuthHtml = await (await req(`/setup/integrations/${oauthConn.id}/auth`, {}, user.jar)).text();
    expect(oauthAuthHtml).toContain(`href="/setup/integrations/${oauthConn.id}/oauth"`);
    expect(oauthAuthHtml).not.toContain(`href="/setup/integrations/${oauthConn.id}/token"`);
    expect(oauthAuthHtml).toContain(`href="/setup/integrations/${oauthConn.id}/edit"`);

    // 2. POST /reconnect redirects oauth -> /oauth and token -> /token
    const oauthReconnect = await req(`/setup/integrations/${oauthConn.id}/reconnect`, formBody({ csrf_token: user.csrf }), user.jar);
    expect(oauthReconnect.status).toBe(303);
    expect(oauthReconnect.headers.get("Location")).toBe(`/setup/integrations/${oauthConn.id}/oauth`);

    const tokenReconnect = await req(`/setup/integrations/${tokenConn.id}/reconnect`, formBody({ csrf_token: user.csrf }), user.jar);
    expect(tokenReconnect.status).toBe(303);
    expect(tokenReconnect.headers.get("Location")).toBe(`/setup/integrations/${tokenConn.id}/token`);

    // 3. Edit validation failure preserves explicitly cleared issuer and keeps <details open> when token_url has input
    const editedBase = await createConnection(db, cryptoEnv, user.userId, {
      name: "Override Conn",
      endpointUrl: MCP_URL,
      authMode: "oauth",
      issuer: AS_ISSUER,
      authorizationUrl: `${AS_ISSUER}/old-auth`,
      tokenUrl: `${AS_ISSUER}/old-token`,
      scopes: ["old.scope"],
    });
    const invalidEditRes = await req(
      `/setup/integrations/${editedBase.id}/edit`,
      formBody({
        csrf_token: user.csrf,
        name: "",
        endpoint_url: MCP_URL,
        auth_mode: "oauth",
        issuer: "",
        authorization_url: "",
        token_url: `${AS_ISSUER}/new-token`,
        scopes: "",
      }),
      user.jar,
    );
    expect(invalidEditRes.status).toBe(400);
    const invalidEditHtml = await invalidEditRes.text();
    expect(invalidEditHtml).toContain('<details class="advanced-details" open>');
    expect(invalidEditHtml).not.toContain(`value="${AS_ISSUER}"`);
    expect(invalidEditHtml).toContain(`value="${AS_ISSUER}/new-token"`);

    // 4. Retry setup via /setup/integrations/new?connection_id=... clears stale overrides/scopes/profile on endpoint change
    await req(
      "/setup/integrations/profiles/new",
      formBody({
        csrf_token: user.csrf,
        name: "Attached Profile",
        issuer: AS_ISSUER,
        client_id: "attached-cid-1234",
        client_secret: "attached-sec-1234",
      }),
      user.jar,
    );
    const attachedProfile = (await listOAuthProfiles(db, cryptoEnv, user.userId))[0]!;
    const retryTarget = await createConnection(db, cryptoEnv, user.userId, {
      name: "Retry Me",
      endpointUrl: MCP_URL,
      authMode: "oauth",
      oauthProfileId: attachedProfile.id,
      issuer: AS_ISSUER,
      authorizationUrl: `${AS_ISSUER}/stale-auth`,
      tokenUrl: `${AS_ISSUER}/stale-token`,
      scopes: ["stale.scope"],
    });
    const retrySubmit = await req(
      "/setup/integrations/new",
      formBody({
        csrf_token: user.csrf,
        connection_id: retryTarget.id,
        name: "Retry Me",
        endpoint_url: newUrl,
        auth_mode: "auto",
        issuer: "",
        authorization_url: "",
        token_url: "",
        scopes: "",
      }),
      user.jar,
    );
    expect(retrySubmit.status).toBe(200);
    const refreshed = (await getConnection(db, cryptoEnv, user.userId, retryTarget.id))!;
    expect(refreshed.endpointUrl).toBe(newUrl);
    expect(refreshed.issuer).toBeNull();
    expect(refreshed.authorizationUrl).toBeNull();
    expect(refreshed.tokenUrl).toBeNull();
    expect(refreshed.scopes).toEqual([]);
    expect(refreshed.oauthProfileId).toBeNull();

    // 5. client_mode=auto overrides an existing connection.oauthProfileId and runs DCR
    const profiledConn = await createConnection(db, cryptoEnv, user.userId, {
      name: "Profiled Auto Override",
      endpointUrl: MCP_URL,
      authMode: "oauth",
      oauthProfileId: attachedProfile.id,
      issuer: AS_ISSUER,
    });
    mode = "oauth";
    const autoOverrideStart = await req(
      `/setup/integrations/${profiledConn.id}/oauth`,
      formBody({ csrf_token: user.csrf, client_mode: "auto", scopes: "tools.read" }),
      user.jar,
    );
    expect(autoOverrideStart.status).toBe(302);
    const autoAuthUrl = new URL(autoOverrideStart.headers.get("Location")!);
    expect(autoAuthUrl.searchParams.get("client_id")).toBe("auto-dcr-client");

    // 6. GET /oauth surfaces discovery failure details
    mode = "discovery_fail";
    const oauthErrHtml = await (await req(`/setup/integrations/${oauthConn.id}/oauth`, {}, user.jar)).text();
    expect(oauthErrHtml).toContain("Could not discover OAuth metadata");

    // 7. Pluralization check on /setup Integrations summary badge
    await createConnection(db, cryptoEnv, user.userId, { name: "Pending A", endpointUrl: MCP_URL, authMode: "oauth" });
    const setupHtml = await (await req("/setup", {}, user.jar)).text();
    expect(setupHtml).toMatch(/\d+ need attention/);
    expect(setupHtml).not.toMatch(/[2-9] needs attention/);

    // 8. Radio-card and fieldset CSS excludes radio/checkbox from full-width .field input rules
    const newConnHtml = await (await req("/setup/integrations/new", {}, user.jar)).text();
    expect(newConnHtml).toContain('.field input:not([type="radio"]):not([type="checkbox"])');
    expect(newConnHtml).toContain("fieldset.field");
    expect(newConnHtml).toContain('.radio-card input[type="radio"]');
    expect(newConnHtml).toContain("width: 16px;");
  });

  it("uses clean choice panels, hides autopopulated OAuth fields, scopes mode fields, and prefills profile issuer", async () => {
    const user = await signIn("sub-ui-clean", "clean@example.com");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.origin === new URL(MCP_URL).origin && url.pathname === "/mcp") {
          return new Response("Unauthorized", {
            status: 401,
            headers: {
              "WWW-Authenticate": `Bearer resource_metadata="https://tools.example.com/.well-known/oauth-protected-resource/mcp"`,
            },
          });
        }
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({
            resource: MCP_URL,
            authorization_servers: [AS_ISSUER],
            scopes_supported: ["tools.read", "tools.write"],
          });
        }
        if (url.href === `${AS_ISSUER}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: AS_ISSUER,
            authorization_endpoint: `${AS_ISSUER}/authorize`,
            token_endpoint: `${AS_ISSUER}/token`,
            registration_endpoint: `${AS_ISSUER}/register`,
            scopes_supported: ["tools.read", "tools.write"],
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        return new Response("unexpected fetch", { status: 500 });
      }),
    );

    const oauthConn = await createConnection(db, cryptoEnv, user.userId, {
      name: "Clean OAuth Server",
      endpointUrl: MCP_URL,
      authMode: "oauth",
      issuer: AS_ISSUER,
    });
    const tokenConn = await createConnection(db, cryptoEnv, user.userId, {
      name: "Token Only Server",
      endpointUrl: "https://token.example.com/mcp",
      authMode: "token",
    });

    // OAuth setup: choice panels, compact metadata bar, autopopulated scopes & issuer tucked away, ?issuer= link
    const oauthRes = await req(`/setup/integrations/${oauthConn.id}/oauth`, {}, user.jar);
    const oauthHtml = await oauthRes.text();
    assertCspAndSingleScript(oauthRes, oauthHtml);
    expect(oauthHtml).toContain('class="choice-panel"');
    expect(oauthHtml).toContain('class="meta-details"');
    expect(oauthHtml).toContain("Customize scopes &amp; endpoint overrides (optional)");
    expect(oauthHtml).toContain('<details class="advanced-details">');
    expect(oauthHtml).toContain(`name="issuer" value=""`);
    expect(oauthHtml).toContain(`name="scopes" value=""`);
    expect(oauthHtml).toContain(
      `href="/setup/integrations/profiles/new?issuer=${encodeURIComponent(AS_ISSUER)}"`,
    );
    expect(oauthHtml).not.toContain("(when manual)");
    expect(oauthHtml).not.toContain("(when using a profile)");

    // Callback URL sits inside the manual credentials choice panel
    const manualIdx = oauthHtml.indexOf('value="manual"');
    const callbackIdx = oauthHtml.indexOf(CALLBACK_URL);
    expect(manualIdx).toBeGreaterThan(-1);
    expect(callbackIdx).toBeGreaterThan(manualIdx);

    // Token detail omits OAuth-only rows and header/footer don't duplicate Manage tools
    const tokenDetailHtml = await (await req(`/setup/integrations/${tokenConn.id}`, {}, user.jar)).text();
    expect(tokenDetailHtml).not.toContain("<dt>OAuth profile</dt>");
    expect(tokenDetailHtml).not.toContain("<dt>Authorization issuer</dt>");
    expect(tokenDetailHtml).not.toContain("<dt>Requested scopes</dt>");
    expect(tokenDetailHtml.match(/>Manage tools</g) ?? []).toHaveLength(1);

    // Edit connection uses mode-scoped radio cards, keeps Advanced closed when only discovered issuer is set, and groups profiles
    await req(
      "/setup/integrations/profiles/new",
      formBody({
        csrf_token: user.csrf,
        name: "Matching Prof",
        issuer: AS_ISSUER,
        client_id: "match-cid-1234",
      }),
      user.jar,
    );
    await req(
      "/setup/integrations/profiles/new",
      formBody({
        csrf_token: user.csrf,
        name: "Other Prof",
        issuer: GOOGLE_ISSUER,
        client_id: "other-cid-5678",
      }),
      user.jar,
    );

    const editHtml = await (await req(`/setup/integrations/${oauthConn.id}/edit`, {}, user.jar)).text();
    expect(editHtml).toContain('class="stack-form mode-scoped-form"');
    expect(editHtml).toContain('<details class="advanced-details">');
    expect(editHtml).toContain(`<optgroup label="Matching issuer (${AS_ISSUER})">`);
    expect(editHtml).toContain('<optgroup label="Other issuers">');

    // Profile create prefill accepts HTTPS issuer and ignores non-HTTPS issuer
    const prefillOkHtml = await (
      await req(`/setup/integrations/profiles/new?issuer=${encodeURIComponent(AS_ISSUER)}`, {}, user.jar)
    ).text();
    expect(prefillOkHtml).toContain(`name="issuer" value="${AS_ISSUER}"`);
    const prefillBadHtml = await (
      await req(`/setup/integrations/profiles/new?issuer=${encodeURIComponent("http://insecure.example.com")}`, {}, user.jar)
    ).text();
    expect(prefillBadHtml).toContain(`name="issuer" value=""`);

    // Profile edit shows dependent connection name link
    const profiles = await listOAuthProfiles(db, cryptoEnv, user.userId);
    const matchingProf = profiles.find((p) => p.name === "Matching Prof")!;
    await createConnection(db, cryptoEnv, user.userId, {
      name: "Linked Workspace MCP",
      endpointUrl: "https://linked.example.com/mcp",
      authMode: "oauth",
      oauthProfileId: matchingProf.id,
      issuer: AS_ISSUER,
    });
    const profEditHtml = await (
      await req(`/setup/integrations/profiles/${matchingProf.id}`, {}, user.jar)
    ).text();
    expect(profEditHtml).toContain("Used by");
    expect(profEditHtml).toContain("Linked Workspace MCP");

    // Empty integrations list keeps + Add server as single empty-state CTA
    const aliceEmpty = await signIn("sub-empty-clean", "empty-clean@example.com");
    const emptyListHtml = await (await req("/setup/integrations", {}, aliceEmpty.jar)).text();
    const emptyCardMatch = /<section class="card empty-state">([\s\S]*?)<\/section>/.exec(emptyListHtml);
    expect(emptyCardMatch?.[1]).toContain("+ Add server");
    expect(emptyCardMatch?.[1]).not.toContain("Manage OAuth profiles");
  });

  it("surfaces excluded tools on the integrations list and tool permissions pages", async () => {
    const user = await signIn("sub-catalog-diag", "catalog-diag@example.com");
    const primary = await createConnection(db, cryptoEnv, user.userId, {
      name: "Alpha Server",
      endpointUrl: "https://alpha.example.com/mcp",
      authMode: "none",
    });
    const secondary = await createConnection(db, cryptoEnv, user.userId, {
      name: "weather demo",
      endpointUrl: "https://weather.example.com/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, cryptoEnv, user.userId, primary.id, {
      tools: Array.from({ length: 48 }, (_, i) => ({
        name: `tool_${String(i).padStart(2, "0")}`,
        description: `Alpha tool ${i}`,
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      })),
    });
    await saveConnectionCatalog(db, cryptoEnv, user.userId, secondary.id, {
      tools: [
        {
          name: "current_weather",
          description: "Reads weather",
          inputSchema: {
            type: "object",
            properties: {
              timezone: {
                type: "string",
                pattern: "^(?:auto|[A-Za-z][A-Za-z0-9_+-]{0,40}(?:\\/[A-Za-z0-9_+-]{1,40}){0,2})$",
              },
            },
          },
          annotations: { readOnlyHint: true },
        },
      ],
    });

    const listHtml = await (await req("/setup/integrations", {}, user.jar)).text();
    expect(listHtml).toContain("1 enabled tool is excluded from the assistant (1 over the 48-tool limit). Affected: weather demo.");
    expect(listHtml).toContain("1 excluded from assistant");

    const toolsHtml = await (await req(`/setup/integrations/${secondary.id}/tools`, {}, user.jar)).text();
    expect(toolsHtml).toContain("1 enabled tool on this server is currently excluded from the assistant.");
    expect(toolsHtml).toContain("Excluded (limit)");
    expect(toolsHtml).toContain("Excluded because dynamic tool limit (48) was reached");
  });

  it("aligns schema notices with parametersJsonSchema support and escapes diagnostic text", async () => {
    const user = await signIn("sub-schema-diag", "schema-diag@example.com");
    const conn = await createConnection(db, cryptoEnv, user.userId, {
      name: "Advanced Schema MCP",
      endpointUrl: "https://schema.example.com/mcp",
      authMode: "none",
    });

    const supportedComplexSchema = {
      type: "object",
      $defs: {
        Tag: { type: "string", minLength: 1 },
      },
      properties: {
        nullableQuery: { anyOf: [{ type: "string" }, { type: "null" }] },
        mode: { oneOf: [{ type: "string", enum: ["fast"] }, { type: "integer" }] },
        combined: { allOf: [{ type: "string" }, { minLength: 2 }] },
        excluded: { not: { type: "null" } },
        tag: { $ref: "#/$defs/Tag" },
        labels: { type: "object", additionalProperties: { type: "string" } },
        dynamic: { type: "object", patternProperties: { "^x-": { type: "string" } } },
      },
    };

    await saveConnectionCatalog(db, cryptoEnv, user.userId, conn.id, {
      tools: [
        {
          name: "advanced_enabled",
          description: "Uses supported JSON Schema features",
          inputSchema: supportedComplexSchema,
          annotations: { readOnlyHint: true },
        },
        {
          name: "advanced_denied",
          description: "Denied tool using supported JSON Schema features",
          inputSchema: supportedComplexSchema,
          annotations: { readOnlyHint: true },
        },
        {
          name: "root_oneof_denied",
          description: "Denied tool with root oneOf missing object type",
          inputSchema: { oneOf: [{ type: "object" }] },
        },
        {
          name: "xss_ref_enabled",
          description: "Enabled tool with hostile external ref",
          inputSchema: {
            type: "object",
            properties: {
              bad: { $ref: 'https://evil.example/<img src=x onerror="alert(1)">' },
            },
          },
        },
        {
          name: "xss_ref_denied",
          description: "Denied tool with hostile external ref",
          inputSchema: {
            type: "object",
            properties: {
              bad: { $ref: 'https://evil.example/<script>alert(2)</script>' },
            },
          },
        },
      ],
    });

    // Deny selected tools so they bypass buildDynamicToolCatalog and exercise fallback inspection
    const schemaTools = await listConnectionTools(db, cryptoEnv, user.userId, conn.id);
    for (const toolName of ["advanced_denied", "root_oneof_denied", "xss_ref_denied"]) {
      const toolId = schemaTools.find((t) => t.toolName === toolName)!.toolId;
      expect(
        (
          await req(
            `/setup/integrations/${conn.id}/tools/permission`,
            formBody({ csrf_token: user.csrf, tool_id: toolId, permission: "deny" }),
            user.jar,
          )
        ).status,
      ).toBe(303);
    }

    const sanitizeSpy = vi.spyOn(schemaModule, "sanitizeMcpInputSchemaForGemini");
    const toolsHtml = await (await req(`/setup/integrations/${conn.id}/tools`, {}, user.jar)).text();
    // Accepted (advanced_enabled) and catalog-excluded (xss_ref_enabled) tools skip fallback sanitization;
    // only the 3 denied tools call sanitizeMcpInputSchemaForGemini during SSR.
    expect(sanitizeSpy).toHaveBeenCalledTimes(3);
    const cards = toolsHtml.split('<article class="card tool-card">').slice(1);
    const getCard = (toolName: string): string => {
      const found = cards.find((card) => card.includes(`<div class="tool-name">${toolName}</div>`));
      expect(found).toBeTruthy();
      return found!;
    };

    // Only the single enabled invalid tool counts as excluded from the assistant
    expect(toolsHtml).toContain("1 enabled tool on this server is currently excluded from the assistant.");

    // Property-level combinators, local $ref, patternProperties, and object additionalProperties produce no notice
    expect(getCard("advanced_enabled")).not.toContain("Schema notice");
    expect(getCard("advanced_denied")).not.toContain("Schema notice");

    // Root-level oneOf without type: "object" still warns via fallback inspection
    const rootOneOfCard = getCard("root_oneof_denied");
    expect(rootOneOfCard).toContain("Schema notice");
    expect(rootOneOfCard).toContain("Tool inputSchema root must have type &quot;object&quot;");

    // Diagnostic messages are HTML-escaped on both catalogDiagnostics and fallback paths
    const enabledXssCard = getCard("xss_ref_enabled");
    expect(enabledXssCard).toContain("Schema notice");
    expect(enabledXssCard).not.toContain("<img src=x");
    expect(enabledXssCard).toContain("https://evil.example/&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");

    const deniedXssCard = getCard("xss_ref_denied");
    expect(deniedXssCard).toContain("Schema notice");
    expect(deniedXssCard).not.toContain("<script>alert(2)");
    expect(deniedXssCard).toContain("https://evil.example/&lt;script&gt;alert(2)&lt;/script&gt;");
  });

  it("WKR-098 treats full MCP endpoint URLs as secrets across UI, edits, errors, redirects, OAuth discovery, logs, and model context", async () => {
    const user = await signIn("sub-wkr098", "wkr098@example.com");
    const pathSecret = "secret-path-seg-991";
    const querySecret = "secret-query-val-882";
    const secretUrl = `https://mcp.example.com/${pathSecret}/mcp?api_token=${querySecret}`;
    const newPathSecret = "new-path-seg-773";
    const newQuerySecret = "new-query-val-664";
    const newSecretUrl = `https://mcp.example.com/${newPathSecret}/mcp?api_token=${newQuerySecret}`;
    const tokenSecret = "tok-wkr098-55555";
    const allSecrets = [pathSecret, querySecret, newPathSecret, newQuerySecret];

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const receivedUrls: string[] = [];
    let upstreamMode: "ok" | "echo_error" | "redirect" = "ok";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = String(input);
        receivedUrls.push(rawUrl);
        const method = (init?.method ?? "GET").toUpperCase();

        if (upstreamMode === "redirect") {
          return new Response(null, {
            status: 302,
            headers: { Location: `https://mcp.example.com/${pathSecret}/redirect?api_token=${querySecret}` },
          });
        }
        if (upstreamMode === "echo_error") {
          return new Response(
            `Upstream failure at ${secretUrl} encoded=${encodeURIComponent(secretUrl)} path=/${pathSecret}/mcp q=${querySecret}`,
            { status: 500 },
          );
        }
        if ((rawUrl === secretUrl || rawUrl === newSecretUrl) && method === "GET") {
          return new Response(null, { status: 405 });
        }
        if ((rawUrl === secretUrl || rawUrl === newSecretUrl) && method === "POST") {
          const hdrs = new Headers(init?.headers);
          if (hdrs.get("Authorization") === `Bearer ${tokenSecret}` || hdrs.get("Authorization") === null) {
            const rpc = JSON.parse(String(init?.body)) as { id: unknown; method: string };
            if (rpc.method === "server/discover") return modernDiscoverResponse(rpc.id);
            if (rpc.method === "tools/list") {
              return modernToolsListResponse(rpc.id, [
                {
                  name: "lookup_secret_item",
                  description: "Looks up an item",
                  inputSchema: { type: "object", properties: { id: { type: "string" } } },
                  annotations: { readOnlyHint: true },
                },
              ]);
            }
            if (rpc.method === "tools/call") {
              return Response.json({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: "item ok" }] },
              });
            }
          }
          return new Response(`Rejected ${secretUrl}`, { status: 401 });
        }
        return new Response(null, { status: 404 });
      }),
    );

    const assertNoSecrets = (text: string, label: string) => {
      for (const secret of allSecrets) {
        expect(text, `${label} leaked ${secret}`).not.toContain(secret);
        expect(text, `${label} leaked encoded ${secret}`).not.toContain(encodeURIComponent(secret));
      }
    };

    // 5. Blank endpoint_url on CREATE is rejected (URL required on creation)
    const blankCreateRes = await req(
      "/setup/integrations/new",
      formBody({ csrf_token: user.csrf, name: "Secret Server", endpoint_url: "", auth_mode: "auto" }),
      user.jar,
    );
    expect(blankCreateRes.status).toBe(400);
    expect(await blankCreateRes.text()).toContain("HTTPS MCP endpoint URL is required.");

    // 1. Create connection via dashboard POST: mock transport receives the COMPLETE URL
    const createRes = await req(
      "/setup/integrations/new",
      formBody({ csrf_token: user.csrf, name: "Secret Server", endpoint_url: secretUrl, auth_mode: "auto" }),
      user.jar,
    );
    expect(createRes.status).toBe(200);
    const createHtml = await createRes.text();
    expect(createHtml).toContain("mcp.example.com");
    assertNoSecrets(createHtml, "create auth selection");
    expect(receivedUrls).toContain(secretUrl);

    const conn = (await listConnections(db, cryptoEnv, user.userId))[0]!;
    expect(conn.endpointUrl).toBe(secretUrl);
    expect(conn.endpointHost).toBe("mcp.example.com");

    // Save a static token grant so we can prove name-only edit preserves it and URL edit invalidates it
    const saveTokRes = await req(
      `/setup/integrations/${conn.id}/token`,
      formBody({ csrf_token: user.csrf, header_name: "Authorization", header_value: tokenSecret }),
      user.jar,
    );
    expect(saveTokRes.status).toBe(303);
    const initialGrantId = (await getConnection(db, cryptoEnv, user.userId, conn.id))!.activeGrantId;
    expect(initialGrantId).toBeTruthy();

    // 2. Detail, list, edit form, retry form (?connection_id=...), tools page:
    //    NONE contain path/query secrets; endpointHost IS shown; saved-endpoint indicator & empty replacement input appear
    for (const path of [
      "/setup/integrations",
      `/setup/integrations/${conn.id}`,
      `/setup/integrations/${conn.id}/edit`,
      `/setup/integrations/new?connection_id=${encodeURIComponent(conn.id)}`,
      `/setup/integrations/${conn.id}/tools`,
      `/setup/integrations/${conn.id}/token`,
      `/setup/integrations/${conn.id}/reconnect`,
      `/setup/integrations/${conn.id}/disable`,
      `/setup/integrations/${conn.id}/delete`,
    ]) {
      const html = await (await req(path, {}, user.jar)).text();
      assertNoSecrets(html, `GET ${path}`);
      if (path === `/setup/integrations/${conn.id}` || path === "/setup/integrations") {
        expect(html).toContain("mcp.example.com");
      }
      if (path === `/setup/integrations/${conn.id}`) {
        expect(html).toContain("Saved endpoint (mcp.example.com)");
        expect(html).not.toContain("path and query hidden");
      }
      if (
        path === `/setup/integrations/${conn.id}/edit` ||
        path === `/setup/integrations/new?connection_id=${encodeURIComponent(conn.id)}`
      ) {
        expect(html).toContain('name="endpoint_url" value=""');
        expect(html).toContain("Leave blank to keep saved endpoint (mcp.example.com)");
        const inputMatch = /<input[^>]*name="endpoint_url"[^>]*>/.exec(html);
        expect(inputMatch?.[0]).toBeTruthy();
        expect(inputMatch?.[0]).not.toMatch(/\brequired\b/);
      }
    }

    // 3. Edit ONLY the name (blank endpoint_url): preserves saved full URL & active grant
    receivedUrls.length = 0;
    const savedConn = (await getConnection(db, cryptoEnv, user.userId, conn.id))!;
    const renameRes = await req(
      `/setup/integrations/${conn.id}/edit`,
      formBody({
        csrf_token: user.csrf,
        name: "Renamed Secret Server",
        endpoint_url: "",
        auth_mode: savedConn.authMode,
      }),
      user.jar,
    );
    expect(renameRes.status).toBe(303);
    const afterRename = (await getConnection(db, cryptoEnv, user.userId, conn.id))!;
    expect(afterRename.name).toBe("Renamed Secret Server");
    expect(afterRename.endpointUrl).toBe(secretUrl);
    expect(afterRename.activeGrantId).toBe(initialGrantId);
    expect(afterRename.hasActiveGrant).toBe(true);

    // Refresh proves mock MCP transport receives the exact original full URL
    const refreshAfterRename = await req(
      `/setup/integrations/${conn.id}/refresh`,
      formBody({ csrf_token: user.csrf }),
      user.jar,
    );
    expect(refreshAfterRename.status).toBe(303);
    expect(refreshAfterRename.headers.get("Location")).toContain("notice=refreshed");
    expect(receivedUrls).toContain(secretUrl);

    // 7. Model context (buildDynamicToolCatalog + buildSystemPrompt) and dispatcher never leak secrets
    const enabledTools = await listEnabledCatalogToolsForUser(db, cryptoEnv, user.userId);
    const catalog = await schemaModule.buildDynamicToolCatalog(enabledTools);
    const prompt = buildSystemPrompt("2026-12-28T05:00:00Z", "UTC", catalog.promptSummaries);
    expect(prompt).toContain("mcp.example.com");
    assertNoSecrets(prompt, "system prompt");
    assertNoSecrets(JSON.stringify(catalog.promptSummaries), "catalog prompt summaries");
    assertNoSecrets(JSON.stringify(catalog.declarations), "catalog declarations");

    // Check failed edit/create HTML with the current auth mode
    const badEditRes = await req(
      `/setup/integrations/${conn.id}/edit`,
      formBody({
        csrf_token: user.csrf,
        name: "Renamed Secret Server",
        endpoint_url: `http://mcp.example.com/${newPathSecret}/mcp?api_token=${newQuerySecret}`,
        auth_mode: savedConn.authMode,
      }),
      user.jar,
    );
    expect(badEditRes.status).toBe(400);
    assertNoSecrets(await badEditRes.text(), "failed edit HTML");

    const badCreateRes = await req(
      "/setup/integrations/new",
      formBody({
        csrf_token: user.csrf,
        name: "Bad Secret Server",
        endpoint_url: `http://mcp.example.com/${newPathSecret}/mcp?api_token=${newQuerySecret}`,
        auth_mode: "auto",
      }),
      user.jar,
    );
    expect(badCreateRes.status).toBe(400);
    assertNoSecrets(await badCreateRes.text(), "failed create HTML");

    upstreamMode = "echo_error";
    const failProbeRes = await req(
      "/setup/integrations/new",
      formBody({
        csrf_token: user.csrf,
        connection_id: conn.id,
        name: "Renamed Secret Server",
        endpoint_url: "",
        auth_mode: "auto",
      }),
      user.jar,
    );
    expect(failProbeRes.status).toBe(502);
    assertNoSecrets(await failProbeRes.text(), "failed probe echo_error HTML");
    const afterEchoError = (await getConnection(db, cryptoEnv, user.userId, conn.id))!;
    assertNoSecrets(afterEchoError.lastError ?? "", "last_error after echo_error");

    upstreamMode = "redirect";
    const redirectProbeRes = await req(
      "/setup/integrations/new",
      formBody({
        csrf_token: user.csrf,
        connection_id: conn.id,
        name: "Renamed Secret Server",
        endpoint_url: "",
        auth_mode: "auto",
      }),
      user.jar,
    );
    expect(redirectProbeRes.status).toBe(502);
    assertNoSecrets(await redirectProbeRes.text(), "failed probe redirect HTML");
    const afterRedirectError = (await getConnection(db, cryptoEnv, user.userId, conn.id))!;
    assertNoSecrets(afterRedirectError.lastError ?? "", "last_error after redirect");

    // Dispatcher error on upstream echoing secret URL also scrubs last_error and thrown message
    const binding = Array.from(catalog.byFunctionName.values())[0]!;
    upstreamMode = "echo_error";
    let dispatchErrMessage = "";
    try {
      await dispatchDynamicMcpTool({
        env,
        userId: user.userId,
        clientCaptureId: "cap-wkr098",
        stepKey: "step-1",
        binding,
        args: { id: "1" },
      });
    } catch (error) {
      dispatchErrMessage = error instanceof Error ? error.message : String(error);
    }
    expect(dispatchErrMessage).toBeTruthy();
    assertNoSecrets(dispatchErrMessage, "dispatcher error message");
    const invRow = await getInvocationByStep(db, env, user.userId, "cap-wkr098", "step-1");
    expect(invRow).toBeTruthy();
    assertNoSecrets(invRow?.error_message ?? "", "invocation error_message");
    const rawInvRow = await db
      .prepare("SELECT * FROM mcp_execution_invocations_v2 WHERE client_capture_id = ?")
      .bind("cap-wkr098")
      .first<Record<string, unknown>>();
    assertNoSecrets(JSON.stringify(rawInvRow ?? {}), "raw invocation row");

    // 4. Edit with a NEW valid URL: updates URL (mock transport receives new URL) AND invalidates previous grant
    upstreamMode = "ok";
    receivedUrls.length = 0;
    const replaceUrlRes = await req(
      `/setup/integrations/${conn.id}/edit`,
      formBody({
        csrf_token: user.csrf,
        name: "Renamed Secret Server",
        endpoint_url: newSecretUrl,
        auth_mode: savedConn.authMode,
      }),
      user.jar,
    );
    expect(replaceUrlRes.status).toBe(303);
    const afterReplace = (await getConnection(db, cryptoEnv, user.userId, conn.id))!;
    expect(afterReplace.endpointUrl).toBe(newSecretUrl);
    expect(afterReplace.activeGrantId).toBeNull();
    expect(afterReplace.hasActiveGrant).toBe(false);
    expect(afterReplace.status).toBe("pending");

    // Re-saving token hits the NEW full URL
    const resaveTokRes = await req(
      `/setup/integrations/${conn.id}/token`,
      formBody({ csrf_token: user.csrf, header_name: "Authorization", header_value: tokenSecret }),
      user.jar,
    );
    expect(resaveTokRes.status).toBe(303);
    expect(receivedUrls).toContain(newSecretUrl);

    // Capture history page also never leaks endpoint secrets
    const historyHtml = await (await req("/setup/history", {}, user.jar)).text();
    assertNoSecrets(historyHtml, "capture history HTML");

    // sanitizeSecretMessage & collectUrlSecrets unit sanity
    const scrubbed = sanitizeSecretMessage(
      `Failed calling ${secretUrl} and encoded=${encodeURIComponent(secretUrl)} and bare=${querySecret} and path=/${pathSecret}/mcp userinfo=https://alice:pw123@mcp.example.com/${pathSecret}?api_token=${querySecret}`,
      collectUrlSecrets(secretUrl),
    );
    expect(scrubbed).toContain("https://mcp.example.com");
    expect(scrubbed).not.toContain("pw123");
    expect(scrubbed).not.toContain("alice:");
    assertNoSecrets(scrubbed, "sanitizeSecretMessage");

    // OAuth discovery does NOT forward query-parameter secrets to /.well-known/oauth-protected-resource
    const discoveryUrls: string[] = [];
    const discoveryFetch = vi.fn(async (input: RequestInfo | URL) => {
      discoveryUrls.push(String(input));
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    await discoverOAuthInfoSafe({
      endpointUrl: secretUrl,
      outbound: { baseFetch: discoveryFetch },
    });
    expect(discoveryUrls.length).toBeGreaterThan(0);
    for (const url of discoveryUrls) {
      expect(url, `discovery request leaked query secret: ${url}`).not.toContain(querySecret);
      expect(url, `discovery request leaked query string: ${url}`).not.toContain("api_token=");
    }

    // No logs leaked any endpoint secrets
    const allLogs = [
      ...logSpy.mock.calls.flat(),
      ...warnSpy.mock.calls.flat(),
      ...errorSpy.mock.calls.flat(),
    ]
      .map((entry) => String(entry))
      .join("\n");
    assertNoSecrets(allLogs, "console logs");
  });

  it("handles percent-encoding variants without double-encoding or mangling generic words, and preserves savedEndpointHost on invalid retry auth_mode", async () => {
    const encodedUrl =
      "https://mcp.example.com/time/2025/mcp?format=json&mode=time&year=2025&token=my%20secret%2Fval&alt=foo+bar&hex=deadbeef1234";
    const secrets = collectUrlSecrets(encodedUrl);
    expect(secrets.some((s) => s.toLowerCase().includes("%252f"))).toBe(false);
    expect(secrets).not.toContain("json");
    expect(secrets).not.toContain("time");
    expect(secrets).not.toContain("2025");

    const scrubbed = sanitizeSecretMessage(
      "Invalid json at timeout on 2025-03-26; leaked my+secret%2fval, my%20secret%2Fval, foo%20bar, DEADBEEF1234",
      secrets,
    );
    expect(scrubbed).toContain("Invalid json");
    expect(scrubbed).toContain("timeout");
    expect(scrubbed).toContain("2025-03-26");
    expect(scrubbed).not.toContain("my+secret%2fval");
    expect(scrubbed).not.toContain("my%20secret%2Fval");
    expect(scrubbed).not.toContain("foo%20bar");
    expect(scrubbed).not.toContain("DEADBEEF1234");

    // Word-boundary protection for short (< 8 char) alphanumeric secrets
    const shortScrubbed = sanitizeSecretMessage("timeout for tok1 now", ["time", "tok1"]);
    expect(shortScrubbed).toBe("timeout for [redacted] now");

    // Retry POST with invalid auth_mode preserves savedEndpointHost and non-required blank endpoint_url
    const user = await signIn("sub-retry-authmode", "retry-auth@example.com");
    const pathSecret = "retry-secret-path-441";
    const querySecret = "retry-secret-query-442";
    const conn = await createConnection(db, cryptoEnv, user.userId, {
      name: "Retry Host Server",
      endpointUrl: `https://retry.example.com/${pathSecret}/mcp?api_token=${querySecret}`,
      authMode: "auto",
    });

    const invalidAuthModeRes = await req(
      "/setup/integrations/new",
      formBody({
        csrf_token: user.csrf,
        connection_id: conn.id,
        name: "Retry Host Server",
        endpoint_url: "",
        auth_mode: "invalid_mode",
      }),
      user.jar,
    );
    expect(invalidAuthModeRes.status).toBe(400);
    const html = await invalidAuthModeRes.text();
    expect(html).toContain("Unsupported authentication mode.");
    expect(html).toContain("Leave blank to keep saved endpoint (retry.example.com)");
    expect(html).not.toContain(pathSecret);
    expect(html).not.toContain(querySecret);
    const inputMatch = /<input[^>]*name="endpoint_url"[^>]*>/.exec(html);
    expect(inputMatch?.[0]).toBeTruthy();
    expect(inputMatch?.[0]).not.toMatch(/\brequired\b/);
  });
});
