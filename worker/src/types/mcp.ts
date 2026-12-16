export type McpService = "tasks" | "calendar";
export type McpArguments = Record<string, unknown>;
export type McpRequest =
  | { method: "tools/list"; params: { cursor?: string } }
  | { method: "tools/call"; params: McpArguments & { name: string; arguments: McpArguments } };
export type ApprovalDecision = { id: string; choice: "allow_once" | "deny" };
export type ApprovalPrompt = {
  id: string;
  service: McpService;
  tool: string;
  message: string;
  question: string;
  allow_once: boolean;
};
export type McpChallenge = { prompt: ApprovalPrompt; requestState: string };
export type McpReply<T> = { value: T } | { challenge: McpChallenge } | {
  refused: "approval_denied" | "approval_unavailable" | "google_policy_block" | "google_authorization_required" | "google_request_rejected";
};
export type McpToolResult = {
  resultType?: string;
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
  requestState?: string;
  inputRequests?: Record<string, {
    method?: string;
    params?: {
      mode?: string;
      message?: string;
      requestedSchema?: {
        properties?: { approval_choice?: { title?: string; enum?: string[] } };
      };
    };
  }>;
  _meta?: { "google.com/error"?: { details?: { reason?: string }[] } };
};
export type McpEnvelope = {
  jsonrpc?: string;
  id?: string;
  error?: { code?: number; message?: string };
  result?: McpToolResult & Partial<McpToolList>;
};


export type McpTool = {
  name: string;
  inputSchema: { type?: string; properties?: Record<string, unknown>; required?: string[] };
  outputSchema?: Record<string, unknown>;
};
export type McpToolList = { tools: McpTool[]; nextCursor?: string };
