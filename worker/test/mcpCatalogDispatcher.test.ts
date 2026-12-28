import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { runCaptureAgent } from "../src/agent";
import { sha256Hex } from "../src/auth";
import { McpClientError } from "../src/mcpClient";
import { McpApprovalRequired, dispatchDynamicMcpTool } from "../src/integrations/dispatcher";
import { getInvocationById, getInvocationByStep, hasApprovalForCapture } from "../src/integrations/journal";
import {
  createConnection,
  createMcpOAuthTransaction,
  createOAuthProfile,
  deleteConnection,
  isGrantRotation,
  listConnectionTools,
  listEnabledCatalogToolsForUser,
  revokeConnectionGrant,
  saveConnectionCatalog,
  saveConnectionSecrets,
  setConnectionEnabled,
  setToolPermission,
  updateConnection,
  updateOAuthProfile,
} from "../src/integrations/registry";
import {
  MAX_DESCRIPTION_CHARS,
  MAX_SCHEMA_BYTES,
  MAX_SCHEMA_NODES,
  buildDynamicToolCatalog,
  buildGeminiFunctionName,
  buildRedactedApprovalPreview,
  formatBoundedToolResult,
  sanitizeMcpInputSchemaForGemini,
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

async function findToolId(connectionId: string, toolName: string): Promise<string> {
  const tools = await listConnectionTools(db, env, userId, connectionId);
  const found = tools.find((t) => t.toolName === toolName);
  if (!found) {
    throw new Error(`Tool "${toolName}" not found on connection ${connectionId}`);
  }
  return found.toolId;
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
    const connA = await createConnection(db, env, userId, {
      name: "GitHub",
      endpointUrl: "https://mcp-a.example/mcp",
      authMode: "none",
    });
    const connB = await createConnection(db, env, userId, {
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
    await saveConnectionCatalog(db, env, userId, connA.id, {
      tools: [{ name: "search_issues", description: "Search A", inputSchema: schema }],
    });
    await saveConnectionCatalog(db, env, userId, connB.id, {
      tools: [{ name: "search_issues", description: "Search B", inputSchema: schema }],
    });
    await setConnectionEnabled(db, env, userId, connA.id, true);
    await setConnectionEnabled(db, env, userId, connB.id, true);

    const rows = await listEnabledCatalogToolsForUser(db, env, userId);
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

  it("emits parametersJsonSchema for supported JSON Schema constructs and excludes invalid schemas with clear diagnostics", async () => {
    const conn = await createConnection(db, env, userId, {
      name: "DiagServer",
      endpointUrl: "https://diag.example/mcp",
      authMode: "none",
    });
    const validNestedSchema = {
      type: "object",
      $defs: {
        tag: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      },
      properties: {
        name: { type: "string", nullable: true },
        count: { type: "integer" },
        score: { type: "number" },
        active: { type: "boolean" },
        mode: { type: "string", enum: ["fast", "deep"] },
        tags: { type: "array", items: { $ref: "#/$defs/tag" } },
      },
      required: ["count", "tags"],
    };
    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [
        {
          name: "valid_nested",
          description: "Nested schema",
          inputSchema: validNestedSchema,
        },
        {
          name: "valid_oneof",
          inputSchema: { type: "object", properties: { x: { oneOf: [{ type: "string" }, { type: "number" }] } } },
        },
        {
          name: "valid_anyof",
          inputSchema: { type: "object", properties: { x: { anyOf: [{ type: "string" }, { type: "boolean" }] } } },
        },
        {
          name: "valid_allof",
          inputSchema: { type: "object", properties: { x: { allOf: [{ type: "object", properties: { a: { type: "string" } } }] } } },
        },
        {
          name: "valid_union",
          inputSchema: { type: "object", properties: { val: { type: ["string", "number"] } } },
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
          name: "bad_unresolved_ref",
          inputSchema: { type: "object", properties: { miss: { $ref: "#/$defs/does_not_exist" } } },
        },
        {
          name: "bad_root_type",
          inputSchema: { type: "string" },
        },
        {
          name: "bad_root_oneof",
          inputSchema: { oneOf: [{ type: "object", properties: { a: { type: "string" } } }] },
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
                                properties: {
                                  f: {
                                    type: "object",
                                    properties: {
                                      g: {
                                        type: "object",
                                        properties: { h: { type: "object", properties: { i: { type: "string" } } } },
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
              },
            },
          },
        },
      ],
    });
    await setConnectionEnabled(db, env, userId, conn.id, true);

    const rows = await listEnabledCatalogToolsForUser(db, env, userId);
    const catalog = await buildDynamicToolCatalog(rows);
    expect(catalog.declarations).toHaveLength(5);
    for (const decl of catalog.declarations) {
      expect(decl.parameters).toBeUndefined();
      expect(decl.parametersJsonSchema).toBeDefined();
    }
    const validDecl = catalog.declarations.find((d) =>
      catalog.byFunctionName.get(d.name)?.toolName === "valid_nested"
    )!;
    const validProps = validDecl.parametersJsonSchema.properties as Record<string, Record<string, unknown>>;
    expect(validProps.name).toEqual({ type: ["string", "null"] });
    expect((validProps.tags!.items as Record<string, unknown>).$ref).toBe("#/$defs/tag");
    expect(validDecl.description).toContain("Untrusted description");

    // Original binding.inputSchema is NEVER mutated (retains OpenAPI nullable: true).
    const binding = catalog.byFunctionName.get(validDecl.name)!;
    expect((binding.inputSchema.properties as Record<string, Record<string, unknown>>).name!.nullable).toBe(true);
    expect((binding.inputSchema.properties as Record<string, Record<string, unknown>>).name!.type).toBe("string");

    const reasons = new Map(catalog.diagnostics.map((d) => [d.toolName, d.reason]));
    expect(reasons.get("bad_circular")).toBe("circular_ref");
    expect(reasons.get("bad_external_ref")).toBe("external_ref_unsupported");
    expect(reasons.get("bad_unresolved_ref")).toBe("unresolved_ref");
    expect(reasons.get("bad_root_type")).toBe("unsupported_root_schema");
    expect(reasons.get("bad_root_oneof")).toBe("unsupported_root_schema");
    expect(reasons.get("bad_depth")).toBe("max_depth_exceeded");

    // Dynamic catalog cap produces catalog_limit_exceeded diagnostic.
    const capped = await buildDynamicToolCatalog(rows, 0);
    expect(capped.declarations).toHaveLength(0);
    expect(capped.diagnostics.some((d) => d.reason === "catalog_limit_exceeded")).toBe(true);
  });

  it("sanitizes JSON Schema 2020-12 constructs, normalizes nullable, strips unsafe keys, and enforces bounds", () => {
    // 1. Empty root normalizes cleanly.
    expect(sanitizeMcpInputSchemaForGemini({})).toEqual({
      ok: true,
      value: { type: "object", properties: {} },
    });

    // 2. Root with properties and no type gets type: "object".
    expect(sanitizeMcpInputSchemaForGemini({ properties: { q: { type: "string" } } })).toEqual({
      ok: true,
      value: { type: "object", properties: { q: { type: "string" } } },
    });

    // 3. Tavily-style property anyOf + null, non-string enums, tuples, prefixItems, boolean schemas, maps, combinators.
    const richSchema: Record<string, unknown> = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "https://example.com/tool.json",
      $anchor: "root",
      $dynamicAnchor: "dyn",
      $vocabulary: { "https://json-schema.org/draft/2020-12/vocab/core": true },
      $comment: "internal note",
      type: "object",
      title: `  Title\u0000\nwith\tcontrols ${"x".repeat(MAX_DESCRIPTION_CHARS + 20)}`,
      description: `  Root\u0007desc ${"y".repeat(MAX_DESCRIPTION_CHARS + 20)}`,
      $defs: {
        filter: {
          type: "object",
          title: "Filter\u0001Title",
          description: "Filter\u0002Desc",
          properties: {
            k: { type: "string", const: "exact", minLength: 1, maxLength: 10 },
          },
        },
        count: { type: "integer" },
        chained: { $ref: "#/$defs/filter" },
      },
      definitions: {
        legacy: { type: "string", description: "Legacy\u000bDef" },
      },
      properties: {
        topic: {
          anyOf: [{ type: "string", enum: ["general", "news", "finance"] }, { type: "null" }],
          default: null,
        },
        priority: { type: "integer", enum: [1, 2, 3], minimum: 1, maximum: 3 },
        flag: { type: "boolean", enum: [true, false] },
        mixed: { enum: ["auto", 1, false, null, { a: 1 }] },
        pair: {
          type: "array",
          prefixItems: [{ type: "string", description: "First\u000cItem" }, { type: "number", exclusiveMinimum: 0 }],
          items: false,
          minItems: 2,
          maxItems: 2,
          uniqueItems: true,
        },
        draft7Tuple: {
          type: "array",
          items: [{ type: "string" }, { type: "integer", multipleOf: 2 }],
        },
        scores: {
          type: "object",
          additionalProperties: { type: "number", description: "Map\u000dVal" },
          patternProperties: { "^x_": { type: "string", title: "Pat\u000eTitle" } },
          propertyNames: { minLength: 1, description: "Prop\u000fName" },
          minProperties: 1,
          maxProperties: 5,
        },
        cond: {
          if: { properties: { mode: { const: "a" } }, description: "If\u0001" },
          then: { required: ["x"], description: "Then\u0002" },
          else: { not: { required: ["y"], description: "Not\u0003" }, description: "Else\u0004" },
          allOf: [{ type: "object", description: "All\u0005" }],
          oneOf: [{ type: "object", required: ["a"], description: "One\u0006" }],
          dependentRequired: { a: ["b"] },
          dependentSchemas: { a: { properties: { b: { type: "string", description: "Dep\u0007" } } } },
          dependencies: { c: ["d"], e: { properties: { f: { type: "string", description: "LegacyDep\u0008" } } } },
          contains: { type: "number", description: "Contains\u000b" },
          minContains: 1,
          maxContains: 3,
          unevaluatedProperties: false,
          unevaluatedItems: false,
        },
        withRefSibling: {
          $ref: "#/$defs/count",
          description: "Ref\u0000Desc",
          minimum: 0,
        },
        nullableString: { type: "string", nullable: true, enum: ["a", "b"] },
        nullableUnion: { type: ["integer", "string"], nullable: true },
        nullableRef: { $ref: "#/$defs/filter", nullable: true, description: "Optional filter", minimum: 0 },
        nullableAnyOf: { anyOf: [{ type: "string" }, { type: "number" }], nullable: true },
        nullableOneOf: { oneOf: [{ type: "string" }, { type: "boolean" }], nullable: true },
        nullableAny: { nullable: true, description: "Any nullable" },
        redundantTypeAnyOf: {
          type: ["string", "null"],
          anyOf: [{ type: "string" }, { type: "null" }],
        },
        redundantTypeNullableAnyOf: {
          type: "string",
          nullable: true,
          anyOf: [{ type: "string" }, { type: "null" }],
        },
        objectConstraintAnyOf: {
          type: "object",
          properties: { a: { type: "string" }, b: { type: "string" } },
          anyOf: [{ required: ["a"] }, { required: ["b"] }],
        },
        // Literal properties named "description", "title", "nullable" must NOT be mangled.
        description: { type: "string", description: "Item description" },
        title: { type: "string" },
        nullable: { type: "boolean" },
      },
    };
    const snapshot = structuredClone(richSchema);
    const res = sanitizeMcpInputSchemaForGemini(richSchema);
    expect(res.ok).toBe(true);
    expect(richSchema).toEqual(snapshot);
    if (!res.ok) return;

    const out = res.value;
    // Meta keywords stripped.
    for (const meta of ["$schema", "$id", "$anchor", "$dynamicAnchor", "$vocabulary", "$comment"]) {
      expect(Object.hasOwn(out, meta)).toBe(false);
    }
    // Root title/description sanitized and truncated.
    expect(String(out.title).length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
    expect(String(out.title)).not.toMatch(/[\u0000-\u001f]/);
    expect(String(out.description).length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
    expect(String(out.description)).not.toMatch(/[\u0000-\u001f]/);

    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.priority!.enum).toEqual([1, 2, 3]);
    expect(props.flag!.enum).toEqual([true, false]);
    expect(props.mixed!.enum).toEqual(["auto", 1, false, null, { a: 1 }]);
    expect(props.pair!.items).toBe(false);
    expect((props.pair!.prefixItems as Record<string, unknown>[])[0]!.description).toBe("First Item");
    expect(Array.isArray(props.draft7Tuple!.items)).toBe(true);
    expect((props.scores!.additionalProperties as Record<string, unknown>).description).toBe("Map Val");
    expect((props.scores!.propertyNames as Record<string, unknown>).description).toBe("Prop Name");
    expect(props.withRefSibling).toEqual({ $ref: "#/$defs/count", description: "Ref Desc", minimum: 0 });
    expect(props.nullableString).toEqual({ type: ["string", "null"], enum: ["a", "b", null] });
    expect(props.nullableUnion).toEqual({ type: ["integer", "string", "null"] });
    expect(props.nullableRef).toEqual({
      description: "Optional filter",
      anyOf: [{ $ref: "#/$defs/filter", minimum: 0 }, { type: "null" }],
    });
    expect(props.nullableAnyOf).toEqual({ anyOf: [{ type: "string" }, { type: "number" }, { type: "null" }] });
    expect(props.nullableOneOf).toEqual({ oneOf: [{ type: "string" }, { type: "boolean" }, { type: "null" }] });
    expect(props.nullableAny).toEqual({ description: "Any nullable" });
    expect(props.redundantTypeAnyOf).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
    expect(props.redundantTypeNullableAnyOf).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
    expect(props.objectConstraintAnyOf!.type).toBe("object");
    expect(props.description).toEqual({ type: "string", description: "Item description" });
    expect(props.title).toEqual({ type: "string" });
    expect(props.nullable).toEqual({ type: "boolean" });

    // Nested $defs/definitions/cond descriptions sanitized.
    const defs = out.$defs as Record<string, Record<string, unknown>>;
    expect(defs.filter!.title).toBe("Filter Title");
    expect(defs.filter!.description).toBe("Filter Desc");
    expect((out.definitions as Record<string, Record<string, unknown>>).legacy!.description).toBe("Legacy Def");
    const cond = props.cond!;
    expect((cond.if as Record<string, unknown>).description).toBe("If");
    expect((cond.then as Record<string, unknown>).description).toBe("Then");
    expect((cond.else as Record<string, unknown>).description).toBe("Else");
    expect(((cond.else as Record<string, unknown>).not as Record<string, unknown>).description).toBe("Not");
    expect((cond.contains as Record<string, unknown>).description).toBe("Contains");

    // 4. Prototype-pollution keys are stripped everywhere.
    const protoSchema = JSON.parse(
      '{"type":"object","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"properties":{"__proto__":{"type":"string"},"ok":{"type":"object","default":{"__proto__":{"x":1},"safe":true}}}}',
    ) as Record<string, unknown>;
    const protoRes = sanitizeMcpInputSchemaForGemini(protoSchema);
    expect(protoRes.ok).toBe(true);
    if (protoRes.ok) {
      expect(Object.hasOwn(protoRes.value, "__proto__")).toBe(false);
      expect(Object.hasOwn(protoRes.value, "constructor")).toBe(false);
      expect(Object.hasOwn(protoRes.value, "prototype")).toBe(false);
      const pProps = protoRes.value.properties as Record<string, Record<string, unknown>>;
      expect(Object.hasOwn(pProps, "__proto__")).toBe(false);
      expect(Object.hasOwn(pProps.ok!.default as Record<string, unknown>, "__proto__")).toBe(false);
      expect((pProps.ok!.default as Record<string, unknown>).safe).toBe(true);
    }

    // 5. Valid chained root $ref passes.
    expect(
      sanitizeMcpInputSchemaForGemini({
        $ref: "#/$defs/Alias",
        $defs: {
          Alias: { $ref: "#/$defs/Args" },
          Args: { type: "object", properties: { q: { type: "string" } } },
        },
      }).ok,
    ).toBe(true);

    // 6. Disjoint sibling type + anyOf/oneOf rejected.
    const disjoint = sanitizeMcpInputSchemaForGemini({
      type: "object",
      properties: { x: { type: "string", anyOf: [{ type: "integer" }] } },
    });
    expect(disjoint.ok).toBe(false);
    if (!disjoint.ok) expect(disjoint.failure.reason).toBe("invalid_schema_node");

    // 7. Root rejections.
    for (const badRoot of [
      { type: ["object", "null"] },
      { type: "array", items: { type: "string" } },
      { oneOf: [{ type: "object" }] },
      { $ref: "#/$defs/notObj", $defs: { notObj: { type: "string" } } },
    ]) {
      const r = sanitizeMcpInputSchemaForGemini(badRoot);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.failure.reason).toBe("unsupported_root_schema");
    }

    // 8. Unreferenced bad/circular $ref inside $defs is rejected.
    const unrefExt = sanitizeMcpInputSchemaForGemini({
      type: "object",
      $defs: { unused: { $ref: "https://evil.example/x.json" } },
      properties: { a: { type: "string" } },
    });
    expect(unrefExt.ok).toBe(false);
    if (!unrefExt.ok) expect(unrefExt.failure.reason).toBe("external_ref_unsupported");

    const unrefCycle = sanitizeMcpInputSchemaForGemini({
      type: "object",
      $defs: {
        a: { type: "object", properties: { b: { $ref: "#/$defs/b" } } },
        b: { type: "object", properties: { a: { $ref: "#/$defs/a" } } },
      },
      properties: { x: { type: "string" } },
    });
    expect(unrefCycle.ok).toBe(false);
    if (!unrefCycle.ok) expect(unrefCycle.failure.reason).toBe("circular_ref");

    // 9. $ref targeting prototype key is rejected.
    const protoRef = sanitizeMcpInputSchemaForGemini({
      type: "object",
      properties: { x: { $ref: "#/$defs/__proto__" } },
    });
    expect(protoRef.ok).toBe(false);
    if (!protoRef.ok) expect(protoRef.failure.reason).toBe("external_ref_unsupported");

    // 10. Node cap and serialized byte cap enforce schema_too_large.
    const manyProps: Record<string, unknown> = {};
    for (let i = 0; i < MAX_SCHEMA_NODES; i++) {
      manyProps[`p${i}`] = { type: "string" };
    }
    const tooManyNodes = sanitizeMcpInputSchemaForGemini({ type: "object", properties: manyProps });
    expect(tooManyNodes.ok).toBe(false);
    if (!tooManyNodes.ok) expect(tooManyNodes.failure.reason).toBe("schema_too_large");

    const hugeEnum = Array.from({ length: 120 }, (_, i) => `val_${i}_${"a".repeat(Math.ceil(MAX_SCHEMA_BYTES / 100))}`);
    const tooManyBytes = sanitizeMcpInputSchemaForGemini({
      type: "object",
      properties: { k: { type: "string", enum: hugeEnum } },
    });
    expect(tooManyBytes.ok).toBe(false);
    if (!tooManyBytes.ok) expect(tooManyBytes.failure.reason).toBe("schema_too_large");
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
      expect(sanitizeMcpInputSchemaForGemini(schemaWithPattern).ok).toBe(true);
      expect(validateMcpArguments(schemaWithPattern, { s: "anything" }).ok).toBe(true);
    }
    // JSON Schema 2020-12 keywords are accepted by parametersJsonSchema sanitization.
    expect(
      sanitizeMcpInputSchemaForGemini({
        type: "object",
        properties: {
          x: {
            type: "array",
            prefixItems: [{ type: "string" }],
            items: { type: "string" },
            contains: { type: "string" },
            unevaluatedItems: false,
          },
          obj: {
            type: "object",
            dependentRequired: { a: ["b"] },
            unevaluatedProperties: false,
            propertyNames: { minLength: 1 },
          },
        },
      }).ok,
    ).toBe(true);
    // 2020-12 $ref validation siblings are allowed by sanitization and co-evaluated in WKR-091.
    const refSiblingSchema = {
      type: "object",
      $defs: { count: { type: "integer" } },
      properties: { n: { $ref: "#/$defs/count", minimum: 1 } },
    };
    expect(sanitizeMcpInputSchemaForGemini(refSiblingSchema).ok).toBe(true);
    expect(validateMcpArguments(refSiblingSchema, { n: 5 }).ok).toBe(true);
    expect(validateMcpArguments(refSiblingSchema, { n: 0 }).ok).toBe(false);
    expect(validateMcpArguments(refSiblingSchema, { n: 2.5 }).ok).toBe(false);
    // Annotation siblings like readOnly/deprecated alongside $ref (used by Google Tasks MCP) are accepted.
    const refAnnotationSchema = {
      type: "object",
      $defs: { attachment: { type: "object", properties: { url: { type: "string" } } } },
      properties: {
        source: { $ref: "#/$defs/attachment", description: "Output only", readOnly: true },
        legacy: { $ref: "#/$defs/attachment", deprecated: true },
      },
    };
    expect(sanitizeMcpInputSchemaForGemini(refAnnotationSchema).ok).toBe(true);
    expect(validateMcpArguments(refAnnotationSchema, { source: { url: "https://example.com" } }).ok).toBe(true);
    // Nullable enum alignment across sanitization and validation.
    const nullableEnumCases: Array<{
      schema: Record<string, unknown>;
      expectedEnum: unknown[];
    }> = [
      {
        schema: { type: "object", properties: { v: { type: ["string", "null"], enum: ["a", "b", null] } } },
        expectedEnum: ["a", "b", null],
      },
      {
        schema: { type: "object", properties: { v: { type: "string", nullable: true, enum: ["a", "b"] } } },
        expectedEnum: ["a", "b", null],
      },
      {
        schema: { type: "object", properties: { v: { type: ["string", "null"], enum: ["a", "b"] } } },
        expectedEnum: ["a", "b"],
      },
    ];
    for (const { schema: enumSchema, expectedEnum } of nullableEnumCases) {
      const sanitized = sanitizeMcpInputSchemaForGemini(enumSchema);
      expect(sanitized.ok).toBe(true);
      if (sanitized.ok) {
        const vSchema = (sanitized.value.properties as Record<string, Record<string, unknown>>).v!;
        expect(vSchema.type).toEqual(["string", "null"]);
        expect(vSchema.nullable).toBeUndefined();
        expect(vSchema.enum).toEqual(expectedEnum);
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

  it("validates JSON Schema 2020-12 boolean schemas, combinators, arrays, dependencies, and step budgets", () => {
    // Boolean schemas in properties and items.
    const boolSchema = {
      type: "object",
      properties: {
        allowed: true,
        forbidden: false,
        emptyOnly: { type: "array", items: false },
      },
    };
    expect(validateMcpArguments(boolSchema, { allowed: "anything", emptyOnly: [] }).ok).toBe(true);
    expect(validateMcpArguments(boolSchema, { allowed: 123 }).ok).toBe(true);
    expect(validateMcpArguments(boolSchema, { forbidden: 1 }).ok).toBe(false);
    expect(validateMcpArguments(boolSchema, { emptyOnly: ["x"] }).ok).toBe(false);

    // $ref sibling co-evaluation + $ref to boolean schema + nullable $ref.
    const refSchema = {
      type: "object",
      $defs: {
        count: { type: "integer", maximum: 10 },
        never: false,
        always: true,
        str: { type: "string", minLength: 2 },
      },
      properties: {
        n: { $ref: "#/$defs/count", minimum: 5 },
        blocked: { $ref: "#/$defs/never" },
        free: { $ref: "#/$defs/always" },
        optStr: { $ref: "#/$defs/str", nullable: true },
        narrowStr: { $ref: "#/$defs/str", type: ["string", "null"] },
      },
    };
    expect(validateMcpArguments(refSchema, { n: 5, free: { any: true }, optStr: null, narrowStr: "hi" }).ok).toBe(true);
    expect(validateMcpArguments(refSchema, { n: 10 }).ok).toBe(true);
    expect(validateMcpArguments(refSchema, { n: 4 }).ok).toBe(false);
    expect(validateMcpArguments(refSchema, { n: 11 }).ok).toBe(false);
    expect(validateMcpArguments(refSchema, { n: 5.5 }).ok).toBe(false);
    expect(validateMcpArguments(refSchema, { blocked: "x" }).ok).toBe(false);
    expect(validateMcpArguments(refSchema, { narrowStr: null }).ok).toBe(false);

    // Prototype-safe $ref and Object.hasOwn checks.
    const protoRefSchema = {
      type: "object",
      $defs: { ok: { type: "string" } },
      properties: {
        bad: { $ref: "#/$defs/__proto__" },
        ctor: { $ref: "#/$defs/constructor" },
      },
      required: ["toString"],
    };
    expect(validateMcpArguments(protoRefSchema, { bad: "x" }).ok).toBe(false);
    expect(validateMcpArguments(protoRefSchema, { ctor: "x" }).ok).toBe(false);
    expect(validateMcpArguments(protoRefSchema, {}).ok).toBe(false);
    expect(validateMcpArguments(protoRefSchema, { toString: "own" }).ok).toBe(true);

    // Circular $ref is rejected cleanly without infinite recursion.
    const circularRefSchema = {
      type: "object",
      $defs: {
        a: { $ref: "#/$defs/b" },
        b: { $ref: "#/$defs/a" },
      },
      properties: { x: { $ref: "#/$defs/a" } },
    };
    expect(validateMcpArguments(circularRefSchema, { x: 1 }).ok).toBe(false);

    // Combinators: allOf, anyOf (including Tavily-style enum-or-null), oneOf, not, if/then/else.
    const combinatorSchema = {
      type: "object",
      properties: {
        bounded: {
          type: "integer",
          allOf: [{ minimum: 10 }, { maximum: 20 }],
        },
        topic: {
          anyOf: [{ type: "string", enum: ["general", "news"] }, { type: "null" }],
        },
        exactOne: {
          oneOf: [
            { type: "integer", multipleOf: 2 },
            { type: "integer", multipleOf: 3 },
          ],
        },
        notAdmin: {
          type: "string",
          not: { const: "admin" },
        },
        cond: {
          type: "object",
          if: { properties: { kind: { const: "range" } }, required: ["kind"] },
          then: { required: ["min", "max"] },
          else: { required: ["value"] },
        },
      },
    };
    expect(
      validateMcpArguments(combinatorSchema, {
        bounded: 15,
        topic: "news",
        exactOne: 4,
        notAdmin: "member",
        cond: { kind: "range", min: 1, max: 5 },
      }).ok,
    ).toBe(true);
    expect(validateMcpArguments(combinatorSchema, { topic: null }).ok).toBe(true);
    expect(validateMcpArguments(combinatorSchema, { topic: "sports" }).ok).toBe(false);
    // allOf must still run even after type-branch handling (integer check must not early-return).
    expect(validateMcpArguments(combinatorSchema, { bounded: 5 }).ok).toBe(false);
    expect(validateMcpArguments(combinatorSchema, { bounded: 25 }).ok).toBe(false);
    // oneOf: 0 matches (5), 1 match (4, 9), 2 matches (6).
    expect(validateMcpArguments(combinatorSchema, { exactOne: 5 }).ok).toBe(false);
    expect(validateMcpArguments(combinatorSchema, { exactOne: 9 }).ok).toBe(true);
    expect(validateMcpArguments(combinatorSchema, { exactOne: 6 }).ok).toBe(false);
    // not must run even after string type-branch handling.
    expect(validateMcpArguments(combinatorSchema, { notAdmin: "admin" }).ok).toBe(false);
    // if/then/else.
    expect(validateMcpArguments(combinatorSchema, { cond: { kind: "range", min: 1 } }).ok).toBe(false);
    expect(validateMcpArguments(combinatorSchema, { cond: { kind: "single", value: 42 } }).ok).toBe(true);
    expect(validateMcpArguments(combinatorSchema, { cond: { kind: "single" } }).ok).toBe(false);

    // Arrays: prefixItems + items: false / Schema, draft-07 tuple items + additionalItems: false.
    const arraySchema = {
      type: "object",
      properties: {
        pair: {
          type: "array",
          prefixItems: [{ type: "string" }, { type: "integer" }],
          items: false,
        },
        headAndNums: {
          type: "array",
          prefixItems: [{ type: "string" }],
          items: { type: "number", minimum: 0 },
        },
        legacyTuple: {
          type: "array",
          items: [{ type: "boolean" }, { type: "string" }],
          additionalItems: false,
        },
        withContains: {
          type: "array",
          contains: { type: "integer", minimum: 10 },
          minContains: 2,
          maxContains: 3,
        },
        defaultContains: {
          type: "array",
          contains: { type: "string" },
        },
      },
    };
    expect(validateMcpArguments(arraySchema, { pair: ["a", 1] }).ok).toBe(true);
    expect(validateMcpArguments(arraySchema, { pair: ["a", 1, "extra"] }).ok).toBe(false);
    expect(validateMcpArguments(arraySchema, { pair: [123, 1] }).ok).toBe(false);
    expect(validateMcpArguments(arraySchema, { headAndNums: ["tag", 1, 2.5] }).ok).toBe(true);
    expect(validateMcpArguments(arraySchema, { headAndNums: ["tag", -1] }).ok).toBe(false);
    expect(validateMcpArguments(arraySchema, { legacyTuple: [true, "ok"] }).ok).toBe(true);
    expect(validateMcpArguments(arraySchema, { legacyTuple: [true, "ok", 9] }).ok).toBe(false);
    expect(validateMcpArguments(arraySchema, { withContains: [1, 10, 12] }).ok).toBe(true);
    expect(validateMcpArguments(arraySchema, { withContains: [1, 10] }).ok).toBe(false);
    expect(validateMcpArguments(arraySchema, { withContains: [10, 11, 12, 13] }).ok).toBe(false);
    expect(validateMcpArguments(arraySchema, { defaultContains: [1, "ok"] }).ok).toBe(true);
    expect(validateMcpArguments(arraySchema, { defaultContains: [1, 2] }).ok).toBe(false);

    // Objects: dependentRequired, dependentSchemas, dependencies, propertyNames.
    const depSchema = {
      type: "object",
      properties: {
        a: { type: "string" },
        b: { type: "string" },
        c: { type: "integer" },
        d: { type: "integer" },
      },
      dependentRequired: { a: ["b"] },
      dependentSchemas: {
        c: {
          properties: { c: { minimum: 10 }, d: { type: "integer" } },
          required: ["d"],
        },
      },
      propertyNames: { minLength: 1, maxLength: 5, pattern: "^[a-z]+$" },
    };
    expect(validateMcpArguments(depSchema, { a: "x", b: "y" }).ok).toBe(true);
    expect(validateMcpArguments(depSchema, { a: "x" }).ok).toBe(false);
    expect(validateMcpArguments(depSchema, { c: 12, d: 1 }).ok).toBe(true);
    expect(validateMcpArguments(depSchema, { c: 12 }).ok).toBe(false);
    expect(validateMcpArguments(depSchema, { c: 5, d: 1 }).ok).toBe(false);
    // propertyNames enforces minLength/maxLength while skipping regex `pattern`.
    expect(validateMcpArguments(depSchema, { toolongkey: 1 }).ok).toBe(false);
    expect(validateMcpArguments(depSchema, { "": 1 }).ok).toBe(false);
    expect(validateMcpArguments(depSchema, { A_1: 1 }).ok).toBe(true);

    // No false-positive rejection when additionalProperties: false is paired with
    // patternProperties, unevaluatedProperties, allOf, anyOf, or if/then.
    const deferCases: Array<{ schema: Record<string, unknown>; args: Record<string, unknown> }> = [
      {
        schema: {
          type: "object",
          properties: { known: { type: "string" } },
          patternProperties: { "^x_": { type: "number" } },
          additionalProperties: false,
        },
        args: { known: "ok", x_custom: 42 },
      },
      {
        schema: {
          type: "object",
          properties: { known: { type: "string" } },
          unevaluatedProperties: false,
          additionalProperties: false,
        },
        args: { known: "ok", extra: true },
      },
      {
        schema: {
          type: "object",
          properties: { a: { type: "string" } },
          allOf: [{ properties: { b: { type: "number" } } }],
          additionalProperties: false,
        },
        args: { a: "hi", b: 1 },
      },
      {
        schema: {
          type: "object",
          properties: { a: { type: "string" } },
          anyOf: [{ properties: { b: { type: "boolean" } } }],
          additionalProperties: false,
        },
        args: { a: "hi", b: true },
      },
      {
        schema: {
          type: "object",
          properties: { mode: { type: "string" } },
          if: { properties: { mode: { const: "ext" } } },
          then: { properties: { extVal: { type: "string" } } },
          additionalProperties: false,
        },
        args: { mode: "ext", extVal: "abc" },
      },
    ];
    for (const { schema: deferSchema, args: deferArgs } of deferCases) {
      expect(validateMcpArguments(deferSchema, deferArgs).ok).toBe(true);
    }
    // Known declared properties are still validated strictly even when additionalProperties is deferred.
    expect(
      validateMcpArguments(deferCases[0]!.schema, { known: 123, x_custom: 42 }).ok,
    ).toBe(false);

    // Step-budget cutoff on a small diamond-$ref DAG (<= max depth, > MAX_VALIDATION_STEPS) and large uniqueItems.
    const blowupSchema: Record<string, unknown> = {
      type: "object",
      $defs: {
        l3: { allOf: Array.from({ length: 15 }, () => ({ type: "integer", minimum: 0 })) },
        l2: { allOf: Array.from({ length: 15 }, () => ({ $ref: "#/$defs/l3" })) },
        l1: { allOf: Array.from({ length: 15 }, () => ({ $ref: "#/$defs/l2" })) },
      },
      properties: {
        v: { $ref: "#/$defs/l1" },
      },
    };
    const blowupResult = validateMcpArguments(blowupSchema, { v: 1 });
    expect(blowupResult.ok).toBe(false);
    if (!blowupResult.ok) {
      expect(blowupResult.errors).toHaveLength(1);
      expect(blowupResult.errors[0]).toContain("schema validation complexity limit exceeded");
    }

    const hugeUniqueResult = validateMcpArguments(
      { type: "object", properties: { arr: { type: "array", uniqueItems: true } } },
      { arr: Array.from({ length: 2_500 }, (_, i) => i) },
    );
    expect(hugeUniqueResult.ok).toBe(false);
    if (!hugeUniqueResult.ok) {
      expect(hugeUniqueResult.errors).toHaveLength(1);
      expect(hugeUniqueResult.errors[0]).toContain("schema validation complexity limit exceeded");
    }
  });

  it("enforces sanitizer and validator review-fix invariants", () => {
    // 1. Diamond $ref DAG inside schemaAllowsNull runs in linear time (no exponential blowup).
    const diamondDefs: Record<string, unknown> = { d24: { type: "string" } };
    for (let i = 23; i >= 0; i--) {
      diamondDefs[`d${i}`] = {
        anyOf: [{ $ref: `#/$defs/d${i + 1}` }, { $ref: `#/$defs/d${i + 1}` }],
      };
    }
    const diamondResult = sanitizeMcpInputSchemaForGemini({
      type: "object",
      $defs: diamondDefs,
      properties: { x: { $ref: "#/$defs/d0", nullable: true } },
    });
    // Height exceeds MAX_SCHEMA_DEPTH (8) cleanly and instantaneously.
    expect(diamondResult.ok).toBe(false);
    if (!diamondResult.ok) expect(diamondResult.failure.reason).toBe("max_depth_exceeded");

    // Shallow diamond DAG (height <= 8) passes and keeps nullable handling fast.
    const shallowDefs: Record<string, unknown> = {
      d3: { type: "string", nullable: true },
      d2: { anyOf: [{ $ref: "#/$defs/d3" }, { $ref: "#/$defs/d3" }] },
      d1: { anyOf: [{ $ref: "#/$defs/d2" }, { $ref: "#/$defs/d2" }] },
    };
    const shallowDiamond = sanitizeMcpInputSchemaForGemini({
      type: "object",
      $defs: shallowDefs,
      properties: { x: { $ref: "#/$defs/d1", nullable: true } },
    });
    expect(shallowDiamond.ok).toBe(true);
    if (shallowDiamond.ok) {
      // Because d3 has nullable: true, x does NOT get a redundant { type: "null" } wrapper.
      const props = shallowDiamond.value.properties as Record<string, Record<string, unknown>>;
      expect(props.x?.anyOf).toBeUndefined();
      expect(props.x?.$ref).toBe("#/$defs/d1");
    }

    // 2. Root nullable rejected; implicit object root checked before sibling combinators; root type preserved.
    expect(sanitizeMcpInputSchemaForGemini({ type: "object", nullable: true, properties: {} }).ok).toBe(false);
    expect(
      sanitizeMcpInputSchemaForGemini({
        properties: { a: { type: "string" } },
        anyOf: [{ type: "string" }],
      }).ok,
    ).toBe(false);
    const rootWithAnyOf = sanitizeMcpInputSchemaForGemini({
      type: "object",
      properties: { a: { type: "string" }, b: { type: "string" } },
      anyOf: [{ type: "object", required: ["a"] }, { type: "object", required: ["b"] }],
    });
    expect(rootWithAnyOf.ok).toBe(true);
    if (rootWithAnyOf.ok) {
      expect(rootWithAnyOf.value.type).toBe("object");
    }

    // 3. anyOf + conflicting oneOf caught even when anyOf matches parent type; $ref branch type conflict caught.
    expect(
      sanitizeMcpInputSchemaForGemini({
        type: "object",
        properties: {
          x: {
            type: "string",
            anyOf: [{ type: "string", minLength: 2 }],
            oneOf: [{ type: "integer" }],
          },
        },
      }).ok,
    ).toBe(false);
    expect(
      sanitizeMcpInputSchemaForGemini({
        type: "object",
        $defs: { Int: { type: "integer" } },
        properties: {
          x: { type: "string", anyOf: [{ $ref: "#/$defs/Int" }] },
        },
      }).ok,
    ).toBe(false);

    // 4. Compound nullable: true wraps the constraint node in anyOf with { type: "null" }.
    const compoundNullable = sanitizeMcpInputSchemaForGemini({
      type: "object",
      properties: {
        c: { const: "foo", nullable: true },
        a: { allOf: [{ type: "string", minLength: 2 }], nullable: true },
        tc: { type: "string", const: "bar", nullable: true },
      },
    });
    expect(compoundNullable.ok).toBe(true);
    if (compoundNullable.ok) {
      const props = compoundNullable.value.properties as Record<string, Record<string, unknown>>;
      expect(props.c).toEqual({ anyOf: [{ const: "foo" }, { type: "null" }] });
      expect(props.a).toEqual({ anyOf: [{ allOf: [{ type: "string", minLength: 2 }] }, { type: "null" }] });
      expect(props.tc).toEqual({ anyOf: [{ type: "string", const: "bar" }, { type: "null" }] });
    }

    // 5. additionalItems subschema is sanitized; $dynamicRef is rejected.
    const badAdditionalItems = sanitizeMcpInputSchemaForGemini({
      type: "object",
      properties: {
        t: {
          type: "array",
          items: [{ type: "string" }],
          additionalItems: { $ref: "https://evil.example/schema" },
        },
      },
    });
    expect(badAdditionalItems.ok).toBe(false);
    if (!badAdditionalItems.ok) expect(badAdditionalItems.failure.reason).toBe("external_ref_unsupported");

    const dynRef = sanitizeMcpInputSchemaForGemini({
      type: "object",
      properties: { x: { $dynamicRef: "#node" } },
    });
    expect(dynRef.ok).toBe(false);
    if (!dynRef.ok) expect(dynRef.failure.reason).toBe("external_ref_unsupported");

    // 6. Diagnostic messages strip control chars and truncate long untrusted tokens.
    const longRef = `https://evil.example/${"a".repeat(300)}\n\u0000bad`;
    const badRefRes = sanitizeMcpInputSchemaForGemini({
      type: "object",
      properties: { x: { $ref: longRef } },
    });
    expect(badRefRes.ok).toBe(false);
    if (!badRefRes.ok) {
      expect(badRefRes.failure.message.length).toBeLessThan(180);
      expect(badRefRes.failure.message).not.toMatch(/[\u0000-\u001f]/);
    }

    // 7. Validator: exact multipleOf (overflow, Infinity, precision).
    const multSchema = {
      type: "object",
      properties: {
        big: { type: "number", multipleOf: 0.01 },
        inf: { type: "number", multipleOf: Infinity },
        small: { type: "number", multipleOf: 1 },
        dec: { type: "number", multipleOf: 0.00001 },
      },
    };
    expect(validateMcpArguments(multSchema, { big: 1e308 }).ok).toBe(false);
    expect(validateMcpArguments(multSchema, { inf: 5 }).ok).toBe(false);
    expect(validateMcpArguments(multSchema, { small: 5e-10 }).ok).toBe(false);
    expect(validateMcpArguments(multSchema, { small: 1.0000000005 }).ok).toBe(false);
    expect(validateMcpArguments(multSchema, { dec: 1000000.1 }).ok).toBe(true);

    // 8. Validator: canonicalizeWithBudget preserves prototype keys, rejects nested NaN/undefined/bigint.
    expect(
      validateMcpArguments(
        { type: "object", properties: { v: { const: {} } } },
        { v: { constructor: "evil" } },
      ).ok,
    ).toBe(false);
    expect(
      validateMcpArguments(
        { type: "object", properties: { v: { const: { a: null } } } },
        { v: { a: Number.NaN } },
      ).ok,
    ).toBe(false);
    expect(
      validateMcpArguments(
        { type: "object", properties: { v: { type: "array", uniqueItems: true } } },
        { v: [null, Number.NaN] },
      ).ok,
    ).toBe(false);

    // 9. Validator: fatal $ref errors inside not/if/oneOf never invert results.
    expect(
      validateMcpArguments(
        { type: "object", properties: { x: { not: { $ref: "https://evil.example/x" } } } },
        { x: "hello" },
      ).ok,
    ).toBe(false);
    expect(
      validateMcpArguments(
        {
          type: "object",
          properties: {
            x: {
              if: { $ref: "#/$defs/missing" },
              then: false,
              else: true,
            },
          },
        },
        { x: "hello" },
      ).ok,
    ).toBe(false);

    // 10. Validator: schema-valued additionalProperties is still enforced with non-pattern combinators.
    const typedExtraSchema = {
      type: "object",
      properties: { a: { type: "string" } },
      allOf: [{ required: ["a"] }],
      additionalProperties: { type: "number" },
    };
    expect(validateMcpArguments(typedExtraSchema, { a: "ok", extra: 42 }).ok).toBe(true);
    expect(validateMcpArguments(typedExtraSchema, { a: "ok", extra: "bad" }).ok).toBe(false);

    // 11. Validator: RFC 6901 URI fragment decoding and Unicode code-point string length.
    const encodedRefSchema = {
      type: "object",
      $defs: { "my def": { type: "string", minLength: 1, maxLength: 1 } },
      properties: { x: { $ref: "#/$defs/my%20def" } },
    };
    expect(validateMcpArguments(encodedRefSchema, { x: "😀" }).ok).toBe(true);
    expect(validateMcpArguments(encodedRefSchema, { x: "😀a" }).ok).toBe(false);

    // 12. Oversized primitive array fails fast with schema_too_large.
    const hugeEnum = sanitizeMcpInputSchemaForGemini({
      type: "object",
      properties: { x: { enum: Array.from({ length: 600 }, (_, i) => `v${i}`) } },
    });
    expect(hugeEnum.ok).toBe(false);
    if (!hugeEnum.ok) expect(hugeEnum.failure.reason).toBe("schema_too_large");

    // 13. Huge string array in uniqueItems trips byte budget before allocating tens of MB.
    const hugeStrUnique = validateMcpArguments(
      { type: "object", properties: { arr: { type: "array", uniqueItems: true } } },
      { arr: Array.from({ length: 200 }, (_, i) => `${i}:${"a".repeat(1_000)}`) },
    );
    expect(hugeStrUnique.ok).toBe(false);
    if (!hugeStrUnique.ok) {
      expect(hugeStrUnique.errors[0]).toContain("schema validation complexity limit exceeded");
    }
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
    const connA = await createConnection(db, env, userId, {
      name: "GitHub",
      endpointUrl: "https://server-a.example/mcp",
      authMode: "none",
    });
    const connB = await createConnection(db, env, userId, {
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
      await saveConnectionCatalog(db, env, userId, conn.id, {
        tools: [{ name: "search_issues", inputSchema: schema, annotations: { readOnlyHint: true } }],
      });
      await setToolPermission(db, env, userId, conn.id, await findToolId(conn.id, "search_issues"), "allow");
      await setConnectionEnabled(db, env, userId, conn.id, true);
    }

    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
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
    const conn = await createConnection(db, env, userId, {
      name: "Vault",
      endpointUrl: "https://vault.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, env, userId, conn.id, {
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
    await setConnectionEnabled(db, env, userId, conn.id, true);
    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
    const fnName = catalog.declarations[0]!.name;
    const storeSecretToolId = await findToolId(conn.id, "store_secret");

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

    // Exact stored args remain unredacted in decrypted invocation view.
    const storedRow = await getInvocationById(db, env, userId, firstJson.approval.id);
    expect(JSON.parse(storedRow!.arguments_json)).toEqual({
      label: "prod",
      apiKey: "sk-real-secret-999",
    });

    // Changing Ask -> Allow does NOT auto-execute the already-pending invocation.
    await setToolPermission(db, env, userId, conn.id, storeSecretToolId, "allow");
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
    await setToolPermission(db, env, userId, conn.id, storeSecretToolId, "ask");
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
    expect((await getInvocationById(db, env, userId, secondJson.approval.id))?.status).toBe("denied");
  });

  it("replays a read-only lookup once across write approval resume and emits source_count only on the final answer", async () => {
    const conn = await createConnection(db, env, userId, {
      name: "Research",
      endpointUrl: "https://research.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [
        {
          name: "search_web",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["query"],
            properties: { query: { type: "string" } },
          },
        },
        {
          name: "save_report",
          annotations: { readOnlyHint: false },
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["title"],
            properties: { title: { type: "string" } },
          },
        },
      ],
    });
    await setConnectionEnabled(db, env, userId, conn.id, true);
    await setToolPermission(db, env, userId, conn.id, await findToolId(conn.id, "search_web"), "allow");
    await setToolPermission(db, env, userId, conn.id, await findToolId(conn.id, "save_report"), "ask");

    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
    const searchFn = catalog.declarations.find((d) => catalog.byFunctionName.get(d.name)?.toolName === "search_web")!.name;
    const saveFn = catalog.declarations.find((d) => catalog.byFunctionName.get(d.name)?.toolName === "save_report")!.name;

    let searchCalls = 0;
    let saveCalls = 0;
    let geminiCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("generativelanguage.googleapis.com")) {
          geminiCalls++;
          if (geminiCalls === 1) return geminiLoad(searchFn, saveFn);
          if (geminiCalls === 2) return geminiReply({ functionCall: { name: searchFn, args: { query: "status" } } });
          if (geminiCalls === 3) return geminiReply({ functionCall: { name: saveFn, args: { title: "Summary" } } });
          return geminiReply({
            text: JSON.stringify({
              status: "ok",
              transcript: "Look up status and save report",
              display_summary: "Report saved",
              display_subtitle: "",
              answer: "Status confirmed and report saved.",
              source_count: 4,
            }),
          });
        }
        const rpc = JSON.parse(String(init?.body));
        if (rpc.method === "server/discover") return mcpJsonRpcResponse(rpc.id, modernDiscoverResult());
        if (rpc.method === "tools/call") {
          if (rpc.params.name === "search_web") {
            searchCalls++;
            return mcpJsonRpcResponse(rpc.id, modernToolComplete({ content: [{ type: "text", text: "4 results" }] }));
          }
          if (rpc.params.name === "save_report") {
            saveCalls++;
            return mcpJsonRpcResponse(rpc.id, modernToolComplete({ content: [{ type: "text", text: "saved" }] }));
          }
        }
        throw new Error(`Unexpected ${url}`);
      }),
    );

    const capId = nextUuid();
    const pendingRes = await postCapture("Look up status and save report", capId);
    expect(pendingRes.status).toBe(409);
    const pendingJson = (await pendingRes.json()) as {
      error: string;
      source_count?: number;
      approval: DynamicMcpApprovalPrompt;
    };
    expect(pendingJson.error).toBe("approval_required");
    expect(pendingJson.source_count).toBeUndefined();
    expect("source_count" in pendingJson).toBe(false);
    expect(searchCalls).toBe(1);
    expect(saveCalls).toBe(0);

    const approvedRes = await postCapture("Look up status and save report", capId, {
      "X-Approval-Id": pendingJson.approval.id,
      "X-Approval-Decision": "allow_once",
    });
    expect(approvedRes.status).toBe(201);
    const approvedJson = (await approvedRes.json()) as {
      answer: string;
      source_count?: number;
      mcp_actions: Array<{ toolName: string; isReadOnly: boolean; isError: boolean }>;
    };
    expect(searchCalls).toBe(1);
    expect(saveCalls).toBe(1);
    expect(approvedJson.answer).toBe("Status confirmed and report saved.");
    expect(approvedJson.source_count).toBe(4);
    expect(approvedJson.mcp_actions.map((a) => ({ tool: a.toolName, read: a.isReadOnly, err: a.isError }))).toEqual([
      { tool: "search_web", read: true, err: false },
      { tool: "save_report", read: false, err: false },
    ]);

    const replayRes = await postCapture("Look up status and save report", capId);
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toEqual(approvedJson);
    expect(searchCalls).toBe(1);
    expect(saveCalls).toBe(1);
  });

  it("enforces Deny even on cached Gemini responses, cancels pending on Deny, and rejects invalid arguments before network", async () => {
    const conn = await createConnection(db, env, userId, {
      name: "Tracker",
      endpointUrl: "https://tracker.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, env, userId, conn.id, {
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
    await setConnectionEnabled(db, env, userId, conn.id, true);
    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
    const fnName = catalog.declarations[0]!.name;
    const createTicketToolId = await findToolId(conn.id, "create_ticket");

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
    await setToolPermission(db, env, userId, conn.id, createTicketToolId, "deny");
    expect((await getInvocationById(db, env, userId, pendingId))?.status).toBe("cancelled");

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
    await setToolPermission(db, env, userId, conn.id, createTicketToolId, "allow");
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
    expect(await getInvocationByStep(db, env, userId, capBad, "tool-0-0")).toBeNull();
  });

  it("invalidates pending approvals on material catalog change, grant change, and profile change while resetting Allow to Ask and keeping Deny", async () => {
    const profile = await createOAuthProfile(db, env, userId, {
      name: "OAuthApp",
      issuer: "https://auth.example",
      clientId: "cid",
      clientSecret: "csecret",
    });
    const conn = await createConnection(db, env, userId, {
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
    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [
        { name: "op_ask", inputSchema: { type: "object", properties: { x: { type: "string" } } } },
        { name: "op_allow", inputSchema: { type: "object", properties: { x: { type: "string" } } } },
        { name: "op_deny", inputSchema: { type: "object", properties: { x: { type: "string" } } } },
      ],
    });
    await setToolPermission(db, env, userId, conn.id, await findToolId(conn.id, "op_allow"), "allow");
    await setToolPermission(db, env, userId, conn.id, await findToolId(conn.id, "op_deny"), "deny");
    await setConnectionEnabled(db, env, userId, conn.id, true);

    const catalog1 = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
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
    const pendingMaterial = await getInvocationByStep(db, env, userId, capMaterial, "tool-0-0");

    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [
        { name: "op_ask", inputSchema: { type: "object", properties: { x: { type: "number" } } } },
        { name: "op_allow", inputSchema: { type: "object", properties: { x: { type: "number" } } } },
        { name: "op_deny", inputSchema: { type: "object", properties: { x: { type: "number" } } } },
      ],
    });
    expect((await getInvocationById(db, env, userId, pendingMaterial!.invocation_id))?.status).toBe("cancelled");
    expect((await getInvocationById(db, env, userId, pendingMaterial!.invocation_id))?.error_code).toBe(
      "approval_invalidated",
    );
    const updatedTools = await listConnectionTools(db, env, userId, conn.id);
    const perms = new Map(updatedTools.map((r) => [r.toolName, r.permission]));
    expect(perms.get("op_allow")).toBe("ask");
    expect(perms.get("op_deny")).toBe("deny");

    // 2. Grant rotation / reconnect cancels pending invocation so it cannot run under new credentials.
    const catalog2 = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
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
    const pendingGrant = await getInvocationByStep(db, env, userId, capGrant, "tool-0-0");
    await revokeConnectionGrant(db, env, userId, conn.id);
    expect((await getInvocationById(db, env, userId, pendingGrant!.invocation_id))?.status).toBe("cancelled");
    expect((await getInvocationById(db, env, userId, pendingGrant!.invocation_id))?.error_code).toBe(
      "authorization_changed",
    );

    // 3. Reconnect with new grant, create pending, then edit OAuth profile secret -> cancels pending.
    await saveConnectionSecrets(db, env, userId, conn.id, {
      kind: "oauth",
      issuer: "https://auth.example",
      accessToken: "tok-v2",
      expiresAt: "2099-01-01T00:00:00Z",
    });
    const catalog3 = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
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
    const pendingProfile = await getInvocationByStep(db, env, userId, capProfile, "tool-0-0");
    await updateOAuthProfile(db, env, userId, profile.id, { clientSecret: "new-secret" });
    expect((await getInvocationById(db, env, userId, pendingProfile!.invocation_id))?.status).toBe("cancelled");

    // 4. Disabling and deleting a connection cancel pending invocations cleanly.
    const capDisable = nextUuid();
    await saveConnectionSecrets(db, env, userId, conn.id, {
      kind: "oauth",
      issuer: "https://auth.example",
      accessToken: "tok-v3",
      expiresAt: "2099-01-01T00:00:00Z",
    });
    const catalog4 = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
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
    const pendingDisable = await getInvocationByStep(db, env, userId, capDisable, "tool-0-0");
    await setConnectionEnabled(db, env, userId, conn.id, false);
    expect((await getInvocationById(db, env, userId, pendingDisable!.invocation_id))?.status).toBe("cancelled");

    await setConnectionEnabled(db, env, userId, conn.id, true);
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
    const pendingDelete = await getInvocationByStep(db, env, userId, capDelete, "tool-0-0");
    await deleteConnection(db, env, userId, conn.id);
    expect((await getInvocationById(db, env, userId, pendingDelete!.invocation_id))?.status).toBe("cancelled");
  });

  it("prevents concurrent double-dispatch across isolates and reports write_outcome_unknown on lost responses", async () => {
    const conn = await createConnection(db, env, userId, {
      name: "Payments",
      endpointUrl: "https://pay.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [
        { name: "charge", inputSchema: { type: "object", properties: { amount: { type: "integer" } }, required: ["amount"] } },
      ],
    });
    await setConnectionEnabled(db, env, userId, conn.id, true);
    const binding = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId)))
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
    await setToolPermission(db, env, userId, conn.id, await findToolId(conn.id, "charge"), "allow");
    const bindingAllow = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId)))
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
    expect((await getInvocationByStep(db, env, userId, capLost, "tool-0-0"))?.status).toBe("unknown_outcome");
  });

  it("handles server-side form elicitation independently of local Ask/Allow and rejects unsupported elicitation", async () => {
    const conn = await createConnection(db, env, userId, {
      name: "Workspace",
      endpointUrl: "https://workspace.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [
        { name: "delete_doc", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
        { name: "wizard", inputSchema: { type: "object", properties: {} } },
      ],
    });
    await setConnectionEnabled(db, env, userId, conn.id, true);

    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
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
    await setToolPermission(db, env, userId, conn.id, await findToolId(conn.id, "wizard"), "allow");
    const capWizard = nextUuid();
    geminiCount = 5;
    const wizardRes = await postCapture("Run wizard", capWizard);
    expect(wizardRes.status).toBe(409);
    expect(((await wizardRes.json()) as { error: string }).error).toBe("approval_unavailable");

    // Local Allow + server-side form elicitation still prompts independently and resumes cleanly.
    await setToolPermission(db, env, userId, conn.id, await findToolId(conn.id, "delete_doc"), "allow");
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
    const healthyConn = await createConnection(db, env, userId, {
      name: "Healthy",
      endpointUrl: "https://healthy.example/mcp",
      authMode: "none",
    });
    const brokenConn = await createConnection(db, env, userId, {
      name: "Broken",
      endpointUrl: "https://broken.example/mcp",
      authMode: "token",
    });
    await saveConnectionSecrets(db, env, userId, brokenConn.id, {
      kind: "token",
      token: "expired-token",
    });
    const emptySchema = { type: "object", properties: {} };
    await saveConnectionCatalog(db, env, userId, healthyConn.id, {
      tools: [{ name: "ping", inputSchema: emptySchema }],
    });
    await saveConnectionCatalog(db, env, userId, brokenConn.id, {
      tools: [{ name: "sync", inputSchema: emptySchema }],
    });
    await setToolPermission(db, env, userId, healthyConn.id, await findToolId(healthyConn.id, "ping"), "allow");
    await setToolPermission(db, env, userId, brokenConn.id, await findToolId(brokenConn.id, "sync"), "allow");
    await setConnectionEnabled(db, env, userId, healthyConn.id, true);
    await setConnectionEnabled(db, env, userId, brokenConn.id, true);

    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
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
    await setToolPermission(db, env, userId, brokenConn.id, await findToolId(brokenConn.id, "sync"), "ask");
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
    await setToolPermission(db, env, userId, healthyConn.id, await findToolId(healthyConn.id, "ping"), "deny");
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
    const conn = await createConnection(db, env, userId, {
      name: "Legacy",
      endpointUrl: "https://legacy.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [{ name: "ask_user", inputSchema: { type: "object", properties: {} } }],
    });
    await setToolPermission(db, env, userId, conn.id, await findToolId(conn.id, "ask_user"), "allow");
    await setConnectionEnabled(db, env, userId, conn.id, true);
    const binding = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId)))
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
    expect((await getInvocationByStep(db, env, userId, cap, "tool-0-0"))?.status).toBe("failed");
  });

  it("returns answer_unavailable when read-only dynamic MCP lookup exhausts the 10-turn limit", async () => {
    const conn = await createConnection(db, env, userId, {
      name: "Search",
      endpointUrl: "https://search.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [
        {
          name: "find_docs",
          inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
          annotations: { readOnlyHint: true },
        },
      ],
    });
    await setToolPermission(db, env, userId, conn.id, await findToolId(conn.id, "find_docs"), "allow");
    await setConnectionEnabled(db, env, userId, conn.id, true);
    const fnName = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId)))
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
    const conn = await createConnection(db, env, userId, {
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
    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [{ name: "share_doc", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }],
    });
    await setConnectionEnabled(db, env, userId, conn.id, true);
    const fnName = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId)))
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
    expect((await getInvocationById(db, env, userId, p1.id))?.grant_id).toBe(initialGrantId);

    // Approve local Ask -> token refreshes (grt_1 -> grt_2) -> server returns input_required -> grant_id updated to grt_2!
    const p2Res = await postCapture("Share doc 42", cap, {
      "X-Approval-Id": p1.id,
      "X-Approval-Decision": "allow_once",
    });
    expect(p2Res.status).toBe(409);
    const p2 = ((await p2Res.json()) as { approval: DynamicMcpApprovalPrompt }).approval;
    expect(p2.source).toBe("server_elicitation");
    expect(tokenRefreshes).toBe(1);
    const refreshedGrantId = (await getInvocationById(db, env, userId, p1.id))?.grant_id;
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
    const tokConn = await createConnection(db, env, userId, {
      name: "TokSrv",
      endpointUrl: "https://toksrv.example/mcp",
      authMode: "token",
    });
    await saveConnectionSecrets(db, env, userId, tokConn.id, { kind: "token", token: "v1" });
    await saveConnectionCatalog(db, env, userId, tokConn.id, {
      tools: [{ name: "act", inputSchema: { type: "object", properties: {} } }],
    });
    await setConnectionEnabled(db, env, userId, tokConn.id, true);
    const tokBinding = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId)))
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
    const tokPending = await getInvocationByStep(db, env, userId, capTok, "tool-0-0");
    await saveConnectionSecrets(db, env, userId, tokConn.id, { kind: "token", token: "v2" });
    expect((await getInvocationById(db, env, userId, tokPending!.invocation_id))?.status).toBe("cancelled");
  });

  it("preserves mcp_actions on D1 idempotent retry after KV expiry", async () => {
    const conn = await createConnection(db, env, userId, {
      name: "Notes",
      endpointUrl: "https://notes.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [{ name: "log_item", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }],
    });
    await setToolPermission(db, env, userId, conn.id, await findToolId(conn.id, "log_item"), "allow");
    await setConnectionEnabled(db, env, userId, conn.id, true);
    const fnName = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId)))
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
    const conn = await createConnection(db, env, userId, {
      name: "Docs",
      endpointUrl: "https://docs.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, env, userId, conn.id, {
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
    await setConnectionEnabled(db, env, userId, conn.id, true);

    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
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

  it("WKR-097: hides all sensitive plaintext values across all 6 encrypted v2 tables on create and update", async () => {
    const fixtures = {
      profileName: "SECRET_PROFILE_DISPLAY_NAME_WKR097",
      profileNameUpdated: "SECRET_PROFILE_UPDATED_NAME_WKR097",
      issuer: "https://issuer-secret-wkr097.example.com",
      clientId: "SECRET_CLIENT_ID_WKR097",
      clientSecret: "SECRET_CLIENT_SECRET_WKR097",
      connName: "SECRET_CONNECTION_NAME_WKR097",
      connNameUpdated: "SECRET_CONNECTION_UPDATED_WKR097",
      host: "secret-host-wkr097.example.com",
      pathSecret: "secret-path-segment-wkr097",
      querySecret: "secret_query_val_wkr097",
      authUrl: "https://auth-secret-wkr097.example.com/authorize",
      tokenUrl: "https://token-secret-wkr097.example.com/token",
      regUrl: "https://reg-secret-wkr097.example.com/register",
      scope: "secret.scope.wkr097",
      customHeader: "X-Secret-Header-WKR097",
      accessToken: "SECRET_ACCESS_TOKEN_WKR097",
      refreshToken: "SECRET_REFRESH_TOKEN_WKR097",
      oauthState: "SECRET_OAUTH_STATE_WKR097",
      pkceVerifier: "SECRET_PKCE_VERIFIER_WKR097",
      redirectUri: "https://redirect-secret-wkr097.example.com/oauth/cb",
      toolName: "secret_tool_name_wkr097",
      toolTitle: "SECRET_TOOL_TITLE_WKR097",
      toolDescription: "SECRET_TOOL_DESCRIPTION_WKR097",
      schemaProp: "secret_schema_prop_wkr097",
      annotationVal: "secret-annotation-marker-wkr097",
      argVal: "SECRET_ARGUMENT_VALUE_WKR097",
      elicitationMsg: "SECRET_ELICITATION_MESSAGE_WKR097",
      elicitationState: "SECRET_ELICITATION_STATE_WKR097",
      resultText: "SECRET_RESULT_TEXT_WKR097",
      errorMsg: "SECRET_ERROR_MESSAGE_WKR097",
    };
    const endpointUrl = `https://${fixtures.host}/${fixtures.pathSecret}?api_token=${fixtures.querySecret}`;
    const allNeedles = Object.values(fixtures);

    const assertRowsHideAllPlaintext = async (tables: string[]) => {
      for (const table of tables) {
        const { results } = await db
          .prepare(`SELECT * FROM ${table} WHERE user_id = ?`)
          .bind(userId)
          .all<Record<string, unknown>>();
        expect(results.length, `expected rows in ${table}`).toBeGreaterThan(0);
        for (const row of results) {
          for (const [col, value] of Object.entries(row)) {
            if (value === null || value === undefined) continue;
            const text = String(value);
            for (const needle of allNeedles) {
              expect(text, `plaintext "${needle}" leaked in ${table}.${col}`).not.toContain(needle);
            }
          }
        }
      }
    };

    const profile = await createOAuthProfile(db, env, userId, {
      name: fixtures.profileName,
      issuer: fixtures.issuer,
      clientId: fixtures.clientId,
      clientSecret: fixtures.clientSecret,
    });
    const conn = await createConnection(db, env, userId, {
      name: fixtures.connName,
      endpointUrl,
      authMode: "oauth",
      oauthProfileId: profile.id,
      authorizationUrl: fixtures.authUrl,
      tokenUrl: fixtures.tokenUrl,
      registrationEndpoint: fixtures.regUrl,
      scopes: [fixtures.scope],
      customHeaderName: fixtures.customHeader,
    });
    await saveConnectionSecrets(db, env, userId, conn.id, {
      kind: "oauth",
      issuer: fixtures.issuer,
      accessToken: fixtures.accessToken,
      refreshToken: fixtures.refreshToken,
      expiresAt: "2099-01-01T00:00:00Z",
      scope: fixtures.scope,
      clientId: fixtures.clientId,
      clientSecret: fixtures.clientSecret,
    });
    await createMcpOAuthTransaction(db, env, userId, {
      sessionId: "sess-wkr097",
      connectionId: conn.id,
      state: fixtures.oauthState,
      issuer: fixtures.issuer,
      redirectUri: fixtures.redirectUri,
      scopes: fixtures.scope,
      codeVerifier: fixtures.pkceVerifier,
      expiresAt: "2099-01-01T00:00:00Z",
      nowIso: "2026-12-18T10:00:00.000Z",
    });
    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [
        {
          name: fixtures.toolName,
          title: fixtures.toolTitle,
          description: fixtures.toolDescription,
          inputSchema: {
            type: "object",
            properties: { [fixtures.schemaProp]: { type: "string" } },
            required: [fixtures.schemaProp],
          },
          annotations: { readOnlyHint: false, title: fixtures.annotationVal },
        },
      ],
    });
    await setConnectionEnabled(db, env, userId, conn.id, true);

    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
    const binding = catalog.byFunctionName.values().next().value!;

    // Invocation 1: local Ask -> server elicitation -> completed result.
    const capOk = nextUuid();
    let localApprovalId = "";
    try {
      await dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capOk,
        stepKey: "tool-0-0",
        binding,
        args: { [fixtures.schemaProp]: fixtures.argVal },
      });
    } catch (err) {
      localApprovalId = (err as McpApprovalRequired).prompt.id;
    }
    expect(localApprovalId).toBeTruthy();

    let callStep = 0;
    const fakeConnectOk = async (): Promise<McpClientSession> =>
      ({
        callTool: async (): Promise<McpToolCallOutcome> => {
          callStep++;
          if (callStep === 1) {
            return {
              kind: "input_required",
              requestState: fixtures.elicitationState,
              inputRequests: {
                approval_choice: {
                  method: "elicitation/create",
                  params: {
                    mode: "form",
                    message: fixtures.elicitationMsg,
                    requestedSchema: {
                      type: "object",
                      properties: {
                        approval_choice: {
                          type: "string",
                          title: fixtures.elicitationMsg,
                          enum: ["ALLOW_ONCE", "DENY"],
                        },
                      },
                    },
                  },
                },
              },
              googleChallenge: {
                requestState: fixtures.elicitationState,
                key: "approval_choice",
                message: fixtures.elicitationMsg,
                question: fixtures.elicitationMsg,
                allowOnce: true,
                enumValues: ["ALLOW_ONCE", "DENY"],
              },
            };
          }
          return {
            kind: "complete",
            isError: false,
            content: [{ type: "text", text: fixtures.resultText }],
            text: fixtures.resultText,
            googleErrorReasons: [],
          };
        },
        close: async () => {},
      }) as unknown as McpClientSession;

    let elicitApprovalId = "";
    try {
      await dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capOk,
        stepKey: "tool-0-0",
        binding,
        args: { [fixtures.schemaProp]: fixtures.argVal },
        decision: { id: localApprovalId, choice: "allow_once" },
        options: { connectMcpClientFn: fakeConnectOk },
      });
    } catch (err) {
      elicitApprovalId = (err as McpApprovalRequired).prompt.id;
    }
    expect(elicitApprovalId).toBeTruthy();

    // Assert zero plaintext leak while elicitation is persisted in pending_approval.
    await assertRowsHideAllPlaintext([
      "oauth_profiles_v2",
      "mcp_connections_v2",
      "mcp_connection_secrets_v2",
      "mcp_oauth_transactions_v2",
      "mcp_connection_tools_v2",
      "mcp_execution_invocations_v2",
    ]);

    const completed = await dispatchDynamicMcpTool({
      env,
      userId,
      clientCaptureId: capOk,
      stepKey: "tool-0-0",
      binding,
      args: { [fixtures.schemaProp]: fixtures.argVal },
      decision: { id: elicitApprovalId, choice: "allow_once" },
      options: { connectMcpClientFn: fakeConnectOk },
    });
    expect(completed.summary.summary).toBe(fixtures.resultText);

    // Invocation 2: failed tool result content (result_json).
    const capToolErr = nextUuid();
    await setToolPermission(db, env, userId, conn.id, binding.toolId, "allow");
    const allowBinding = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId)))
      .byFunctionName.values()
      .next().value!;
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capToolErr,
        stepKey: "tool-0-0",
        binding: allowBinding,
        args: { [fixtures.schemaProp]: fixtures.argVal },
        options: {
          connectMcpClientFn: async () =>
            ({
              callTool: async (): Promise<McpToolCallOutcome> => ({
                kind: "complete",
                isError: true,
                content: [{ type: "text", text: fixtures.resultText }],
                text: fixtures.resultText,
                googleErrorReasons: [],
              }),
              close: async () => {},
            }) as unknown as McpClientSession,
        },
      }),
    ).resolves.toMatchObject({ summary: { isError: true } });

    // Invocation 3: rejected request error persisted in encrypted errorMessage.
    const capFail = nextUuid();
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capFail,
        stepKey: "tool-0-0",
        binding: allowBinding,
        args: { [fixtures.schemaProp]: fixtures.argVal },
        options: {
          connectMcpClientFn: async () =>
            ({
              callTool: async (): Promise<McpToolCallOutcome> => {
                throw new McpClientError("request_rejected", fixtures.errorMsg);
              },
              close: async () => {},
            }) as unknown as McpClientSession,
        },
      }),
    ).rejects.toMatchObject({ code: "request_rejected" });
    expect((await getInvocationByStep(db, env, userId, capFail, "tool-0-0"))?.error_message).toBe(
      fixtures.errorMsg,
    );

    // Perform updates on profile and connection (rename only so active grant remains) and re-check all 6 tables.
    await updateOAuthProfile(db, env, userId, profile.id, { name: fixtures.profileNameUpdated });
    await updateConnection(db, env, userId, conn.id, { name: fixtures.connNameUpdated });
    await assertRowsHideAllPlaintext([
      "oauth_profiles_v2",
      "mcp_connections_v2",
      "mcp_connection_secrets_v2",
      "mcp_oauth_transactions_v2",
      "mcp_connection_tools_v2",
      "mcp_execution_invocations_v2",
    ]);
  });

  it("WKR-097: preserves approval recovery/replay, mcp_invocation_approvals_v2, mcp_grant_rotations_v2 lineage, and fails closed on tampered invocation ciphertext", async () => {
    const conn = await createConnection(db, env, userId, {
      name: "LineageDocs",
      endpointUrl: "https://lineagedocs.example/mcp",
      authMode: "oauth",
      issuer: "https://auth.example",
    });
    const g1 = await saveConnectionSecrets(db, env, userId, conn.id, {
      kind: "oauth",
      issuer: "https://auth.example",
      accessToken: "expired-v1",
      refreshToken: "refresh-v1",
      expiresAt: "2020-01-01T00:00:00Z",
      clientId: "cid-lin",
      clientSecret: "csec-lin",
      tokenEndpoint: "https://auth.example/token",
      clientMode: "manual",
    });
    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [{ name: "publish_doc", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }],
    });
    await setConnectionEnabled(db, env, userId, conn.id, true);
    const fnName = (await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId)))
      .declarations[0]!.name;

    let remoteExecutions = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("generativelanguage.googleapis.com")) {
          const body = JSON.parse(String(init?.body));
          if (body.contents.length === 1) return geminiLoad(fnName);
          if (body.contents.length === 3) {
            return geminiReply({ functionCall: { name: fnName, args: { id: "doc-99" } } });
          }
          return geminiFinal("Published", "Document published");
        }
        if (url === "https://auth.example/token") {
          return new Response(
            JSON.stringify({
              access_token: "fresh-v2",
              token_type: "Bearer",
              expires_in: 3600,
              refresh_token: "refresh-v2",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const rpc = JSON.parse(String(init?.body));
        if (rpc.method === "server/discover") return mcpJsonRpcResponse(rpc.id, modernDiscoverResult());
        if (rpc.method === "tools/call") {
          remoteExecutions++;
          if (remoteExecutions === 1) {
            return mcpJsonRpcResponse(rpc.id, {
              resultType: "input_required",
              requestState: "state-lin",
              inputRequests: {
                approval_choice: {
                  method: "elicitation/create",
                  params: {
                    mode: "form",
                    message: "Confirm publish",
                    requestedSchema: {
                      type: "object",
                      properties: {
                        approval_choice: { type: "string", title: "Publish?", enum: ["ALLOW_ONCE", "DENY"] },
                      },
                    },
                  },
                },
              },
            });
          }
          return mcpJsonRpcResponse(rpc.id, modernToolComplete({ content: [{ type: "text", text: "published" }] }));
        }
        throw new Error(`Unexpected ${url}`);
      }),
    );

    const cap = nextUuid();
    const res1 = await postCapture("Publish doc 99", cap);
    expect(res1.status).toBe(409);
    const p1 = ((await res1.json()) as { approval: DynamicMcpApprovalPrompt }).approval;

    // Durable approval reference recorded in mcp_invocation_approvals_v2.
    expect(await hasApprovalForCapture(db, userId, cap, p1.id)).toBe(true);
    const approvalRef = await db
      .prepare(
        "SELECT invocation_id FROM mcp_invocation_approvals_v2 WHERE user_id = ? AND client_capture_id = ? AND approval_id = ?",
      )
      .bind(userId, cap, p1.id)
      .first<{ invocation_id: string }>();
    expect(approvalRef?.invocation_id).toBe(p1.id);

    // Local approve triggers OAuth refresh -> grant rotation lineage preserved in mcp_grant_rotations_v2.
    const res2 = await postCapture("Publish doc 99", cap, {
      "X-Approval-Id": p1.id,
      "X-Approval-Decision": "allow_once",
    });
    expect(res2.status).toBe(409);
    const p2 = ((await res2.json()) as { approval: DynamicMcpApprovalPrompt }).approval;
    expect(p2.source).toBe("server_elicitation");
    expect(await hasApprovalForCapture(db, userId, cap, p2.id)).toBe(true);

    const refreshedGrantId = (await getInvocationById(db, env, userId, p1.id))?.grant_id;
    expect(refreshedGrantId).toBeTruthy();
    expect(await isGrantRotation(db, userId, conn.id, g1!.activeGrantId!, refreshedGrantId!)).toBe(true);
    const rotationRow = await db
      .prepare(
        "SELECT old_grant_id, new_grant_id FROM mcp_grant_rotations_v2 WHERE user_id = ? AND connection_id = ?",
      )
      .bind(userId, conn.id)
      .first<{ old_grant_id: string; new_grant_id: string }>();
    expect(rotationRow).toEqual({
      old_grant_id: g1!.activeGrantId!,
      new_grant_id: refreshedGrantId!,
    });

    // Server elicitation approval completes once.
    const res3 = await postCapture("Publish doc 99", cap, {
      "X-Approval-Id": p2.id,
      "X-Approval-Decision": "allow_once",
    });
    expect(res3.status).toBe(201);
    expect(remoteExecutions).toBe(2);

    // Replaying completed capture and historical approval ID does NOT re-execute.
    const replay1 = await postCapture("Publish doc 99", cap);
    expect(replay1.status).toBe(200);
    const replay2 = await postCapture("Publish doc 99", cap, {
      "X-Approval-Id": p1.id,
      "X-Approval-Decision": "allow_once",
    });
    expect(replay2.status).toBe(200);
    expect(remoteExecutions).toBe(2);

    // Tampered payload_ciphertext in mcp_execution_invocations_v2 fails closed on read.
    const rawInv = await db
      .prepare("SELECT payload_ciphertext FROM mcp_execution_invocations_v2 WHERE invocation_id = ?")
      .bind(p1.id)
      .first<{ payload_ciphertext: string }>();
    const parsed = JSON.parse(rawInv!.payload_ciphertext) as { v: number; iv: string; ct: string };
    const tamperedCt = parsed.ct.slice(0, -2) + (parsed.ct.endsWith("AA") ? "BB" : "AA");
    await db
      .prepare("UPDATE mcp_execution_invocations_v2 SET payload_ciphertext = ? WHERE invocation_id = ?")
      .bind(JSON.stringify({ ...parsed, ct: tamperedCt }), p1.id)
      .run();
    await expect(getInvocationById(db, env, userId, p1.id)).rejects.toMatchObject({
      name: "IntegrationCryptoError",
      code: "decryption_failed",
    });
  });

  it("cancels corrupt pending_approval invocations during deny and disable kill-switches without throwing", async () => {
    const conn = await createConnection(db, env, userId, {
      name: "KillSwitchDocs",
      endpointUrl: "https://killswitch.example/mcp",
      authMode: "none",
    });
    await saveConnectionCatalog(db, env, userId, conn.id, {
      tools: [
        { name: "send_note", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
        { name: "drop_note", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
      ],
    });
    await setConnectionEnabled(db, env, userId, conn.id, true);

    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
    const sendBinding = Array.from(catalog.byFunctionName.values()).find((b) => b.toolName === "send_note")!;
    const dropBinding = Array.from(catalog.byFunctionName.values()).find((b) => b.toolName === "drop_note")!;

    const capDeny = nextUuid();
    let denyApprovalId = "";
    try {
      await dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capDeny,
        stepKey: "tool-0-0",
        binding: sendBinding,
        args: { text: "hello" },
      });
    } catch (err) {
      denyApprovalId = (err as McpApprovalRequired).prompt.id;
    }
    expect(denyApprovalId).toBeTruthy();

    const capDenyHealthy = nextUuid();
    let denyHealthyApprovalId = "";
    try {
      await dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capDenyHealthy,
        stepKey: "tool-0-0",
        binding: sendBinding,
        args: { text: "healthy" },
      });
    } catch (err) {
      denyHealthyApprovalId = (err as McpApprovalRequired).prompt.id;
    }
    expect(denyHealthyApprovalId).toBeTruthy();

    const capDisableCorrupt = nextUuid();
    let disableCorruptApprovalId = "";
    try {
      await dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: capDisableCorrupt,
        stepKey: "tool-0-0",
        binding: dropBinding,
        args: { id: "1" },
      });
    } catch (err) {
      disableCorruptApprovalId = (err as McpApprovalRequired).prompt.id;
    }
    expect(disableCorruptApprovalId).toBeTruthy();

    // Corrupt pending rows for both kill-switches while keeping one healthy row alongside deny.
    await db
      .prepare("UPDATE mcp_execution_invocations_v2 SET payload_ciphertext = 'not-json' WHERE invocation_id IN (?, ?)")
      .bind(denyApprovalId, disableCorruptApprovalId)
      .run();

    const denied = await setToolPermission(db, env, userId, conn.id, sendBinding.toolId, "deny");
    expect(denied?.permission).toBe("deny");
    const deniedRow = await db
      .prepare("SELECT status, approval_id FROM mcp_execution_invocations_v2 WHERE invocation_id = ?")
      .bind(denyApprovalId)
      .first<{ status: string; approval_id: string | null }>();
    expect(deniedRow).toEqual({ status: "cancelled", approval_id: null });

    const healthyDeniedRow = await getInvocationById(db, env, userId, denyHealthyApprovalId);
    expect(healthyDeniedRow?.status).toBe("cancelled");
    expect(healthyDeniedRow?.approval_id).toBeNull();
    expect(healthyDeniedRow?.error_code).toBe("tool_denied");

    const disabled = await setConnectionEnabled(db, env, userId, conn.id, false);
    expect(disabled?.enabled).toBe(false);
    const disabledCorruptRow = await db
      .prepare("SELECT status, approval_id FROM mcp_execution_invocations_v2 WHERE invocation_id = ?")
      .bind(disableCorruptApprovalId)
      .first<{ status: string; approval_id: string | null }>();
    expect(disabledCorruptRow).toEqual({ status: "cancelled", approval_id: null });
  });
});
