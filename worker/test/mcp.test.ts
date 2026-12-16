import { afterEach, expect, it, vi } from "vitest";
import { googleMcp, Journal } from "../src/mcp";
import type { Env } from "../src/types/env";
import { mockFetch } from "./helpers/mockFetch";
import { mockKv } from "./helpers/mockKv";
import { mockMcp } from "./helpers/mockMcp";

const endpoint = "https://tasksmcp.googleapis.com/mcp/v1";
async function testEnv() {
  const env = { PIPELINE_KV: mockKv() } as Env;
  await env.PIPELINE_KV.put("oauth:google:access_token:u", "per-user");
  return env;
}
afterEach(() => vi.unstubAllGlobals());

it("discovers paginated tool schemas and reads a correlated SSE result as soon as it arrives", async () => {
  const env = await testEnv();
  const mock = mockFetch([{
    method: "POST", url: endpoint, response: async request => {
      const rpc = await request.json() as { method: string; id: string; params: { cursor?: string } };
      expect(request.headers.get("Authorization")).toBe("Bearer per-user");
      if (rpc.method === "tools/list") return Response.json({
        jsonrpc: "2.0", id: rpc.id, result: rpc.params.cursor
          ? { tools: [{ name: "list_tasks", inputSchema: { type: "object", properties: {} } }] }
          : { tools: [{ name: "unrelated_tool", inputSchema: { type: "object" } }], nextCursor: "next" },
      });
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(': Google keepalive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n'));
          controller.enqueue(encoder.encode('event: message\r\nda'));
          controller.enqueue(encoder.encode("ta: " + JSON.stringify({
            jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: '{"tasks":[]}' }] },
          }) + "\r\n\r\n"));
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    },
  }]);
  expect(await googleMcp(env, "u", "tasks")("list_tasks", {})).toEqual({ tasks: [] });
  await expect(googleMcp(env, "u", "tasks")("list_tasks", { invalidField: 1 })).rejects.toMatchObject({
    service: "google_mcp_schema",
  });
  mock.assertCalls(3);
});

it.each([
  [{ error: { code: -32021, data: { requiredCapabilities: { elicitation: { form: {} } } } } }, "approval_unavailable"],
  [{ error: { code: -32602, message: "Invalid params" } }, "google_request_rejected"],
  [{ result: { resultType: "complete", isError: true, _meta: {
    "google.com/error": { details: [{ reason: "AdminPolicyBlock" }] },
  } } }, "google_policy_block"],
  [{ result: { resultType: "complete", isError: true, content: [{ type: "text", text: "Invalid task" }] } }, "google_request_rejected"],
])("surfaces JSON-RPC and tool-level errors without replaying the write", async (payload, code) => {
  const env = await testEnv();
  const mock = mockFetch([mockMcp("tasks", ({ id }) => Response.json({ jsonrpc: "2.0", id, ...payload }))]);
  const client = googleMcp(env, "u", "tasks", new Journal(env.PIPELINE_KV, "test"));
  await expect(client("delete_task", { taskId: "task" }, true)).rejects.toMatchObject({ code });
  await expect(client("delete_task", { taskId: "task" }, true)).rejects.toMatchObject({ code });
  mock.assertCalls(2);
});

it("rejects redirects without following them on the Worker's configured compatibility date", async () => {
  const env = await testEnv();
  const mock = mockFetch([{
    method: "POST", url: endpoint, response: request => {
      expect(request.redirect).toBe("manual");
      return new Response(null, { status: 307, headers: { Location: "https://redirect.example" } });
    },
  }]);
  await expect(googleMcp(env, "u", "tasks")("list_tasks", {})).rejects.toMatchObject({
    service: "google_mcp",
    status: 307,
  });
  mock.assertCalls(1);
});
