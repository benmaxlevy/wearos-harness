import { expect } from "vitest";
import type { McpService } from "../../src/types/mcp";

export const GOOGLE_MCP_CATALOGS = {
  tasks: [
    "list_task_lists",
    "list_tasks",
    "get_task",
    "create_task",
    "update_task",
    "delete_task",
    "complete_task",
    "uncomplete_task",
    "undelete_task",
  ],
  calendar: [
    "list_events",
    "get_event",
    "create_event",
    "update_event",
    "delete_event",
  ],
} as const;

export type MockCall = {
  id: string;
  method: "server/discover" | "tools/call" | "tools/list";
  params: {
    name: string;
    arguments: Record<string, unknown>;
    requestState?: string;
    inputResponses?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  };
};

export function mockMcp(
  service: McpService,
  execute: (rpc: MockCall, request: Request) => unknown | Promise<unknown>,
  extraTools: Array<{ name: string; inputSchema: Record<string, unknown> }> = [],
) {
  return {
    method: "POST",
    url: `https://${service}mcp.googleapis.com/mcp/v1`,
    response: async (request: Request) => {
      expect(request.headers.get("Content-Type")).toContain("application/json");
      expect(request.headers.get("Accept")).toContain("application/json");
      const rpc = (await request.json()) as MockCall;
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
      expect(request.headers.get("MCP-Protocol-Version")).toBe("2026-07-28");
      expect(request.headers.get("Mcp-Method")).toBe(rpc.method);
      expect(request.headers.get("Mcp-Name")).toBe(
        rpc.method === "tools/call" ? rpc.params.name : null,
      );
      if (rpc.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: [
              ...GOOGLE_MCP_CATALOGS[service].map((name) => ({
                name,
                inputSchema: { type: "object" },
              })),
              ...extraTools,
            ],
          },
        });
      }
      const output = await execute(rpc, request);
      if (output instanceof Response) return output;
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          resultType: "complete",
          content: [],
          structuredContent: output,
        },
      });
    },
  };
}
