import { getGoogleAccessToken } from "./auth";
import type { Env } from "./types/env";
import type {
  ApprovalDecision, ApprovalPrompt, McpArguments, McpEnvelope, McpReply, McpRequest, McpService, McpTool,
} from "./types/mcp";
import { checkedFetch, jsonRequest, UpstreamError } from "./utils/http";

const protocol = "2026-07-28";
const ttl = { expirationTtl: 86400 };

export class ApprovalRequired extends Error {
  constructor(public readonly prompt: ApprovalPrompt) { super("Google approval required"); }
}

export class GoogleActionError extends Error {
  constructor(public readonly code: "approval_denied" | "approval_unavailable" |
    "google_policy_block" | "google_authorization_required" | "google_request_rejected" | "write_outcome_unknown") { super(code); }
}

// Each step has its own key so separate steps can complete within KV's per-key write interval.
export class Journal {
  constructor(
    private readonly kv: KVNamespace,
    private readonly key: string,
    readonly decision?: ApprovalDecision,
  ) {}

  at(step: string): Journal { return new Journal(this.kv, `${this.key}:${step}`, this.decision); }

  get<T>(step: string): Promise<T | null> { return this.kv.get<T>(`${this.key}:${step}`, "json"); }
  put(step: string, value: unknown): Promise<void> {
    return this.kv.put(`${this.key}:${step}`, JSON.stringify(value), ttl);
  }

  async memo<T>(step: string, work: () => Promise<T>): Promise<T> {
    const saved = await this.get<{ value: T }>(step);
    if (saved) return saved.value;
    const value = await work();
    await this.put(step, { value });
    return value;
  }
}

async function rpcResponse(response: Response, id: string): Promise<McpEnvelope> {
  if (!response.headers.get("content-type")?.toLowerCase().includes("text/event-stream"))
    return await response.json() as McpEnvelope;

  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (!reader) throw new UpstreamError(502, "google_mcp");
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new UpstreamError(502, "google_mcp");
      buffer += value;
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).replace(/^ /, "")).join("\n");
        if (!data) continue;
        const message = JSON.parse(data) as McpEnvelope;
        if (message.id === id) return message;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

async function sendRpc(
  service: McpService, token: string, rpcRequest: McpRequest,
): Promise<McpEnvelope> {
  const id = crypto.randomUUID();
  const { method, params } = rpcRequest;
  const request = jsonRequest({
    jsonrpc: "2.0",
    id,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": protocol,
        "io.modelcontextprotocol/clientInfo": { name: "WearOS Remember", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
      },
    },
  }, token);
  const headers = new Headers(request.headers);
  headers.set("Accept", "application/json, text/event-stream");
  headers.set("Accept-Language", "en-US");
  headers.set("MCP-Protocol-Version", protocol);
  headers.set("Mcp-Method", method);
  if (method === "tools/call") headers.set("Mcp-Name", params.name);
  // Manual keeps redirects from forwarding the bearer and works on older Workers compatibility dates.
  const response = await checkedFetch(`https://${service}mcp.googleapis.com/mcp/v1`, {
    ...request, headers, method: "POST", redirect: "manual", signal: AbortSignal.timeout(20000),
  }, "google_mcp");
  const rpc = await rpcResponse(response, id);
  if (rpc?.jsonrpc !== "2.0" || rpc.id !== id) throw new UpstreamError(502, "google_mcp");
  return rpc;
}

async function discover(env: Env, userId: string, service: McpService, token: string): Promise<McpTool[]> {
  const key = `cache:google-mcp:tools:${service}:${userId}`;
  const cached = await env.PIPELINE_KV.get<McpTool[]>(key, "json");
  if (cached) return cached;
  const tools: McpTool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 8; page++) {
    const { result, error } = await sendRpc(service, token, { method: "tools/list", params: { cursor } });
    if (error || !Array.isArray(result?.tools) ||
      result.tools.some(tool => typeof tool?.name !== "string" || !tool.inputSchema))
      throw new UpstreamError(502, "google_mcp_discovery");
    tools.push(...result.tools);
    cursor = result.nextCursor;
    if (!cursor) {
      await env.PIPELINE_KV.put(key, JSON.stringify(tools), { expirationTtl: 900 });
      return tools;
    }
  }
  throw new UpstreamError(502, "google_mcp_discovery");
}

function validateTool(tools: McpTool[], name: string, args: McpArguments): void {
  const schema = tools.find(tool => tool.name === name)?.inputSchema;
  if (!schema || schema.required?.some(key => args[key] === undefined) ||
    (schema.properties && Object.entries(args).some(([key, value]) =>
      value !== undefined && !Object.hasOwn(schema.properties!, key))))
    throw new UpstreamError(502, "google_mcp_schema");
}

async function call<T>(
  service: McpService, token: string, name: string, args: McpArguments, continuation: McpArguments,
): Promise<McpReply<T>> {
  let rpc: McpEnvelope;
  try {
    rpc = await sendRpc(service, token, { method: "tools/call", params: { ...continuation, name, arguments: args } });
  } catch (error) {
    if (error instanceof UpstreamError && [401, 403].includes(error.status))
      return { refused: "google_authorization_required" };
    if (error instanceof UpstreamError && [400, 404, 409, 422].includes(error.status))
      return { refused: "google_request_rejected" };
    throw error;
  }
  if (rpc.error?.code === -32021) return { refused: "approval_unavailable" };
  if (rpc.error) {
    if ([-32600, -32601, -32602].includes(rpc.error.code ?? 0)) return { refused: "google_request_rejected" };
    throw new UpstreamError(502, "google_mcp");
  }
  if (!rpc.result) throw new UpstreamError(502, "google_mcp");

  const result = rpc.result;
  if (result.resultType === "input_required") {
    const form = result.inputRequests?.approval_choice;
    const choice = form?.params?.requestedSchema?.properties?.approval_choice;
    if (form?.method !== "elicitation/create" || form.params?.mode !== "form" ||
        typeof result.requestState !== "string" || !result.requestState ||
        typeof form.params.message !== "string" || !Array.isArray(choice?.enum) ||
        Object.keys(result.inputRequests ?? {}).length !== 1)
      return { refused: "approval_unavailable" };
    return { challenge: {
      requestState: result.requestState,
      prompt: {
        id: crypto.randomUUID(),
        service,
        tool: name,
        message: form.params.message,
        question: choice.title ?? "Allow this Google action?",
        allow_once: choice.enum.includes("ALLOW_ONCE"),
      },
    } };
  }
  const contents = Array.isArray(result.content) ? result.content : [];
  const text = contents.filter(item => item.type === "text").map(item => item.text ?? "").join("\n");
  if (result.isError) {
    const details = result._meta?.["google.com/error"]?.details ?? [];
    if (details.some(item => item.reason === "UserDeniedAction") ||
        /user declined the confirmation/i.test(text)) return { refused: "approval_denied" };
    if (details.some(item => item.reason === "AdminPolicyBlock") ||
        /administrator has blocked/i.test(text)) return { refused: "google_policy_block" };
    return { refused: "google_request_rejected" };
  }
  if (result.resultType && result.resultType !== "complete") throw new UpstreamError(502, "google_mcp");
  const value: unknown = result.structuredContent ?? (text ? JSON.parse(text) : undefined);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new UpstreamError(502, "google_mcp");
  return { value: value as T };
}

export function googleMcp(env: Env, userId: string, service: McpService, journal?: Journal) {
  return async <T>(name: string, args: McpArguments, write = false, slot = name): Promise<T> => {
    const step = journal?.at(slot);
    // Bind continuation to the exact arguments and retain them server-side for replay.
    const request = await step?.memo("arguments", async () => args) ?? args;
    let continuation: McpArguments = {};
    for (let round = 0; round < 4; round++) {
      let reply = await step?.get<McpReply<T>>(`reply-${round}`);
      if (!reply) {
        if (write && await step?.get(`attempt-${round}`))
          throw new GoogleActionError("write_outcome_unknown");
        const token = await getGoogleAccessToken(env, userId);
        // Resume an already reviewed call even if the advertised catalog has since changed.
        if (round === 0) validateTool(await discover(env, userId, service, token), name, request);
        if (write) await step?.put(`attempt-${round}`, true);
        try {
          reply = await call<T>(service, token, name, request, continuation);
          await step?.put(`reply-${round}`, reply);
        } catch (error) {
          if (write && step) throw new GoogleActionError("write_outcome_unknown");
          throw error;
        }
      }
      if ("value" in reply) return reply.value;
      if ("refused" in reply) throw new GoogleActionError(reply.refused);
      const { prompt, requestState } = reply.challenge;
      const decision = step?.decision;
      // Completed later rounds can be replayed even when the current request has no decision header.
      if (await step?.get(`reply-${round + 1}`)) continue;
      if (write && await step?.get(`attempt-${round + 1}`))
        throw new GoogleActionError("write_outcome_unknown");
      if (decision?.id !== prompt.id || (decision.choice === "allow_once" && !prompt.allow_once))
        throw new ApprovalRequired(prompt);
      continuation = {
        requestState,
        inputResponses: { approval_choice: decision.choice === "allow_once"
          ? { action: "accept", content: { approval_choice: "ALLOW_ONCE" } }
          : { action: "decline" } },
      };
    }
    throw new GoogleActionError("approval_unavailable");
  };
}
