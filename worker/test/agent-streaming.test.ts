import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ASSISTANT_MEMORY_TOOLS } from "../src/assistant-memory/tools";
import { MEMORY_TOOLS } from "../src/memories/declarations";
import { McpApprovalRequired } from "../src/integrations/dispatcher";
import { listEnabledCatalogToolsForUser, setToolPermission } from "../src/integrations/registry";
import { buildDynamicToolCatalog } from "../src/integrations/schema";
import type { CaptureAgentJournal, CaptureStreamEvent } from "../src/types/capture";
import type { Env } from "../src/types/env";
import type {
  GeminiFunctionDeclaration,
  GeminiJournalTurn,
  GeminiSchema,
} from "../src/types/gemini";
import { UpstreamError } from "../src/utils/http";
import { augmentDeclarationForTranscript, runCaptureAgent } from "../src/agent";
import { createMockD1 } from "./helpers/mockD1";
import { ensureTestUser, seedGoogleMcpConnection, TEST_INTEGRATION_KEY } from "./helpers/mockGoogleConnections";

let db: D1Database;
let dispose: () => Promise<void>;
let env: Env;
let userId: string;
let seq = 0;

const audioInput = (overrides?: Partial<{ mimeType: string; recordedAt: string; timezone: string; clientCaptureId: string; onStreamEvent?: (e: CaptureStreamEvent) => void }>) => ({
  kind: "audio" as const,
  buffer: new Uint8Array([1, 2, 3, 4]).buffer,
  mimeType: overrides?.mimeType ?? "audio/m4a",
  recordedAt: overrides?.recordedAt ?? "2026-01-15T10:00:00Z",
  timezone: overrides?.timezone ?? "UTC",
  ...(overrides?.clientCaptureId ? { clientCaptureId: overrides.clientCaptureId } : {}),
  ...(overrides?.onStreamEvent ? { onStreamEvent: overrides.onStreamEvent } : {}),
});

function sseResponse(payloads: unknown[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const payload of payloads) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

function controlledSseResponse(): {
  response: Response;
  push: (payload: unknown) => void;
  close: () => void;
} {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    }),
    push(payload: unknown) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
    },
    close() {
      controller.close();
    },
  };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function modelTurn(parts: unknown[], extra?: { finishReason?: string; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } }) {
  return {
    candidates: [
      {
        content: { role: "model", parts },
        ...(extra?.finishReason ? { finishReason: extra.finishReason } : {}),
      },
    ],
    ...(extra?.usageMetadata ? { usageMetadata: extra.usageMetadata } : {}),
  };
}

function mcpCompleteResponse(rpcId: string, payload: Record<string, unknown>) {
  return Response.json({
    jsonrpc: "2.0",
    id: rpcId,
    result: {
      resultType: "complete",
      structuredContent: payload,
      content: [{ type: "text", text: JSON.stringify(payload) }],
    },
  });
}

function makeMemoryJournal(): {
  journal: CaptureAgentJournal;
  store: Map<string, unknown>;
  tokenUsages: { promptTokenCount?: number; candidatesTokenCount?: number }[];
} {
  const store = new Map<string, unknown>();
  const tokenUsages: { promptTokenCount?: number; candidatesTokenCount?: number }[] = [];
  return {
    store,
    tokenUsages,
    journal: {
      get: async <T>(key: string) => (store.has(key) ? (store.get(key) as T) : null),
      put: async (key: string, value: unknown) => {
        store.set(key, value);
      },
      addTokenUsage: async (usage) => {
        tokenUsages.push(usage);
      },
    },
  };
}

type RoutedRequest = {
  geminiUrls: string[];
  geminiBodies: Record<string, unknown>[];
  mcpCalls: { toolName: string; args: Record<string, unknown> }[];
  fetchMock: ReturnType<typeof vi.fn>;
};

function createRoutingFetch(
  geminiResponses: Array<Response | (() => Promise<Response> | Response)>,
  mcpHandler?: (toolName: string, args: Record<string, unknown>, rpcId: string) => Response | Promise<Response>,
): RoutedRequest {
  let geminiIndex = 0;
  const geminiUrls: string[] = [];
  const geminiBodies: Record<string, unknown>[] = [];
  const mcpCalls: { toolName: string; args: Record<string, unknown> }[] = [];
  const fetchMock = vi.fn(async (rawUrl: string | URL | Request, init?: RequestInit) => {
    const url = typeof rawUrl === "string" ? rawUrl : rawUrl instanceof URL ? rawUrl.href : rawUrl.url;
    if (url.includes("generativelanguage.googleapis.com")) {
      geminiUrls.push(url);
      geminiBodies.push(JSON.parse(String(init?.body)));
      const next = geminiResponses[Math.min(geminiIndex++, geminiResponses.length - 1)]!;
      return typeof next === "function" ? next() : next.clone();
    }
    if (url.includes("tasksmcp.googleapis.com") || url.includes("calendarmcp.googleapis.com")) {
      const rpc = JSON.parse(String(init?.body)) as {
        method: string;
        id: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "server/discover") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" },
        });
      }
      const toolName = rpc.params?.name ?? "";
      const args = rpc.params?.arguments ?? {};
      mcpCalls.push({ toolName, args });
      if (mcpHandler) return mcpHandler(toolName, args, rpc.id);
      return mcpCompleteResponse(rpc.id, { ok: true });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { geminiUrls, geminiBodies, mcpCalls, fetchMock };
}

function getDeclaredTools(body: Record<string, unknown>): GeminiFunctionDeclaration[] {
  const tools = body.tools as Array<{ functionDeclarations?: GeminiFunctionDeclaration[] }> | undefined;
  return tools?.flatMap((t) => t.functionDeclarations ?? []) ?? [];
}

function getParameters(decl: GeminiFunctionDeclaration): GeminiSchema {
  if (decl.parameters === undefined) {
    throw new Error(`Expected parameters on declaration ${decl.name}`);
  }
  return decl.parameters;
}

function getSystemText(body: Record<string, unknown>): string {
  const sys = body.systemInstruction as { parts?: Array<{ text?: string }> } | undefined;
  return sys?.parts?.map((p) => p.text ?? "").join("") ?? "";
}

async function toolFnName(toolName: string): Promise<string> {
  const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
  const match = [...catalog.byFunctionName.values()].find((b) => b.toolName === toolName);
  if (!match) throw new Error(`No dynamic binding for ${toolName}`);
  return match.functionName;
}

const snapshotDeclarations = () => ({
  memory: structuredClone(MEMORY_TOOLS),
  assistant: structuredClone(ASSISTANT_MEMORY_TOOLS),
});

beforeAll(async () => {
  ({ db, dispose } = await createMockD1());
});

afterAll(async () => {
  await dispose?.();
});

beforeEach(async () => {
  vi.resetAllMocks();
  seq += 1;
  userId = `usr_stream_${seq}`;
  await ensureTestUser(db, userId);
  env = {
    DB: db,
    GEMINI_MODEL: "gemini-test",
    GEMINI_API_KEY: "super-secret-api-key",
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "csecret",
    INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
  };
  await seedGoogleMcpConnection({
    db,
    env,
    userId,
    service: "tasks",
    name: "Google Tasks",
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("runCaptureAgent streaming events", () => {
  it("streams multi-turn load_tools → MCP tool → buffered final answer in order and strips injected transcript", async () => {
    const beforeDecls = snapshotDeclarations();
    const createFn = await toolFnName("create_task");
    const events: CaptureStreamEvent[] = [];
    const { journal, store, tokenUsages } = makeMemoryJournal();

    const routed = createRoutingFetch(
      [
        sseResponse([
          modelTurn(
            [
              {
                functionCall: {
                  name: "load_tools",
                  id: "load-1",
                  args: { tool_names: [createFn], transcript: "Add buy oat milk to tasks" },
                },
                thoughtSignature: "sig-load-1",
              },
            ],
            { finishReason: "STOP", usageMetadata: { promptTokenCount: 111, candidatesTokenCount: 11 } },
          ),
        ]),
        sseResponse([
          modelTurn(
            [
              {
                functionCall: {
                  name: createFn,
                  id: "task-1",
                  args: { title: "Buy oat milk" },
                },
                thoughtSignature: "sig-task-1",
              },
            ],
            { finishReason: "STOP", usageMetadata: { promptTokenCount: 222, candidatesTokenCount: 0 } },
          ),
        ]),
        sseResponse([
          modelTurn([{ text: '{"status":"ok","transcript":"Add buy oat milk to my tasks.","display_summary":"Added oat milk","display_subtitle":"Tasks","answer":"Added ' }], { usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 20 } }),
          modelTurn([{ text: 'buy oat milk to your tasks."}' }], { finishReason: "STOP", usageMetadata: { promptTokenCount: 333, candidatesTokenCount: 33 } }),
        ]),
      ],
      (toolName, args, rpcId) => {
        expect(events.some((e) => e.type === "transcript")).toBe(true);
        expect(events.some((e) => e.type === "stage" && e.data.stage === "running_tool")).toBe(true);
        expect(toolName).toBe("create_task");
        expect(args).toEqual({ title: "Buy oat milk" });
        expect("transcript" in args).toBe(false);
        return mcpCompleteResponse(rpcId, { id: "t-1", title: "Buy oat milk", secret: "SECRET_OUTPUT" });
      },
    );

    const res = await runCaptureAgent(
      env,
      userId,
      audioInput({
        clientCaptureId: `stream-multi-${seq}`,
        onStreamEvent: (e) => events.push(e),
      }),
      journal,
    );

    // Every live streaming turn used :streamGenerateContent?alt=sse.
    expect(routed.geminiUrls).toHaveLength(3);
    for (const url of routed.geminiUrls) {
      expect(url).toContain(":streamGenerateContent?alt=sse");
    }

    // Turn 0 augmented declarations + system instruction; later turns did NOT.
    for (const body of routed.geminiBodies) {
      expect(JSON.stringify(body)).not.toContain("googleSearch");
      expect(body).not.toHaveProperty("toolConfig");
    }
    const turn0Decls = getDeclaredTools(routed.geminiBodies[0]!);
    const loadDecl0 = getParameters(turn0Decls.find((d) => d.name === "load_tools")!);
    expect(loadDecl0.properties?.transcript).toBeDefined();
    expect(loadDecl0.required).toEqual(["tool_names", "transcript"]);
    expect(getSystemText(routed.geminiBodies[0]!)).toContain("transcript");

    const turn1Decls = getDeclaredTools(routed.geminiBodies[1]!);
    const loadDecl1 = getParameters(turn1Decls.find((d) => d.name === "load_tools")!);
    expect(loadDecl1.properties?.transcript).toBeUndefined();
    const mcpDecl1 = turn1Decls.find((d) => d.name === createFn)!;
    expect(mcpDecl1.parameters).toBeUndefined();
    expect(mcpDecl1.parametersJsonSchema).toBeDefined();
    expect(
      (mcpDecl1.parametersJsonSchema?.properties as Record<string, unknown> | undefined)?.transcript,
    ).toBeUndefined();
    expect(getSystemText(routed.geminiBodies[1]!)).not.toContain("When calling a function that includes a transcript parameter");

    // Shared declarations were never mutated.
    expect(MEMORY_TOOLS).toEqual(beforeDecls.memory);
    expect(ASSISTANT_MEMORY_TOOLS).toEqual(beforeDecls.assistant);

    // Journal saved stripped content while preserving call id and thoughtSignature.
    const savedTurn0 = store.get("gemini-0") as GeminiJournalTurn;
    const savedPart0 = savedTurn0.value.candidates?.[0]?.content.parts[0] as {
      thoughtSignature?: string;
      functionCall: { name: string; id?: string; args: Record<string, unknown> };
    };
    expect(savedPart0.functionCall.id).toBe("load-1");
    expect(savedPart0.thoughtSignature).toBe("sig-load-1");
    expect("transcript" in savedPart0.functionCall.args).toBe(false);
    expect(savedPart0.functionCall.args).toEqual({ tool_names: [createFn] });

    // Contents sent to turn 1 also had transcript stripped and preserved id + thoughtSignature.
    const turn1Contents = routed.geminiBodies[1]!.contents as Array<{ parts: unknown[] }>;
    const echoedPart = turn1Contents.find((c) =>
      c.parts.some((p) => p && typeof p === "object" && "functionCall" in p),
    )?.parts[0] as {
      thoughtSignature?: string;
      functionCall: { id?: string; args: Record<string, unknown> };
    };
    expect(echoedPart.functionCall.id).toBe("load-1");
    expect(echoedPart.thoughtSignature).toBe("sig-load-1");
    expect("transcript" in echoedPart.functionCall.args).toBe(false);

    // Exact event sequence: analyzing -> transcript -> loading_tools -> running_tool -> generating -> answer_delta.
    expect(events).toEqual([
      { type: "stage", data: { stage: "analyzing", label: "Thinking..." } },
      { type: "transcript", data: { text: "Add buy oat milk to tasks" } },
      { type: "stage", data: { stage: "loading_tools", label: "Loading Google Tasks..." } },
      { type: "stage", data: { stage: "running_tool", label: "Checking Google Tasks..." } },
      { type: "stage", data: { stage: "generating", label: "Writing answer..." } },
      { type: "answer_delta", data: { text: "Added " } },
      { type: "answer_delta", data: { text: "buy oat milk to your tasks." } },
    ]);

    // Terminal transcript is authoritative even when different from early provisional transcript.
    expect(res.transcript).toBe("Add buy oat milk to my tasks.");
    expect(res.answer).toBe("Added buy oat milk to your tasks.");
    expect(tokenUsages).toEqual([
      { promptTokenCount: 111, candidatesTokenCount: 11 },
      { promptTokenCount: 222, candidatesTokenCount: 0 },
      { promptTokenCount: 333, candidatesTokenCount: 33 },
    ]);

    // No sensitive data appears in stage labels.
    const stageLabels = events.filter((e) => e.type === "stage").map((e) => e.data.label).join("\n");
    for (const sensitive of ["oat milk", "super-secret-api-key", "SECRET_OUTPUT", "load-1", "task-1"]) {
      expect(stageLabels).not.toContain(sensitive);
    }
  });

  it("emits native Note and Assistant Memory stage labels without leaking contents or args", async () => {
    const events: CaptureStreamEvent[] = [];
    const secretContent = "SECRET_MEMORY_FACT_42";

    createRoutingFetch([
      sseResponse([
        modelTurn([
          { functionCall: { name: "note_search", args: { query: "secret query", transcript: "Find my note" } } },
          { functionCall: { name: "note_add", args: { title: "Secret title", content: secretContent, tags: ["private"] } } },
          { functionCall: { name: "recall", args: { query: "favorite drink" } } },
          { functionCall: { name: "remember", args: { content: secretContent } } },
        ]),
      ]),
      sseResponse([
        modelTurn([{ text: '{"status":"ok","transcript":"Find my note","display_summary":"Done","display_subtitle":"","answer":"Saved."}' }]),
      ]),
    ]);

    const res = await runCaptureAgent(
      env,
      userId,
      audioInput({
        clientCaptureId: `stream-native-${seq}`,
        onStreamEvent: (e) => events.push(e),
      }),
    );

    expect(res.status).toBe("ok");
    const transcriptIdx = events.findIndex((e) => e.type === "transcript");
    const firstRunningIdx = events.findIndex((e) => e.type === "stage" && e.data.stage === "running_tool");
    expect(transcriptIdx).toBeGreaterThan(-1);
    expect(transcriptIdx).toBeLessThan(firstRunningIdx);

    const stageEvents = events.filter((e) => e.type === "stage");
    expect(stageEvents).toEqual([
      { type: "stage", data: { stage: "analyzing", label: "Thinking..." } },
      { type: "stage", data: { stage: "running_tool", label: "Searching Notes..." } },
      { type: "stage", data: { stage: "running_tool", label: "Saving note..." } },
      { type: "stage", data: { stage: "running_tool", label: "Recalling memories..." } },
      { type: "stage", data: { stage: "running_tool", label: "Saving memory..." } },
      { type: "stage", data: { stage: "generating", label: "Writing answer..." } },
    ]);

    const allStageText = stageEvents.map((e) => e.data.label).join(" ");
    expect(allStageText).not.toContain(secretContent);
    expect(allStageText).not.toContain("secret query");
    expect(allStageText).not.toContain("Find my note");
    expect(allStageText).not.toContain("favorite drink");
  });

  it("falls back to final JSON transcript when injected transcript is missing, blank, non-string, or oversized", async () => {
    const cases: Array<{ label: string; extraArgs: Record<string, unknown> }> = [
      { label: "missing", extraArgs: {} },
      { label: "blank", extraArgs: { transcript: "   \n\t  " } },
      { label: "non-string", extraArgs: { transcript: 12345 } },
      { label: "oversized", extraArgs: { transcript: "x".repeat(16_385) } },
    ];

    for (const tc of cases) {
      const events: CaptureStreamEvent[] = [];
      const routed = createRoutingFetch([
        sseResponse([
          modelTurn([
            { functionCall: { name: "recall", args: { query: "tea", ...tc.extraArgs } } },
          ]),
        ]),
        sseResponse([
          modelTurn([{ text: '{"status":"ok","transcript":"Final transcript","display_summary":"Ok","display_subtitle":"","answer":"Oolong."}' }]),
        ]),
      ]);

      const res = await runCaptureAgent(
        env,
        userId,
        audioInput({
          clientCaptureId: `fallback-${tc.label}-${seq}`,
          onStreamEvent: (e) => events.push(e),
        }),
      );

      expect(res.status, tc.label).toBe("ok");
      expect(res.transcript, tc.label).toBe("Final transcript");
      const transcripts = events.filter((e) => e.type === "transcript");
      expect(transcripts, tc.label).toEqual([{ type: "transcript", data: { text: "Final transcript" } }]);

      // Injected bad transcript was stripped from turn 1 contents too.
      const turn1Contents = routed.geminiBodies[1]!.contents as Array<{ parts: unknown[] }>;
      const echoedCall = turn1Contents.find((c) =>
        c.parts.some((p) => p && typeof p === "object" && "functionCall" in p),
      )?.parts[0] as { functionCall: { args: Record<string, unknown> } };
      expect("transcript" in echoedCall.functionCall.args, tc.label).toBe(false);
    }
  });

  it("strips injected transcript before MCP approval args and preserves call id and thoughtSignature", async () => {
    const conn = await seedGoogleMcpConnection({
      db,
      env,
      userId,
      service: "calendar",
      name: "Google Calendar",
      defaultPermission: "ask",
    });
    expect(conn.connection.id).toBeTruthy();

    const listFn = await toolFnName("list_tasks");
    const tasksCatalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
    const listBinding = tasksCatalog.byFunctionName.get(listFn)!;
    await setToolPermission(db, env, userId, listBinding.connectionId, listBinding.toolId, "ask");

    const { journal, store } = makeMemoryJournal();
    const events: CaptureStreamEvent[] = [];
    createRoutingFetch([
      sseResponse([
        modelTurn([
          {
            functionCall: {
              name: "load_tools",
              id: "load-ask",
              args: { tool_names: [listFn], transcript: "Check my tasks" },
            },
            thoughtSignature: "sig-ask-0",
          },
        ]),
      ]),
      sseResponse([
        modelTurn([
          {
            functionCall: {
              name: listFn,
              id: "call-ask",
              args: { showCompleted: false },
            },
            thoughtSignature: "sig-ask-1",
          },
        ]),
      ]),
    ]);

    let approvalErr: unknown;
    try {
      await runCaptureAgent(
        env,
        userId,
        audioInput({
          clientCaptureId: `approval-strip-${seq}`,
          onStreamEvent: (e) => events.push(e),
        }),
        journal,
      );
    } catch (err) {
      approvalErr = err;
    }
    expect(approvalErr).toBeInstanceOf(McpApprovalRequired);
    const prompt = (approvalErr as McpApprovalRequired).prompt;
    expect(Object.hasOwn(prompt.redacted_arguments, "transcript")).toBe(false);
    expect(prompt.arguments_preview).not.toContain("transcript");
    expect(prompt.arguments_preview).not.toContain("Check my tasks");

    const saved = store.get("gemini-0") as GeminiJournalTurn;
    const fcPart = saved.value.candidates?.[0]?.content.parts[0] as {
      thoughtSignature?: string;
      functionCall: { id?: string; args: Record<string, unknown> };
    };
    expect(fcPart.functionCall.id).toBe("load-ask");
    expect(fcPart.thoughtSignature).toBe("sig-ask-0");
    expect("transcript" in fcPart.functionCall.args).toBe(false);
    expect(events.filter((e) => e.type === "transcript")).toEqual([
      { type: "transcript", data: { text: "Check my tasks" } },
    ]);
  });

  it("suppresses buffered answer_delta on late functionCall after valid-looking JSON prefix", async () => {
    const events: CaptureStreamEvent[] = [];
    createRoutingFetch([
      sseResponse([
        modelTurn([{ text: '{"status":"ok","transcript":"Hi","display_summary":"Hi","display_subtitle":"","answer":"Fake early answer"}' }]),
        modelTurn([{ functionCall: { name: "recall", args: { query: "hi", transcript: "Real tool transcript" } } }]),
      ]),
      sseResponse([
        modelTurn([{ text: '{"status":"ok","transcript":"Real tool transcript","display_summary":"Done","display_subtitle":"","answer":"Verified answer."}' }]),
      ]),
    ]);

    const res = await runCaptureAgent(
      env,
      userId,
      audioInput({
        clientCaptureId: `late-call-${seq}`,
        onStreamEvent: (e) => events.push(e),
      }),
    );

    expect(res.answer).toBe("Verified answer.");
    expect(events.filter((e) => e.type === "answer_delta")).toEqual([
      { type: "answer_delta", data: { text: "Verified answer." } },
    ]);
    expect(events.filter((e) => e.type === "transcript")).toEqual([
      { type: "transcript", data: { text: "Real tool transcript" } },
    ]);
  });

  it("suppresses buffered answer_delta and rejected-call transcript on discovery retries", async () => {
    const createFn = await toolFnName("create_task");
    const eventsDisc: CaptureStreamEvent[] = [];
    createRoutingFetch([
      sseResponse([
        modelTurn([
          { text: '{"status":"ok","transcript":"bad","display_summary":"x","display_subtitle":"","answer":"Bad discovery text"}' },
          { functionCall: { name: "load_tools", args: { tool_names: [createFn], transcript: "Rejected discovery transcript" } } },
          { functionCall: { name: "recall", args: { query: "tasks" } } },
        ]),
      ]),
      sseResponse([
        modelTurn([{ functionCall: { name: "load_tools", args: { tool_names: [createFn], transcript: "Accepted discovery transcript" } } }]),
      ]),
      sseResponse([
        modelTurn([{ text: '{"status":"ok","transcript":"Accepted discovery transcript","display_summary":"Ok","display_subtitle":"","answer":"Ready."}' }]),
      ]),
    ]);

    const discRes = await runCaptureAgent(
      env,
      userId,
      audioInput({
        clientCaptureId: `disc-retry-${seq}`,
        onStreamEvent: (e) => eventsDisc.push(e),
      }),
    );
    expect(discRes.answer).toBe("Ready.");
    expect(eventsDisc.filter((e) => e.type === "answer_delta")).toEqual([
      { type: "answer_delta", data: { text: "Ready." } },
    ]);
    expect(eventsDisc.filter((e) => e.type === "transcript")).toEqual([
      { type: "transcript", data: { text: "Accepted discovery transcript" } },
    ]);
  });

  it("buffers answer_delta until EOF and validation when tools are enabled", async () => {
    const stream = controlledSseResponse();
    createRoutingFetch([stream.response]);
    const events: CaptureStreamEvent[] = [];

    const agentPromise = runCaptureAgent(
      env,
      userId,
      audioInput({
        clientCaptureId: `buffered-eof-${seq}`,
        onStreamEvent: (e) => events.push(e),
      }),
    );

    // Wait for fetch to be invoked and push complete JSON answer prefix without closing stream.
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "stage" && e.data.stage === "analyzing")).toBe(true);
    });
    stream.push(
      modelTurn([{ text: '{"status":"ok","transcript":"Hi","display_summary":"Hi","display_subtitle":"","answer":"Held ' }]),
    );
    stream.push(modelTurn([{ text: 'until EOF."}' }], { finishReason: "STOP" }));
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Must NOT release before stream EOF & parseModelJson validation!
    expect(events.filter((e) => e.type === "answer_delta")).toEqual([]);
    expect(events.filter((e) => e.type === "transcript")).toEqual([]);

    stream.close();
    const res = await agentPromise;
    expect(res.answer).toBe("Held until EOF.");
    expect(events.filter((e) => e.type === "transcript")).toEqual([
      { type: "transcript", data: { text: "Hi" } },
    ]);
    expect(events.filter((e) => e.type === "answer_delta")).toEqual([
      { type: "answer_delta", data: { text: "Held " } },
      { type: "answer_delta", data: { text: "until EOF." } },
    ]);
  });

  it("falls back silently without throwing when JSON key order is unexpected or extractor overflows", async () => {
    const eventsUnexpected: CaptureStreamEvent[] = [];
    createRoutingFetch([
      sseResponse([
        modelTurn([
          { text: '{"transcript":"Hi","status":"ok","display_summary":"Hi","display_subtitle":"","answer":"Out of order."}' },
        ]),
      ]),
    ]);
    const unexpectedRes = await runCaptureAgent(
      env,
      userId,
      audioInput({
        clientCaptureId: `unexpected-keys-${seq}`,
        onStreamEvent: (e) => eventsUnexpected.push(e),
      }),
    );
    expect(unexpectedRes.answer).toBe("Out of order.");
    expect(eventsUnexpected.some((e) => e.type === "answer_delta")).toBe(false);

    const eventsOverflow: CaptureStreamEvent[] = [];
    const hugeAnswer = "a".repeat(70_000);
    createRoutingFetch([
      sseResponse([
        modelTurn([
          { text: `{"status":"ok","transcript":"Hi","display_summary":"Hi","display_subtitle":"","answer":"${hugeAnswer}"}` },
        ]),
      ]),
    ]);
    const overflowRes = await runCaptureAgent(
      env,
      userId,
      audioInput({
        clientCaptureId: `overflow-answer-${seq}`,
        onStreamEvent: (e) => eventsOverflow.push(e),
      }),
    );
    expect(overflowRes.answer).toBe(hugeAnswer);
    expect(eventsOverflow.some((e) => e.type === "answer_delta")).toBe(false);
  });

  it("preserves transcript and answer_delta when trailing source_count is chunked and keeps full JSON authoritative", async () => {
    await seedGoogleMcpConnection({
      db, env, userId, service: "tasks", name: "Reference lookup",
      extraTools: [
        { name: "find_bulletin", description: "Find current info", inputSchema: { type: "object", properties: { topic: { type: "string" } } }, annotations: { readOnlyHint: true } },
      ],
    });
    const findFn = await toolFnName("find_bulletin");

    for (const [label, tailChunks, expectedCount] of [
      ["valid", ['"source_c', 'ount": ', "3", "}"], 3],
      ["clamped", ['"source_count":', "7", "5}"], 50],
      ["overflow", ['"source_count":', "1e", "999}"], undefined],
      ["string", ['"source_count":', '"3"}'], undefined],
      ["null", ['"source_count":', "nu", "ll}"], undefined],
      ["boolean", ['"source_count":', "true}"], undefined],
      ["object", ['"source_count":', '{"nested":[1,', '{"x":"}"}]}', "}"], undefined],
      ["array", ['"source_count":', '[null,', '{"x":[1,2]}]}'], undefined],
    ] as const) {
      const events: CaptureStreamEvent[] = [];
      createRoutingFetch([
        sseResponse([
          modelTurn([{ functionCall: { name: "load_tools", args: { tool_names: [findFn], transcript: "Check latest news" } } }]),
        ]),
        sseResponse([
          modelTurn([{ functionCall: { name: findFn, args: { topic: label } } }]),
        ]),
        sseResponse([
          modelTurn([{ text: '{"status":"ok","transcript":"Check latest news","display_summary":"News","display_subtitle":"","answer":"Latest ' }]),
          modelTurn([{ text: 'update.",' }]),
          ...tailChunks.map((text) => modelTurn([{ text }])),
        ]),
      ]);

      const res = await runCaptureAgent(
        env,
        userId,
        audioInput({
          clientCaptureId: `src-stream-${label}-${seq}`,
          onStreamEvent: (e) => events.push(e),
        }),
      );

      expect(res.answer, label).toBe("Latest update.");
      expect(res.source_count, label).toBe(expectedCount);
      expect(events.filter((e) => e.type === "transcript"), label).toEqual([
        { type: "transcript", data: { text: "Check latest news" } },
      ]);
      expect(
        events
          .filter((e) => e.type === "answer_delta")
          .map((e) => e.data.text)
          .join(""),
        label,
      ).toBe("Latest update.");
      expect(
        events.every((e) => e.type === "stage" || e.type === "transcript" || e.type === "answer_delta"),
        label,
      ).toBe(true);
    }

    // Unrelated extra key still triggers fallback (clears buffered deltas).
    const extraEvents: CaptureStreamEvent[] = [];
    createRoutingFetch([
      sseResponse([
        modelTurn([{ text: '{"status":"ok","transcript":"Hi","display_summary":"Hi","display_subtitle":"","answer":"Fallback answer.","source_count":2,"extra":"x"}' }]),
      ]),
    ]);
    const extraRes = await runCaptureAgent(
      env,
      userId,
      audioInput({
        clientCaptureId: `src-stream-extra-${seq}`,
        onStreamEvent: (e) => extraEvents.push(e),
      }),
    );
    expect(extraRes.answer).toBe("Fallback answer.");
    expect(extraRes.source_count).toBeUndefined();
    expect(extraEvents.some((e) => e.type === "transcript")).toBe(false);
    expect(extraEvents.some((e) => e.type === "answer_delta")).toBe(false);
  });

  it("remains compatible with existing journal replay without injected transcript", async () => {
    const createFn = await toolFnName("create_task");
    const { journal, store } = makeMemoryJournal();
    store.set("gemini-0", {
      lazyLoading: true,
      value: {
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ functionCall: { name: "load_tools", args: { tool_names: [createFn] } } }],
            },
          },
        ],
      },
      discovery: {
        toolNames: [createFn],
        parts: [{ functionResponse: { name: "load_tools", response: { loaded: [createFn] } } }],
      },
    } satisfies GeminiJournalTurn);

    const events: CaptureStreamEvent[] = [];
    const routed = createRoutingFetch([
      sseResponse([
        modelTurn([{ text: '{"status":"ok","transcript":"Replayed","display_summary":"Done","display_subtitle":"","answer":"All set."}' }]),
      ]),
    ]);

    const res = await runCaptureAgent(
      env,
      userId,
      audioInput({
        clientCaptureId: `journal-replay-${seq}`,
        onStreamEvent: (e) => events.push(e),
      }),
      journal,
    );

    expect(res.status).toBe("ok");
    expect(res.answer).toBe("All set.");
    expect(routed.geminiUrls).toHaveLength(1);
    expect(events).toEqual([
      { type: "stage", data: { stage: "analyzing", label: "Thinking..." } },
      { type: "stage", data: { stage: "loading_tools", label: "Loading Google Tasks..." } },
      { type: "transcript", data: { text: "Replayed" } },
      { type: "answer_delta", data: { text: "All set." } },
    ]);
  });

  it("keeps non-streaming callers on :generateContent JSON endpoint without transcript augmentation", async () => {
    const routed = createRoutingFetch([
      jsonResponse(
        modelTurn([{ text: '{"status":"ok","transcript":"Plain","display_summary":"Ok","display_subtitle":"","answer":"Hello."}' }]),
      ),
    ]);

    const res = await runCaptureAgent(
      env,
      userId,
      audioInput({ clientCaptureId: `json-mode-${seq}` }),
    );

    expect(res.answer).toBe("Hello.");
    expect(routed.geminiUrls).toHaveLength(1);
    expect(routed.geminiUrls[0]).toContain(":generateContent");
    expect(routed.geminiUrls[0]).not.toContain("streamGenerateContent");
    const decls = getDeclaredTools(routed.geminiBodies[0]!);
    const loadDecl = getParameters(decls.find((d) => d.name === "load_tools")!);
    expect(loadDecl.properties?.transcript).toBeUndefined();
    expect(loadDecl.required).toEqual(["tool_names"]);
    expect(getSystemText(routed.geminiBodies[0]!)).not.toContain("When calling a function that includes a transcript parameter");
  });

  it("skips augmentation for schemas that already define transcript and preserves their real argument", async () => {
    vi.resetModules();
    const receivedArgs: Array<Record<string, unknown>> = [];
    const customDecl: GeminiFunctionDeclaration = {
      name: "note_custom_transcript",
      description: "Test tool with real transcript parameter",
      parameters: {
        type: "OBJECT",
        properties: { transcript: { type: "STRING", description: "Verbatim meeting transcript" } },
        required: ["transcript"],
      },
    };
    vi.doMock("../src/memories/declarations", () => ({
      MEMORY_TOOLS: [customDecl],
      isNoteTool: (name: string) => name === "note_custom_transcript",
    }));
    vi.doMock("../src/memories/dispatch", () => ({
      dispatchMemory: async (
        _env: Env,
        _userId: string,
        _captureId: string,
        _stepKey: string,
        _recordedAt: string,
        _name: string,
        args: Record<string, unknown>,
      ) => {
        receivedArgs.push(args);
        return { response: { ok: true } };
      },
    }));

    try {
      const { runCaptureAgent: runIsolated } = await import("../src/agent");
      const events: CaptureStreamEvent[] = [];
      const routed = createRoutingFetch([
        sseResponse([
          modelTurn([
            { functionCall: { name: "note_custom_transcript", args: { transcript: "REAL_TOOL_TRANSCRIPT_ARG" } } },
          ]),
        ]),
        sseResponse([
          modelTurn([{ text: '{"status":"ok","transcript":"Audio utterance","display_summary":"Saved","display_subtitle":"","answer":"Saved."}' }]),
        ]),
      ]);

      const res = await runIsolated(
        env,
        userId,
        audioInput({
          clientCaptureId: `collision-${seq}`,
          onStreamEvent: (e) => events.push(e),
        }),
      );

      expect(res.status).toBe("ok");
      // The colliding tool schema kept its original description and was NOT replaced.
      const decl = getParameters(
        getDeclaredTools(routed.geminiBodies[0]!).find((d) => d.name === "note_custom_transcript")!,
      );
      expect(decl.properties?.transcript?.description).toBe("Verbatim meeting transcript");
      // Its real argument was preserved untouched.
      expect(receivedArgs).toEqual([{ transcript: "REAL_TOOL_TRANSCRIPT_ARG" }]);
      // And its real argument was NOT emitted as provisional transcript.
      expect(events.filter((e) => e.type === "transcript")).toEqual([
        { type: "transcript", data: { text: "Audio utterance" } },
      ]);
      expect(res.transcript).toBe("Audio utterance");
    } finally {
      vi.doUnmock("../src/memories/declarations");
      vi.doUnmock("../src/memories/dispatch");
      vi.resetModules();
    }
  });

  it("streams answer_delta before EOF on an eligible tool-free final turn", async () => {
    vi.resetModules();
    vi.doMock("../src/memories/declarations", () => ({
      MEMORY_TOOLS: [],
      isNoteTool: () => false,
    }));
    vi.doMock("../src/assistant-memory/tools", () => ({
      ASSISTANT_MEMORY_TOOLS: [],
      isAssistantMemoryTool: () => false,
      dispatchAssistantMemory: async () => ({ response: {} }),
    }));

    try {
      const { runCaptureAgent: runIsolated } = await import("../src/agent");
      const emptyUser = `usr_empty_${seq}`;
      await ensureTestUser(db, emptyUser);
      const stream = controlledSseResponse();
      createRoutingFetch([stream.response]);
      const events: CaptureStreamEvent[] = [];

      const agentPromise = runIsolated(
        env,
        emptyUser,
        audioInput({
          clientCaptureId: `live-pre-eof-${seq}`,
          onStreamEvent: (e) => events.push(e),
        }),
      );

      await vi.waitFor(() => {
        expect(events.some((e) => e.type === "stage" && e.data.stage === "analyzing")).toBe(true);
      });
      stream.push(
        modelTurn([{ text: '{"status":"ok","transcript":"Hi there","display_summary":"Hello","display_subtitle":"","answer":"Live ' }]),
      );
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === "answer_delta")).toBe(true);
      });
      expect(events).toEqual([
        { type: "stage", data: { stage: "analyzing", label: "Thinking..." } },
        { type: "transcript", data: { text: "Hi there" } },
        { type: "answer_delta", data: { text: "Live " } },
      ]);

      stream.push(modelTurn([{ text: 'streaming!"}' }], { finishReason: "STOP" }));
      stream.close();
      const res = await agentPromise;
      expect(res.answer).toBe("Live streaming!");
      expect(events.filter((e) => e.type === "answer_delta")).toEqual([
        { type: "answer_delta", data: { text: "Live " } },
        { type: "answer_delta", data: { text: "streaming!" } },
      ]);
      // Ensure transcript was not emitted a second time.
      expect(events.filter((e) => e.type === "transcript")).toHaveLength(1);
    } finally {
      vi.doUnmock("../src/memories/declarations");
      vi.doUnmock("../src/assistant-memory/tools");
      vi.resetModules();
    }
  });
});

// Sanity assertion to keep UpstreamError import actively checked in error scenarios.
describe("streaming error preservation", () => {
  it("propagates UpstreamError from streamGeminiGenerateContent without emitting answer_delta", async () => {
    const events: CaptureStreamEvent[] = [];
    createRoutingFetch([new Response("rate limited", { status: 429 })]);
    await expect(
      runCaptureAgent(
        env,
        userId,
        audioInput({
          clientCaptureId: `err-429-${seq}`,
          onStreamEvent: (e) => events.push(e),
        }),
      ),
    ).rejects.toBeInstanceOf(UpstreamError);
    expect(events).toEqual([{ type: "stage", data: { stage: "analyzing", label: "Thinking..." } }]);
  });
});

describe("augmentDeclarationForTranscript", () => {
  it("augments OpenAPI parameters declarations without mutating the input schema", () => {
    const input: GeminiFunctionDeclaration = {
      name: "search_notes",
      description: "Search notes",
      parameters: {
        type: "OBJECT",
        properties: { query: { type: "STRING" } },
        required: ["query"],
      },
    };
    const snapshot = structuredClone(input);

    const result = augmentDeclarationForTranscript(input);
    expect(result.augmented).toBe(true);
    expect(result.declaration.parametersJsonSchema).toBeUndefined();
    const params = getParameters(result.declaration);
    expect(params.properties?.query).toEqual({ type: "STRING" });
    expect(params.properties?.transcript).toMatchObject({ type: "STRING" });
    expect(params.properties?.transcript?.description).toBeTruthy();
    expect(params.required).toEqual(["query", "transcript"]);
    expect(input).toEqual(snapshot);
  });

  it("skips OpenAPI parameters declarations that are non-OBJECT or already define transcript", () => {
    const nonObject: GeminiFunctionDeclaration = {
      name: "bad_root",
      description: "Non-object root",
      parameters: { type: "STRING" },
    };
    expect(augmentDeclarationForTranscript(nonObject)).toEqual({
      declaration: nonObject,
      augmented: false,
    });

    const collision: GeminiFunctionDeclaration = {
      name: "custom_tx",
      description: "Real transcript param",
      parameters: {
        type: "OBJECT",
        properties: { transcript: { type: "STRING", description: "Original" } },
        required: ["transcript"],
      },
    };
    expect(augmentDeclarationForTranscript(collision)).toEqual({
      declaration: collision,
      augmented: false,
    });
  });

  it("augments parametersJsonSchema declarations without mutating input, including additionalProperties: false", () => {
    const input: GeminiFunctionDeclaration = {
      name: "tavily_search",
      description: "Search the web",
      parametersJsonSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
        required: ["query"],
        $defs: { filter: { type: "string" } },
      },
    };
    const snapshot = structuredClone(input);

    const result = augmentDeclarationForTranscript(input);
    expect(result.augmented).toBe(true);
    expect(result.declaration.parameters).toBeUndefined();
    const schema = result.declaration.parametersJsonSchema!;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.$defs).toEqual({ filter: { type: "string" } });
    const props = schema.properties as Record<string, unknown>;
    expect(props.query).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
    expect(props.transcript).toMatchObject({ type: "string" });
    expect((props.transcript as { description?: string }).description).toBeTruthy();
    expect(schema.required).toEqual(["query", "transcript"]);
    expect(input).toEqual(snapshot);
  });

  it("augments parametersJsonSchema object roots missing properties or required, and avoids duplicate required", () => {
    const minimal: GeminiFunctionDeclaration = {
      name: "empty_obj",
      description: "Empty object schema",
      parametersJsonSchema: { type: "object" },
    };
    const minimalRes = augmentDeclarationForTranscript(minimal);
    expect(minimalRes.augmented).toBe(true);
    expect(minimalRes.declaration.parametersJsonSchema?.properties).toMatchObject({
      transcript: { type: "string" },
    });
    expect(minimalRes.declaration.parametersJsonSchema?.required).toEqual(["transcript"]);
    expect(minimal.parametersJsonSchema).toEqual({ type: "object" });

    const preRequired: GeminiFunctionDeclaration = {
      name: "pre_req",
      description: "Already lists transcript in required",
      parametersJsonSchema: {
        type: "object",
        properties: { q: { type: "string" } },
        required: ["q", "transcript"],
      },
    };
    const preReqRes = augmentDeclarationForTranscript(preRequired);
    expect(preReqRes.augmented).toBe(true);
    expect(preReqRes.declaration.parametersJsonSchema?.required).toEqual(["q", "transcript"]);
  });

  it("skips parametersJsonSchema declarations with non-object type, root combinators, $ref, constraining keywords, invalid properties/required, or transcript collision", () => {
    const cases: Array<{ label: string; schema: Record<string, unknown> }> = [
      { label: "uppercase OBJECT", schema: { type: "OBJECT", properties: {} } },
      { label: "array type", schema: { type: "array", items: { type: "string" } } },
      { label: "root oneOf", schema: { type: "object", oneOf: [{ required: ["a"] }] } },
      { label: "root anyOf", schema: { type: "object", anyOf: [{ required: ["a"] }] } },
      { label: "root allOf", schema: { type: "object", allOf: [{ required: ["a"] }] } },
      { label: "root $ref", schema: { type: "object", $ref: "#/$defs/Input" } },
      { label: "root maxProperties", schema: { type: "object", maxProperties: 1, properties: { a: { type: "string" } } } },
      { label: "root not", schema: { type: "object", not: { required: ["transcript"] } } },
      { label: "root if", schema: { type: "object", if: { required: ["a"] } } },
      { label: "root then", schema: { type: "object", then: { required: ["b"] } } },
      { label: "root else", schema: { type: "object", else: { required: ["c"] } } },
      { label: "root dependentRequired", schema: { type: "object", dependentRequired: { a: ["b"] } } },
      { label: "root dependentSchemas", schema: { type: "object", dependentSchemas: { a: { required: ["b"] } } } },
      { label: "root dependencies", schema: { type: "object", dependencies: { a: ["b"] } } },
      { label: "root propertyNames", schema: { type: "object", propertyNames: { maxLength: 5 } } },
      { label: "root unevaluatedProperties", schema: { type: "object", unevaluatedProperties: false } },
      { label: "non-array required", schema: { type: "object", required: "a" } },
      { label: "non-string required element", schema: { type: "object", required: ["a", 42] } },
      { label: "non-object properties (array)", schema: { type: "object", properties: [] } },
      { label: "non-object properties (null)", schema: { type: "object", properties: null } },
      {
        label: "existing transcript property",
        schema: {
          type: "object",
          properties: { transcript: { type: "string", description: "Original" } },
          required: ["transcript"],
        },
      },
    ];

    for (const tc of cases) {
      const decl: GeminiFunctionDeclaration = {
        name: `skip_${tc.label.replace(/\W+/g, "_")}`,
        description: tc.label,
        parametersJsonSchema: tc.schema,
      };
      const snapshot = structuredClone(decl);
      const result = augmentDeclarationForTranscript(decl);
      expect(result.augmented, tc.label).toBe(false);
      expect(result.declaration, tc.label).toBe(decl);
      expect(decl, tc.label).toEqual(snapshot);
    }
  });
});
