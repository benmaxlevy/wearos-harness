import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { executeAdapterMcpTool } from "../src/integrations/dispatcher";
import type { Env } from "../src/types/env";
import { createMockD1 } from "./helpers/mockD1";
import { ensureTestUser, seedGoogleMcpConnection, TEST_INTEGRATION_KEY } from "./helpers/mockGoogleConnections";
import { mockFetch } from "./helpers/mockFetch";
import { mockKv } from "./helpers/mockKv";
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
    PIPELINE_KV: mockKv(),
    DB: db,
    GEMINI_MODEL: "test",
    GEMINI_API_KEY: "key",
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "csecret",
    INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
  };
  const seeded = await seedGoogleMcpConnection({
    db,
    env,
    userId,
    service: "tasks",
    accessToken: "per-user",
  });
  return { env, userId, connectionId: seeded.connection.id };
}

afterEach(() => vi.unstubAllGlobals());

it("executes adapter calls over generic SDK SSE responses using the user connection token", async () => {
  const { env, userId, connectionId } = await testSetup();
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

  const res = await executeAdapterMcpTool<{ tasks: unknown[] }>({
    env,
    userId,
    connectionId,
    clientCaptureId: "cap-sse",
    stepKey: "step-0:list_tasks",
    toolName: "list_tasks",
    args: {},
    isReadOnly: true,
  });
  expect(res.value).toEqual({ tasks: [] });
  mock.assertCalls(2);
});

it.each([
  [{ error: { code: -32021, message: "Elicitation capability required" } }, "approval_unavailable"],
  [{ error: { code: -32602, message: "Invalid params" } }, "request_rejected"],
  [{ result: { resultType: "complete", content: [], isError: true, _meta: { "google.com/error": { details: [{ reason: "AdminPolicyBlock" }] } } } }, "google_policy_block"],
  [{ result: { resultType: "complete", content: [{ type: "text", text: "Invalid task" }], isError: true } }, "request_rejected"],
])("surfaces JSON-RPC and tool-level errors via generic SDK without replaying the write", async (payload, code) => {
  const { env, userId, connectionId } = await testSetup();
  const mock = mockFetch([
    mockMcp("tasks", ({ id }) => Response.json({ jsonrpc: "2.0", id, ...payload })),
  ]);
  await expect(
    executeAdapterMcpTool({
      env,
      userId,
      connectionId,
      clientCaptureId: `cap-err-${seq}`,
      stepKey: "step-0:delete_task",
      toolName: "delete_task",
      args: { taskId: "task" },
      isReadOnly: false,
    }),
  ).rejects.toMatchObject({ code });
  await expect(
    executeAdapterMcpTool({
      env,
      userId,
      connectionId,
      clientCaptureId: `cap-err-${seq}`,
      stepKey: "step-0:delete_task",
      toolName: "delete_task",
      args: { taskId: "task" },
      isReadOnly: false,
    }),
  ).rejects.toMatchObject({ code });
  mock.assertCalls(2);
});

it("rejects redirects without following them via safe outbound fetch", async () => {
  const { env, userId, connectionId } = await testSetup();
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
    executeAdapterMcpTool({
      env,
      userId,
      connectionId,
      clientCaptureId: "cap-redir",
      stepKey: "step-0:list_tasks",
      toolName: "list_tasks",
      args: {},
      isReadOnly: true,
    }),
  ).rejects.toMatchObject({ code: "connection_unavailable" });
  mock.assertCalls(1);
});
