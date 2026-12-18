import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  auth,
  type OAuthClientInformationFull,
} from "@modelcontextprotocol/client";
import { Miniflare } from "miniflare";
import {
  assertStreamableHttpEndpoint,
  augmentGoogleAuthorizationUrl,
  buildOAuthProvider,
  connectMcpClient,
  createGoogleApprovalContinuation,
  detectLegacySseEndpoint,
  McpClientError,
  parseGoogleApprovalChallenge,
} from "../src/mcpClient";
import type { McpOAuthStateStore } from "../src/types/mcpClient";
import {
  createSafeOutboundFetch,
  isBlockedHostname,
  isBlockedIpLiteral,
  OutboundPolicyError,
  validateOutboundHeaders,
  validateOutboundUrl,
} from "../src/utils/outbound";

const MODERN_ENDPOINT = "https://mcp.example.com/mcp/v1";
const LEGACY_ENDPOINT = "https://legacy-mcp.example.com/mcp";
const GOOGLE_TASKS_ENDPOINT = "https://tasksmcp.googleapis.com/mcp/v1";

type JsonRpcRequestBody = {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
};

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function asMeta(params: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const meta = params?._meta;
  return meta && typeof meta === "object" && !Array.isArray(meta)
    ? meta as Record<string, unknown>
    : undefined;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Streamable HTTP transport enforcement", () => {
  it("rejects stdio, non-HTTP schemes, and legacy SSE transport selections", () => {
    expect(() => assertStreamableHttpEndpoint(MODERN_ENDPOINT, "stdio")).toThrowError(
      expect.objectContaining({ code: "unsupported_transport" }),
    );
    expect(() => assertStreamableHttpEndpoint("stdio://local-server")).toThrowError(
      expect.objectContaining({ code: "unsupported_transport" }),
    );
    expect(() => assertStreamableHttpEndpoint("command:npx my-server")).toThrowError(
      expect.objectContaining({ code: "unsupported_transport" }),
    );
    expect(() => assertStreamableHttpEndpoint("wss://mcp.example.com/ws")).toThrowError(
      expect.objectContaining({ code: "unsupported_transport" }),
    );
    expect(() => assertStreamableHttpEndpoint(MODERN_ENDPOINT, "sse")).toThrowError(
      expect.objectContaining({ code: "legacy_sse_rejected" }),
    );
    expect(() => assertStreamableHttpEndpoint("sse://mcp.example.com/sse")).toThrowError(
      expect.objectContaining({ code: "legacy_sse_rejected" }),
    );
  });

  it("detects legacy HTTP+SSE endpoints across keepalive/split chunks, validates URL, and enforces timeout", async () => {
    const legacyFetch = vi.fn(async () =>
      sseResponse([": keepalive\r\n\r\nev", "ent: end", "point\r\ndata: /messages?sessionId=abc\r\n\r\n"]),
    ) as unknown as typeof fetch;
    const messageSseFetch = vi.fn(async () =>
      sseResponse([": keepalive\r\n\r\nevent: message\r\ndata: {}\r\n\r\n"]),
    ) as unknown as typeof fetch;
    const modernFetch = vi.fn(async () =>
      new Response(null, { status: 405 }),
    ) as unknown as typeof fetch;
    const hangingFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }),
    ) as unknown as typeof fetch;

    expect(await detectLegacySseEndpoint("https://old.example.com/sse", legacyFetch)).toBe(true);
    expect(await detectLegacySseEndpoint("https://new.example.com/mcp", messageSseFetch)).toBe(false);
    expect(await detectLegacySseEndpoint(MODERN_ENDPOINT, modernFetch)).toBe(false);
    expect(await detectLegacySseEndpoint("https://slow.example.com/sse", hangingFetch, 30)).toBe(false);
    await expect(detectLegacySseEndpoint("http://old.example.com/sse", legacyFetch)).rejects.toMatchObject({
      code: "invalid_endpoint",
    });
  });

  it("maps invalid endpoint URLs to McpClientError and ignores skipDiscoverProbe in legacy mode", async () => {
    await expect(connectMcpClient({ url: "http://mcp.example.com/mcp" })).rejects.toMatchObject({
      code: "invalid_endpoint",
    });

    const methods: string[] = [];
    const legacyFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "GET") return new Response(null, { status: 405 });
      const rpc = JSON.parse(String(init?.body)) as JsonRpcRequestBody;
      methods.push(rpc.method);
      if (rpc.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "leg", version: "1" } },
        });
      }
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;

    const session = await connectMcpClient({
      url: LEGACY_ENDPOINT,
      protocolMode: "legacy",
      skipDiscoverProbe: true,
      outbound: { baseFetch: legacyFetch },
    });
    expect(session.era).toBe("legacy");
    expect(methods[0]).toBe("initialize");
    await session.close();
  });
});

describe("Stateless 2026-07-28 Streamable HTTP path", () => {
  it("auto-negotiates 2026-07-28 via server/discover, paginates tools/list, and handles JSON + chunked SSE tools/call", async () => {
    const seenMethods: string[] = [];
    const seenHeaders: Array<{ version: string | null; method: string | null; name: string | null }> = [];

    const mockFetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const rpc = JSON.parse(String(init?.body)) as JsonRpcRequestBody;
      seenMethods.push(rpc.method);
      seenHeaders.push({
        version: headers.get("MCP-Protocol-Version"),
        method: headers.get("Mcp-Method"),
        name: headers.get("Mcp-Name"),
      });

      const meta = asMeta(rpc.params);
      expect(meta).toMatchObject({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
      });

      if (rpc.method === "server/discover") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            ttlMs: 0,
            cacheScope: "private",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            _meta: {
              "io.modelcontextprotocol/serverInfo": { name: "modern-mock", version: "1.0.0" },
            },
          },
        });
      }
      if (rpc.method === "tools/list") {
        const cursor = rpc.params?.cursor;
        if (!cursor) {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              resultType: "complete",
              ttlMs: 0,
              cacheScope: "private",
              tools: [{ name: "echo_json", inputSchema: { type: "object", properties: { msg: { type: "string" } } } }],
              nextCursor: "page-2",
            },
          });
        }
        expect(cursor).toBe("page-2");
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: [{ name: "echo_sse", inputSchema: { type: "object" } }],
          },
        });
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "echo_json") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            structuredContent: { ok: true, value: 42 },
            content: [{ type: "text", text: "Structured result ready" }],
          },
        });
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "echo_sse") {
        const payload = JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            content: [{ type: "text", text: "streamed plain text" }],
          },
        });
        return sseResponse([
          ": keepalive\r\n\r\n",
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":1,"progress":50}}\r\n\r\n',
          "event: message\r\nda",
          `ta: ${payload}\r\n\r\n`,
        ]);
      }
      return new Response("unexpected", { status: 400 });
    }) as unknown as typeof fetch;

    const session = await connectMcpClient({
      url: MODERN_ENDPOINT,
      protocolMode: "auto",
      outbound: { baseFetch: mockFetchImpl },
    });

    try {
      expect(session.era).toBe("modern");
      expect(session.protocolVersion).toBe("2026-07-28");
      const tools = await session.listTools();
      expect(tools.map((t) => t.name)).toEqual(["echo_json", "echo_sse"]);

      const jsonOutcome = await session.callTool("echo_json", { msg: "hi" });
      expect(jsonOutcome).toMatchObject({
        kind: "complete",
        isError: false,
        structuredContent: { ok: true, value: 42 },
        text: "Structured result ready",
      });

      const sseOutcome = await session.callTool("echo_sse", {});
      expect(sseOutcome).toMatchObject({
        kind: "complete",
        isError: false,
        text: "streamed plain text",
      });

      expect(seenMethods).toEqual([
        "server/discover",
        "tools/list",
        "tools/list",
        "tools/call",
        "tools/call",
      ]);
      expect(seenHeaders[0]).toEqual({ version: "2026-07-28", method: "server/discover", name: null });
      expect(seenHeaders[3]).toEqual({ version: "2026-07-28", method: "tools/call", name: "echo_json" });
      expect(seenHeaders[4]).toEqual({ version: "2026-07-28", method: "tools/call", name: "echo_sse" });
    } finally {
      await session.close();
    }
  });

  it("supports Google-style stateless 2026-07-28 without server/discover via prior modern discovery", async () => {
    const methods: string[] = [];
    const mockFetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const rpc = JSON.parse(String(init?.body)) as JsonRpcRequestBody;
      methods.push(rpc.method);
      expect(headers.get("Authorization")).toBe("Bearer google-access");
      expect(headers.get("MCP-Protocol-Version")).toBe("2026-07-28");
      expect(headers.get("Mcp-Method")).toBe(rpc.method);
      if (rpc.method === "tools/call") {
        expect(headers.get("Mcp-Name")).toBe(String(rpc.params?.name));
      }
      if (rpc.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: [{ name: "list_tasks", inputSchema: { type: "object" } }],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          resultType: "complete",
          content: [],
          structuredContent: { tasks: [{ id: "t1", title: "Buy milk" }] },
        },
      });
    }) as unknown as typeof fetch;

    const session = await connectMcpClient({
      url: GOOGLE_TASKS_ENDPOINT,
      protocolMode: "2026-07-28",
      skipDiscoverProbe: true,
      bearerToken: "google-access",
      outbound: { baseFetch: mockFetchImpl },
    });

    try {
      expect(session.era).toBe("modern");
      expect(await session.listTools()).toHaveLength(1);
      const call = await session.callTool("list_tasks", {});
      expect(call).toMatchObject({
        kind: "complete",
        structuredContent: { tasks: [{ id: "t1", title: "Buy milk" }] },
      });
      expect(methods).toEqual(["tools/list", "tools/call"]);
    } finally {
      await session.close();
    }
  });

  it("rejects repeated pagination cursors and page-limit overflow", async () => {
    const loopFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const rpc = JSON.parse(String(init?.body)) as JsonRpcRequestBody;
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          resultType: "complete",
          ttlMs: 0,
          cacheScope: "private",
          tools: [{ name: "t", inputSchema: { type: "object" } }],
          nextCursor: "same",
        },
      });
    }) as unknown as typeof fetch;

    const session = await connectMcpClient({
      url: GOOGLE_TASKS_ENDPOINT,
      protocolMode: "2026-07-28",
      skipDiscoverProbe: true,
      outbound: { baseFetch: loopFetch },
    });
    try {
      await expect(session.listTools(3)).rejects.toThrowError(/repeated pagination cursor/i);
    } finally {
      await session.close();
    }
  });

  it("distinguishes anonymous tools/list from 401 tools/call", async () => {
    const mockFetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const rpc = JSON.parse(String(init?.body)) as JsonRpcRequestBody;
      if (rpc.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: [{ name: "send_mail", inputSchema: { type: "object" } }],
          },
        });
      }
      return new Response("Unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer realm="mcp", scope="mail.send"' },
      });
    }) as unknown as typeof fetch;

    const session = await connectMcpClient({
      url: GOOGLE_TASKS_ENDPOINT,
      protocolMode: "2026-07-28",
      skipDiscoverProbe: true,
      outbound: { baseFetch: mockFetchImpl },
    });
    try {
      const tools = await session.listTools();
      expect(tools.map((t) => t.name)).toEqual(["send_mail"]);
      await expect(session.callTool("send_mail", {})).rejects.toMatchObject({
        code: "authorization_required",
      });
    } finally {
      await session.close();
    }
  });

  it("documents strict 2026-07-28 SDK validation requiring resultType, ttlMs/cacheScope, and content array", async () => {
    let stage = 0;
    const missingFieldsFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const rpc = JSON.parse(String(init?.body)) as JsonRpcRequestBody;
      if (rpc.method === "tools/list") {
        stage++;
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: stage === 1
            ? { tools: [{ name: "list_tasks", inputSchema: { type: "object" } }] }
            : { resultType: "complete", tools: [{ name: "list_tasks", inputSchema: { type: "object" } }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { resultType: "complete", structuredContent: { tasks: [] } },
      });
    }) as unknown as typeof fetch;

    const session = await connectMcpClient({
      url: GOOGLE_TASKS_ENDPOINT,
      protocolMode: "2026-07-28",
      skipDiscoverProbe: true,
      outbound: { baseFetch: missingFieldsFetch },
    });
    try {
      await expect(session.listTools()).rejects.toThrowError(/missing required resultType/i);
      await expect(session.listTools()).rejects.toThrowError(/ttlMs/);
      await expect(session.callTool("list_tasks", {})).rejects.toThrowError(/expected array, received undefined/i);
    } finally {
      await session.close();
    }
  });

  it("surfaces Google isError reasons and maps -32021 to approval_unavailable", async () => {
    const mockFetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const rpc = JSON.parse(String(init?.body)) as JsonRpcRequestBody;
      if (rpc.params?.name === "denied_op") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            isError: true,
            content: [{ type: "text", text: "User declined the confirmation" }],
            _meta: { "google.com/error": { details: [{ reason: "UserDeniedAction" }] } },
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        error: { code: -32021, message: "Missing elicitation capability" },
      });
    }) as unknown as typeof fetch;

    const session = await connectMcpClient({
      url: GOOGLE_TASKS_ENDPOINT,
      protocolMode: "2026-07-28",
      skipDiscoverProbe: true,
      outbound: { baseFetch: mockFetchImpl },
    });
    try {
      const denied = await session.callTool("denied_op", {});
      expect(denied).toMatchObject({
        kind: "complete",
        isError: true,
        googleErrorReasons: ["UserDeniedAction"],
      });
      await expect(session.callTool("needs_cap", {})).rejects.toMatchObject({
        code: "approval_unavailable",
      });
    } finally {
      await session.close();
    }
  });
});

describe("Google form elicitation (input_required)", () => {
  const challengePayload = {
    resultType: "input_required",
    requestState: "opaque-google-state-v1==",
    inputRequests: {
      approval_choice: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message: "Delete task 'Pay rent'?",
          requestedSchema: {
            type: "object",
            properties: {
              approval_choice: {
                title: "Allow this Google action?",
                type: "string",
                enum: ["ALLOW_ONCE", "DENY"],
              },
            },
            required: ["approval_choice"],
          },
        },
      },
    },
  };

  it("supports manual pause/resume across separate Client instances with byte-exact requestState", async () => {
    const receivedCalls: Array<{ params: Record<string, unknown>; mcpName: string | null; mcpMethod: string | null }> = [];
    const mockFetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const rpc = JSON.parse(String(init?.body)) as JsonRpcRequestBody;
      receivedCalls.push({
        params: rpc.params ?? {},
        mcpName: headers.get("Mcp-Name"),
        mcpMethod: headers.get("Mcp-Method"),
      });
      if (!rpc.params?.inputResponses) {
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: challengePayload });
      }
      expect(rpc.params.requestState).toBe("opaque-google-state-v1==");
      const responses = rpc.params.inputResponses as Record<string, { action?: string; content?: Record<string, unknown> }>;
      if (responses.approval_choice?.action === "accept") {
        expect(responses.approval_choice.content).toEqual({ approval_choice: "ALLOW_ONCE" });
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { resultType: "complete", content: [], structuredContent: { deleted: true } },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          resultType: "complete",
          isError: true,
          content: [{ type: "text", text: "User declined the confirmation" }],
          _meta: { "google.com/error": { details: [{ reason: "UserDeniedAction" }] } },
        },
      });
    }) as unknown as typeof fetch;

    // Isolate 1 pauses on input_required
    const first = await connectMcpClient({
      url: GOOGLE_TASKS_ENDPOINT,
      protocolMode: "2026-07-28",
      skipDiscoverProbe: true,
      bearerToken: "tok",
      outbound: { baseFetch: mockFetchImpl },
    });
    const paused = await first.callTool("delete_task", { taskId: "t-1" });
    await first.close();

    expect(paused.kind).toBe("input_required");
    if (paused.kind !== "input_required") throw new Error("expected input_required");
    expect(paused.googleChallenge).toEqual({
      requestState: "opaque-google-state-v1==",
      key: "approval_choice",
      message: "Delete task 'Pay rent'?",
      question: "Allow this Google action?",
      allowOnce: true,
      enumValues: ["ALLOW_ONCE", "DENY"],
    });

    // Isolate 2 resumes with allow_once
    const allowSession = await connectMcpClient({
      url: GOOGLE_TASKS_ENDPOINT,
      protocolMode: "2026-07-28",
      skipDiscoverProbe: true,
      bearerToken: "tok",
      outbound: { baseFetch: mockFetchImpl },
    });
    const allowed = await allowSession.callTool(
      "delete_task",
      { taskId: "t-1" },
      createGoogleApprovalContinuation(paused.googleChallenge!, "allow_once"),
    );
    await allowSession.close();
    expect(allowed).toMatchObject({ kind: "complete", isError: false, structuredContent: { deleted: true } });

    // Deny continuation sends { action: "decline" }
    const denySession = await connectMcpClient({
      url: GOOGLE_TASKS_ENDPOINT,
      protocolMode: "2026-07-28",
      skipDiscoverProbe: true,
      bearerToken: "tok",
      outbound: { baseFetch: mockFetchImpl },
    });
    const denied = await denySession.callTool(
      "delete_task",
      { taskId: "t-1" },
      createGoogleApprovalContinuation(paused.googleChallenge!, "deny"),
    );
    await denySession.close();
    expect(denied).toMatchObject({
      kind: "complete",
      isError: true,
      googleErrorReasons: ["UserDeniedAction"],
    });

    expect(receivedCalls.every((c) => c.mcpMethod === "tools/call" && c.mcpName === "delete_task")).toBe(true);

    // Rejects allow_once when server did not advertise ALLOW_ONCE
    const noAllowChallenge = parseGoogleApprovalChallenge("s1", {
      approval_choice: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message: "Blocked",
          requestedSchema: { properties: { approval_choice: { enum: ["DENY"] } } },
        },
      },
    })!;
    expect(() => createGoogleApprovalContinuation(noAllowChallenge, "allow_once")).toThrowError(
      expect.objectContaining({ code: "approval_unavailable" }),
    );
  });

  it("supports SDK auto-fulfill elicitation handler in a single callTool() invocation", async () => {
    let calls = 0;
    const mockFetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      const rpc = JSON.parse(String(init?.body)) as JsonRpcRequestBody;
      if (calls === 1) {
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: challengePayload });
      }
      expect(rpc.params?.requestState).toBe("opaque-google-state-v1==");
      expect(rpc.params?.inputResponses).toEqual({
        approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
      });
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { resultType: "complete", content: [], structuredContent: { deleted: true } },
      });
    }) as unknown as typeof fetch;

    const elicitationHandler = vi.fn(async (prompt) => {
      expect(prompt.key).toBe("approval_choice");
      expect(prompt.allowOnce).toBe(true);
      return { action: "accept" as const, content: { approval_choice: "ALLOW_ONCE" } };
    });

    const session = await connectMcpClient({
      url: GOOGLE_TASKS_ENDPOINT,
      protocolMode: "2026-07-28",
      skipDiscoverProbe: true,
      inputRequiredAutoFulfill: true,
      elicitationHandler,
      outbound: { baseFetch: mockFetchImpl },
    });
    try {
      const outcome = await session.callTool("delete_task", { taskId: "t-1" });
      expect(outcome).toMatchObject({ kind: "complete", structuredContent: { deleted: true } });
      expect(elicitationHandler).toHaveBeenCalledTimes(1);
      expect(calls).toBe(2);
    } finally {
      await session.close();
    }
  });
});

describe("Legacy session-based Streamable HTTP versions", () => {
  it.each(["2025-11-25", "2025-06-18", "2025-03-26"])(
    "negotiates %s with initialize, tracks Mcp-Session-Id, handles tools/list + SSE tools/call, and terminates session",
    async (version) => {
      let deletedSessionId: string | null = null;
      const seenSessionIds: Array<string | null> = [];
      const seenVersions: Array<string | null> = [];

      const mockFetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const headers = new Headers(init?.headers);
        if (method === "DELETE") {
          deletedSessionId = headers.get("mcp-session-id");
          return new Response(null, { status: 204 });
        }
        if (method === "GET") {
          return new Response(null, { status: 405 });
        }
        const rpc = JSON.parse(String(init?.body)) as JsonRpcRequestBody;
        seenSessionIds.push(headers.get("mcp-session-id"));
        seenVersions.push(headers.get("mcp-protocol-version"));

        if (rpc.method === "server/discover") {
          return Response.json(
            { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } },
            { status: 404 },
          );
        }
        if (rpc.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                protocolVersion: version,
                capabilities: { tools: {} },
                serverInfo: { name: "legacy-server", version: "0.9.0" },
              },
            }),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "Mcp-Session-Id": `sess-${version}`,
              },
            },
          );
        }
        if (rpc.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (rpc.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [{ name: "ping", inputSchema: { type: "object" } }],
            },
          });
        }
        if (rpc.method === "tools/call") {
          return sseResponse([
            `data: ${JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: `pong-${version}` }] },
            })}\r\n\r\n`,
          ]);
        }
        return new Response("unexpected", { status: 400 });
      }) as unknown as typeof fetch;

      const session = await connectMcpClient({
        url: LEGACY_ENDPOINT,
        protocolMode: "auto",
        outbound: { baseFetch: mockFetchImpl },
      });

      expect(session.era).toBe("legacy");
      expect(session.protocolVersion).toBe(version);
      expect(session.sessionId).toBe(`sess-${version}`);

      const tools = await session.listTools();
      expect(tools.map((t) => t.name)).toEqual(["ping"]);
      const call = await session.callTool("ping", {});
      expect(call).toMatchObject({ kind: "complete", text: `pong-${version}` });

      await session.terminateSession();
      expect(deletedSessionId).toBe(`sess-${version}`);
      expect(session.sessionId).toBeUndefined();
      // initialize had no session id; initialized/tools/list/tools/call all carried the issued session id and version.
      expect(seenSessionIds.slice(2)).toEqual([`sess-${version}`, `sess-${version}`, `sess-${version}`]);
      expect(seenVersions.slice(2)).toEqual([version, version, version]);
      await session.close();
    },
  );
});

describe("SDK OAuth provider hooks", () => {
  const issuer = "https://auth.example.com";
  const serverUrl = "https://mcp.example.com/mcp";

  it("runs discovery, CIMD URL client ID, PKCE redirect with Google offline params, code exchange, and refresh", async () => {
    const store: McpOAuthStateStore = {};
    const redirected: URL[] = [];
    const tokenRequests: URLSearchParams[] = [];

    const mockFetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/.well-known/oauth-protected-resource")) {
        return Response.json({
          resource: serverUrl,
          authorization_servers: [issuer],
          scopes_supported: ["mcp.read", "mcp.write"],
        });
      }
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          client_id_metadata_document_supported: true,
        });
      }
      if (url === `${issuer}/token`) {
        const body = new URLSearchParams(String(init?.body));
        tokenRequests.push(body);
        if (body.get("grant_type") === "authorization_code") {
          return Response.json({
            access_token: "access-1",
            refresh_token: "refresh-1",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "mcp.read mcp.write",
          });
        }
        return Response.json({
          access_token: "access-2",
          refresh_token: "refresh-2",
          token_type: "Bearer",
          expires_in: 3600,
          scope: body.get("scope") ?? "mcp.read mcp.write",
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const provider = buildOAuthProvider({
      redirectUrl: "https://harness.example.com/setup/integrations/callback",
      clientMetadataUrl: "https://harness.example.com/oauth/client-metadata.json",
      clientMetadata: {
        redirect_uris: ["https://harness.example.com/setup/integrations/callback"],
        client_name: "Wear OS Harness",
      },
      googleOfflineAccess: true,
      store,
      scopeForRefresh: (tokens) => tokens.scope,
      onRedirect: (url) => { redirected.push(url); },
    });

    const step1 = await auth(provider, { serverUrl, fetchFn: mockFetchImpl });
    expect(step1).toBe("REDIRECT");
    expect(store.clientInformation?.client_id).toBe(
      "https://harness.example.com/oauth/client-metadata.json",
    );
    expect(store.codeVerifier).toBeTruthy();
    expect(redirected).toHaveLength(1);
    const authUrl = redirected[0]!;
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("access_type")).toBe("offline");
    expect(authUrl.searchParams.get("prompt")).toBe("consent");

    // Step 2: exchange code
    const step2 = await auth(provider, {
      serverUrl,
      authorizationCode: "code-123",
      fetchFn: mockFetchImpl,
    });
    expect(step2).toBe("AUTHORIZED");
    expect(store.tokens?.access_token).toBe("access-1");
    expect(store.tokens?.refresh_token).toBe("refresh-1");
    expect(tokenRequests[0]?.get("code_verifier")).toBe(store.codeVerifier);

    // Issuer isolation check
    expect(await provider.tokens({ issuer: "https://evil.example.com" })).toBeUndefined();
    expect(await provider.clientInformation({ issuer: "https://evil.example.com" })).toBeUndefined();

    // Step 3: refresh rotation with scopeForRefresh
    const step3 = await auth(provider, {
      serverUrl,
      fetchFn: mockFetchImpl,
    });
    expect(step3).toBe("AUTHORIZED");
    expect(tokenRequests).toHaveLength(2);
    expect(tokenRequests[1]?.get("grant_type")).toBe("refresh_token");
    expect(tokenRequests[1]?.get("refresh_token")).toBe("refresh-1");
    expect(tokenRequests[1]?.get("scope")).toBe("mcp.read mcp.write");
    expect(store.tokens?.access_token).toBe("access-2");
    expect(store.tokens?.refresh_token).toBe("refresh-2");

    // Preserve prior refresh_token when refresh response omits it (same issuer only)
    await provider.saveTokens({ access_token: "access-3", token_type: "Bearer" }, { issuer });
    expect(store.tokens?.access_token).toBe("access-3");
    expect(store.tokens?.refresh_token).toBe("refresh-2");
    await provider.saveTokens(
      { access_token: "other-access", token_type: "Bearer" },
      { issuer: "https://other-issuer.example.com" },
    );
    expect(store.tokens?.refresh_token).toBeUndefined();

    await provider.invalidateCredentials?.("tokens");
    expect(store.tokens).toBeUndefined();
    expect(store.clientInformation?.client_id).toBeTruthy();
    await provider.invalidateCredentials?.("all");
    expect(store.clientInformation).toBeUndefined();
  });

  it("falls back to DCR and supports static Google client credentials", async () => {
    const dcrStore: McpOAuthStateStore = {};
    const dcrFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/.well-known/oauth-protected-resource")) {
        return Response.json({ resource: serverUrl, authorization_servers: [issuer] });
      }
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url === `${issuer}/register`) {
        const client: OAuthClientInformationFull = {
          client_id: "dcr-client-1",
          redirect_uris: ["https://harness.example.com/cb"],
        };
        return Response.json(client, { status: 201 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const dcrProvider = buildOAuthProvider({
      redirectUrl: "https://harness.example.com/cb",
      clientMetadata: { redirect_uris: ["https://harness.example.com/cb"], client_name: "Harness" },
      store: dcrStore,
    });
    expect(await auth(dcrProvider, { serverUrl, fetchFn: dcrFetch })).toBe("REDIRECT");
    expect(dcrStore.clientInformation?.client_id).toBe("dcr-client-1");

    const manualStore: McpOAuthStateStore = {};
    const manualProvider = buildOAuthProvider({
      redirectUrl: "https://harness.example.com/cb",
      clientMetadata: { redirect_uris: ["https://harness.example.com/cb"], client_name: "Harness" },
      staticClientInformation: { client_id: "google-cid", client_secret: "google-secret", issuer },
      googleOfflineAccess: true,
      store: manualStore,
    });
    expect(await auth(manualProvider, { serverUrl, fetchFn: dcrFetch })).toBe("REDIRECT");
    expect(manualStore.clientInformation).toBeUndefined();
    const augmented = augmentGoogleAuthorizationUrl(new URL("https://accounts.google.com/o/oauth2/v2/auth"));
    expect(augmented.searchParams.get("access_type")).toBe("offline");
    expect(augmented.searchParams.get("prompt")).toBe("consent");
    expect(manualStore.lastAuthorizationUrl).toContain("access_type=offline");
  });
});

describe("Request timeouts", () => {
  it("aborts hanging requests with timeout error", async () => {
    const hangingFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError"));
        }, { once: true });
      }),
    ) as unknown as typeof fetch;

    await expect(
      connectMcpClient({
        url: MODERN_ENDPOINT,
        protocolMode: "2026-07-28",
        timeoutMs: 40,
        outbound: { baseFetch: hangingFetch, timeoutMs: 40 },
      }),
    ).rejects.toMatchObject({ code: "timeout" } satisfies Partial<McpClientError>);
  });
});

describe("Outbound destination, header, DNS, and redirect protections", () => {
  it("blocks insecure schemes, URL userinfo, internal hostnames, and private/mapped IP literals", async () => {
    const blockedUrls = [
      ["http://mcp.example.com/mcp", "insecure_scheme"],
      ["ftp://mcp.example.com/mcp", "insecure_scheme"],
      ["file:///etc/passwd", "insecure_scheme"],
      ["https://user:pass@mcp.example.com/mcp", "url_credentials_forbidden"],
      ["https://token@mcp.example.com/mcp", "url_credentials_forbidden"],
      ["https://localhost/mcp", "blocked_hostname"],
      ["https://localhost./mcp", "blocked_hostname"],
      ["https://api.localhost/mcp", "blocked_hostname"],
      ["https://service.internal/mcp", "blocked_hostname"],
      ["https://printer.local/mcp", "blocked_hostname"],
      ["https://gw.home.arpa/mcp", "blocked_hostname"],
      ["https://metadata.google.internal/computeMetadata/v1/", "blocked_hostname"],
      ["https://redis/mcp", "blocked_hostname"],
      ["https://0.0.0.0/mcp", "blocked_ip_literal"],
      ["https://10.0.0.1/mcp", "blocked_ip_literal"],
      ["https://100.64.0.1/mcp", "blocked_ip_literal"],
      ["https://127.0.0.1/mcp", "blocked_ip_literal"],
      ["https://127.1/mcp", "blocked_ip_literal"],
      ["https://2130706433/mcp", "blocked_ip_literal"],
      ["https://0x7f000001/mcp", "blocked_ip_literal"],
      ["https://169.254.169.254/latest/meta-data/", "blocked_ip_literal"],
      ["https://172.16.0.1/mcp", "blocked_ip_literal"],
      ["https://172.31.255.254/mcp", "blocked_ip_literal"],
      ["https://192.168.1.10/mcp", "blocked_ip_literal"],
      ["https://198.18.0.1/mcp", "blocked_ip_literal"],
      ["https://203.0.113.1/mcp", "blocked_ip_literal"],
      ["https://224.0.0.1/mcp", "blocked_ip_literal"],
      ["https://255.255.255.255/mcp", "blocked_ip_literal"],
      ["https://[::]/mcp", "blocked_ip_literal"],
      ["https://[::1]/mcp", "blocked_ip_literal"],
      ["https://[::ffff:127.0.0.1]/mcp", "blocked_ip_literal"],
      ["https://[::ffff:7f00:1]/mcp", "blocked_ip_literal"],
      ["https://[::ffff:8.8.8.8]/mcp", "blocked_ip_literal"],
      ["https://[64:ff9b::127.0.0.1]/mcp", "blocked_ip_literal"],
      ["https://[fc00::1]/mcp", "blocked_ip_literal"],
      ["https://[fd12:3456::1]/mcp", "blocked_ip_literal"],
      ["https://[fe80::1]/mcp", "blocked_ip_literal"],
      ["https://[ff02::1]/mcp", "blocked_ip_literal"],
      ["https://[2001:db8::1]/mcp", "blocked_ip_literal"],
      ["https://[2002:7f00:1::]/mcp", "blocked_ip_literal"],
    ] as const;

    for (const [url, expectedCode] of blockedUrls) {
      await expect(validateOutboundUrl(url)).rejects.toMatchObject({ code: expectedCode });
    }

    expect(isBlockedIpLiteral("fe80::1%eth0")).toBe(true);
    expect(isBlockedIpLiteral("2606:4700:::1111")).toBe(true);
    expect(isBlockedIpLiteral(":2606:4700::1111")).toBe(true);
    expect(isBlockedIpLiteral("2606:4700::1111:")).toBe(true);
    expect(isBlockedIpLiteral("2606:::1.2.3.4")).toBe(true);
    expect(isBlockedIpLiteral("8.8.8.8")).toBe(false);
    expect(isBlockedIpLiteral("2606:4700:4700::1111")).toBe(false);
    expect(isBlockedHostname("mcp.example.com")).toBe(false);
    await expect(validateOutboundUrl("https://mcp.example.com/mcp/v1")).resolves.toBeInstanceOf(URL);
    await expect(validateOutboundUrl("https://8.8.8.8/mcp")).resolves.toBeInstanceOf(URL);
  });

  it("blocks unsafe headers and validates DNS resolver hook fail-closed", async () => {
    expect(() => validateOutboundHeaders({ Host: "evil.example" })).toThrowError(OutboundPolicyError);
    expect(() => validateOutboundHeaders({ Cookie: "sid=1" })).toThrowError(OutboundPolicyError);
    expect(() => validateOutboundHeaders({ "Transfer-Encoding": "chunked" })).toThrowError(OutboundPolicyError);
    expect(() => validateOutboundHeaders({ "X-Forwarded-For": "127.0.0.1" })).toThrowError(OutboundPolicyError);
    expect(() => validateOutboundHeaders({ "CF-Connecting-IP": "1.2.3.4" })).toThrowError(OutboundPolicyError);
    expect(() => validateOutboundHeaders({ Authorization: "Bearer ok", "X-API-Key": "k", "Mcp-Method": "tools/list" })).not.toThrow();

    await expect(
      validateOutboundUrl("https://rebind.example.com/mcp", { requireDnsResolution: true }),
    ).rejects.toMatchObject({ code: "dns_resolution_required" });

    await expect(
      validateOutboundUrl("https://rebind.example.com/mcp", {
        resolveHostIps: async () => ["8.8.8.8", "10.0.0.5"],
      }),
    ).rejects.toMatchObject({ code: "blocked_resolved_ip" });

    await expect(
      validateOutboundUrl("https://rebind.example.com/mcp", {
        resolveHostIps: async () => [],
      }),
    ).rejects.toMatchObject({ code: "dns_resolution_failed" });

    await expect(
      validateOutboundUrl("https://public.example.com/mcp", {
        resolveHostIps: async () => ["8.8.8.8", "2606:4700:4700::1111"],
      }),
    ).resolves.toBeInstanceOf(URL);
  });

  it("forces redirect: manual and validates redirect hops", async () => {
    const manualCalls: RequestInit[] = [];
    const baseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      manualCalls.push(init ?? {});
      const url = String(input);
      if (url.endsWith("/reject")) {
        return new Response(null, { status: 307, headers: { Location: "https://mcp.example.com/next" } });
      }
      if (url.endsWith("/cross")) {
        return new Response(null, { status: 307, headers: { Location: "https://other.example.com/mcp" } });
      }
      if (url.endsWith("/downgrade")) {
        return new Response(null, { status: 307, headers: { Location: "http://mcp.example.com/mcp" } });
      }
      if (url.endsWith("/private")) {
        return new Response(null, { status: 307, headers: { Location: "https://169.254.169.254/latest" } });
      }
      if (url.endsWith("/hop1")) {
        return new Response(null, { status: 307, headers: { Location: "/hop2" } });
      }
      if (url.endsWith("/hop2")) {
        return Response.json({ ok: true });
      }
      if (url.endsWith("/post302")) {
        return new Response(null, { status: 302, headers: { Location: "/hop2" } });
      }
      return Response.redirect("https://mcp.example.com/hop2", 307);
    }) as unknown as typeof fetch;

    const strictFetch = createSafeOutboundFetch({ baseFetch, redirectMode: "reject" });
    await expect(strictFetch("https://mcp.example.com/reject", { redirect: "follow" })).rejects.toMatchObject({
      code: "redirect_not_allowed",
    });
    expect(manualCalls[0]?.redirect).toBe("manual");

    const sameOriginFetch = createSafeOutboundFetch({ baseFetch, redirectMode: "validate-same-origin", maxRedirects: 2 });
    await expect(sameOriginFetch("https://mcp.example.com/cross")).rejects.toMatchObject({
      code: "redirect_cross_origin",
    });
    await expect(sameOriginFetch("https://mcp.example.com/downgrade")).rejects.toMatchObject({
      code: "insecure_scheme",
    });
    await expect(sameOriginFetch("https://mcp.example.com/private")).rejects.toMatchObject({
      code: "blocked_ip_literal",
    });
    await expect(sameOriginFetch("https://mcp.example.com/post302", { method: "POST" })).rejects.toMatchObject({
      code: "redirect_method_change",
    });
    const ok = await sameOriginFetch("https://mcp.example.com/hop1", { method: "POST" });
    expect(await ok.json()).toEqual({ ok: true });

    // Preserve Request headers and body through createSafeOutboundFetch
    let capturedHeader: string | null = null;
    let capturedBody = "";
    const reqFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedHeader = new Headers(init?.headers).get("X-Custom-Auth");
      if (init?.body instanceof ReadableStream) {
        capturedBody = await new Response(init.body).text();
      } else if (typeof init?.body === "string") {
        capturedBody = init.body;
      }
      return Response.json({ echoed: true });
    }) as unknown as typeof fetch;

    const reqSafeFetch = createSafeOutboundFetch({ baseFetch: reqFetch, redirectMode: "validate-same-origin" });
    const req = new Request("https://mcp.example.com/echo", {
      method: "POST",
      headers: { "X-Custom-Auth": "secret-val", "Content-Type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });
    const echoRes = await reqSafeFetch(req);
    expect(await echoRes.json()).toEqual({ echoed: true });
    expect(capturedHeader).toBe("secret-val");
    expect(capturedBody).toBe('{"hello":"world"}');

    // Non-replayable ReadableStream body cannot be replayed across redirect
    const redirectStreamFetch = vi.fn(async () =>
      new Response(null, { status: 307, headers: { Location: "/hop2" } }),
    ) as unknown as typeof fetch;
    const streamSafeFetch = createSafeOutboundFetch({
      baseFetch: redirectStreamFetch,
      redirectMode: "validate-same-origin",
    });
    await expect(
      streamSafeFetch(
        new Request("https://mcp.example.com/hop1", {
          method: "POST",
          body: JSON.stringify({ stream: true }),
        }),
      ),
    ).rejects.toMatchObject({ code: "redirect_not_allowed" });
  });
});

describe("Cloudflare Workers (workerd via Miniflare) runtime verification", () => {
  it("runs bundled MCP SDK stateless, session-based, elicitation, OAuth, timeout, and outbound checks inside workerd", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "wkr021-workerd-"));
    const outDir = join(workDir, "out");
    const entryFile = join(workDir, "entry.ts");
    const mcpClientPath = resolve(process.cwd(), "src/mcpClient.ts");
    const outboundPath = resolve(process.cwd(), "src/utils/outbound.ts");
    const sdkIndexPath = resolve(process.cwd(), "node_modules/@modelcontextprotocol/client/dist/index.mjs");

    writeFileSync(
      entryFile,
      `
import { auth } from ${JSON.stringify(sdkIndexPath)};
import {
  buildOAuthProvider,
  connectMcpClient,
  createGoogleApprovalContinuation,
  detectLegacySseEndpoint,
} from ${JSON.stringify(mcpClientPath)};
import {
  probeWorkerdDnsCapabilities,
  validateOutboundUrl,
} from ${JSON.stringify(outboundPath)};

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/caps") {
      return Response.json(probeWorkerdDnsCapabilities());
    }
    if (url.pathname === "/auto-modern") {
      const session = await connectMcpClient({
        url: "https://auto-mcp.example.com/mcp",
        protocolMode: "auto",
      });
      const tools = await session.listTools();
      const result = await session.callTool("greet", { who: "workerd" });
      await session.close();
      return Response.json({
        era: session.era,
        protocolVersion: session.protocolVersion,
        tools: tools.map(t => t.name),
        result,
      });
    }
    if (url.pathname === "/modern") {
      const session = await connectMcpClient({
        url: "https://tasksmcp.googleapis.com/mcp/v1",
        protocolMode: "2026-07-28",
        skipDiscoverProbe: true,
        bearerToken: "workerd-token",
      });
      const tools = await session.listTools();
      const first = await session.callTool("delete_task", { taskId: "t1" });
      if (first.kind !== "input_required" || !first.googleChallenge) {
        return Response.json({ error: "expected_input_required" }, { status: 500 });
      }
      const second = await session.callTool(
        "delete_task",
        { taskId: "t1" },
        createGoogleApprovalContinuation(first.googleChallenge, "allow_once"),
      );
      const sse = await session.callTool("stream_task", {});
      await session.close();
      return Response.json({ era: session.era, tools: tools.map(t => t.name), second, sse });
    }
    if (url.pathname === "/legacy") {
      const session = await connectMcpClient({
        url: "https://legacy-mcp.example.com/mcp",
        protocolMode: "auto",
      });
      const tools = await session.listTools();
      const result = await session.callTool("ping", {});
      const sessionId = session.sessionId;
      await session.terminateSession();
      await session.close();
      return Response.json({
        era: session.era,
        protocolVersion: session.protocolVersion,
        sessionId,
        terminatedSessionId: session.sessionId ?? null,
        tools: tools.map(t => t.name),
        result,
      });
    }
    if (url.pathname === "/legacy-sse-detect") {
      const isLegacy = await detectLegacySseEndpoint("https://old-sse.example.com/sse", fetch);
      return Response.json({ isLegacy });
    }
    if (url.pathname === "/outbound") {
      const checks: Record<string, string> = {};
      for (const [name, target] of [
        ["http", "http://mcp.example.com/mcp"],
        ["loopback", "https://127.0.0.1/mcp"],
        ["mappedIpv6", "https://[::ffff:127.0.0.1]/mcp"],
        ["userinfo", "https://user:pass@mcp.example.com/mcp"],
        ["metadata", "https://169.254.169.254/latest/meta-data/"],
      ] as const) {
        try {
          await validateOutboundUrl(target);
          checks[name] = "allowed";
        } catch (err: unknown) {
          checks[name] = (err as { code?: string }).code ?? "error";
        }
      }
      return Response.json(checks);
    }
    if (url.pathname === "/redirect") {
      try {
        const session = await connectMcpClient({
          url: "https://redirect.example.com/mcp",
          protocolMode: "2026-07-28",
          skipDiscoverProbe: true,
        });
        await session.listTools();
        await session.close();
        return Response.json({ code: "allowed" });
      } catch (err: unknown) {
        return Response.json({ code: (err as { code?: string }).code ?? "error", message: (err as Error).message });
      }
    }
    if (url.pathname === "/timeout") {
      try {
        await connectMcpClient({
          url: "https://slow.example.com/mcp",
          protocolMode: "2026-07-28",
          timeoutMs: 60,
          outbound: { timeoutMs: 60 },
        });
        return Response.json({ code: "completed" });
      } catch (err: unknown) {
        return Response.json({ code: (err as { code?: string }).code ?? "error" });
      }
    }
    if (url.pathname === "/auth") {
      const store: Record<string, unknown> = {};
      const provider = buildOAuthProvider({
        redirectUrl: "https://harness.example.com/cb",
        clientMetadataUrl: "https://harness.example.com/oauth/client.json",
        clientMetadata: { redirect_uris: ["https://harness.example.com/cb"], client_name: "Harness" },
        googleOfflineAccess: true,
        store,
        scopeForRefresh: (tokens) => tokens.scope,
      });
      const step1 = await auth(provider, { serverUrl: "https://oauth-mcp.example.com/mcp", fetchFn: fetch });
      const step2 = await auth(provider, {
        serverUrl: "https://oauth-mcp.example.com/mcp",
        authorizationCode: "workerd-code",
        fetchFn: fetch,
      });
      const afterExchange = { ...(store.tokens as Record<string, unknown>) };
      const step3 = await auth(provider, { serverUrl: "https://oauth-mcp.example.com/mcp", fetchFn: fetch });
      return Response.json({
        step1,
        step2,
        step3,
        authUrl: store.lastAuthorizationUrl,
        afterExchange,
        afterRefresh: store.tokens,
      });
    }
    return new Response("not found", { status: 404 });
  },
};
`,
    );

    const mockUpstreamModule = `
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.hostname === "redirect.example.com") {
      return new Response(null, { status: 307, headers: { Location: "https://127.0.0.1/mcp" } });
    }
    if (url.hostname === "slow.example.com") {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return new Response("late", { status: 200 });
    }
    if (url.hostname === "old-sse.example.com") {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(": keepalive\\r\\n\\r\\nev"));
          controller.enqueue(encoder.encode("ent: endpoint\\r\\ndata: /messages?sid=1\\r\\n\\r\\n"));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    }
    if (url.hostname === "oauth-mcp.example.com" && url.pathname.includes("oauth-protected-resource")) {
      return Response.json({
        resource: "https://oauth-mcp.example.com/mcp",
        authorization_servers: ["https://auth-workerd.example.com"],
        scopes_supported: ["mcp.read"],
      });
    }
    if (url.hostname === "auth-workerd.example.com" && url.pathname.includes("oauth-authorization-server")) {
      return Response.json({
        issuer: "https://auth-workerd.example.com",
        authorization_endpoint: "https://auth-workerd.example.com/authorize",
        token_endpoint: "https://auth-workerd.example.com/token",
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        client_id_metadata_document_supported: true,
      });
    }
    if (url.hostname === "auth-workerd.example.com" && url.pathname === "/token") {
      const body = new URLSearchParams(await request.text());
      if (body.get("grant_type") === "authorization_code") {
        return Response.json({
          access_token: "w-access-1",
          refresh_token: "w-refresh-1",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "mcp.read",
        });
      }
      // Deliberately omit refresh_token to prove provider preserves prior token in workerd
      return Response.json({
        access_token: "w-access-2",
        token_type: "Bearer",
        expires_in: 3600,
        scope: body.get("scope") ?? "mcp.read",
      });
    }
    if (request.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    if (request.method === "GET") {
      return new Response(null, { status: 405 });
    }
    const rpc = await request.json();
    if (url.hostname === "auto-mcp.example.com") {
      if (rpc.method === "server/discover") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            ttlMs: 0,
            cacheScope: "private",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
          },
        });
      }
      if (rpc.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: [{ name: "greet", inputSchema: { type: "object" } }],
          },
        });
      }
      if (rpc.method === "tools/call") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            content: [{ type: "text", text: "hello-" + (rpc.params?.arguments?.who ?? "") }],
          },
        });
      }
    }
    if (url.hostname === "tasksmcp.googleapis.com") {
      if (rpc.method === "tools/list") {
        if (!rpc.params?.cursor) {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { resultType: "complete", ttlMs: 0, cacheScope: "private", tools: [{ name: "delete_task", inputSchema: { type: "object" } }], nextCursor: "p2" },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { resultType: "complete", ttlMs: 0, cacheScope: "private", tools: [{ name: "stream_task", inputSchema: { type: "object" } }] },
        });
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "delete_task") {
        if (!rpc.params?.inputResponses) {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              resultType: "input_required",
              requestState: "workerd-state-1",
              inputRequests: {
                approval_choice: {
                  method: "elicitation/create",
                  params: {
                    mode: "form",
                    message: "Delete task?",
                    requestedSchema: {
                      type: "object",
                      properties: {
                        approval_choice: { title: "Allow?", type: "string", enum: ["ALLOW_ONCE", "DENY"] },
                      },
                    },
                  },
                },
              },
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { resultType: "complete", content: [], structuredContent: { deleted: true } },
        });
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "stream_task") {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(": keepalive\\r\\n\\r\\n"));
            controller.enqueue(encoder.encode("data: " + JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { resultType: "complete", content: [{ type: "text", text: "workerd-sse-ok" }] },
            }) + "\\r\\n\\r\\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      }
    }
    if (url.hostname === "legacy-mcp.example.com") {
      if (rpc.method === "server/discover") {
        return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "not found" } }, { status: 404 });
      }
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1.0" } },
        }), { status: 200, headers: { "Content-Type": "application/json", "Mcp-Session-Id": "w-sess-1" } });
      }
      if (rpc.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (rpc.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "ping", inputSchema: { type: "object" } }] } });
      }
      if (rpc.method === "tools/call") {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(": keepalive\\r\\n\\r\\n"));
            controller.enqueue(encoder.encode("data: " + JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: "legacy-workerd-sse-ok" }] },
            }) + "\\r\\n\\r\\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      }
    }
    return new Response("unhandled", { status: 400 });
  },
};
`;

    let mf: Miniflare | undefined;
    try {
      execFileSync(
        resolve(process.cwd(), "node_modules/.bin/wrangler"),
        [
          "deploy",
          "--dry-run",
          entryFile,
          "--name",
          "wkr021-spike-test",
          "--compatibility-date",
          "2025-01-01",
          "--outdir",
          outDir,
        ],
        { stdio: "pipe" },
      );

      const bundledCode = readFileSync(join(outDir, "entry.js"), "utf8");
      mf = new Miniflare({
        workers: [
          {
            config: {
              name: "wkr021-spike-test",
              compatibilityDate: "2025-01-01",
              manifest: {
                mainModule: "index.js",
                modules: {
                  "index.js": { type: "esm", contents: bundledCode },
                },
              },
            },
            dev: {
              outboundService: {
                type: "worker",
                worker: "mock-mcp-upstream",
              },
            },
          },
          {
            config: {
              name: "mock-mcp-upstream",
              compatibilityDate: "2025-01-01",
              manifest: {
                mainModule: "upstream.js",
                modules: {
                  "upstream.js": { type: "esm", contents: mockUpstreamModule },
                },
              },
            },
          },
        ],
      });

      const capsRes = await mf.dispatchFetch("https://worker.test/caps");
      expect(capsRes.status).toBe(200);
      expect(await capsRes.json()).toEqual({
        hasGlobalDns: false,
        hasAbortSignalTimeout: true,
        hasAbortSignalAny: true,
        manualRedirectSupported: true,
      });

      const autoModernRes = await mf.dispatchFetch("https://worker.test/auto-modern");
      expect(autoModernRes.status).toBe(200);
      expect(await autoModernRes.json()).toMatchObject({
        era: "modern",
        protocolVersion: "2026-07-28",
        tools: ["greet"],
        result: { kind: "complete", text: "hello-workerd" },
      });

      const modernRes = await mf.dispatchFetch("https://worker.test/modern");
      expect(modernRes.status).toBe(200);
      expect(await modernRes.json()).toMatchObject({
        era: "modern",
        tools: ["delete_task", "stream_task"],
        second: { kind: "complete", isError: false, structuredContent: { deleted: true } },
        sse: { kind: "complete", isError: false, text: "workerd-sse-ok" },
      });

      const legacyRes = await mf.dispatchFetch("https://worker.test/legacy");
      expect(legacyRes.status).toBe(200);
      expect(await legacyRes.json()).toMatchObject({
        era: "legacy",
        protocolVersion: "2025-11-25",
        sessionId: "w-sess-1",
        terminatedSessionId: null,
        tools: ["ping"],
        result: { kind: "complete", text: "legacy-workerd-sse-ok" },
      });

      const legacySseRes = await mf.dispatchFetch("https://worker.test/legacy-sse-detect");
      expect(legacySseRes.status).toBe(200);
      expect(await legacySseRes.json()).toEqual({ isLegacy: true });

      const outboundRes = await mf.dispatchFetch("https://worker.test/outbound");
      expect(outboundRes.status).toBe(200);
      expect(await outboundRes.json()).toEqual({
        http: "insecure_scheme",
        loopback: "blocked_ip_literal",
        mappedIpv6: "blocked_ip_literal",
        userinfo: "url_credentials_forbidden",
        metadata: "blocked_ip_literal",
      });

      const redirectRes = await mf.dispatchFetch("https://worker.test/redirect");
      expect(redirectRes.status).toBe(200);
      expect(await redirectRes.json()).toMatchObject({
        code: "invalid_endpoint",
        message: expect.stringMatching(/blocked/i),
      });

      const timeoutRes = await mf.dispatchFetch("https://worker.test/timeout");
      expect(timeoutRes.status).toBe(200);
      expect(await timeoutRes.json()).toEqual({ code: "timeout" });

      const authRes = await mf.dispatchFetch("https://worker.test/auth");
      expect(authRes.status).toBe(200);
      const authOutcome = await authRes.json() as {
        step1: string;
        step2: string;
        step3: string;
        authUrl: string;
        afterExchange: { access_token: string; refresh_token?: string };
        afterRefresh: { access_token: string; refresh_token?: string };
      };
      expect(authOutcome.step1).toBe("REDIRECT");
      expect(authOutcome.step2).toBe("AUTHORIZED");
      expect(authOutcome.step3).toBe("AUTHORIZED");
      expect(authOutcome.authUrl).toContain("access_type=offline");
      expect(authOutcome.authUrl).toContain("prompt=consent");
      expect(authOutcome.afterExchange).toMatchObject({
        access_token: "w-access-1",
        refresh_token: "w-refresh-1",
      });
      expect(authOutcome.afterRefresh).toMatchObject({
        access_token: "w-access-2",
        refresh_token: "w-refresh-1",
      });
    } finally {
      await mf?.dispose();
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 30_000);
});
