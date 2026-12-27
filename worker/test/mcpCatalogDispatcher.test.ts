import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { runCaptureAgent } from "../src/agent";
import { sha256Hex } from "../src/auth";
import { McpApprovalRequired, dispatchDynamicMcpTool } from "../src/integrations/dispatcher";
import { getInvocationById, getInvocationByStep } from "../src/integrations/journal";
import {
  createConnection,
  createOAuthProfile,
  deleteConnection,
  listEnabledCatalogToolsForUser,
  revokeConnectionGrant,
  saveConnectionCatalog,
  saveConnectionSecrets,
  setConnectionEnabled,
  setToolPermission,
  updateOAuthProfile,
} from "../src/integrations/registry";
import {
  buildDynamicToolCatalog,
  buildGeminiFunctionName,
  buildRedactedApprovalPreview,
  convertMcpInputSchemaToGemini,
  formatBoundedToolResult,
  validateMcpArguments,
} from "../src/integrations/schema";
import { claimCaptureState, putCaptureJournalStep } from "../src/db";
import type { CaptureAgentJournal } from "../src/types/capture";
import type { Env } from "../src/types/env";
import type { DynamicMcpApprovalPrompt } from "../src/types/integrations";
import type { McpClientSession, McpToolCallOutcome } from "../src/types/mcpClient";
import { createMockD1 } from "./helpers/mockD1";

const ENCRYPTION_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const RECORDED_AT = "2026-12-18T12:00:00Z";
const TIMEZONE = "UTC";
const MODERN_VERSION = "2026-07-28";

let db: D1Database;
let dispose: () => Promise<void>;
let env: Env;
let userId: string;
let deviceToken: string;
let seq = 0;

function nextUuid(): string {
  seq++;
  return `550e8400-e29b-41d4-a716-${String(seq).padStart(12, "0")}`;
}

function geminiLoad(...names: string[]) {
  return geminiReply({ functionCall: { name: "load_tools", args: { tool_names: names } } });
}

function geminiReply(...parts: unknown[]): Response {
  return new Response(
    JSON.stringify({ candidates: [{ content: { role: "model", parts } }] }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function geminiFinal(summary: string, answer?: string): Response {
  return geminiReply({
    text: JSON.stringify({
      status: "ok",
      transcript: "test",
      display_summary: summary,
      display_subtitle: "",
      ...(answer ? { answer } : {}),
    }),
  });
}

function mcpJsonRpcResponse(id: unknown, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function modernDiscoverResult() {
  return {
    supportedVersions: [MODERN_VERSION],
    capabilities: { tools: {} },
    ttlMs: 0,
    cacheScope: "private",
  };
}

function modernToolComplete(
  payload: { content?: unknown[]; structuredContent?: unknown; isError?: boolean; _meta?: Record<string, unknown> },
) {
  return {
    resultType: "complete",
    content: payload.content ?? [],
    ...(payload.structuredContent !== undefined ? { structuredContent: payload.structuredContent } : {}),
    ...(payload.isError !== undefined ? { isError: payload.isError } : {}),
    ...(payload._meta !== undefined ? { _meta: payload._meta } : {}),
  };
}

async function seedUser(id: string, token: string) {
  await db
    .prepare(
      "INSERT OR IGNORE INTO users (user_id, google_sub, created_at, updated_at) VALUES (?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    )
    .bind(id, `sub_${id}`)
    .run();
  await db
    .prepare(
      "INSERT OR IGNORE INTO devices (id, user_id, label, token_hash, created_at) VALUES (?, ?, 'watch', ?, '2026-01-01T00:00:00Z')",
    )
    .bind(`dev_${id}`, id, await sha256Hex(token))
    .run();
}

async function postCapture(
  transcript: string,
  captureId: string,
  headers: Record<string, string> = {},
) {
  return app.request(
    "/v1/capture",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": captureId,
        ...headers,
      },
      body: JSON.stringify({
        transcript,
        recorded_at: RECORDED_AT,
        timezone: TIMEZONE,
        client_capture_id: captureId,
      }),
    },
    env,
  );
}

beforeAll(async () => {
  ({ db, dispose } = await createMockD1());
});

afterAll(async () => {
  await dispose?.();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  seq++;
  userId = `usr_test_${seq}`;
  deviceToken = `tok_${seq}`;
  await seedUser(userId, deviceToken);
  env = {
    DB: db,
    GEMINI_MODEL: "gemini-test",
    GEMINI_API_KEY: "gem-test-key",
    GOOGLE_CLIENT_ID: "g-id",
    GOOGLE_CLIENT_SECRET: "g-secret",
    INTEGRATION_ENCRYPTION_KEY: ENCRYPTION_KEY,
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WKR-025 schema conversion, naming, validation, and redaction", () => {
  it("produces collision-free <=64-char names even when two connections share display name and tool name", async () => {
    const connA = await createConnection(db, userId, {
      name: "GitHub",
      endpointUrl: "https://mcp-a.example/mcp",
      authMode: "none",
    });
    const connB = await createConnection(db, userId, {
      name: "GitHub",
      endpointUrl: "https://mcp-b.example/mcp",
      authMode: "none",
    });
    const schema = {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    };
    await saveConnectionCatalog(db, userId, connA.id, {
      tools: [{ name: "search_issues", description: "Search A", inputSchema: schema }],
    });
    await saveConnectionCatalog(db, userId, connB.id, {
      tools: [{ name: "search_issues", description: "Search B", inputSchema: schema }],
    });
    await setConnectionEnabled(db, userId, connA.id, true);
    await setConnectionEnabled(db, userId, connB.id, true);

    const rows = await listEnabledCatalogToolsForUser(db, userId);
    const catalog1 = await buildDynamicToolCatalog(rows);
    const catalog2 = await buildDynamicToolCatalog(rows);

    expect(catalog1.declarations).toHaveLength(2);
    const [d1, d2] = catalog1.declarations;
    expect(d1!.name).not.toBe(d2!.name);
    expect(d1!.name).toMatch(/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/);
    expect(d2!.name).toMatch(/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/);
    expect(catalog1.declarations.map((d) => d.name)).toEqual(catalog2.declarations.map((d) => d.name));
    expect(catalog1.byFunctionName.get(d1!.name)?.connectionId).not.toBe(
      catalog1.byFunctionName.get(d2!.name)?.connectionId,
    );

    const longName = await buildGeminiFunctionName(
      "con_very_long_id_123456",
      "Very Long Integration Name Exceeding Limits",
      "an_extremely_long_remote_tool_name_with_lots_of_characters",
      new Set(),
    );
    expect(longName.length).toBeLessThanOrEqual(64);
    expect(longName).toMatch(/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/);
  });

  it("converts supported constructs and excludes unsupported schemas with clear diagnostics", async () => {
    const conn = await createConnection(db, userId, {
      name: "DiagServer",
      endpointUrl: "https://diag.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, userId, conn.id, {
      tools: [
        {
          name: "valid_nested",
          description: "Nested schema",
          inputSchema: {
            type: "object",
            $defs: {
              tag: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
            },
            properties: {
              name: { type: ["string", "null"] },
              count: { type: "integer" },
              score: { type: "number" },
              active: { type: "boolean" },
              mode: { type: "string", enum: ["fast", "deep"] },
              tags: { type: "array", items: { $ref: "#/$defs/tag" } },
            },
            required: ["count", "tags"],
          },
        },
        {
          name: "bad_oneof",
          inputSchema: { type: "object", properties: { x: { oneOf: [{ type: "string" }, { type: "number" }] } } },
        },
        {
          name: "bad_anyof",
          inputSchema: { type: "object", properties: { x: { anyOf: [{ type: "string" }, { type: "boolean" }] } } },
        },
        {
          name: "bad_allof",
          inputSchema: { type: "object", properties: { x: { allOf: [{ type: "object", properties: { a: { type: "string" } } }] } } },
        },
        {
          name: "bad_circular",
          inputSchema: {
            type: "object",
            $defs: { node: { type: "object", properties: { next: { $ref: "#/$defs/node" } } } },
            properties: { root: { $ref: "#/$defs/node" } },
          },
        },
        {
          name: "bad_external_ref",
          inputSchema: { type: "object", properties: { ext: { $ref: "https://evil.example/schema.json" } } },
        },
        {
          name: "bad_union",
          inputSchema: { type: "object", properties: { val: { type: ["string", "number"] } } },
        },
        {
          name: "bad_depth",
          inputSchema: {
            type: "object",
            properties: {
              a: {
                type: "object",
                properties: {
                  b: {
                    type: "object",
                    properties: {
                      c: {
                        type: "object",
                        properties: {
                          d: {
                            type: "object",
                            properties: {
                              e: {
                                type: "object",
                                properties: { f: { type: "object", properties: { g: { type: "string" } } } },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      ],
    });
    await setConnectionEnabled(db, userId, conn.id, true);

    const rows = await listEnabledCatalogToolsForUser(db, userId);
    const catalog = await buildDynamicToolCatalog(rows);
    expect(catalog.declarations).toHaveLength(1);
    expect(catalog.declarations[0]?.parameters?.properties?.name?.nullable).toBe(true);
    expect(catalog.declarations[0]?.parameters?.properties?.tags?.items?.type).toBe("OBJECT");
    expect(catalog.declarations[0]?.description).toContain("Untrusted description");

    const reasons = new Map(catalog.diagnostics.map((d) => [d.toolName, d.reason]));
    expect(reasons.get("bad_oneof")).toBe("unsupported_combinator");
    expect(reasons.get("bad_anyof")).toBe("unsupported_combinator");
    expect(reasons.get("bad_allof")).toBe("unsupported_combinator");
    expect(reasons.get("bad_circular")).toBe("circular_ref");
    expect(reasons.get("bad_external_ref")).toBe("external_ref_unsupported");
    expect(reasons.get("bad_union")).toBe("unsupported_type_union");
    expect(reasons.get("bad_depth")).toBe("max_depth_exceeded");

    // Dynamic catalog cap produces catalog_limit_exceeded diagnostic.
    const capped = await buildDynamicToolCatalog(rows, 0);
    expect(capped.declarations).toHaveLength(0);
    expect(capped.diagnostics.some((d) => d.reason === "catalog_limit_exceeded")).toBe(true);
  });

  it("validates nested arguments strictly against the original MCP schema", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["user", "items"],
      properties: {
        user: {
          type: "object",
          additionalProperties: false,
          required: ["age", "role"],
          properties: {
            age: { type: "integer", minimum: 18, maximum: 120 },
            role: { type: "string", enum: ["admin", "member"] },
            bio: { type: "string", minLength: 2, maxLength: 10 },
            code: { type: "string", pattern: "^[A-Z]{3}$" },
          },
        },
        items: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["price"],
            properties: { price: { type: "number", minimum: 0 } },
          },
        },
      },
    };

    expect(
      validateMcpArguments(schema, {
        user: { age: 30, role: "admin", bio: "hello", code: "ABC" },
        items: [{ price: 12.5 }],
      }),
    ).toEqual({ ok: true });

    expect(
      validateMcpArguments(schema, {
        user: { age: 30.5, role: "admin" },
        items: [{ price: 1 }],
      }).ok,
    ).toBe(false);
    expect(
      validateMcpArguments(schema, {
        user: { age: 30, role: "owner" },
        items: [{ price: 1 }],
      }).ok,
    ).toBe(false);
    expect(
      validateMcpArguments(schema, {
        user: { age: 30 },
        items: [{ price: 1 }],
      }).ok,
    ).toBe(false);
    expect(
      validateMcpArguments(schema, {
        user: { age: 30, role: "admin", extra: true },
        items: [{ price: 1 }],
      }).ok,
    ).toBe(false);
    // Regex `pattern` mismatch is delegated to the remote MCP server rather than rejected locally.
    expect(
      validateMcpArguments(schema, {
        user: { age: 30, role: "admin", code: "bad" },
        items: [{ price: 1 }],
      }).ok,
    ).toBe(true);
    expect(
      validateMcpArguments(schema, {
        user: { age: 30, role: "admin" },
        items: [{ price: -5 }],
      }).ok,
    ).toBe(false);
    // Regex `pattern` keywords are not rejected or evaluated locally; the remote MCP server validates them.
    for (const pattern of [
      "^[A-Za-z]{2}(?:-[A-Za-z]{2,8})?$",
      "^(?:auto|[A-Za-z][A-Za-z0-9_+-]{0,40}(?:\\/[A-Za-z0-9_+-]{1,40}){0,2})$",
      "(a+)+",
      "(a|a?)+$",
      "^[A-Z]{3}$",
    ]) {
      const schemaWithPattern = {
        type: "object",
        properties: { s: { type: "string", pattern } },
      };
      expect(convertMcpInputSchemaToGemini(schemaWithPattern).ok).toBe(true);
      expect(validateMcpArguments(schemaWithPattern, { s: "anything" }).ok).toBe(true);
    }
    // Unsupported 2020-12 keywords and $ref siblings are rejected cleanly.
    for (const keyword of [
      "prefixItems",
      "dependentRequired",
      "unevaluatedProperties",
      "unevaluatedItems",
      "contains",
      "propertyNames",
    ]) {
      const res = convertMcpInputSchemaToGemini({
        type: "object",
        properties: { x: { type: "array", items: { type: "string" }, [keyword]: true } },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.failure.reason).toBe("unsupported_combinator");
    }
    const refSiblingSchema = {
      type: "object",
      $defs: { count: { type: "integer" } },
      properties: { n: { $ref: "#/$defs/count", minimum: 1 } },
    };
    const refSiblingConv = convertMcpInputSchemaToGemini(refSiblingSchema);
    expect(refSiblingConv.ok).toBe(false);
    if (!refSiblingConv.ok) expect(refSiblingConv.failure.reason).toBe("unsupported_combinator");
    expect(validateMcpArguments(refSiblingSchema, { n: 5 }).ok).toBe(false);
    // Annotation siblings like readOnly/deprecated alongside $ref (used by Google Tasks MCP) are accepted.
    const refAnnotationSchema = {
      type: "object",
      $defs: { attachment: { type: "object", properties: { url: { type: "string" } } } },
      properties: {
        source: { $ref: "#/$defs/attachment", description: "Output only", readOnly: true },
        legacy: { $ref: "#/$defs/attachment", deprecated: true },
      },
    };
    expect(convertMcpInputSchemaToGemini(refAnnotationSchema).ok).toBe(true);
    expect(validateMcpArguments(refAnnotationSchema, { source: { url: "https://example.com" } }).ok).toBe(true);
    // Nullable enum alignment across conversion and validation.
    for (const enumSchema of [
      { type: "object", properties: { v: { type: ["string", "null"], enum: ["a", "b", null] } } },
      { type: "object", properties: { v: { type: "string", nullable: true, enum: ["a", "b"] } } },
      { type: "object", properties: { v: { type: ["string", "null"], enum: ["a", "b"] } } },
    ]) {
      const converted = convertMcpInputSchemaToGemini(enumSchema);
      expect(converted.ok).toBe(true);
      if (converted.ok) {
        expect(converted.value.properties?.v?.nullable).toBe(true);
        expect(converted.value.properties?.v?.enum).toEqual(["a", "b"]);
      }
      expect(validateMcpArguments(enumSchema, { v: "a" }).ok).toBe(true);
      expect(validateMcpArguments(enumSchema, { v: null }).ok).toBe(true);
      expect(validateMcpArguments(enumSchema, { v: "c" }).ok).toBe(false);
    }
    expect(
      validateMcpArguments(
        { type: "object", properties: { v: { type: "string", enum: ["a", "b"] } } },
        { v: null },
      ).ok,
    ).toBe(false);
  });

  it("redacts sensitive values and bounds preview and tool output independently", () => {
    const sampleArgs = {
      title: "Deploy",
      apiKey: "sk-live-secret",
      client_secret: "shh",
      nested: {
        accessToken: "tok-123",
        authorization: "Bearer raw-token",
        note: "Bearer inline-bearer-secret",
        cookie: "sid=abc",
        password: "pw",
        credentials: { private_key: "pem" },
        safe: "ok".repeat(300),
      },
    };
    const preview = buildRedactedApprovalPreview(sampleArgs, 400);
    expect(preview.truncated).toBe(true);
    expect(preview.summaryText.length).toBeLessThanOrEqual(400);
    expect(preview.redactedArgs.apiKey).toBe("[REDACTED]");
    expect(preview.redactedArgs.client_secret).toBe("[REDACTED]");
    const nested = preview.redactedArgs.nested as Record<string, unknown>;
    expect(nested.accessToken).toBe("[REDACTED]");
    expect(nested.authorization).toBe("[REDACTED]");
    expect(nested.note).toBe("[REDACTED]");
    expect(nested.cookie).toBe("[REDACTED]");
    expect(nested.password).toBe("[REDACTED]");
    expect(nested.credentials).toBe("[REDACTED]");
    expect(String(nested.safe).length).toBeLessThanOrEqual(120);
    expect(preview.summaryText).not.toContain("sk-live-secret");
    expect(preview.summaryText).not.toContain("raw-token");

    // When serialized preview still exceeds maxChars, redactedArgs is bounded rather than returning unbounded data.
    const tiny = buildRedactedApprovalPreview(sampleArgs, 80);
    expect(tiny.truncated).toBe(true);
    expect(tiny.summaryText.length).toBeLessThanOrEqual(80);
    expect(tiny.redactedArgs).toEqual({ _truncated: true });
    expect(tiny.summaryText).not.toContain("sk-live-secret");

    // Technical IDs and metadata are omitted from human-facing summaryText while remaining in redactedArgs.
    const undoTaskPreview = buildRedactedApprovalPreview({ taskId: "MDM2MjM5ODQ=" });
    expect(undoTaskPreview.summaryText).toBe("");
    expect(undoTaskPreview.redactedArgs).toEqual({ taskId: "MDM2MjM5ODQ=" });

    const undoEventPreview = buildRedactedApprovalPreview({ calendarId: "primary", eventId: "evt_123" });
    expect(undoEventPreview.summaryText).toBe("");

    const createTaskPreview = buildRedactedApprovalPreview({
      taskListId: "~default",
      title: "Buy milk",
      scheduledDate: "2026-12-20",
      timeZone: "UTC",
      apiKey: "secret-key",
    });
    expect(createTaskPreview.summaryText).toBe("Buy milk · 2026-12-20");
    expect(createTaskPreview.summaryText).not.toContain("taskListId");
    expect(createTaskPreview.summaryText).not.toContain("default");
    expect(createTaskPreview.summaryText).not.toContain("UTC");
    expect(createTaskPreview.summaryText).not.toContain("REDACTED");

    const boundedText = formatBoundedToolResult(
      { connectionId: "c1", connectionName: "Notes", toolName: "read" },
      {
        kind: "complete",
        isError: false,
        content: [{ type: "text", text: "x".repeat(500) }],
        text: "x".repeat(500),
        googleErrorReasons: [],
      },
      100,
    );
    expect(boundedText.truncated).toBe(true);
    expect(String(boundedText.response.result).length).toBeLessThanOrEqual(100);
    expect(boundedText.response.untrusted_data).toBe(true);
    expect(boundedText.response.connection_id).toBe("c1");

    const structured = formatBoundedToolResult(
      { connectionId: "c1", connectionName: "API", toolName: "list" },
      {
        kind: "complete",
        isError: false,
        content: [],
        structuredContent: [{ id: 1 }],
        text: "",
        googleErrorReasons: [],
      },
      100,
    );
    expect(structured.truncated).toBe(false);
    expect(structured.response.result).toEqual([{ id: 1 }]);
  });
});

describe("WKR-025 permission-aware execution, journal, approvals, concurrency & elicitation", () => {
  it("dispatches identical tool names across two same-named servers to the correct endpoint", async () => {
    const connA = await createConnection(db, userId, {
      name: "GitHub",
      endpointUrl: "https://server-a.example/mcp",
      authMode: "none",
    });
    const connB = await createConnection(db, userId, {
      name: "GitHub",
      endpointUrl: "https://server-b.example/mcp",
      authMode: "none",
    });
    const schema = {
      type: "object",
      properties: { q: { type: "string" } },
      required: ["q"],
      additionalProperties: false,
    };
    for (const conn of [connA, connB]) {
      await saveConnectionCatalog(db, userId, conn.id, {
        tools: [{ name: "search_issues", inputSchema: schema, annotations: { readOnlyHint: true } }],
      });
      await setToolPermission(db, userId, conn.id, "search_issues", "allow");
      await setConnectionEnabled(db, userId, conn.id, true);
    }

    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId));
    const fnA = [...catalog.byFunctionName.values()].find((b) => b.connectionId === connA.id)!.functionName;
    const fnB = [...catalog.byFunctionName.values()].find((b) => b.connectionId === connB.id)!.functionName;
    const calledUrls: string[] = [];

    let geminiCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("generativelanguage.googleapis.com")) {
          geminiCalls++;
          if (geminiCalls === 1) return geminiLoad(fnA, fnB);
          if (geminiCalls === 2) {
            return geminiReply(
              { functionCall: { name: fnA, args: { q: "alpha" } } },
              { functionCall: { name: fnB, args: { q: "beta" } } },
            );
          }
          const body = JSON.parse(String(init?.body));
          const responses = body.contents[4].parts.map(
            (p: { functionResponse: { response: { result: string } } }) => p.functionResponse.response.result,
          );
          expect(responses).toEqual(["from-A:alpha", "from-B:beta"]);
          return geminiFinal("Done", "Found both");
        }
        const rpc = JSON.parse(String(init?.body));
        if (rpc.method === "server/discover") return mcpJsonRpcResponse(rpc.id, modernDiscoverResult());
        if (rpc.method === "tools/call") {
          calledUrls.push(url);
          const tag = url.includes("server-a") ? "from-A" : "from-B";
          return mcpJsonRpcResponse(
            rpc.id,
            modernToolComplete({ content: [{ type: "text", text: `${tag}:${rpc.params.arguments.q}` }] }),
          );
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    const res = await postCapture("Search both GitHub servers", nextUuid());
    expect(res.status).toBe(201);
    expect(calledUrls).toEqual(["https://server-a.example/mcp", "https://server-b.example/mcp"]);
    const body = (await res.json()) as { answer: string; mcp_actions: unknown[] };
    expect(body.answer).toBe("Found both");
    expect(body.mcp_actions).toHaveLength(2);
  });

  it("enforces Ask per invocation, redacts previews, stores exact args, rejects altered retries, and reuses completed results", async () => {
    const conn = await createConnection(db, userId, {
      name: "Vault",
      endpointUrl: "https://vault.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, userId, conn.id, {
      tools: [
        {
          name: "store_secret",
          inputSchema: {
            type: "object",
            properties: { label: { type: "string" }, apiKey: { type: "string" } },
            required: ["label", "apiKey"],
          },
        },
      ],
    });
    await setConnectionEnabled(db, userId, conn.id, true);
    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId));
    const fnName = catalog.declarations[0]!.name;

    const receivedArgs: unknown[] = [];
    let geminiCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("generativelanguage.googleapis.com")) {
          geminiCalls++;
          if (geminiCalls === 1 || geminiCalls === 4) return geminiLoad(fnName);
          if (geminiCalls === 2 || geminiCalls === 5) {
            return geminiReply({
              functionCall: { name: fnName, args: { label: "prod", apiKey: "sk-real-secret-999" } },
            });
          }
          return geminiFinal("Saved", "Secret stored");
        }
        const rpc = JSON.parse(String(init?.body));
        if (rpc.method === "server/discover") return mcpJsonRpcResponse(rpc.id, modernDiscoverResult());
        if (rpc.method === "tools/call") {
          receivedArgs.push(rpc.params.arguments);
          return mcpJsonRpcResponse(rpc.id, modernToolComplete({ content: [{ type: "text", text: "ok" }] }));
        }
        throw new Error(`Unexpected ${url}`);
      }),
    );

    const cap1 = nextUuid();
    const first = await postCapture("Store secret", cap1);
    expect(first.status).toBe(409);
    const firstJson = (await first.json()) as {
      error: string;
      approval: DynamicMcpApprovalPrompt;
    };
    expect(firstJson.error).toBe("approval_required");
    expect(firstJson.approval.source).toBe("local_permission");
    expect(firstJson.approval.connection_name).toBe("Vault");
    expect(firstJson.approval.redacted_arguments.apiKey).toBe("[REDACTED]");
    expect(firstJson.approval.arguments_preview).not.toContain("sk-real-secret-999");
    expect(receivedArgs).toHaveLength(0);

    // Exact stored args remain unredacted in D1.
    const storedRow = await getInvocationById(db, userId, firstJson.approval.id);
    expect(JSON.parse(storedRow!.arguments_json)).toEqual({
      label: "prod",
      apiKey: "sk-real-secret-999",
    });

    // Changing Ask -> Allow does NOT auto-execute the already-pending invocation.
    await setToolPermission(db, userId, conn.id, "store_secret", "allow");
    const retryNoDecision = await postCapture("Store secret", cap1);
    expect(retryNoDecision.status).toBe(409);
    expect(((await retryNoDecision.json()) as { approval: DynamicMcpApprovalPrompt }).approval.id).toBe(
      firstJson.approval.id,
    );
    expect(receivedArgs).toHaveLength(0);

    // Explicit allow_once executes with exact stored args.
    const approved = await postCapture("Store secret", cap1, {
      "X-Approval-Id": firstJson.approval.id,
      "X-Approval-Decision": "allow_once",
    });
    expect(approved.status).toBe(201);
    expect(receivedArgs).toEqual([{ label: "prod", apiKey: "sk-real-secret-999" }]);

    // Replaying the same completed capture reuses cached response without re-executing.
    const replay = await postCapture("Store secret", cap1);
    expect(replay.status).toBe(200);
    expect(receivedArgs).toHaveLength(1);

    // Switch back to Ask: a brand-new capture requires a new approval ID.
    await setToolPermission(db, userId, conn.id, "store_secret", "ask");
    const cap2 = nextUuid();
    const second = await postCapture("Store secret", cap2);
    expect(second.status).toBe(409);
    const secondJson = (await second.json()) as { approval: DynamicMcpApprovalPrompt };
    expect(secondJson.approval.id).not.toBe(firstJson.approval.id);
    expect(receivedArgs).toHaveLength(1);

    // Denying cancels execution and records denied status.
    const denied = await postCapture("Store secret", cap2, {
      "X-Approval-Id": secondJson.approval.id,
      "X-Approval-Decision": "deny",
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: string }).error).toBe("approval_denied");
    expect(receivedArgs).toHaveLength(1);
    expect((await getInvocationById(db, userId, secondJson.approval.id))?.status).toBe("denied");
  });

  it("enforces Deny even on cached Gemini responses, cancels pending on Deny, and rejects invalid arguments before network", async () => {
    const conn = await createConnection(db, userId, {
      name: "Tracker",
      endpointUrl: "https://tracker.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, userId, conn.id, {
      tools: [
        {
          name: "create_ticket",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["title"],
            properties: { title: { type: "string" } },
          },
        },
      ],
    });
    await setConnectionEnabled(db, userId, conn.id, true);
    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId));
    const fnName = catalog.declarations[0]!.name;

    let remoteCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("generativelanguage.googleapis.com")) {
          if (JSON.parse(String(init?.body)).contents.length === 1) return geminiLoad(fnName);
          return geminiReply({ functionCall: { name: fnName, args: { title: "Bug" } } });
        }
        remoteCalls++;
        return new Response("should not be called", { status: 500 });
      }),
    );

    // Pending approval created while Ask.
    const capPending = nextUuid();
    const pendingRes = await postCapture("Create ticket", capPending);
    expect(pendingRes.status).toBe(409);
    const pendingId = ((await pendingRes.json()) as { approval: DynamicMcpApprovalPrompt }).approval.id;

    // Changing tool to Deny cancels the pending invocation.
    await setToolPermission(db, userId, conn.id, "create_ticket", "deny");
    expect((await getInvocationById(db, userId, pendingId))?.status).toBe("cancelled");

    // Trying to approve the cancelled pending prompt is rejected.
    const staleApprove = await postCapture("Create ticket", capPending, {
      "X-Approval-Id": pendingId,
      "X-Approval-Decision": "allow_once",
    });
    expect(staleApprove.status).toBe(403);
    expect(((await staleApprove.json()) as { error: string }).error).toBe("tool_denied");

    // Cached Gemini response requesting the now-denied tool is still rejected without network call.
    const capCached = nextUuid();
    await claimCaptureState(db, {
      userId,
      clientCaptureId: capCached,
      captureId: `cap_${capCached}`,
      fingerprint: "fp",
      leaseToken: "lease-1",
      leaseUntil: "2099-01-01T00:00:00Z",
      nowIso: "2026-01-01T00:00:00Z",
      expiresAt: "2099-01-01T00:00:00Z",
    });
    await putCaptureJournalStep(db, {
      userId,
      clientCaptureId: capCached,
      stepKey: "gemini-0",
      value: {
        value: { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: fnName, args: { title: "Cached" } } }] } }] },
      },
      expiresAt: "2099-01-01T00:00:00Z",
    });
    const journal: CaptureAgentJournal = {
      get: async <T>(stepKey: string) =>
        stepKey === "gemini-0"
          ? ({
              value: { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: fnName, args: { title: "Cached" } } }] } }] },
            } as T)
          : null,
      put: async () => {},
    };
    await expect(
      runCaptureAgent(env, userId, {
        kind: "text",
        transcript: "Create cached",
        recordedAt: RECORDED_AT,
        timezone: TIMEZONE,
        clientCaptureId: capCached,
      }, journal),
    ).rejects.toMatchObject({ code: "tool_denied" });
    expect(remoteCalls).toBe(0);

    // Invalid arguments fail before creating pending approval or calling remote server.
    await setToolPermission(db, userId, conn.id, "create_ticket", "allow");
    const capBad = nextUuid();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("generativelanguage.googleapis.com")) {
          if (JSON.parse(String(init?.body)).contents.length === 1) return geminiLoad(fnName);
          return geminiReply({ functionCall: { name: fnName, args: { title: 123, extra: true } } });
        }
        remoteCalls++;
        return new Response("should not happen", { status: 500 });
      }),
    );
    const badRes = await postCapture("Bad args", capBad);
    expect(badRes.status).toBe(400);
    expect(((await badRes.json()) as { error: string }).error).toBe("invalid_arguments");
    expect(remoteCalls).toBe(0);
    expect(await getInvocationByStep(db, userId, capBad, "tool-0-0")).toBeNull();
  });

  it("invalidates pending approvals on material catalog change, grant change, and profile change while resetting Allow to Ask and keeping Deny", async () => {
    const profile = await createOAuthProfile(db, env, userId, {
      name: "OAuthApp",
      issuer: "https://auth.example",
      clientId: "cid",
      clientSecret: "csecret",
    });
    const conn = await createConnection(db, userId, {
      name: "Service",
      endpointUrl: "https://service.example/mcp",
      authMode: "oauth",
      oauthProfileId: profile.id,
      issuer: "https://auth.example",
    });
    await saveConnectionSecrets(db, env, userId, conn.id, {
      kind: "oauth",
      issuer: "https://auth.example",
      accessToken: "tok-v1",
      expiresAt: "2099-01-01T00:00:00Z",
    });
    await saveConnectionCatalog(db, userId, conn.id, {
      tools: [
        { name: "op_ask", inputSchema: { type: "object", properties: { x: { type: "string" } } } },
        { name: "op_allow", inputSchema: { type: "object", properties: { x: { type: "string" } } } },
        { name: "op_deny", inputSchema: { type: "object", properties: { x: { type: "string" } } } },
      ],
    });
    await setToolPermission(db, userId, conn.id, "op_allow", "allow");
    await setToolPermission(db, userId, conn.id, "op_deny", "deny");
    await setConnectionEnabled(db, userId, conn.id, true);

    const catalog1 = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId));
    const askBinding = [...catalog1.byFunctionName.values()].find((b) => b.toolName === "op_ask")!;

    // 1. Material catalog change cancels pending Ask, resets Allow -> Ask, preserves Deny.
    const capMaterial = nextUuid();
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capMaterial,
        stepKey: "tool-0-0",
        binding: askBinding,
        args: { x: "1" },
      }),
    ).rejects.toBeInstanceOf(McpApprovalRequired);
    const pendingMaterial = await getInvocationByStep(db, userId, capMaterial, "tool-0-0");

    await saveConnectionCatalog(db, userId, conn.id, {
      tools: [
        { name: "op_ask", inputSchema: { type: "object", properties: { x: { type: "number" } } } },
        { name: "op_allow", inputSchema: { type: "object", properties: { x: { type: "number" } } } },
        { name: "op_deny", inputSchema: { type: "object", properties: { x: { type: "number" } } } },
      ],
    });
    expect((await getInvocationById(db, userId, pendingMaterial!.invocation_id))?.status).toBe("cancelled");
    expect((await getInvocationById(db, userId, pendingMaterial!.invocation_id))?.error_code).toBe(
      "approval_invalidated",
    );
    const updatedTools = await db
      .prepare("SELECT tool_name, permission FROM mcp_connection_tools WHERE user_id = ? AND connection_id = ?")
      .bind(userId, conn.id)
      .all<{ tool_name: string; permission: string }>();
    const perms = new Map(updatedTools.results.map((r) => [r.tool_name, r.permission]));
    expect(perms.get("op_allow")).toBe("ask");
    expect(perms.get("op_deny")).toBe("deny");

    // 2. Grant rotation / reconnect cancels pending invocation so it cannot run under new credentials.
    const catalog2 = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId));
    const askBinding2 = [...catalog2.byFunctionName.values()].find((b) => b.toolName === "op_ask")!;
    const capGrant = nextUuid();
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capGrant,
        stepKey: "tool-0-0",
        binding: askBinding2,
        args: { x: 2 },
      }),
    ).rejects.toBeInstanceOf(McpApprovalRequired);
    const pendingGrant = await getInvocationByStep(db, userId, capGrant, "tool-0-0");
    await revokeConnectionGrant(db, userId, conn.id);
    expect((await getInvocationById(db, userId, pendingGrant!.invocation_id))?.status).toBe("cancelled");
    expect((await getInvocationById(db, userId, pendingGrant!.invocation_id))?.error_code).toBe(
      "authorization_changed",
    );

    // 3. Reconnect with new grant, create pending, then edit OAuth profile secret -> cancels pending.
    await saveConnectionSecrets(db, env, userId, conn.id, {
      kind: "oauth",
      issuer: "https://auth.example",
      accessToken: "tok-v2",
      expiresAt: "2099-01-01T00:00:00Z",
    });
    const catalog3 = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId));
    const askBinding3 = [...catalog3.byFunctionName.values()].find((b) => b.toolName === "op_ask")!;
    const capProfile = nextUuid();
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capProfile,
        stepKey: "tool-0-0",
        binding: askBinding3,
        args: { x: 3 },
      }),
    ).rejects.toBeInstanceOf(McpApprovalRequired);
    const pendingProfile = await getInvocationByStep(db, userId, capProfile, "tool-0-0");
    await updateOAuthProfile(db, env, userId, profile.id, { clientSecret: "new-secret" });
    expect((await getInvocationById(db, userId, pendingProfile!.invocation_id))?.status).toBe("cancelled");

    // 4. Disabling and deleting a connection cancel pending invocations cleanly.
    const capDisable = nextUuid();
    await saveConnectionSecrets(db, env, userId, conn.id, {
      kind: "oauth",
      issuer: "https://auth.example",
      accessToken: "tok-v3",
      expiresAt: "2099-01-01T00:00:00Z",
    });
    const catalog4 = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId));
    const askBinding4 = [...catalog4.byFunctionName.values()].find((b) => b.toolName === "op_ask")!;
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capDisable,
        stepKey: "tool-0-0",
        binding: askBinding4,
        args: { x: 4 },
      }),
    ).rejects.toBeInstanceOf(McpApprovalRequired);
    const pendingDisable = await getInvocationByStep(db, userId, capDisable, "tool-0-0");
    await setConnectionEnabled(db, userId, conn.id, false);
    expect((await getInvocationById(db, userId, pendingDisable!.invocation_id))?.status).toBe("cancelled");

    await setConnectionEnabled(db, userId, conn.id, true);
    const capDelete = nextUuid();
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capDelete,
        stepKey: "tool-0-0",
        binding: askBinding4,
        args: { x: 5 },
      }),
    ).rejects.toBeInstanceOf(McpApprovalRequired);
    const pendingDelete = await getInvocationByStep(db, userId, capDelete, "tool-0-0");
    await deleteConnection(db, userId, conn.id);
    expect((await getInvocationById(db, userId, pendingDelete!.invocation_id))?.status).toBe("cancelled");
  });

  it("prevents concurrent double-dispatch across isolates and reports write_outcome_unknown on lost responses", async () => {
    const conn = await createConnection(db, userId, {
      name: "Payments",
      endpointUrl: "https://pay.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, userId, conn.id, {
      tools: [
        { name: "charge", inputSchema: { type: "object", properties: { amount: { type: "integer" } }, required: ["amount"] } },
      ],
    });
    await setConnectionEnabled(db, userId, conn.id, true);
    const binding = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId)))
      .byFunctionName.values()
      .next().value!;

    // Create Ask pending invocation.
    const capRace = nextUuid();
    let approvalId = "";
    try {
      await dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capRace,
        stepKey: "tool-0-0",
        binding,
        args: { amount: 50 },
      });
    } catch (error) {
      approvalId = (error as McpApprovalRequired).prompt.id;
    }
    expect(approvalId).toBeTruthy();

    let callCount = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fakeConnect = async (): Promise<McpClientSession> =>
      ({
        callTool: async (): Promise<McpToolCallOutcome> => {
          callCount++;
          await gate;
          return {
            kind: "complete",
            isError: false,
            content: [{ type: "text", text: "charged" }],
            text: "charged",
            googleErrorReasons: [],
          };
        },
        close: async () => {},
      }) as unknown as McpClientSession;

    const decision = { id: approvalId, choice: "allow_once" as const };
    const p1 = dispatchDynamicMcpTool({
      env,
      userId,
      clientCaptureId: capRace,
      stepKey: "tool-0-0",
      binding,
      args: { amount: 50 },
      decision,
      options: { connectMcpClientFn: fakeConnect },
    });
    const p2 = dispatchDynamicMcpTool({
      env,
      userId,
      clientCaptureId: capRace,
      stepKey: "tool-0-0",
      binding,
      args: { amount: 50 },
      decision,
      options: { connectMcpClientFn: fakeConnect },
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    release();

    const settled = await Promise.allSettled([p1, p2]);
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "write_outcome_unknown",
    });
    expect(callCount).toBe(1);

    // Allow race: two isolates racing the same Allow write also dispatch only once.
    await setToolPermission(db, userId, conn.id, "charge", "allow");
    const bindingAllow = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId)))
      .byFunctionName.values()
      .next().value!;
    const capAllowRace = nextUuid();
    let allowCalls = 0;
    let releaseAllow!: () => void;
    const allowGate = new Promise<void>((resolve) => {
      releaseAllow = resolve;
    });
    const allowRaceConnect = async (): Promise<McpClientSession> =>
      ({
        callTool: async (): Promise<McpToolCallOutcome> => {
          allowCalls++;
          await allowGate;
          return {
            kind: "complete",
            isError: false,
            content: [{ type: "text", text: "charged-allow" }],
            text: "charged-allow",
            googleErrorReasons: [],
          };
        },
        close: async () => {},
      }) as unknown as McpClientSession;
    const ap1 = dispatchDynamicMcpTool({
      env,
      userId,
      clientCaptureId: capAllowRace,
      stepKey: "tool-0-0",
      binding: bindingAllow,
      args: { amount: 75 },
      options: { connectMcpClientFn: allowRaceConnect },
    });
    const ap2 = dispatchDynamicMcpTool({
      env,
      userId,
      clientCaptureId: capAllowRace,
      stepKey: "tool-0-0",
      binding: bindingAllow,
      args: { amount: 75 },
      options: { connectMcpClientFn: allowRaceConnect },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseAllow();
    const allowSettled = await Promise.allSettled([ap1, ap2]);
    expect(allowSettled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    expect(allowSettled.filter((s) => s.status === "rejected")).toHaveLength(1);
    expect(allowCalls).toBe(1);

    // Lost response after tools/call sent -> unknown_outcome and never resends on retry.
    const capLost = nextUuid();
    let lostCalls = 0;
    const lostConnect = async (): Promise<McpClientSession> =>
      ({
        callTool: async (): Promise<McpToolCallOutcome> => {
          lostCalls++;
          throw new Error("socket closed mid-flight");
        },
        close: async () => {},
      }) as unknown as McpClientSession;

    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capLost,
        stepKey: "tool-0-0",
        binding: bindingAllow,
        args: { amount: 99 },
        options: { connectMcpClientFn: lostConnect },
      }),
    ).rejects.toMatchObject({ code: "write_outcome_unknown" });
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capLost,
        stepKey: "tool-0-0",
        binding: bindingAllow,
        args: { amount: 99 },
        options: { connectMcpClientFn: lostConnect },
      }),
    ).rejects.toMatchObject({ code: "write_outcome_unknown" });
    expect(lostCalls).toBe(1);
    expect((await getInvocationByStep(db, userId, capLost, "tool-0-0"))?.status).toBe("unknown_outcome");
  });

  it("handles server-side form elicitation independently of local Ask/Allow and rejects unsupported elicitation", async () => {
    const conn = await createConnection(db, userId, {
      name: "Workspace",
      endpointUrl: "https://workspace.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, userId, conn.id, {
      tools: [
        { name: "delete_doc", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
        { name: "wizard", inputSchema: { type: "object", properties: {} } },
      ],
    });
    await setConnectionEnabled(db, userId, conn.id, true);

    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId));
    const deleteFn = [...catalog.byFunctionName.values()].find((b) => b.toolName === "delete_doc")!.functionName;
    const wizardFn = [...catalog.byFunctionName.values()].find((b) => b.toolName === "wizard")!.functionName;

    let remoteCallArgs: unknown[] = [];
    let geminiCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("generativelanguage.googleapis.com")) {
          geminiCount++;
          if (geminiCount === 1 || geminiCount === 4) return geminiLoad(deleteFn);
          if (geminiCount === 2 || geminiCount === 5) {
            return geminiReply({ functionCall: { name: deleteFn, args: { id: "doc-1" } } });
          }
          if (geminiCount === 6) return geminiLoad(wizardFn);
          if (geminiCount === 7) {
            return geminiReply({ functionCall: { name: wizardFn, args: {} } });
          }
          return geminiFinal("Deleted", "Document deleted");
        }
        const rpc = JSON.parse(String(init?.body));
        if (rpc.method === "server/discover") return mcpJsonRpcResponse(rpc.id, modernDiscoverResult());
        if (rpc.method === "tools/call") {
          remoteCallArgs.push(rpc.params);
          if (rpc.params.name === "wizard") {
            return mcpJsonRpcResponse(rpc.id, {
              resultType: "input_required",
              requestState: "state-wizard",
              inputRequests: {
                favorite_color: {
                  method: "elicitation/create",
                  params: {
                    mode: "form",
                    message: "Pick a color",
                    requestedSchema: {
                      type: "object",
                      properties: { color: { type: "string" } },
                    },
                  },
                },
              },
            });
          }
          if (!rpc.params.inputResponses) {
            return mcpJsonRpcResponse(rpc.id, {
              resultType: "input_required",
              requestState: "state-1",
              inputRequests: {
                approval_choice: {
                  method: "elicitation/create",
                  params: {
                    mode: "form",
                    message: "Confirm deleting doc-1",
                    requestedSchema: {
                      type: "object",
                      properties: {
                        approval_choice: {
                          type: "string",
                          title: "Delete document?",
                          enum: ["ALLOW_ONCE", "DENY"],
                        },
                      },
                    },
                  },
                },
              },
            });
          }
          return mcpJsonRpcResponse(rpc.id, modernToolComplete({ content: [{ type: "text", text: "deleted" }] }));
        }
        throw new Error(`Unexpected ${url}`);
      }),
    );

    // Local Ask -> first prompt is local_permission.
    const cap = nextUuid();
    const res1 = await postCapture("Delete doc", cap);
    expect(res1.status).toBe(409);
    const p1 = ((await res1.json()) as { approval: DynamicMcpApprovalPrompt }).approval;
    expect(p1.source).toBe("local_permission");

    // Approve local Ask -> server responds with input_required -> second prompt is server_elicitation with NEW ID.
    const res2 = await postCapture("Delete doc", cap, {
      "X-Approval-Id": p1.id,
      "X-Approval-Decision": "allow_once",
    });
    expect(res2.status).toBe(409);
    const p2 = ((await res2.json()) as { approval: DynamicMcpApprovalPrompt }).approval;
    expect(p2.source).toBe("server_elicitation");
    expect(p2.id).not.toBe(p1.id);
    expect(p2.message).toBe("Confirm deleting doc-1");

    // Replaying old local ID does NOT satisfy server elicitation.
    const staleReplay = await postCapture("Delete doc", cap, {
      "X-Approval-Id": p1.id,
      "X-Approval-Decision": "allow_once",
    });
    expect(staleReplay.status).toBe(409);
    expect(((await staleReplay.json()) as { approval: DynamicMcpApprovalPrompt }).approval.id).toBe(p2.id);

    // Approve server elicitation -> sends exact requestState & inputResponses and finishes.
    const res3 = await postCapture("Delete doc", cap, {
      "X-Approval-Id": p2.id,
      "X-Approval-Decision": "allow_once",
    });
    expect(res3.status).toBe(201);
    expect(remoteCallArgs[1]).toMatchObject({
      name: "delete_doc",
      arguments: { id: "doc-1" },
      requestState: "state-1",
      inputResponses: {
        approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
      },
    });

    // Unsupported non-approval elicitation fails clearly rather than inventing input.
    await setToolPermission(db, userId, conn.id, "wizard", "allow");
    const capWizard = nextUuid();
    geminiCount = 5;
    const wizardRes = await postCapture("Run wizard", capWizard);
    expect(wizardRes.status).toBe(409);
    expect(((await wizardRes.json()) as { error: string }).error).toBe("approval_unavailable");

    // Local Allow + server-side form elicitation still prompts independently and resumes cleanly.
    await setToolPermission(db, userId, conn.id, "delete_doc", "allow");
    remoteCallArgs = [];
    geminiCount = 0;
    const capAllowElicit = nextUuid();
    const elicitPromptRes = await postCapture("Delete doc", capAllowElicit);
    expect(elicitPromptRes.status).toBe(409);
    const elicitPrompt = ((await elicitPromptRes.json()) as { approval: DynamicMcpApprovalPrompt }).approval;
    expect(elicitPrompt.source).toBe("server_elicitation");
    const elicitDoneRes = await postCapture("Delete doc", capAllowElicit, {
      "X-Approval-Id": elicitPrompt.id,
      "X-Approval-Decision": "allow_once",
    });
    expect(elicitDoneRes.status).toBe(201);
    expect(remoteCallArgs).toHaveLength(2);
  }, 15_000);

  it("preserves partial actions when a later tool fails and isolates unhealthy servers from general answers and healthy servers", async () => {
    const healthyConn = await createConnection(db, userId, {
      name: "Healthy",
      endpointUrl: "https://healthy.example/mcp",
      authMode: "none",
    });
    const brokenConn = await createConnection(db, userId, {
      name: "Broken",
      endpointUrl: "https://broken.example/mcp",
      authMode: "token",
    });
    await saveConnectionSecrets(db, env, userId, brokenConn.id, {
      kind: "token",
      token: "expired-token",
    });
    const emptySchema = { type: "object", properties: {} };
    await saveConnectionCatalog(db, userId, healthyConn.id, {
      tools: [{ name: "ping", inputSchema: emptySchema }],
    });
    await saveConnectionCatalog(db, userId, brokenConn.id, {
      tools: [{ name: "sync", inputSchema: emptySchema }],
    });
    await setToolPermission(db, userId, healthyConn.id, "ping", "allow");
    await setToolPermission(db, userId, brokenConn.id, "sync", "allow");
    await setConnectionEnabled(db, userId, healthyConn.id, true);
    await setConnectionEnabled(db, userId, brokenConn.id, true);

    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId));
    const healthyFn = [...catalog.byFunctionName.values()].find((b) => b.connectionId === healthyConn.id)!.functionName;
    const brokenFn = [...catalog.byFunctionName.values()].find((b) => b.connectionId === brokenConn.id)!.functionName;

    let scenario: "knowledge" | "mixed" | "partial_deny" = "knowledge";
    let step1Calls = 0;
    let geminiCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("generativelanguage.googleapis.com")) {
          geminiCalls++;
          if (scenario === "knowledge") {
            return geminiFinal("Answer", "Paris is the capital of France.");
          }
          if (JSON.parse(String(init?.body)).contents.length === 1) return geminiLoad(healthyFn, brokenFn);
          if (scenario === "mixed") {
            return geminiReply(
              { functionCall: { name: healthyFn, args: {} } },
              { functionCall: { name: brokenFn, args: {} } },
            );
          }
          if (geminiCalls === 2) {
            return geminiReply(
              { functionCall: { name: healthyFn, args: {} } },
              { functionCall: { name: brokenFn, args: {} } },
            );
          }
          return geminiFinal("Completed", "Both done");
        }
        if (url.includes("broken.example")) {
          return new Response("unauthorized", {
            status: 401,
            headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' },
          });
        }
        const rpc = JSON.parse(String(init?.body));
        if (rpc.method === "server/discover") return mcpJsonRpcResponse(rpc.id, modernDiscoverResult());
        if (rpc.method === "tools/call") {
          step1Calls++;
          return mcpJsonRpcResponse(rpc.id, modernToolComplete({ content: [{ type: "text", text: "pong" }] }));
        }
        throw new Error(`Unexpected ${url}`);
      }),
    );

    // 1. General knowledge question works cleanly despite broken server.
    const knowRes = await postCapture("Capital of France?", nextUuid());
    expect(knowRes.status).toBe(201);
    expect(((await knowRes.json()) as { answer: string }).answer).toBe("Paris is the capital of France.");

    // 2. Step 1 (healthy) succeeds, Step 2 (broken 401) returns connection-specific 403 with metadata while preserving Step 1!
    scenario = "mixed";
    const mixedRes = await postCapture("Ping then sync", nextUuid());
    expect(mixedRes.status).toBe(403);
    const mixedBody = (await mixedRes.json()) as {
      error: string;
      connection_id?: string;
      connection_name?: string;
      tool_name?: string;
      message?: string;
      mcp_actions: { connectionName: string; toolName: string }[];
    };
    expect(mixedBody.error).toBe("connection_authorization_required");
    expect(mixedBody.connection_id).toBe(brokenConn.id);
    expect(mixedBody.connection_name).toBe("Broken");
    expect(mixedBody.tool_name).toBe("sync");
    expect(mixedBody.message).toContain("Broken");
    expect(mixedBody.mcp_actions).toHaveLength(1);
    expect(mixedBody.mcp_actions[0]).toMatchObject({ connectionName: "Healthy", toolName: "ping" });
    expect(step1Calls).toBe(1);

    // 3. Replaying after step 1 completed and step 1 was subsequently set to Deny still reuses step 1's result.
    scenario = "partial_deny";
    geminiCalls = 0;
    await setToolPermission(db, userId, brokenConn.id, "sync", "ask");
    await saveConnectionSecrets(db, env, userId, brokenConn.id, {
      kind: "token",
      token: "valid-token",
    });
    const capPartial = nextUuid();
    const p1 = await postCapture("Ping then sync", capPartial);
    expect(p1.status).toBe(409);
    const p1Approval = ((await p1.json()) as { approval: DynamicMcpApprovalPrompt }).approval;
    expect(step1Calls).toBe(2);

    // Now deny Healthy/ping after it already completed!
    await setToolPermission(db, userId, healthyConn.id, "ping", "deny");
    const capReplay = await postCapture("Ping then sync", capPartial, {
      "X-Approval-Id": p1Approval.id,
      "X-Approval-Decision": "deny",
    });
    expect(capReplay.status).toBe(403);
    const capReplayBody = (await capReplay.json()) as {
      error: string;
      mcp_actions: { connectionName: string; toolName: string }[];
    };
    expect(capReplayBody.error).toBe("approval_denied");
    expect(capReplayBody.mcp_actions).toHaveLength(1);
    expect(capReplayBody.mcp_actions[0]).toMatchObject({ connectionName: "Healthy", toolName: "ping" });
    expect(step1Calls).toBe(2); // never re-executed!
  });

  it("cancels legacy session-based elicitation/create instead of inventing input", async () => {
    const conn = await createConnection(db, userId, {
      name: "Legacy",
      endpointUrl: "https://legacy.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, userId, conn.id, {
      tools: [{ name: "ask_user", inputSchema: { type: "object", properties: {} } }],
    });
    await setToolPermission(db, userId, conn.id, "ask_user", "allow");
    await setConnectionEnabled(db, userId, conn.id, true);
    const binding = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId)))
      .byFunctionName.values()
      .next().value!;

    const receivedReplies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const rpc = JSON.parse(String(init?.body));
        if (rpc.method === "server/discover") {
          return new Response("not found", { status: 404 });
        }
        if (rpc.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "legacy", version: "1.0.0" },
              },
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-1" },
            },
          );
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (rpc.method === "tools/call") {
          const sse = [
            `data: ${JSON.stringify({
              jsonrpc: "2.0",
              id: 99,
              method: "elicitation/create",
              params: {
                mode: "form",
                message: "Enter token",
                requestedSchema: { type: "object", properties: { value: { type: "string" } } },
              },
            })}\n\n`,
          ].join("");
          return new Response(sse, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        if (rpc.id === 99) {
          receivedReplies.push(rpc);
          return new Response(null, { status: 202 });
        }
        return new Response(null, { status: 202 });
      }),
    );

    const cap = nextUuid();
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: cap,
        stepKey: "tool-0-0",
        binding,
        args: {},
        options: { timeoutMs: 300 },
      }),
    ).rejects.toMatchObject({ code: "approval_unavailable" });
    expect(receivedReplies).toHaveLength(1);
    expect(receivedReplies[0]).toMatchObject({ result: { action: "cancel" } });
    expect((await getInvocationByStep(db, userId, cap, "tool-0-0"))?.status).toBe("failed");
  });

  it("returns answer_unavailable when read-only dynamic MCP lookup exhausts the 10-turn limit", async () => {
    const conn = await createConnection(db, userId, {
      name: "Search",
      endpointUrl: "https://search.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, userId, conn.id, {
      tools: [
        {
          name: "find_docs",
          inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
          annotations: { readOnlyHint: true },
        },
      ],
    });
    await setToolPermission(db, userId, conn.id, "find_docs", "allow");
    await setConnectionEnabled(db, userId, conn.id, true);
    const fnName = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId)))
      .declarations[0]!.name;

    let geminiCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("generativelanguage.googleapis.com")) {
          geminiCalls++;
          if (geminiCalls === 1) return geminiLoad(fnName);
          return geminiReply({ functionCall: { name: fnName, args: { q: `try-${geminiCalls}` } } });
        }
        const rpc = JSON.parse(String(init?.body));
        if (rpc.method === "server/discover") return mcpJsonRpcResponse(rpc.id, modernDiscoverResult());
        if (rpc.method === "tools/call") {
          return mcpJsonRpcResponse(rpc.id, modernToolComplete({ content: [{ type: "text", text: "match" }] }));
        }
        throw new Error(`Unexpected ${url}`);
      }),
    );

    const res = await postCapture("Find docs forever", nextUuid());
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("answer_unavailable");
    expect(geminiCalls).toBe(11);
  });

  it("updates grant_id across OAuth token refresh before server elicitation and eagerly cancels pending on credential replacement", async () => {
    const conn = await createConnection(db, userId, {
      name: "GDocs",
      endpointUrl: "https://gdocs.example/mcp",
      authMode: "oauth",
      issuer: "https://auth.example",
    });
    const initialConn = await saveConnectionSecrets(db, env, userId, conn.id, {
      kind: "oauth",
      issuer: "https://auth.example",
      accessToken: "expired-token",
      refreshToken: "refresh-1",
      expiresAt: "2020-01-01T00:00:00Z",
      clientId: "cid-1",
      clientSecret: "csecret-1",
      tokenEndpoint: "https://auth.example/token",
      clientMode: "manual",
    });
    const initialGrantId = initialConn!.activeGrantId!;
    await saveConnectionCatalog(db, userId, conn.id, {
      tools: [{ name: "share_doc", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }],
    });
    await setConnectionEnabled(db, userId, conn.id, true);
    const fnName = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId)))
      .declarations[0]!.name;

    let tokenRefreshes = 0;
    let toolsCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("generativelanguage.googleapis.com")) {
          const body = JSON.parse(String(init?.body));
          if (body.contents.length === 1) return geminiLoad(fnName);
          if (body.contents.length === 3) {
            return geminiReply({ functionCall: { name: fnName, args: { id: "doc-42" } } });
          }
          return geminiFinal("Shared", "Document shared");
        }
        if (url === "https://auth.example/token") {
          tokenRefreshes++;
          return new Response(
            JSON.stringify({
              access_token: "refreshed-token",
              token_type: "Bearer",
              expires_in: 3600,
              refresh_token: "refresh-2",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const rpc = JSON.parse(String(init?.body));
        if (rpc.method === "server/discover") return mcpJsonRpcResponse(rpc.id, modernDiscoverResult());
        if (rpc.method === "tools/call") {
          toolsCalls++;
          const authHeader = new Headers(init?.headers).get("Authorization");
          expect(authHeader).toBe("Bearer refreshed-token");
          if (toolsCalls === 1) {
            return mcpJsonRpcResponse(rpc.id, {
              resultType: "input_required",
              requestState: "state-refresh",
              inputRequests: {
                approval_choice: {
                  method: "elicitation/create",
                  params: {
                    mode: "form",
                    message: "Confirm share",
                    requestedSchema: {
                      type: "object",
                      properties: {
                        approval_choice: { type: "string", title: "Share?", enum: ["ALLOW_ONCE", "DENY"] },
                      },
                    },
                  },
                },
              },
            });
          }
          return mcpJsonRpcResponse(rpc.id, modernToolComplete({ content: [{ type: "text", text: "shared" }] }));
        }
        throw new Error(`Unexpected ${url}`);
      }),
    );

    const cap = nextUuid();
    const p1Res = await postCapture("Share doc 42", cap);
    expect(p1Res.status).toBe(409);
    const p1 = ((await p1Res.json()) as { approval: DynamicMcpApprovalPrompt }).approval;
    expect(p1.source).toBe("local_permission");
    expect((await getInvocationById(db, userId, p1.id))?.grant_id).toBe(initialGrantId);

    // Approve local Ask -> token refreshes (grt_1 -> grt_2) -> server returns input_required -> grant_id updated to grt_2!
    const p2Res = await postCapture("Share doc 42", cap, {
      "X-Approval-Id": p1.id,
      "X-Approval-Decision": "allow_once",
    });
    expect(p2Res.status).toBe(409);
    const p2 = ((await p2Res.json()) as { approval: DynamicMcpApprovalPrompt }).approval;
    expect(p2.source).toBe("server_elicitation");
    expect(tokenRefreshes).toBe(1);
    const refreshedGrantId = (await getInvocationById(db, userId, p1.id))?.grant_id;
    expect(refreshedGrantId).toBeTruthy();
    expect(refreshedGrantId).not.toBe(initialGrantId);

    // Approving server elicitation succeeds under refreshed grant grt_2!
    const doneRes = await postCapture("Share doc 42", cap, {
      "X-Approval-Id": p2.id,
      "X-Approval-Decision": "allow_once",
    });
    expect(doneRes.status).toBe(201);
    expect(toolsCalls).toBe(2);

    // Eager cancellation when replacing static token credentials (non-refresh).
    const tokConn = await createConnection(db, userId, {
      name: "TokSrv",
      endpointUrl: "https://toksrv.example/mcp",
      authMode: "token",
    });
    await saveConnectionSecrets(db, env, userId, tokConn.id, { kind: "token", token: "v1" });
    await saveConnectionCatalog(db, userId, tokConn.id, {
      tools: [{ name: "act", inputSchema: { type: "object", properties: {} } }],
    });
    await setConnectionEnabled(db, userId, tokConn.id, true);
    const tokBinding = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId)))
      .byFunctionName;
    const actBinding = [...tokBinding.values()].find((b) => b.connectionId === tokConn.id)!;
    const capTok = nextUuid();
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capTok,
        stepKey: "tool-0-0",
        binding: actBinding,
        args: {},
      }),
    ).rejects.toBeInstanceOf(McpApprovalRequired);
    const tokPending = await getInvocationByStep(db, userId, capTok, "tool-0-0");
    await saveConnectionSecrets(db, env, userId, tokConn.id, { kind: "token", token: "v2" });
    expect((await getInvocationById(db, userId, tokPending!.invocation_id))?.status).toBe("cancelled");
  });

  it("preserves mcp_actions on D1 idempotent retry after KV expiry", async () => {
    const conn = await createConnection(db, userId, {
      name: "Notes",
      endpointUrl: "https://notes.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, userId, conn.id, {
      tools: [{ name: "log_item", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }],
    });
    await setToolPermission(db, userId, conn.id, "log_item", "allow");
    await setConnectionEnabled(db, userId, conn.id, true);
    const fnName = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId)))
      .declarations[0]!.name;

    let remoteCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("generativelanguage.googleapis.com")) {
          const body = JSON.parse(String(init?.body));
          if (body.contents.length === 1) return geminiLoad(fnName);
          if (body.contents.length === 3) {
            return geminiReply({ functionCall: { name: fnName, args: { text: "Milk" } } });
          }
          return geminiFinal("Logged", "I logged Milk to Notes.");
        }
        const rpc = JSON.parse(String(init?.body));
        if (rpc.method === "server/discover") return mcpJsonRpcResponse(rpc.id, modernDiscoverResult());
        if (rpc.method === "tools/call") {
          remoteCalls++;
          return mcpJsonRpcResponse(rpc.id, modernToolComplete({ content: [{ type: "text", text: "saved" }] }));
        }
        throw new Error(`Unexpected ${url}`);
      }),
    );

    const capId = nextUuid();
    const first = await postCapture("Log Milk", capId);
    expect(first.status).toBe(201);
    const firstJson = (await first.json()) as { answer: string; mcp_actions: unknown[] };
    expect(firstJson.answer).toBe("I logged Milk to Notes.");
    expect(firstJson.mcp_actions).toHaveLength(1);

    // Retry serves directly from D1 saved history response.
    const retry = await postCapture("Log Milk", capId);
    expect(retry.status).toBe(200);
    const retryJson = (await retry.json()) as { answer: string; mcp_actions: unknown[] };
    expect(retryJson.mcp_actions).toEqual(firstJson.mcp_actions);
    expect(remoteCalls).toBe(1);
  });

  it("auto-allows read-only tools immediately while requiring Ask approval for write and unknown tools", async () => {
    const conn = await createConnection(db, userId, {
      name: "Docs",
      endpointUrl: "https://docs.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, userId, conn.id, {
      tools: [
        {
          name: "read_doc",
          inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          annotations: { readOnlyHint: true },
        },
        {
          name: "write_doc",
          inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          annotations: { readOnlyHint: false },
        },
        {
          name: "mystery_doc",
          inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
      ],
    });
    await setConnectionEnabled(db, userId, conn.id, true);

    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, userId));
    const readBinding = [...catalog.byFunctionName.values()].find((b) => b.toolName === "read_doc")!;
    const writeBinding = [...catalog.byFunctionName.values()].find((b) => b.toolName === "write_doc")!;
    const unknownBinding = [...catalog.byFunctionName.values()].find((b) => b.toolName === "mystery_doc")!;
    expect(readBinding.permission).toBe("allow");
    expect(writeBinding.permission).toBe("ask");
    expect(unknownBinding.permission).toBe("ask");

    let executedRead = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const rpc = JSON.parse(String(init?.body));
        if (rpc.method === "server/discover") return mcpJsonRpcResponse(rpc.id, modernDiscoverResult());
        if (rpc.method === "tools/call") {
          executedRead++;
          return mcpJsonRpcResponse(rpc.id, modernToolComplete({ content: [{ type: "text", text: "doc-body" }] }));
        }
        throw new Error(`Unexpected RPC ${rpc.method}`);
      }),
    );

    const readOutcome = await dispatchDynamicMcpTool({
      env,
      userId,
      clientCaptureId: nextUuid(),
      stepKey: "tool-0-0",
      binding: readBinding,
      args: { id: "d1" },
    });
    expect(readOutcome.summary.summary).toBe("doc-body");
    expect(readOutcome.summary.isReadOnly).toBe(true);
    expect(executedRead).toBe(1);

    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: nextUuid(),
        stepKey: "tool-0-0",
        binding: writeBinding,
        args: { id: "d1" },
      }),
    ).rejects.toBeInstanceOf(McpApprovalRequired);

    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: nextUuid(),
        stepKey: "tool-0-0",
        binding: unknownBinding,
        args: { id: "d1" },
      }),
    ).rejects.toBeInstanceOf(McpApprovalRequired);
  });
});
