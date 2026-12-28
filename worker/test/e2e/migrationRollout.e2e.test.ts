import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { app } from "../../src/index";
import {
  claimApprovedInvocation,
  claimDirectInvocation,
  createPendingApprovalInvocation,
  getInvocationById,
} from "../../src/integrations/journal";
import {
  createConnection,
  listEnabledCatalogToolsForUser,
  listConnections,
  listConnectionTools,
  listOAuthProfiles,
  revokeConnectionGrant,
  saveConnectionCatalog,
  setToolPermission,
} from "../../src/integrations/registry";
import { buildDynamicToolCatalog } from "../../src/integrations/schema";
import type { CaptureResponse } from "../../src/types/capture";
import type { Env } from "../../src/types/env";
import { createMockD1 } from "../helpers/mockD1";
import { TEST_INTEGRATION_KEY } from "../helpers/mockGoogleConnections";
import { mockMcp, type MockCall } from "../helpers/mockMcp";
import { createMockOidcSigner } from "../helpers/mockOidc";

const ORIGIN = "https://harness.example.com";
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUER = "https://accounts.google.com";
const NOTES_MCP_URL = "https://notes.example.com/mcp";
const NOTES_BEARER_TOKEN = "notes-secret-token-xyz";
const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);

const subtleDescriptor = Object.getOwnPropertyDescriptor(crypto.subtle, "timingSafeEqual");

type GeminiReq = {
  tools?: Array<{ functionDeclarations?: Array<{ name: string }> }>;
  contents?: unknown[];
};

class CookieJar {
  private cookies = new Map<string, string>();

  updateFrom(response: Response): void {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const setCookies = headers.getSetCookie ? headers.getSetCookie() : [];
    for (const entry of setCookies) {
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

function formPost(fields: Record<string, string>, cookieHeader: string): RequestInit {
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookieHeader,
    },
    body: new URLSearchParams(fields).toString(),
  };
}

function extractCsrf(html: string): string {
  const match = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
  if (!match?.[1]) throw new Error("Missing csrf_token in HTML");
  return match[1];
}

function extractConnectionId(html: string): string {
  const match = /\/setup\/integrations\/([^/"?#]+)\/(?:token|oauth|auth|tools|connect-none)/.exec(html);
  if (!match?.[1]) throw new Error(`Missing connection id in HTML`);
  return match[1];
}

function geminiReply(...parts: unknown[]): Response {
  return Response.json({ candidates: [{ content: { role: "model", parts } }] });
}

function toolCall(name: string, args: Record<string, unknown>) {
  return { functionCall: { name, args } };
}

function finalJson(payload: Record<string, unknown>) {
  return { text: JSON.stringify(payload) };
}

let db: D1Database;
let disposeD1: () => Promise<void>;
let env: Env;
let oidc: Awaited<ReturnType<typeof createMockOidcSigner>>;
let expectedNonce: string;
let geminiQueue: unknown[][];
let geminiRequests: GeminiReq[];
let taskMutations: string[];
let notesCalls: string[];
let lastNotesAuth: string | null;
let oauthTokenExchanges: number;

beforeAll(async () => {
  ({ db, dispose: disposeD1 } = await createMockD1());
  oidc = await createMockOidcSigner("rollout-kid");
});

afterAll(async () => {
  await disposeD1?.();
});

beforeEach(() => {
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    configurable: true,
    value: (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]),
  });
  env = {
    DB: db,
    GEMINI_MODEL: "test-model",
    GEMINI_API_KEY: "gemini-key",
    GOOGLE_CLIENT_ID: "signin-client-id",
    GOOGLE_CLIENT_SECRET: "signin-client-secret",
    GOOGLE_SIGNIN_REDIRECT_URI: `${ORIGIN}/setup/callback`,
    ENROLLMENT_MODE: "restricted",
    ALLOWED_GOOGLE_SUBS: "sub-rollout-owner",
    INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
  };
  expectedNonce = "";
  geminiQueue = [];
  geminiRequests = [];
  taskMutations = [];
  notesCalls = [];
  lastNotesAuth = null;
  oauthTokenExchanges = 0;

  const tasksHandler = mockMcp("tasks", (rpc: MockCall) => {
    const { name, arguments: args } = rpc.params;
    switch (name) {
      case "list_task_lists":
        return { taskLists: [{ id: "list-1", title: "My Tasks" }] };
      case "list_tasks":
        return { tasks: [] };
      case "create_task":
        taskMutations.push("task:create");
        return { id: "task-1", taskListId: "list-1", ...args };
      case "delete_task":
        taskMutations.push("task:delete");
        return { id: args.taskId, deleted: true };
      default:
        throw new Error(`Unexpected Tasks MCP tool: ${name}`);
    }
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = req.url;

      if (url === JWKS_URL) {
        return oidc.jwksResponse();
      }
      if (url === GOOGLE_TOKEN_URL && req.method === "POST") {
        const body = new URLSearchParams(await req.text());
        if (body.get("client_id") === "signin-client-id") {
          const now = Math.floor(Date.now() / 1000);
          const idToken = await oidc.signIdToken({
            iss: GOOGLE_ISSUER,
            aud: "signin-client-id",
            sub: "sub-rollout-owner",
            email: "owner@example.com",
            email_verified: true,
            nonce: expectedNonce,
            iat: now,
            exp: now + 3600,
          });
          return Response.json({ id_token: idToken, access_token: "oidc-only", token_type: "Bearer", expires_in: 3600 });
        }
        oauthTokenExchanges += 1;
        return Response.json({
          access_token: `tasks-oauth-access-${oauthTokenExchanges}`,
          refresh_token: `tasks-oauth-refresh-${oauthTokenExchanges}`,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "https://www.googleapis.com/auth/tasks",
        });
      }
      if (url === "https://tasksmcp.googleapis.com/.well-known/oauth-protected-resource") {
        return new Response("not found", { status: 404 });
      }
      if (url === `${GOOGLE_ISSUER}/.well-known/oauth-authorization-server`) {
        return Response.json({
          issuer: GOOGLE_ISSUER,
          authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
          token_endpoint: GOOGLE_TOKEN_URL,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        });
      }
      if (url === "https://tasksmcp.googleapis.com/mcp/v1" && req.method === "POST") {
        return tasksHandler.response(req);
      }
      if (url === NOTES_MCP_URL && req.method === "POST") {
        const rpc = (await req.json()) as { id: string; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
        if (rpc.method === "server/discover") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              supportedVersions: ["2026-07-28"],
              capabilities: { tools: {} },
              ttlMs: 0,
              cacheScope: "private",
            },
          });
        }
        lastNotesAuth = req.headers.get("Authorization");
        if (lastNotesAuth !== `Bearer ${NOTES_BEARER_TOKEN}`) {
          return new Response("unauthorized", { status: 401 });
        }
        if (rpc.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              resultType: "complete",
              ttlMs: 0,
              cacheScope: "private",
              tools: [
                {
                  name: "read_note",
                  description: "Read a note by key",
                  inputSchema: {
                    type: "object",
                    properties: { key: { type: "string" } },
                    required: ["key"],
                  },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: "send_note",
                  description: "Send a note externally",
                  inputSchema: {
                    type: "object",
                    properties: { body: { type: "string" } },
                    required: ["body"],
                  },
                  annotations: { readOnlyHint: false },
                },
                {
                  name: "delete_note_perm",
                  description: "Permanently delete a note",
                  inputSchema: {
                    type: "object",
                    properties: { id: { type: "string" } },
                    required: ["id"],
                  },
                  annotations: { destructiveHint: true },
                },
              ],
            },
          });
        }
        if (rpc.method === "tools/call") {
          const name = rpc.params?.name ?? "";
          notesCalls.push(name);
          if (name === "read_note") {
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                resultType: "complete",
                content: [{ type: "text", text: "Note contents: buy coffee" }],
              },
            });
          }
          if (name === "send_note") {
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                resultType: "complete",
                content: [{ type: "text", text: "Sent note to team channel" }],
              },
            });
          }
        }
        throw new Error(`Unexpected Notes MCP call: ${rpc.method} ${rpc.params?.name}`);
      }
      if (url === "https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent") {
        const request = (await req.json()) as GeminiReq;
        geminiRequests.push(request);
        const next = geminiQueue[0];
        if (!next) throw new Error("Unexpected Gemini call");
        const declarations = request.tools?.flatMap((tool) => tool.functionDeclarations ?? []) ?? [];
        const pendingCalls = next.flatMap((part) => {
          const fn = (part as { functionCall?: { name?: string } }).functionCall;
          return fn?.name ? [fn.name] : [];
        }).filter((name) => name !== "load_tools" && !declarations.some((declaration) => declaration.name === name));
        if (declarations.some((declaration) => declaration.name === "load_tools") && pendingCalls.length) {
          return geminiReply({ functionCall: { name: "load_tools", args: { tool_names: [...new Set(pendingCalls)] } } });
        }
        geminiQueue.shift();
        return geminiReply(...next);
      }
      throw new Error(`Unexpected live fetch blocked in test: ${req.method} ${url}`);
    }),
  );
});

afterEach(() => {
  if (subtleDescriptor) Object.defineProperty(crypto.subtle, "timingSafeEqual", subtleDescriptor);
  else Reflect.deleteProperty(crypto.subtle, "timingSafeEqual");
  vi.unstubAllGlobals();
  expect(geminiQueue).toEqual([]);
});

it("applies migrations 0001 through 0022 in order with expected tables, indexes, and constraints", async () => {
  const migrationFiles = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  expect(migrationFiles).toEqual([
    "0001_setup_auth.sql",
    "0002_watch_pairing.sql",
    "0003_conversations.sql",
    "0004_mcp_integrations.sql",
    "0005_mcp_execution_journal.sql",
    "0006_grant_rotation_lineage.sql",
    "0007_capture_workflow.sql",
    "0008_gemini_token_usage.sql",
    "0009_memories.sql",
    "0010_memory_index_leases.sql",
    "0011_assistant_memories.sql",
    "0012_assistant_memory_plans.sql",
    "0013_assistant_memory_import.sql",
    "0014_assistant_memory_source.sql",
    "0015_outbox.sql",
    "0016_push_devices.sql",
    "0017_push_outbox.sql",
    "0018_notification_targets.sql",
    "0019_capture_stop.sql",
    "0020_output_tokens.sql",
    "0021_remove_gemini_grounding.sql",
    "0022_mcp_encrypted_schema.sql",
  ]);

  const tableRows = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all<{ name: string }>();
  const tables = new Set(tableRows.results.map((r) => r.name));
  for (const expected of [
    "memory_notification_targets",
    "push_devices",
    "users",
    "sessions",
    "oauth_transactions",
    "devices",
    "pairing_attempts",
    "rate_limits",
    "conversations",
    "conversation_turns",
    "deleted_conversation_captures",
    "oauth_profiles",
    "mcp_connections",
    "mcp_connection_secrets",
    "mcp_oauth_transactions",
    "mcp_connection_tools",
    "mcp_execution_invocations",
    "mcp_grant_rotations",
    "capture_state",
    "capture_journal_steps",
    "outbox",
    "mcp_invocation_approvals",
    "oauth_profiles_v2",
    "mcp_connections_v2",
    "mcp_connection_secrets_v2",
    "mcp_oauth_transactions_v2",
    "mcp_connection_tools_v2",
    "mcp_execution_invocations_v2",
    "mcp_invocation_approvals_v2",
    "mcp_grant_rotations_v2",
    "mcp_encryption_migration_state",
    "memories", "memory_tags", "memory_mutation_replay", "memory_index_work", "memory_index_leases", "memory_fts",
    "assistant_memories", "assistant_memory_fts", "assistant_memory_index_work",
    "assistant_memory_index_leases", "assistant_memory_mutation_replay", "assistant_memory_imports", "assistant_memory_plans", "assistant_memory_target_evidence",
  ]) {
    expect(tables.has(expected), `Missing D1 table: ${expected}`).toBe(true);
  }

  for (const table of ["capture_state", "conversation_turns"]) {
    const columns = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string; type: string; notnull: number }>();
    expect(columns.results).toContainEqual(expect.objectContaining({ name: "prompt_tokens", type: "INTEGER", notnull: 0 }));
    expect(columns.results).toContainEqual(expect.objectContaining({ name: "output_tokens", type: "INTEGER", notnull: 0 }));
  }
  const captureStopColumns = await db.prepare("PRAGMA table_info(capture_state)").all<{ name: string; type: string; notnull: number }>();
  expect(captureStopColumns.results).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "stop_requested_at", type: "TEXT", notnull: 0 }),
    expect.objectContaining({ name: "previous_client_capture_id", type: "TEXT", notnull: 0 }),
    expect.objectContaining({ name: "stopped_transcript", type: "TEXT", notnull: 0 }),
  ]));

  const indexRows = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name")
    .all<{ name: string }>();
  const indexes = new Set(indexRows.results.map((r) => r.name));
  for (const expected of [
    "idx_sessions_user_id",
    "idx_devices_token_hash",
    "idx_conversations_owner_updated",
    "idx_mcp_connections_user_id",
    "idx_mcp_connection_tools_conn",
    "idx_mcp_exec_approval_id",
    "idx_mcp_exec_user_conn_tool_status",
    "idx_mcp_exec_user_capture",
    "idx_capture_state_expires_at",
    "idx_capture_steps_expires_at",
    "idx_mcp_invocation_approvals_capture",
    "idx_oauth_profiles_v2_user_id",
    "idx_mcp_connections_v2_user_id",
    "idx_mcp_connection_tools_v2_conn",
    "idx_mcp_exec_v2_approval_id",
    "idx_mcp_exec_v2_user_conn_tool_status",
    "idx_mcp_exec_v2_user_capture",
    "idx_mcp_invocation_approvals_v2_capture",
    "idx_assistant_memory_work_due",
    "idx_assistant_memory_replay_memory",
  ]) {
    expect(indexes.has(expected), `Missing D1 index: ${expected}`).toBe(true);
  }

  const memoryColumns = await db.prepare("PRAGMA table_info(assistant_memories)")
    .all<{ name: string; type: string; notnull: number }>();
  expect(memoryColumns.results.map((column) => column.name)).toEqual([
    "user_id", "memory_id", "content", "is_core", "created_at", "updated_at", "version", "source",
  ]);
  const noteColumns = await db.prepare("PRAGMA table_info(memories)").all<{ name: string }>();
  expect(noteColumns.results.map((column) => column.name)).toEqual(expect.arrayContaining([
    "user_id", "memory_id", "title", "content", "tags_json", "version",
  ]));

  // Verify CHECK constraint independently with valid parent rows
  const checkUser = `usr_check_${crypto.randomUUID()}`;
  const checkConn = `conn_check_${crypto.randomUUID()}`;
  await db
    .prepare("INSERT INTO users (user_id, google_sub, created_at, updated_at) VALUES (?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')")
    .bind(checkUser, `sub_${checkUser}`)
    .run();
  await db
    .prepare(
      `INSERT INTO mcp_connections (
         id, user_id, name, endpoint_url, endpoint_host, auth_mode, status, enabled,
         scopes_json, catalog_revision, created_at, updated_at
       ) VALUES (?, ?, 'Check Conn', 'https://check.example.com/mcp', 'check.example.com', 'none', 'connected', 1, '[]', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    )
    .bind(checkConn, checkUser)
    .run();
  await expect(
    db
      .prepare(
        "INSERT INTO mcp_grant_rotations (user_id, connection_id, old_grant_id, new_grant_id, created_at) VALUES (?, ?, 'g1', 'g1', '2026-01-01T00:00:00Z')",
      )
      .bind(checkUser, checkConn)
      .run(),
  ).rejects.toThrow(/CHECK/i);

  await expect(
    db.prepare(`INSERT INTO assistant_memories
      (user_id,memory_id,content,is_core,created_at,updated_at,version)
      VALUES (?, 'invalid', 'content', 2, '2026-01-01', '2026-01-01', 1)`)
      .bind(checkUser).run(),
  ).rejects.toThrow(/CHECK/i);

  // Verify FK enforcement independently with distinct grant IDs and missing parents
  await expect(
    db
      .prepare(
        "INSERT INTO mcp_grant_rotations (user_id, connection_id, old_grant_id, new_grant_id, created_at) VALUES ('missing-user', 'missing-conn', 'g1', 'g2', '2026-01-01T00:00:00Z')",
      )
      .run(),
  ).rejects.toThrow(/FOREIGN KEY/i);

  // Verify v2 CHECK and FK constraints
  const v2Conn = await createConnection(db, env, checkUser, {
    name: "Check Conn V2",
    endpointUrl: "https://check-v2.example.com/mcp",
    authMode: "none",
    nowIso: "2026-01-01T00:00:00Z",
  });
  await expect(
    db
      .prepare(
        "INSERT INTO mcp_grant_rotations_v2 (user_id, connection_id, old_grant_id, new_grant_id, created_at) VALUES (?, ?, 'g1', 'g1', '2026-01-01T00:00:00Z')",
      )
      .bind(checkUser, v2Conn.id)
      .run(),
  ).rejects.toThrow(/CHECK/i);
  await expect(
    db
      .prepare(
        "INSERT INTO mcp_grant_rotations_v2 (user_id, connection_id, old_grant_id, new_grant_id, created_at) VALUES ('missing-user', 'missing-conn', 'g1', 'g2', '2026-01-01T00:00:00Z')",
      )
      .run(),
  ).rejects.toThrow(/FOREIGN KEY/i);
});

it("completes the fresh deployment flow from sign-in and pairing through auth modes, permissions, dynamic MCP, reconnect, and shared history", { timeout: 20_000 }, async () => {
  const healthRes = await app.request(`${ORIGIN}/health`, {}, env);
  expect(healthRes.status).toBe(200);
  expect(await healthRes.json()).toEqual({ status: "ok" });

  // Obsolete deployment consent and legacy admin/auth routes are absent
  for (const [method, path] of [
    ["GET", "/setup/google/connect"],
    ["GET", "/setup/google/callback"],
    ["POST", "/admin/keys"],
    ["GET", "/auth/login"],
    ["GET", "/auth/callback"],
  ] as const) {
    expect((await app.request(`${ORIGIN}${path}`, { method }, env)).status, `${method} ${path}`).toBe(404);
  }

  // 1. Google OIDC sign-in
  const jar = new CookieJar();
  const signInStart = await app.request(`${ORIGIN}/setup/signin`, {}, env);
  expect(signInStart.status).toBe(302);
  jar.updateFrom(signInStart);
  const signInUrl = new URL(signInStart.headers.get("Location")!);
  expectedNonce = signInUrl.searchParams.get("nonce")!;
  const signInCallback = await app.request(
    `${ORIGIN}/setup/callback?code=oidc-code&state=${encodeURIComponent(signInUrl.searchParams.get("state")!)}`,
    { headers: { Cookie: jar.header() } },
    env,
  );
  expect(signInCallback.status).toBe(302);
  expect(signInCallback.headers.get("Location")).toBe("/setup");
  jar.updateFrom(signInCallback);

  const setupHtml = await (await app.request(`${ORIGIN}/setup`, { headers: { Cookie: jar.header() } }, env)).text();
  const csrf = extractCsrf(setupHtml);

  // 2. Watch pairing
  const pairStart = await app.request(`${ORIGIN}/pairing/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ label: "Galaxy Watch Ultra" }),
  }, env);
  expect(pairStart.status).toBe(201);
  const started = (await pairStart.json()) as { attempt_id: string; user_code: string; poll_secret: string };

  const linkRes = await app.request(
    `${ORIGIN}/setup/devices/link`,
    formPost({ csrf_token: csrf, code: started.user_code, label: "My Watch" }, jar.header()),
    env,
  );
  expect(linkRes.status).toBe(302);

  const pollRes = await app.request(`${ORIGIN}/pairing/poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ attempt_id: started.attempt_id, poll_secret: started.poll_secret }),
  }, env);
  expect(pollRes.status).toBe(200);
  const linked = (await pollRes.json()) as { status: string; device_token: string; user_id: string };
  expect(linked.status).toBe("linked");
  const watchToken = linked.device_token;

  const postCapture = (
    captureId: string,
    transcript: string,
    extraHeaders: Record<string, string> = {},
  ) =>
    app.request(
      `${ORIGIN}/v1/capture`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${watchToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": captureId,
          ...extraHeaders,
        },
        body: JSON.stringify({
          transcript,
          recorded_at: "2026-12-15T17:33:00-05:00",
          timezone: "America/New_York",
          client_capture_id: captureId,
        }),
      },
      env,
    );

  // 3. Zero integrations: ordinary question succeeds, personal-data request reports no_integrations
  geminiQueue.push([
    finalJson({
      status: "ok",
      transcript: "What is the boiling point of water?",
      display_summary: "100°C at sea level",
      display_subtitle: "",
      answer: "Water boils at 100°C (212°F) at standard atmospheric pressure.",
    }),
  ]);
  const generalRes = await postCapture("550e8400-e29b-41d4-a716-446655440101", "What is the boiling point of water?");
  expect(generalRes.status).toBe(201);
  expect(await generalRes.json()).toMatchObject({
    outcome: "answer",
    undo_available: "unavailable",
    actions: [],
    answer: "Water boils at 100°C (212°F) at standard atmospheric pressure.",
  });
  expect(geminiRequests[0]?.tools?.[0]?.functionDeclarations?.map(d => d.name)).toEqual(["note_add", "note_search", "note_edit", "note_delete", "remember", "recall", "forget"]);

  geminiQueue.push([
    finalJson({
      status: "no_integrations",
      transcript: "Add milk to my tasks",
      display_summary: "No integrations",
      display_subtitle: "",
    }),
  ]);
  const noIntRes = await postCapture("550e8400-e29b-41d4-a716-446655440102", "Add milk to my tasks");
  expect(noIntRes.status).toBe(409);
  expect(await noIntRes.json()).toMatchObject({ error: "no_integrations" });

  // 4. Configure non-Google HTTPS MCP server with static Bearer token auth
  const newNotes = await app.request(
    `${ORIGIN}/setup/integrations/new`,
    formPost({ csrf_token: csrf, name: "Team Notes", endpoint_url: NOTES_MCP_URL, auth_mode: "token" }, jar.header()),
    env,
  );
  expect(newNotes.status).toBe(200);
  const notesConnId = extractConnectionId(await newNotes.text());

  const saveNotesToken = await app.request(
    `${ORIGIN}/setup/integrations/${notesConnId}/token`,
    formPost({ csrf_token: csrf, header_name: "Authorization", header_value: NOTES_BEARER_TOKEN }, jar.header()),
    env,
  );
  expect(saveNotesToken.status).toBe(303);
  const notesDetailHtml = await (
    await app.request(`${ORIGIN}/setup/integrations/${notesConnId}`, { headers: { Cookie: jar.header() } }, env)
  ).text();
  expect(notesDetailHtml).not.toContain(NOTES_BEARER_TOKEN);
  expect(lastNotesAuth).toBe(`Bearer ${NOTES_BEARER_TOKEN}`);

  // Read-only tools auto-allow; write and unknown tools default to Ask
  const notesTools = await listConnectionTools(db, env, linked.user_id, notesConnId);
  expect(notesTools.map((t) => [t.toolName, t.permission]).sort()).toEqual([
    ["delete_note_perm", "ask"],
    ["read_note", "allow"],
    ["send_note", "ask"],
  ]);

  // 5. Configure Google Tasks via reusable OAuth profile and generic OAuth flow
  const createProfile = await app.request(
    `${ORIGIN}/setup/integrations/profiles/new`,
    formPost(
      {
        csrf_token: csrf,
        name: "My Google Cloud Client",
        issuer: GOOGLE_ISSUER,
        client_id: "user-google-client-id",
        client_secret: "user-google-client-secret",
      },
      jar.header(),
    ),
    env,
  );
  expect(createProfile.status).toBe(303);
  const profiles = await listOAuthProfiles(db, env, linked.user_id);
  expect(profiles).toHaveLength(1);
  const profileId = profiles[0]!.id;

  const newTasks = await app.request(
    `${ORIGIN}/setup/integrations/new`,
    formPost(
      {
        csrf_token: csrf,
        name: "Google Tasks",
        endpoint_url: "https://tasksmcp.googleapis.com/mcp/v1",
        auth_mode: "oauth",
        issuer: GOOGLE_ISSUER,
        authorization_url: "https://accounts.google.com/o/oauth2/v2/auth",
        token_url: GOOGLE_TOKEN_URL,
        scopes: "https://www.googleapis.com/auth/tasks",
      },
      jar.header(),
    ),
    env,
  );
  expect(newTasks.status).toBe(200);
  const tasksConnId = extractConnectionId(await newTasks.text());

  const startOAuth = async () => {
    const startRes = await app.request(
      `${ORIGIN}/setup/integrations/${tasksConnId}/oauth`,
      formPost(
        {
          csrf_token: csrf,
          client_mode: "profile",
          oauth_profile_id: profileId,
          scopes: "https://www.googleapis.com/auth/tasks",
        },
        jar.header(),
      ),
      env,
    );
    expect(startRes.status).toBe(302);
    const redirectUrl = new URL(startRes.headers.get("Location")!);
    expect(redirectUrl.searchParams.get("access_type")).toBe("offline");
    expect(redirectUrl.searchParams.get("prompt")).toBe("consent");
    const cbRes = await app.request(
      `${ORIGIN}/setup/integrations/oauth/callback?code=g-code&state=${encodeURIComponent(redirectUrl.searchParams.get("state")!)}&iss=${encodeURIComponent(GOOGLE_ISSUER)}`,
      { headers: { Cookie: jar.header() } },
      env,
    );
    expect(cbRes.status).toBe(200);
  };
  await startOAuth();

  // 6. Capture generated function aliases before denying delete_note_perm, then edit permissions
  const conns = await listConnections(db, env, linked.user_id);
  expect(conns).toHaveLength(2);
  const setPerm = async (connId: string, toolName: string, permission: "deny" | "ask" | "allow") => {
    const tools = await listConnectionTools(db, env, linked.user_id, connId);
    const tool = tools.find((entry) => entry.toolName === toolName);
    if (!tool) throw new Error(`Missing tool ${toolName} on connection ${connId}`);
    return app.request(
      `${ORIGIN}/setup/integrations/${connId}/tools/permission`,
      formPost({ csrf_token: csrf, tool_id: tool.toolId, permission }, jar.header()),
      env,
    );
  };
  const listDeclaredToolNames = async (captureId: string): Promise<string[]> => {
    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, linked.user_id));
    const selectedNames = catalog.declarations.map((declaration) => declaration.name);
    geminiQueue.push([
      toolCall("load_tools", { tool_names: selectedNames }),
    ], [
      finalJson({
        status: "ok",
        transcript: "List available tools",
        display_summary: "Ready",
        display_subtitle: "",
        answer: "Ready to help.",
      }),
    ]);
    const res = await postCapture(captureId, "List available tools");
    expect(res.status).toBe(201);
    return geminiRequests.at(-1)?.tools?.[0]?.functionDeclarations?.map((d) => d.name).filter((name) => name !== "load_tools" && !name.startsWith("note_") && !["remember", "recall", "forget"].includes(name)) ?? [];
  };
  const initialDeclared = await listDeclaredToolNames("550e8400-e29b-41d4-a716-446655440103");
  const readFnName = initialDeclared.find((n) => n.includes("read_note"));
  const sendFnName = initialDeclared.find((n) => n.includes("send_note"));
  const deleteFnName = initialDeclared.find((n) => n.includes("delete_note_perm"));
  expect(readFnName).toBeDefined();
  expect(sendFnName).toBeDefined();
  expect(deleteFnName).toBeDefined();

  // Edit permissions: read_note=allow, send_note=ask, delete_note_perm=deny; Tasks tools=allow
  expect((await setPerm(notesConnId, "read_note", "allow")).status).toBe(303);
  expect((await setPerm(notesConnId, "delete_note_perm", "deny")).status).toBe(303);
  for (const name of ["list_task_lists", "list_tasks", "create_task", "delete_task"]) {
    expect((await setPerm(tasksConnId, name, "allow")).status).toBe(303);
  }

  // Verify Deny hides delete_note_perm and Tasks tools are exposed dynamically (including list_task_lists)
  const declaredAfterPerm = await listDeclaredToolNames("550e8400-e29b-41d4-a716-446655440110");
  const createTaskFnName = declaredAfterPerm.find((n) => n.includes("create_task"));
  const listTaskListsFnName = declaredAfterPerm.find((n) => n.includes("list_task_lists"));
  expect(declaredAfterPerm).toContain(readFnName!);
  expect(declaredAfterPerm).toContain(sendFnName!);
  expect(declaredAfterPerm).not.toContain(deleteFnName!);
  expect(createTaskFnName).toBeDefined();
  expect(listTaskListsFnName).toBeDefined();
  expect(declaredAfterPerm.every((n) => n.startsWith("mcp_"))).toBe(true);

  geminiQueue.push([toolCall("load_tools", { tool_names: [deleteFnName!] })], [toolCall("load_tools", { tool_names: [deleteFnName!] })], [toolCall(deleteFnName!, { id: "n1" })]);
  const deniedRes = await postCapture("550e8400-e29b-41d4-a716-446655440108", "Delete note n1");
  expect(deniedRes.status).toBe(403);
  expect(await deniedRes.json()).toMatchObject({ error: "tool_denied" });
  expect(notesCalls).toEqual([]);

  // Allow executes read_note directly without approval prompt
  geminiQueue.push(
    [toolCall(readFnName!, { key: "k2" })],
    [
      finalJson({
        status: "ok",
        transcript: "Read note k2",
        display_summary: "Read note",
        display_subtitle: "",
        answer: "Your note says buy coffee.",
      }),
    ],
  );
  const readAllowed = await postCapture("550e8400-e29b-41d4-a716-446655440104", "Read note k2");
  expect(readAllowed.status).toBe(201);
  expect(notesCalls).toEqual(["read_note"]);

  // 7. Mixed Google Tasks (create_task) + generic Ask (send_note) -> approval -> approve
  const mixedCapId = "550e8400-e29b-41d4-a716-446655440105";
  geminiQueue.push(
    [
      toolCall(createTaskFnName!, { title: "Follow up on coffee" }),
      toolCall(sendFnName!, { body: "Coffee note" }),
    ],
    [
      finalJson({
        status: "ok",
        transcript: "Add a coffee task and send the note",
        display_summary: "Task added and note sent",
        display_subtitle: "",
      }),
    ],
  );
  const pendingMixed = await postCapture(mixedCapId, "Add a coffee task and send the note");
  expect(pendingMixed.status).toBe(409);
  const pendingBody = (await pendingMixed.json()) as {
    capture_id: string;
    undo_available: string;
    approval: { id: string; source: string; connection_name: string; tool: string };
  };
  expect(pendingBody).toMatchObject({
    undo_available: "unavailable",
    approval: { source: "local_permission", connection_name: "Team Notes", tool: "send_note" },
  });
  expect(taskMutations).toEqual(["task:create"]);
  expect(notesCalls).toEqual(["read_note"]);

  const completedMixedRes = await postCapture(mixedCapId, "Add a coffee task and send the note", {
    "X-Approval-Id": pendingBody.approval.id,
    "X-Approval-Decision": "allow_once",
  });
  expect(completedMixedRes.status).toBe(201);
  const completedMixed = (await completedMixedRes.json()) as CaptureResponse;
  expect(completedMixed).toMatchObject({
    outcome: "completed",
    actions: [],
    confirmed_action_count: 2,
    undo_available: "unavailable",
    conversation_id: mixedCapId,
  });
  expect(completedMixed.mcp_actions).toHaveLength(2);
  expect(notesCalls).toEqual(["read_note", "send_note"]);

  // 8. Offline delayed retry returns cached 200 without duplicating writes
  const countBeforeRetry = geminiRequests.length;
  const retryMixed = await postCapture(mixedCapId, "Add a coffee task and send the note");
  expect(retryMixed.status).toBe(200);
  expect(await retryMixed.json()).toEqual(completedMixed);
  expect(geminiRequests).toHaveLength(countBeforeRetry);
  expect(taskMutations).toEqual(["task:create"]);
  expect(notesCalls).toEqual(["read_note", "send_note"]);

  // 9. Shared conversation history visible on watch API and browser portal
  const watchHistory = await app.request(`${ORIGIN}/v1/conversations/${mixedCapId}`, {
    headers: { Authorization: `Bearer ${watchToken}` },
  }, env);
  expect(watchHistory.status).toBe(200);
  expect(await watchHistory.json()).toMatchObject({
    conversation_id: mixedCapId,
    turns: [{ undo_available: "unavailable", confirmed_action_count: 2 }],
  });
  const webHistory = await app.request(`${ORIGIN}/setup/history/${mixedCapId}`, {
    headers: { Cookie: jar.header() },
  }, env);
  expect(webHistory.status).toBe(200);
  expect(await webHistory.text()).toContain("Follow up on coffee");

  // 10. One-tap DELETE /v1/capture/:id is removed (returns 404)
  const undoMixedRes = await app.request(`${ORIGIN}/v1/capture/${completedMixed.capture_id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${watchToken}` },
  }, env);
  expect(undoMixedRes.status).toBe(404);
  expect(taskMutations).toEqual(["task:create"]);

  // 11. Reconnect flow: revoked grant surfaces connection_authorization_required, browser reconnect restores access
  await revokeConnectionGrant(db, env, linked.user_id, tasksConnId);
  geminiQueue.push([toolCall(createTaskFnName!, { title: "After reconnect" })]);
  const authErrRes = await postCapture("550e8400-e29b-41d4-a716-446655440106", "Add task after reconnect");
  expect(authErrRes.status).toBe(403);
  expect(await authErrRes.json()).toMatchObject({
    error: "connection_authorization_required",
    connection_id: tasksConnId,
    connection_name: "Google Tasks",
  });

  await startOAuth();
  geminiQueue.push(
    [toolCall(createTaskFnName!, { title: "After reconnect" })],
    [finalJson({ status: "ok", transcript: "Add task after reconnect", display_summary: "Added", display_subtitle: "" })],
  );
  const afterReconnect = await postCapture("550e8400-e29b-41d4-a716-446655440107", "Add task after reconnect");
  expect(afterReconnect.status).toBe(201);
  expect(taskMutations).toEqual(["task:create", "task:create"]);

  // 12. Standalone generic write reports undo_available=unavailable and DELETE returns 404
  expect((await setPerm(notesConnId, "send_note", "allow")).status).toBe(303);
  geminiQueue.push(
    [toolCall(sendFnName!, { body: "Standalone note" })],
    [finalJson({ status: "ok", transcript: "Send standalone note", display_summary: "Note sent", display_subtitle: "" })],
  );
  const irrevRes = await postCapture("550e8400-e29b-41d4-a716-446655440109", "Send standalone note");
  expect(irrevRes.status).toBe(201);
  const irrev = (await irrevRes.json()) as CaptureResponse;
  expect(irrev).toMatchObject({
    outcome: "completed",
    confirmed_action_count: 1,
    undo_available: "unavailable",
  });
  const irrevUndo = await app.request(`${ORIGIN}/v1/capture/${irrev.capture_id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${watchToken}` },
  }, env);
  expect(irrevUndo.status).toBe(404);
});

it("claims direct and approved invocations atomically across concurrent Worker callers in D1", async () => {
  const userId = `usr_race_${crypto.randomUUID()}`;
  const nowIso = "2026-12-15T22:33:00.000Z";
  await db
    .prepare("INSERT INTO users (user_id, google_sub, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .bind(userId, `sub_${userId}`, nowIso, nowIso)
    .run();
  const raceConn = await createConnection(db, env, userId, {
    name: "Race MCP",
    endpointUrl: "https://race.example.com/mcp",
    authMode: "none",
    nowIso,
  });
  await saveConnectionCatalog(db, env, userId, raceConn.id, {
    tools: [
      {
        name: "send_ping",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: false },
      },
    ],
    fetchedAt: nowIso,
  });
  const seededTool = (await listConnectionTools(db, env, userId, raceConn.id))[0]!;
  const raceTool = (await setToolPermission(db, env, userId, raceConn.id, seededTool.toolId, "allow", nowIso))!;

  const directClaims = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      claimDirectInvocation(db, env, {
        invocationId: `direct-${idx}`,
        userId,
        clientCaptureId: "cap-direct-race",
        stepKey: "tool-0-0",
        connectionId: raceConn.id,
        connectionName: raceConn.name,
        grantId: null,
        catalogRevision: raceTool.catalogRevision,
        toolId: raceTool.toolId,
        toolName: "send_ping",
        materialHash: raceTool.materialHash,
        argumentsJson: "{}",
        isReadOnly: false,
        nowIso,
      }),
    ),
  );
  expect(directClaims.filter((c) => c.claimed)).toHaveLength(1);
  expect(directClaims.filter((c) => !c.claimed && c.reason === "already_exists")).toHaveLength(4);

  const pending = await createPendingApprovalInvocation(db, env, {
    invocationId: "pending-race-1",
    userId,
    clientCaptureId: "cap-approved-race",
    stepKey: "tool-0-0",
    connectionId: raceConn.id,
    connectionName: raceConn.name,
    grantId: null,
    catalogRevision: raceTool.catalogRevision,
    toolId: raceTool.toolId,
    toolName: "send_ping",
    materialHash: raceTool.materialHash,
    argumentsJson: "{}",
    isReadOnly: false,
    nowIso,
  });
  const approvedClaims = await Promise.all(
    Array.from({ length: 5 }, () =>
      claimApprovedInvocation(db, env, {
        userId,
        invocationId: pending.invocation_id,
        approvalId: pending.approval_id!,
        nowIso,
      }),
    ),
  );
  expect(approvedClaims.filter((c) => c.claimed)).toHaveLength(1);
  expect(approvedClaims.filter((c) => !c.claimed && c.reason === "conflict")).toHaveLength(4);

  const stored = await getInvocationById(db, env, userId, pending.invocation_id);
  expect(stored?.status).toBe("claimed");
  expect(stored?.local_approved).toBe(1);
  expect(stored?.approval_id).toBeNull();
});

it("migration 0020_output_tokens adds nullable output_tokens while preserving existing prompt_tokens", async () => {
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "d1-migration-0020-test",
          compatibilityDate: "2025-01-01",
          manifest: {
            mainModule: "index.js",
            modules: {
              "index.js": {
                type: "esm",
                contents: "export default { fetch() { return new Response('ok'); } }",
              },
            },
          },
          env: {
            DB: { type: "d1", id: `migration-0020-${crypto.randomUUID()}` },
          },
        },
      },
    ],
  });
  try {
    const legacyDb = (await mf.getD1Database("DB")) as unknown as D1Database;
    const files = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith(".sql")).sort();
    const runSqlFile = async (fileName: string) => {
      const statements = readFileSync(new URL(fileName, MIGRATIONS_DIR), "utf8")
        .replace(/(CREATE TRIGGER[\s\S]*?BEGIN[\s\S]*?);([\s\S]*?END);/gi, "$1__TRIGGER_SEMICOLON__$2;")
        .split(";")
        .map((s) => s.replaceAll("__TRIGGER_SEMICOLON__", ";").trim())
        .filter(Boolean);
      if (statements.length) {
        await legacyDb.batch(statements.map((s) => legacyDb.prepare(s)));
      }
    };
    for (const file of files.filter((f) => f < "0020_")) {
      await runSqlFile(file);
    }

    const nowIso = "2026-12-26T00:00:00.000Z";
    await legacyDb.batch([
      legacyDb
        .prepare("INSERT INTO users (user_id, google_sub, created_at, updated_at) VALUES ('mig-u', 'mig-sub', ?, ?)")
        .bind(nowIso, nowIso),
      legacyDb
        .prepare("INSERT INTO conversations (conversation_id, user_id, title, created_at, updated_at) VALUES ('mig-c', 'mig-u', 'Old thread', ?, ?)")
        .bind(nowIso, nowIso),
      legacyDb
        .prepare(
          "INSERT INTO capture_state (user_id, client_capture_id, capture_id, fingerprint, prompt_tokens, created_at, expires_at) VALUES ('mig-u', 'cap-pos', 'id-1', 'fp1', 42, ?, '2027-01-01T00:00:00.000Z')",
        )
        .bind(nowIso),
      legacyDb
        .prepare(
          "INSERT INTO capture_state (user_id, client_capture_id, capture_id, fingerprint, prompt_tokens, created_at, expires_at) VALUES ('mig-u', 'cap-zero', 'id-2', 'fp2', 0, ?, '2027-01-01T00:00:00.000Z')",
        )
        .bind(nowIso),
      legacyDb
        .prepare(
          "INSERT INTO capture_state (user_id, client_capture_id, capture_id, fingerprint, prompt_tokens, created_at, expires_at) VALUES ('mig-u', 'cap-null', 'id-3', 'fp3', NULL, ?, '2027-01-01T00:00:00.000Z')",
        )
        .bind(nowIso),
      legacyDb
        .prepare(
          "INSERT INTO conversation_turns (user_id, client_capture_id, conversation_id, question, answer, created_at, actions_json, prompt_tokens) VALUES ('mig-u', 'cap-pos', 'mig-c', 'q1', 'a1', ?, '[]', 42)",
        )
        .bind(nowIso),
      legacyDb
        .prepare(
          "INSERT INTO conversation_turns (user_id, client_capture_id, conversation_id, question, answer, created_at, actions_json, prompt_tokens) VALUES ('mig-u', 'cap-zero', 'mig-c', 'q2', 'a2', ?, '[]', 0)",
        )
        .bind(nowIso),
      legacyDb
        .prepare(
          "INSERT INTO conversation_turns (user_id, client_capture_id, conversation_id, question, answer, created_at, actions_json, prompt_tokens) VALUES ('mig-u', 'cap-null', 'mig-c', 'q3', 'a3', ?, '[]', NULL)",
        )
        .bind(nowIso),
    ]);

    await runSqlFile("0020_output_tokens.sql");

    for (const table of ["capture_state", "conversation_turns"] as const) {
      const rows = await legacyDb
        .prepare(`SELECT client_capture_id, prompt_tokens, output_tokens FROM ${table} WHERE user_id = 'mig-u' ORDER BY client_capture_id`)
        .all<{ client_capture_id: string; prompt_tokens: number | null; output_tokens: number | null }>();
      expect(rows.results).toEqual([
        { client_capture_id: "cap-null", prompt_tokens: null, output_tokens: null },
        { client_capture_id: "cap-pos", prompt_tokens: 42, output_tokens: null },
        { client_capture_id: "cap-zero", prompt_tokens: 0, output_tokens: null },
      ]);
    }
  } finally {
    await mf.dispose();
  }
});
