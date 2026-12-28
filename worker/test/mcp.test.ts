import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { dispatchDynamicMcpTool } from "../src/integrations/dispatcher";
import { listEnabledCatalogToolsForUser } from "../src/integrations/registry";
import { buildDynamicToolCatalog } from "../src/integrations/schema";
import type { Env } from "../src/types/env";
import { createMockD1 } from "./helpers/mockD1";
import { ensureTestUser, seedGoogleMcpConnection, TEST_INTEGRATION_KEY } from "./helpers/mockGoogleConnections";
import { mockFetch } from "./helpers/mockFetch";
import { mockMcp } from "./helpers/mockMcp";

const endpoint = "https://tasksmcp.googleapis.com/mcp/v1";

let db: D1Database;
let dispose: () => Promise<void>;
let seq = 0;

beforeAll(async () => {
  ({ db, dispose } = await createMockD1());
});

afterAll(async () => {
  await dispose?.();
});

async function testSetup() {
  seq += 1;
  const userId = `mcp_user_${seq}`;
  await ensureTestUser(db, userId);
  const env: Env = {
    DB: db,
    GEMINI_MODEL: "test",
    GEMINI_API_KEY: "key",
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "csecret",
    INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
  };
  await seedGoogleMcpConnection({
    db,
    env,
    userId,
    service: "tasks",
    accessToken: "per-user",
  });
  const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
  const findBinding = (toolName: string) => {
    const binding = [...catalog.byFunctionName.values()].find((b) => b.toolName === toolName);
    if (!binding) throw new Error(`Missing binding for ${toolName}`);
    return binding;
  };
  return { env, userId, findBinding };
}

afterEach(() => vi.unstubAllGlobals());

it("executes dynamic MCP calls over generic SDK SSE responses using the user connection token", async () => {
  const { env, userId, findBinding } = await testSetup();
  const mock = mockFetch([
    {
      method: "POST",
      url: endpoint,
      response: async (request) => {
        const rpc = (await request.json()) as { method: string; id: string };
        expect(request.headers.get("Authorization")).toBe("Bearer per-user");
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
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(': Google keepalive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n'));
            controller.enqueue(encoder.encode("event: message\r\nda"));
            controller.enqueue(
              encoder.encode(
                "ta: " +
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpc.id,
                    result: {
                      resultType: "complete",
                      content: [{ type: "text", text: '{"tasks":[]}' }],
                    },
                  }) +
                  "\r\n\r\n",
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      },
    },
  ]);

  const res = await dispatchDynamicMcpTool({
    env,
    userId,
    clientCaptureId: "cap-sse",
    stepKey: "tool-0-0",
    binding: findBinding("list_tasks"),
    args: {},
  });
  expect(res.summary.isError).toBe(false);
  expect(res.response.result).toBe('{"tasks":[]}');
  mock.assertCalls(2);
});

it.each([
  [{ error: { code: -32021, message: "Elicitation capability required" } }, "approval_unavailable", true],
  [{ error: { code: -32602, message: "Invalid params" } }, "request_rejected", true],
  [{ result: { resultType: "complete", content: [], isError: true, _meta: { "google.com/error": { details: [{ reason: "AdminPolicyBlock" }] } } } }, "google_policy_block", true],
  [{ result: { resultType: "complete", content: [{ type: "text", text: "Invalid task" }], isError: true } }, null, false],
])("surfaces JSON-RPC and tool-level errors via generic SDK without replaying the write", async (payload, code, throws) => {
  const { env, userId, findBinding } = await testSetup();
  const mock = mockFetch([
    mockMcp("tasks", ({ id }) => Response.json({ jsonrpc: "2.0", id, ...payload })),
  ]);
  const invoke = () =>
    dispatchDynamicMcpTool({
      env,
      userId,
      clientCaptureId: `cap-err-${seq}`,
      stepKey: "tool-0-0",
      binding: findBinding("delete_task"),
      args: { taskId: "task" },
    });
  if (throws) {
    await expect(invoke()).rejects.toMatchObject({ code });
    await expect(invoke()).rejects.toMatchObject({ code });
  } else {
    const first = await invoke();
    expect(first.summary.isError).toBe(true);
    const second = await invoke();
    expect(second.summary.isError).toBe(true);
  }
  mock.assertCalls(2);
});

it("rejects redirects without following them via safe outbound fetch", async () => {
  const { env, userId, findBinding } = await testSetup();
  const mock = mockFetch([
    {
      method: "POST",
      url: endpoint,
      response: (request) => {
        expect(request.redirect).toBe("manual");
        return new Response(null, { status: 307, headers: { Location: "https://redirect.example" } });
      },
    },
  ]);
  await expect(
    dispatchDynamicMcpTool({
      env,
      userId,
      clientCaptureId: "cap-redir",
      stepKey: "tool-0-0",
      binding: findBinding("list_tasks"),
      args: {},
    }),
  ).rejects.toMatchObject({ code: "connection_unavailable" });
  mock.assertCalls(1);
});
