import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { app } from "../../src/index";
import { sha256Hex } from "../../src/auth";
import { claimCaptureState, getCaptureState, releaseCaptureLease } from "../../src/db";
import { listEnabledCatalogToolsForUser } from "../../src/integrations/registry";
import { buildDynamicToolCatalog } from "../../src/integrations/schema";
import type { CaptureApprovalRequiredPayload, CaptureResponse, CaptureStreamEvent } from "../../src/types/capture";
import type { Env } from "../../src/types/env";
import { createMockD1 } from "../helpers/mockD1";
import { ensureTestUser, seedGoogleMcpConnection, TEST_INTEGRATION_KEY } from "../helpers/mockGoogleConnections";
import { mockMcp, type MockCall } from "../helpers/mockMcp";
import { installTimingSafeEqualShim } from "../helpers/timingSafeEqual";

const BASE_TIME = new Date("2026-12-15T22:33:00Z");
const RECORDED_AT = "2026-12-15T17:33:00-05:00";
const TIMEZONE = "America/New_York";
const CAPTURE_LEASE_MS = 60_000;

const SENTINEL_GEMINI_KEY = "SECRET_GEMINI_KEY_SENTINEL_9f8e7d";
const SENTINEL_ACCESS_TOKEN = "SECRET_OAUTH_ACCESS_SENTINEL_1a2b3c";
const SENTINEL_REFRESH_TOKEN = "SECRET_OAUTH_REFRESH_SENTINEL_4d5e6f";
const SENTINEL_TOOL_ARG = "SECRET_TOOL_ARG_SENTINEL_alpha99";
const SENTINEL_TOOL_OUTPUT = "SECRET_TOOL_OUTPUT_SENTINEL_omega88";
const SENTINEL_MEMORY_TEXT = "SECRET_MEMORY_TEXT_SENTINEL_zeta77";

type ParsedSseEvent = {
  event: CaptureStreamEvent["type"];
  data: unknown;
};

type ControlledStream = {
  response: Response;
  push: (payload: unknown) => void;
  pushRaw: (raw: string) => void;
  close: () => void;
};

function createControlledGeminiStream(): ControlledStream {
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
    pushRaw(raw: string) {
      controller.enqueue(encoder.encode(raw));
    },
    close() {
      controller.close();
    },
  };
}

function geminiSseResponse(payloads: unknown[]): Response {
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

function geminiReply(url: URL, payloads: unknown[]): Response {
  if (url.pathname.includes(":streamGenerateContent")) {
    return geminiSseResponse(payloads);
  }
  return Response.json(payloads[payloads.length - 1] ?? {});
}

function geminiChunk(
  parts: unknown[],
  extra?: {
    finishReason?: string;
    groundingMetadata?: Record<string, unknown>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  },
) {
  return {
    candidates: [
      {
        content: { role: "model", parts },
        ...(extra?.finishReason ? { finishReason: extra.finishReason } : {}),
        ...(extra?.groundingMetadata ? { groundingMetadata: extra.groundingMetadata } : {}),
      },
    ],
    ...(extra?.usageMetadata ? { usageMetadata: extra.usageMetadata } : {}),
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockExecutionCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
    props: {},
  } as ExecutionContext;
  const flush = async () => {
    while (pending.length > 0) {
      const batch = pending.splice(0, pending.length);
      await Promise.all(batch);
    }
  };
  return { ctx, flush };
}

function createIncrementalSseReader(response: Response) {
  if (!response.body) throw new Error("Expected SSE response body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: ParsedSseEvent[] = [];

  const drainBuffer = () => {
    while (true) {
      const idx = buffer.indexOf("\n\n");
      if (idx === -1) break;
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (!block.trim()) continue;
      let eventName = "";
      const dataLines: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          eventName = line.slice("event:".length).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice("data:".length).replace(/^ /, ""));
        }
      }
      if (eventName) {
        events.push({
          event: eventName as CaptureStreamEvent["type"],
          data: JSON.parse(dataLines.join("\n")),
        });
      }
    }
  };

  return {
    events,
    async next(): Promise<ParsedSseEvent | null> {
      while (events.length === 0) {
        const { value, done } = await reader.read();
        if (done) {
          drainBuffer();
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        drainBuffer();
      }
      return events.shift() ?? null;
    },
    async readUntil(predicate: (event: ParsedSseEvent, seen: ParsedSseEvent[]) => boolean): Promise<ParsedSseEvent[]> {
      const seen: ParsedSseEvent[] = [];
      while (true) {
        const event = await this.next();
        if (!event) throw new Error(`SSE stream ended before predicate matched. Seen: ${JSON.stringify(seen)}`);
        seen.push(event);
        if (predicate(event, seen)) return seen;
      }
    },
    async readAll(): Promise<ParsedSseEvent[]> {
      const all: ParsedSseEvent[] = [];
      while (true) {
        const event = await this.next();
        if (!event) return all;
        all.push(event);
      }
    },
    async cancel() {
      await reader.cancel();
    },
  };
}

function assertSseHeaders(res: Response) {
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("text/event-stream; charset=utf-8");
  expect(res.headers.get("Cache-Control")).toBe("no-cache, no-transform");
  expect(res.headers.get("X-Accel-Buffering")).toBe("no");
}

function makeUuid(suffix: number): string {
  return `880e8400-e29b-41d4-a716-${String(suffix).padStart(12, "0")}`;
}

function buildAudioForm(captureId: string, bytes: number[] = [1, 2, 3, 4]): FormData {
  const form = new FormData();
  form.set("audio", new File([new Uint8Array(bytes)], "voice.m4a", { type: "audio/mp4" }));
  form.set("recorded_at", RECORDED_AT);
  form.set("timezone", TIMEZONE);
  form.set("client_capture_id", captureId);
  return form;
}

function buildJsonBody(captureId: string, transcript = "What time is lunch?") {
  return JSON.stringify({
    transcript,
    recorded_at: RECORDED_AT,
    timezone: TIMEZONE,
    client_capture_id: captureId,
  });
}

function finalJsonText(overrides: Partial<{
  status: string;
  transcript: string;
  display_summary: string;
  display_subtitle: string;
  answer: string;
}> = {}): string {
  return JSON.stringify({
    status: overrides.status ?? "ok",
    transcript: overrides.transcript ?? "What time is lunch?",
    display_summary: overrides.display_summary ?? "Lunch",
    display_subtitle: overrides.display_subtitle ?? "",
    ...(overrides.answer !== undefined ? { answer: overrides.answer } : {}),
  });
}

let db: D1Database;
let disposeD1: () => Promise<void>;
let restoreTimingSafeEqual: (() => void) | undefined;
let env: Env;
let userSeq = 0;
let captureSeq = 0;
let userId = "";
let deviceToken = "";
let capturedLogs: string[] = [];

const nextCaptureId = () => makeUuid(++captureSeq);

async function provisionDevice(targetUserId: string): Promise<string> {
  const token = `tok_${crypto.randomUUID()}`;
  await ensureTestUser(db, targetUserId);
  await db
    .prepare(
      "INSERT INTO devices (id, user_id, label, token_hash, created_at) VALUES (?, ?, 'watch', ?, '2026-01-01T00:00:00Z')",
    )
    .bind(crypto.randomUUID(), targetUserId, await sha256Hex(token))
    .run();
  return token;
}

async function connectGoogle(
  targetUserId: string,
  options: {
    tasksPermissions?: Partial<Record<string, "deny" | "ask" | "allow">>;
    calendarPermissions?: Partial<Record<string, "deny" | "ask" | "allow">>;
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: string | null;
  } = {},
) {
  const tasks = await seedGoogleMcpConnection({
    db,
    env,
    userId: targetUserId,
    service: "tasks",
    accessToken: options.accessToken ?? SENTINEL_ACCESS_TOKEN,
    refreshToken: options.refreshToken ?? SENTINEL_REFRESH_TOKEN,
    expiresAt: options.expiresAt,
    permissions: options.tasksPermissions,
  });
  const calendar = await seedGoogleMcpConnection({
    db,
    env,
    userId: targetUserId,
    service: "calendar",
    accessToken: options.accessToken ?? SENTINEL_ACCESS_TOKEN,
    refreshToken: options.refreshToken ?? SENTINEL_REFRESH_TOKEN,
    expiresAt: options.expiresAt,
    permissions: options.calendarPermissions,
  });
  const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, targetUserId));
  const fn = (toolName: string) => {
    const match = [...catalog.byFunctionName.values()].find((b) => b.toolName === toolName);
    if (!match) throw new Error(`Missing tool ${toolName}`);
    return match.functionName;
  };
  return { tasks, calendar, fn };
}

function sendAudio(
  captureId: string,
  options: {
    accept?: string;
    headers?: Record<string, string>;
    ctx?: ExecutionContext;
    token?: string;
    bytes?: number[];
  } = {},
) {
  return app.request(
    "/v1/capture",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.token ?? deviceToken}`,
        "Idempotency-Key": captureId,
        ...(options.accept ? { Accept: options.accept } : {}),
        ...options.headers,
      },
      body: buildAudioForm(captureId, options.bytes),
    },
    env,
    options.ctx,
  );
}

function sendJson(
  captureId: string,
  options: {
    accept?: string;
    transcript?: string;
    headers?: Record<string, string>;
    ctx?: ExecutionContext;
    token?: string;
  } = {},
) {
  return app.request(
    "/v1/capture",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.token ?? deviceToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": captureId,
        ...(options.accept ? { Accept: options.accept } : {}),
        ...options.headers,
      },
      body: buildJsonBody(captureId, options.transcript),
    },
    env,
    options.ctx,
  );
}

function maybeAsk(rpc: MockCall, targetTool?: string) {
  if (rpc.params.name !== targetTool) return undefined;
  if (rpc.params.inputResponses) return undefined;
  return Response.json({
    jsonrpc: "2.0",
    id: rpc.id,
    result: {
      resultType: "input_required",
      requestState: '{"opaque":"server-elicitation-state"}',
      inputRequests: {
        approval_choice: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Review this action",
            requestedSchema: {
              properties: {
                approval_choice: {
                  title: "Allow once?",
                  enum: ["ALLOW_ONCE", "DENY_ONCE"],
                },
              },
            },
          },
        },
      },
    },
  });
}

function installFetchRouter(handlers: {
  gemini: (request: Request, url: URL) => Response | Promise<Response>;
  tasks?: (rpc: MockCall, request: Request) => unknown | Promise<unknown>;
  calendar?: (rpc: MockCall, request: Request) => unknown | Promise<unknown>;
  oauthToken?: (request: Request) => Response | Promise<Response>;
}) {
  const tasksRoute = handlers.tasks ? mockMcp("tasks", handlers.tasks) : null;
  const calendarRoute = handlers.calendar ? mockMcp("calendar", handlers.calendar) : null;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "generativelanguage.googleapis.com") {
      return handlers.gemini(request, url);
    }
    if (tasksRoute && request.url === tasksRoute.url) {
      return tasksRoute.response(request);
    }
    if (calendarRoute && request.url === calendarRoute.url) {
      return calendarRoute.response(request);
    }
    if (handlers.oauthToken && request.url === "https://oauth2.googleapis.com/token") {
      return handlers.oauthToken(request);
    }
    throw new Error(`Unexpected outbound fetch: ${request.method} ${request.url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function assertNoSensitiveDataInStagesOrLogs(events: ParsedSseEvent[], sentinels: string[]) {
  const stageLabels = events
    .filter((e) => e.event === "stage")
    .map((e) => JSON.stringify(e.data))
    .join("\n");
  const allLogs = capturedLogs.join("\n");
  for (const sentinel of sentinels) {
    expect(stageLabels).not.toContain(sentinel);
    expect(allLogs).not.toContain(sentinel);
  }
}

beforeAll(async () => {
  restoreTimingSafeEqual = installTimingSafeEqualShim();
  ({ db, dispose: disposeD1 } = await createMockD1());
});

afterAll(async () => {
  try {
    await disposeD1?.();
  } finally {
    restoreTimingSafeEqual?.();
  }
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(BASE_TIME);
  userSeq += 1;
  userId = `stream_e2e_user_${userSeq}`;
  capturedLogs = [];
  for (const method of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      capturedLogs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    });
  }
  env = {
    DB: db,
    GOOGLE_CLIENT_ID: "google-signin-client",
    GOOGLE_CLIENT_SECRET: "google-signin-secret",
    GEMINI_MODEL: "gemini-stream-e2e",
    GEMINI_API_KEY: SENTINEL_GEMINI_KEY,
    INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
  };
  deviceToken = await provisionDevice(userId);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("streams audio capture end-to-end with early transcript before paused tool completes, differing final transcript, D1 history, and zero injected leakage", async () => {
  const { fn } = await connectGoogle(userId);
  const listEventsFn = fn("list_events");
  const captureId = nextCaptureId();
  const toolStarted = createDeferred();
  const releaseTool = createDeferred();
  const geminiBodies: Array<Record<string, unknown>> = [];
  const outboundMcpBodies: string[] = [];

  let geminiCall = 0;
  const fetchMock = installFetchRouter({
    gemini: async (request, url) => {
      expect(url.pathname).toContain(":streamGenerateContent");
      expect(url.searchParams.get("alt")).toBe("sse");
      geminiBodies.push((await request.json()) as Record<string, unknown>);
      const idx = geminiCall++;
      if (idx === 0) {
        return geminiSseResponse([
          geminiChunk(
            [
              {
                functionCall: {
                  name: "load_tools",
                  args: {
                    tool_names: [listEventsFn],
                    transcript: "Provisional lunch question",
                  },
                },
              },
            ],
            { usageMetadata: { promptTokenCount: 111, candidatesTokenCount: 11 } },
          ),
        ]);
      }
      if (idx === 1) {
        return geminiSseResponse([
          geminiChunk(
            [
              {
                functionCall: {
                  name: listEventsFn,
                  args: { query: SENTINEL_TOOL_ARG },
                },
              },
            ],
            { usageMetadata: { promptTokenCount: 222, candidatesTokenCount: 22 } },
          ),
        ]);
      }
      if (idx === 2) {
        const finalText = finalJsonText({
          transcript: "What time is lunch today?",
          display_summary: "Lunch at 12:30",
          answer: "Lunch is at 12:30 PM today.",
        });
        const mid = Math.floor(finalText.length * 0.85);
        return geminiSseResponse([
          geminiChunk([{ text: finalText.slice(0, mid) }], { usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 30 } }),
          geminiChunk([{ text: finalText.slice(mid) }], { usageMetadata: { promptTokenCount: 333, candidatesTokenCount: 33 } }),
        ]);
      }
      throw new Error(`Unexpected Gemini call #${idx}`);
    },
    calendar: async (rpc) => {
      outboundMcpBodies.push(JSON.stringify(rpc));
      if (rpc.params.name === "list_events") {
        toolStarted.resolve();
        await releaseTool.promise;
        return {
          events: [{ id: "evt-1", summary: "Lunch", notes: SENTINEL_TOOL_OUTPUT }],
        };
      }
      throw new Error(`Unexpected Calendar tool: ${rpc.params.name}`);
    },
  });

  const { ctx, flush } = createMockExecutionCtx();
  const res = await sendAudio(captureId, { accept: "text/event-stream", ctx });
  assertSseHeaders(res);

  const sse = createIncrementalSseReader(res);
  await toolStarted.promise;

  // Before the paused MCP tool finishes, the watch-facing stream MUST already contain
  // exactly one transcript event and the loading/running stage events.
  const preCompletion = await sse.readUntil(
    (event) => event.event === "stage" && (event.data as { stage: string }).stage === "running_tool",
  );
  expect(preCompletion.map((e) => e.event)).toEqual([
    "stage",
    "transcript",
    "stage",
    "stage",
  ]);
  expect(preCompletion[0]?.data).toEqual({ stage: "analyzing", label: "Thinking..." });
  expect(preCompletion[1]?.data).toEqual({ text: "Provisional lunch question" });
  expect(preCompletion[2]?.data).toEqual({ stage: "loading_tools", label: "Loading Google Calendar..." });
  expect(preCompletion[3]?.data).toEqual({ stage: "running_tool", label: "Checking Google Calendar..." });

  releaseTool.resolve();
  const rest = await sse.readAll();
  await flush();

  const allEvents = [...preCompletion, ...rest];
  const transcripts = allEvents.filter((e) => e.event === "transcript");
  expect(transcripts).toHaveLength(1);
  expect(transcripts[0]?.data).toEqual({ text: "Provisional lunch question" });

  const answerText = allEvents
    .filter((e) => e.event === "answer_delta")
    .map((e) => (e.data as { text: string }).text)
    .join("");
  expect(answerText).toBe("Lunch is at 12:30 PM today.");

  const terminal = allEvents.at(-1);
  expect(terminal?.event).toBe("result");
  const result = terminal?.data as CaptureResponse;
  expect(result.transcript).toBe("What time is lunch today?");
  expect(result.answer).toBe("Lunch is at 12:30 PM today.");
  expect(result.mcp_actions).toHaveLength(1);
  expect(geminiCall).toBe(3);

  // Initial audio turn augmented load_tools with required transcript; later turns did not.
  const turn0Decls = ((geminiBodies[0]?.tools as Array<{ functionDeclarations?: Array<{ name: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } }> }>) ?? [])
    .flatMap((t) => t.functionDeclarations ?? []);
  const loadToolsTurn0 = turn0Decls.find((d) => d.name === "load_tools");
  expect(loadToolsTurn0?.parameters?.properties).toHaveProperty("transcript");
  expect(loadToolsTurn0?.parameters?.required).toContain("transcript");
  const turn1Decls = ((geminiBodies[1]?.tools as Array<{ functionDeclarations?: Array<{ name: string; parameters?: { properties?: Record<string, unknown> } }> }>) ?? [])
    .flatMap((t) => t.functionDeclarations ?? []);
  for (const decl of turn1Decls) {
    expect(decl.parameters?.properties).not.toHaveProperty("transcript");
  }

  // No injected transcript leaked into stored journal, MCP invocations, or outbound MCP requests.
  const journalRows = await db
    .prepare("SELECT step_key, value_json FROM capture_journal_steps WHERE user_id = ? AND client_capture_id = ?")
    .bind(userId, captureId)
    .all<{ step_key: string; value_json: string }>();
  for (const row of journalRows.results) {
    expect(row.value_json).not.toContain("Provisional lunch question");
  }
  const mcpRows = await db
    .prepare("SELECT arguments_json FROM mcp_execution_invocations WHERE user_id = ? AND client_capture_id = ?")
    .bind(userId, captureId)
    .all<{ arguments_json: string }>();
  expect(mcpRows.results).toHaveLength(1);
  expect(mcpRows.results[0]?.arguments_json).not.toContain("transcript");
  for (const body of outboundMcpBodies) {
    expect(body).not.toContain("Provisional lunch question");
  }
  const captureUsage = await db
    .prepare("SELECT prompt_tokens, output_tokens FROM capture_state WHERE user_id = ? AND client_capture_id = ?")
    .bind(userId, captureId)
    .first<{ prompt_tokens: number | null; output_tokens: number | null }>();
  const turnUsage = await db
    .prepare("SELECT prompt_tokens, output_tokens FROM conversation_turns WHERE user_id = ? AND client_capture_id = ?")
    .bind(userId, captureId)
    .first<{ prompt_tokens: number | null; output_tokens: number | null }>();
  expect(captureUsage).toEqual({ prompt_tokens: 666, output_tokens: 66 });
  expect(turnUsage).toEqual({ prompt_tokens: 666, output_tokens: 66 });

  // Persisted in D1 History with authoritative final transcript.
  const historyRes = await app.request(
    `/v1/conversations/${captureId}`,
    { headers: { Authorization: `Bearer ${deviceToken}` } },
    env,
  );
  expect(historyRes.status).toBe(200);
  const history = (await historyRes.json()) as { turns: Array<{ question: string; answer?: string }> };
  expect(history.turns).toHaveLength(1);
  expect(history.turns[0]).toMatchObject({
    question: "What time is lunch today?",
    answer: "Lunch is at 12:30 PM today.",
  });

  // Zero sensitive values in stage events or logs.
  assertNoSensitiveDataInStagesOrLogs(allEvents, [
    SENTINEL_GEMINI_KEY,
    SENTINEL_ACCESS_TOKEN,
    SENTINEL_REFRESH_TOKEN,
    SENTINEL_TOOL_ARG,
    SENTINEL_TOOL_OUTPUT,
    "Provisional lunch question",
  ]);
  expect(fetchMock).toHaveBeenCalled();
});

it("falls back cleanly to final JSON transcript for direct answers, search-only turns, and invalid/missing injected metadata", async () => {
  const { fn } = await connectGoogle(userId);
  const listEventsFn = fn("list_events");

  // 1. Direct answer (no tool call)
  const directId = nextCaptureId();
  installFetchRouter({
    gemini: () =>
      geminiSseResponse([
        geminiChunk([
          {
            text: finalJsonText({
              transcript: "What is the capital of France?",
              display_summary: "Paris",
              answer: "Paris is the capital of France.",
            }),
          },
        ]),
      ]),
  });
  {
    const { ctx, flush } = createMockExecutionCtx();
    const res = await sendAudio(directId, { accept: "text/event-stream", ctx });
    assertSseHeaders(res);
    const events = await createIncrementalSseReader(res).readAll();
    await flush();
    expect(events.filter((e) => e.event === "transcript")).toEqual([
      { event: "transcript", data: { text: "What is the capital of France?" } },
    ]);
    expect(events.at(-1)?.event).toBe("result");
  }

  // 2. Search-only turn
  env = { ...env, GEMINI_SEARCH_ENABLED: "true" };
  const searchId = nextCaptureId();
  installFetchRouter({
    gemini: () =>
      geminiSseResponse([
        geminiChunk(
          [
            {
              text: finalJsonText({
                transcript: "Weather in Boston?",
                display_summary: "Weather",
                answer: "Sunny and 70 degrees.",
              }),
            },
          ],
          {
            groundingMetadata: {
              webSearchQueries: ["Boston weather"],
              groundingChunks: [{ web: { uri: "https://example.com/weather" } }],
              searchEntryPoint: { renderedContent: "<div>Search chips</div>" },
            },
          },
        ),
      ]),
  });
  {
    const { ctx, flush } = createMockExecutionCtx();
    const res = await sendAudio(searchId, { accept: "text/event-stream", ctx });
    assertSseHeaders(res);
    const events = await createIncrementalSseReader(res).readAll();
    await flush();
    expect(events.some((e) => e.event === "stage" && (e.data as { stage: string }).stage === "searching_web")).toBe(true);
    expect(events.filter((e) => e.event === "transcript")).toEqual([
      { event: "transcript", data: { text: "Weather in Boston?" } },
    ]);
    expect((events.at(-1)?.data as CaptureResponse).search_used).toBe(true);
    expect((events.at(-1)?.data as CaptureResponse).search_source_count).toBe(1);
  }

  // 3. Missing/invalid/oversized injected metadata on Turn 0 load_tools
  env = { ...env, GEMINI_SEARCH_ENABLED: "false" };
  for (const badTranscript of [undefined, "   ", "x".repeat(16_385)]) {
    const badMetaId = nextCaptureId();
    const toolStarted = createDeferred();
    const releaseTool = createDeferred();
    let callIdx = 0;
    installFetchRouter({
      gemini: () => {
        const i = callIdx++;
        if (i === 0) {
          return geminiSseResponse([
            geminiChunk([
              {
                functionCall: {
                  name: "load_tools",
                  args: {
                    tool_names: [listEventsFn],
                    ...(badTranscript !== undefined ? { transcript: badTranscript } : {}),
                  },
                },
              },
            ]),
          ]);
        }
        if (i === 1) {
          return geminiSseResponse([
            geminiChunk([{ functionCall: { name: listEventsFn, args: {} } }]),
          ]);
        }
        return geminiSseResponse([
          geminiChunk([
            {
              text: finalJsonText({
                transcript: "Recovered transcript",
                display_summary: "Done",
                answer: "No events found.",
              }),
            },
          ]),
        ]);
      },
      calendar: async () => {
        toolStarted.resolve();
        await releaseTool.promise;
        return { events: [] };
      },
    });
    const { ctx, flush } = createMockExecutionCtx();
    const res = await sendAudio(badMetaId, { accept: "text/event-stream", ctx });
    const sse = createIncrementalSseReader(res);
    await toolStarted.promise;
    const beforeFinish = await sse.readUntil(
      (e) => e.event === "stage" && (e.data as { stage: string }).stage === "running_tool",
    );
    expect(beforeFinish.filter((e) => e.event === "transcript")).toHaveLength(0);
    releaseTool.resolve();
    const afterFinish = await sse.readAll();
    await flush();
    expect([...beforeFinish, ...afterFinish].filter((e) => e.event === "transcript")).toEqual([
      { event: "transcript", data: { text: "Recovered transcript" } },
    ]);
    expect(afterFinish.at(-1)?.event).toBe("result");
  }
});

it("completes in waitUntil after watch disconnects and replays a single terminal event with no synthetic progress", async () => {
  const captureId = nextCaptureId();
  const geminiStarted = createDeferred();
  const releaseGemini = createDeferred();
  let geminiCalls = 0;

  installFetchRouter({
    gemini: async () => {
      geminiCalls += 1;
      geminiStarted.resolve();
      await releaseGemini.promise;
      return geminiSseResponse([
        geminiChunk([
          {
            text: finalJsonText({
              transcript: "Tell me a fact",
              display_summary: "Fact",
              answer: "Octopuses have three hearts.",
            }),
          },
        ]),
      ]);
    },
  });

  const { ctx, flush } = createMockExecutionCtx();
  const res = await sendAudio(captureId, { accept: "text/event-stream", ctx });
  assertSseHeaders(res);
  const sse = createIncrementalSseReader(res);
  await geminiStarted.promise;
  await sse.cancel();

  releaseGemini.resolve();
  await flush();

  const state = await getCaptureState(db, userId, captureId, new Date().toISOString());
  expect(state?.lease_token).toBeNull();
  expect(state?.in_flight_until).toBeNull();

  // SSE replay emits single terminal result event and zero synthetic progress.
  const sseReplay = await sendAudio(captureId, { accept: "text/event-stream" });
  assertSseHeaders(sseReplay);
  const replayEvents = await createIncrementalSseReader(sseReplay).readAll();
  expect(replayEvents).toHaveLength(1);
  expect(replayEvents[0]?.event).toBe("result");
  expect((replayEvents[0]?.data as CaptureResponse).answer).toBe("Octopuses have three hearts.");

  // JSON replay matches.
  const jsonReplay = await sendAudio(captureId, { accept: "application/json" });
  expect(jsonReplay.status).toBe(200);
  expect(await jsonReplay.json()).toEqual(replayEvents[0]?.data);
  expect(geminiCalls).toBe(1);
});

it("reclaims an expired lease after interruption without duplicate writes and prevents stale owners from clobbering newer claims", async () => {
  const { fn } = await connectGoogle(userId);
  const createTaskFn = fn("create_task");
  const captureId = nextCaptureId();
  let taskCreates = 0;

  installFetchRouter({
    gemini: (() => {
      let idx = 0;
      return () => {
        const i = idx++;
        if (i === 0) {
          return geminiSseResponse([
            geminiChunk([{ functionCall: { name: "load_tools", args: { tool_names: [createTaskFn] } } }]),
          ]);
        }
        if (i === 1) {
          return geminiSseResponse([
            geminiChunk([{ functionCall: { name: createTaskFn, args: { title: "Buy milk" } } }]),
          ]);
        }
        return geminiSseResponse([
          geminiChunk([
            {
              text: finalJsonText({
                transcript: "Add Buy milk",
                display_summary: "Task created",
                answer: "Added Buy milk.",
              }),
            },
          ]),
        ]);
      };
    })(),
    tasks: (rpc) => {
      if (rpc.params.name === "create_task") {
        taskCreates += 1;
        return { id: "task-1", title: "Buy milk", taskListId: "default" };
      }
      throw new Error(`Unexpected Tasks tool: ${rpc.params.name}`);
    },
  });

  // Compute exact fingerprint and simulate an interrupted first attempt that already
  // committed create_task to MCP + D1 journal, then died before saving history or
  // releasing its D1 lease.
  const staleLease = "stale-owner-lease";
  const audioBytes = [5, 6, 7, 8];
  const audioHash = await sha256Hex(new Uint8Array(audioBytes).buffer);
  const fingerprint = await sha256Hex(
    JSON.stringify([RECORDED_AT, TIMEZONE, "audio", audioHash, "audio/mp4"]),
  );

  // Run a real first attempt that executes create_task, but throw right when saving history
  // so no final response is persisted.
  const origDb = env.DB;
  let failSave = true;
  env.DB = new Proxy(origDb, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          if (failSave && sql.includes("INSERT OR IGNORE INTO conversation_turns")) {
            failSave = false;
            throw new Error("simulated isolate interruption");
          }
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    const interruptedCtx = createMockExecutionCtx();
    const interruptedRes = await sendAudio(captureId, {
      accept: "text/event-stream",
      ctx: interruptedCtx.ctx,
      bytes: audioBytes,
    });
    await createIncrementalSseReader(interruptedRes).cancel();
    await interruptedCtx.flush();
  } finally {
    env.DB = origDb;
  }
  expect(taskCreates).toBe(1);

  // Re-stamp an active stale lease on the interrupted capture_state row (no cleanup ran).
  const nowIso = new Date().toISOString();
  const reStamped = await claimCaptureState(db, {
    userId,
    clientCaptureId: captureId,
    captureId: "cap_interrupted",
    fingerprint,
    leaseToken: staleLease,
    leaseUntil: new Date(Date.now() + CAPTURE_LEASE_MS).toISOString(),
    nowIso,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  expect(reStamped.claimed).toBe(true);
  const interruptedCaptureId = reStamped.row.capture_id;

  // Verify stale lease blocks both SSE (409) and JSON (502) before expiry.
  const sseConflict = await sendAudio(captureId, { accept: "text/event-stream", bytes: audioBytes });
  expect(sseConflict.status).toBe(409);
  expect(await sseConflict.json()).toEqual({ error: "capture_in_progress", display_summary: "Still working..." });
  const jsonConflict = await sendAudio(captureId, { accept: "application/json", bytes: audioBytes });
  expect(jsonConflict.status).toBe(502);
  expect(await jsonConflict.json()).toEqual({ error: "upstream_error", display_summary: "Upstream error" });

  // Advance clock past lease expiry (60s) and verify reclaim executes once.
  vi.setSystemTime(new Date(BASE_TIME.getTime() + CAPTURE_LEASE_MS + 1_000));

  // Verify stale-owner release cannot overwrite a newer claim.
  const newerLease = "newer-owner-lease";
  const reclaim = await claimCaptureState(db, {
    userId,
    clientCaptureId: captureId,
    captureId: "cap_should_not_replace",
    fingerprint,
    leaseToken: newerLease,
    leaseUntil: new Date(Date.now() + CAPTURE_LEASE_MS).toISOString(),
    nowIso: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  expect(reclaim.claimed).toBe(true);
  await releaseCaptureLease(db, userId, captureId, staleLease);
  const afterStaleRelease = await getCaptureState(db, userId, captureId, new Date().toISOString());
  expect(afterStaleRelease?.lease_token).toBe(newerLease);
  expect(afterStaleRelease?.capture_id).toBe(interruptedCaptureId);

  // Also ensure stale owner cannot steal back the active newer lease.
  const staleRetry = await claimCaptureState(db, {
    userId,
    clientCaptureId: captureId,
    captureId: "cap_stale_retry",
    fingerprint,
    leaseToken: staleLease,
    leaseUntil: new Date(Date.now() + CAPTURE_LEASE_MS).toISOString(),
    nowIso: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  expect(staleRetry.claimed).toBe(false);
  expect(staleRetry.row.lease_token).toBe(newerLease);

  // Advance past the newer lease so the real SSE capture attempt reclaims, replays the
  // journaled MCP write without re-executing create_task, persists, and releases its lease.
  vi.setSystemTime(new Date(Date.now() + CAPTURE_LEASE_MS + 1_000));
  const { ctx, flush } = createMockExecutionCtx();
  const recovered = await sendAudio(captureId, { accept: "text/event-stream", ctx, bytes: audioBytes });
  assertSseHeaders(recovered);
  const events = await createIncrementalSseReader(recovered).readAll();
  await flush();
  expect(events.at(-1)?.event).toBe("result");
  expect((events.at(-1)?.data as CaptureResponse).confirmed_action_count).toBe(1);
  expect(taskCreates).toBe(1);

  // Repeat replay does not re-execute task creation.
  const replay = await sendAudio(captureId, { accept: "text/event-stream", bytes: audioBytes });
  const replayEvents = await createIncrementalSseReader(replay).readAll();
  expect(replayEvents).toHaveLength(1);
  expect(replayEvents[0]?.event).toBe("result");
  expect(taskCreates).toBe(1);
});

it("recovers approval prompt on disconnect before decision and replays completed write on disconnect after decision", async () => {
  const { fn } = await connectGoogle(userId, {
    calendarPermissions: { delete_event: "ask" },
  });
  const deleteEventFn = fn("delete_event");
  const captureId = nextCaptureId();
  let deletes = 0;
  let geminiCalls = 0;

  installFetchRouter({
    gemini: () => {
      const i = geminiCalls++;
      if (i === 0) {
        return geminiSseResponse([
          geminiChunk([
            {
              functionCall: {
                name: "load_tools",
                args: { tool_names: [deleteEventFn], transcript: "Delete dentist event" },
              },
            },
          ]),
        ]);
      }
      if (i === 1) {
        return geminiSseResponse([
          geminiChunk([{ functionCall: { name: deleteEventFn, args: { eventId: "evt-dentist" } } }]),
        ]);
      }
      return geminiSseResponse([
        geminiChunk([
          {
            text: finalJsonText({
              transcript: "Delete dentist event",
              display_summary: "Event deleted",
              answer: "Deleted the dentist event.",
            }),
          },
        ]),
      ]);
    },
    calendar: (rpc) => {
      if (rpc.params.name === "delete_event") {
        deletes += 1;
        return { id: rpc.params.arguments.eventId, deleted: true };
      }
      throw new Error(`Unexpected Calendar tool: ${rpc.params.name}`);
    },
  });

  // Disconnect before approval decision is recorded.
  const ctx1 = createMockExecutionCtx();
  const firstRes = await sendAudio(captureId, { accept: "text/event-stream", ctx: ctx1.ctx });
  assertSseHeaders(firstRes);
  await createIncrementalSseReader(firstRes).cancel();
  await ctx1.flush();
  expect(deletes).toBe(0);

  // Retry recovers the exact approval_required terminal event (no duplicate Gemini/MCP calls).
  const recoverRes = await sendAudio(captureId, { accept: "text/event-stream" });
  const recoverEvents = await createIncrementalSseReader(recoverRes).readAll();
  const approvalEvent = recoverEvents.find((e) => e.event === "approval_required");
  expect(approvalEvent).toBeDefined();
  const approvalPayload = approvalEvent!.data as CaptureApprovalRequiredPayload;
  expect(approvalPayload.error).toBe("approval_required");
  expect(approvalPayload.approval.tool).toBe("delete_event");
  expect(JSON.stringify(approvalPayload)).not.toContain("transcript");
  expect(deletes).toBe(0);

  // Submit approval decision, then disconnect mid-stream.
  const ctx2 = createMockExecutionCtx();
  const approvedRes = await sendAudio(captureId, {
    accept: "text/event-stream",
    headers: {
      "X-Approval-Id": approvalPayload.approval.id,
      "X-Approval-Decision": "allow_once",
    },
    ctx: ctx2.ctx,
  });
  await createIncrementalSseReader(approvedRes).cancel();
  await ctx2.flush();
  expect(deletes).toBe(1);

  // Replay returns completed result without re-executing the delete.
  const replayRes = await sendAudio(captureId, {
    accept: "text/event-stream",
    headers: {
      "X-Approval-Id": approvalPayload.approval.id,
      "X-Approval-Decision": "allow_once",
    },
  });
  const replayEvents = await createIncrementalSseReader(replayRes).readAll();
  expect(replayEvents).toHaveLength(1);
  expect(replayEvents[0]?.event).toBe("result");
  expect((replayEvents[0]?.data as CaptureResponse).confirmed_action_count).toBe(1);
  expect(deletes).toBe(1);
  expect(geminiCalls).toBe(3);
});

it("returns SSE 409 capture_in_progress vs JSON 502 upstream_error for both local inFlight and D1 lease conflicts", async () => {
  const localId = nextCaptureId();
  const geminiStarted = createDeferred();
  const releaseGemini = createDeferred();

  installFetchRouter({
    gemini: async () => {
      geminiStarted.resolve();
      await releaseGemini.promise;
      return geminiSseResponse([geminiChunk([{ text: finalJsonText({ answer: "Done." }) }])]);
    },
  });

  // Local inFlight conflict
  const { ctx, flush } = createMockExecutionCtx();
  const primary = await sendAudio(localId, { accept: "text/event-stream", ctx });
  const primaryReader = createIncrementalSseReader(primary);
  await geminiStarted.promise;

  const localSseConflict = await sendAudio(localId, { accept: "text/event-stream" });
  expect(localSseConflict.status).toBe(409);
  expect(await localSseConflict.json()).toEqual({ error: "capture_in_progress", display_summary: "Still working..." });

  const localJsonConflict = await sendAudio(localId, { accept: "application/json" });
  expect(localJsonConflict.status).toBe(502);
  expect(await localJsonConflict.json()).toEqual({ error: "upstream_error", display_summary: "Upstream error" });

  releaseGemini.resolve();
  await primaryReader.readAll();
  await flush();

  // D1 lease conflict (not in local inFlight set)
  const d1Id = nextCaptureId();
  const audioBytes = [9, 9, 9];
  const fingerprint = await sha256Hex(
    JSON.stringify([RECORDED_AT, TIMEZONE, "audio", await sha256Hex(new Uint8Array(audioBytes).buffer), "audio/mp4"]),
  );
  await claimCaptureState(db, {
    userId,
    clientCaptureId: d1Id,
    captureId: "cap_other_isolate",
    fingerprint,
    leaseToken: "other-isolate-lease",
    leaseUntil: new Date(Date.now() + CAPTURE_LEASE_MS).toISOString(),
    nowIso: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });

  const d1SseConflict = await sendAudio(d1Id, { accept: "text/event-stream", bytes: audioBytes });
  expect(d1SseConflict.status).toBe(409);
  expect(await d1SseConflict.json()).toEqual({ error: "capture_in_progress", display_summary: "Still working..." });

  const d1JsonConflict = await sendAudio(d1Id, { accept: "application/json", bytes: audioBytes });
  expect(d1JsonConflict.status).toBe(502);
  expect(await d1JsonConflict.json()).toEqual({ error: "upstream_error", display_summary: "Upstream error" });
});

it("preserves approval_required parity between SSE live, SSE replay, and JSON 409", async () => {
  const { fn } = await connectGoogle(userId);
  const createEventFn = fn("create_event");
  const jsonId = nextCaptureId();
  const sseId = nextCaptureId();

  let turn = 0;
  installFetchRouter({
    gemini: (_req, url) => {
      const idx = turn % 2;
      turn += 1;
      if (idx === 0) {
        return geminiReply(url, [
          geminiChunk([
            {
              functionCall: {
                name: "load_tools",
                args: { tool_names: [createEventFn], transcript: "Schedule lunch" },
              },
            },
          ]),
        ]);
      }
      return geminiReply(url, [
        geminiChunk([{ functionCall: { name: createEventFn, args: { summary: "Lunch" } } }]),
      ]);
    },
    calendar: (rpc) => maybeAsk(rpc, "create_event") ?? { id: "evt-1" },
  });

  const jsonRes = await sendAudio(jsonId, { accept: "application/json" });
  expect(jsonRes.status).toBe(409);
  const jsonBody = (await jsonRes.json()) as CaptureApprovalRequiredPayload;

  const ctx = createMockExecutionCtx();
  const sseRes = await sendAudio(sseId, { accept: "text/event-stream", ctx: ctx.ctx });
  const liveEvents = await createIncrementalSseReader(sseRes).readAll();
  await ctx.flush();
  const liveApproval = liveEvents.at(-1);
  expect(liveApproval?.event).toBe("approval_required");

  const replayRes = await sendAudio(sseId, { accept: "text/event-stream" });
  const replayEvents = await createIncrementalSseReader(replayRes).readAll();
  expect(replayEvents.at(-1)?.event).toBe("approval_required");

  const normalize = (p: CaptureApprovalRequiredPayload) => ({
    ...p,
    approval: { ...p.approval, id: "<id>" },
  });
  expect(normalize(liveApproval!.data as CaptureApprovalRequiredPayload)).toEqual(normalize(jsonBody));
  expect(replayEvents.at(-1)?.data).toMatchObject({
    error: "approval_required",
    approval: {
      source: "server_elicitation",
      tool: "create_event",
      connection_name: "Google Calendar",
    },
  });
  expect(JSON.stringify(liveApproval!.data)).not.toContain("server-elicitation-state");
  expect(JSON.stringify(liveApproval!.data)).not.toContain("Schedule lunch");
});

it("matches JSON failure payloads for partial writes, unknown outcomes, and authorization details surviving live errors", async () => {
  // 1. Partial writes (task succeeds, calendar fails with upstream error)
  const { fn } = await connectGoogle(userId);
  const createTaskFn = fn("create_task");
  const createEventFn = fn("create_event");

  const setupPartialRouter = () => {
    let idx = 0;
    installFetchRouter({
      gemini: (_req, url) => {
        const i = idx++;
        if (i === 0) {
          return geminiReply(url, [
            geminiChunk([{ functionCall: { name: "load_tools", args: { tool_names: [createTaskFn, createEventFn] } } }]),
          ]);
        }
        return geminiReply(url, [
          geminiChunk([
            { functionCall: { name: createTaskFn, args: { title: "Buy eggs" } } },
            { functionCall: { name: createEventFn, args: { summary: "Lunch" } } },
          ]),
        ]);
      },
      tasks: () => ({ id: "t-1", title: "Buy eggs" }),
      calendar: () => Response.json({ error: "bad_request" }, { status: 400 }),
    });
  };

  const normalizeCapture = (body: Record<string, unknown>) => ({
    ...body,
    capture_id: "<cap>",
    client_capture_id: "<cid>",
    ...(body.conversation_id ? { conversation_id: "<cid>" } : {}),
    mcp_actions: Array.isArray(body.mcp_actions)
      ? body.mcp_actions.map((a) => ({ ...(a as Record<string, unknown>), invocationId: "<inv>" }))
      : undefined,
  });

  setupPartialRouter();
  const partialJsonRes = await sendJson(nextCaptureId(), { accept: "application/json", transcript: "Buy eggs and add lunch" });
  const partialJsonBody = (await partialJsonRes.json()) as Record<string, unknown>;

  setupPartialRouter();
  const partialSseId = nextCaptureId();
  const ctx1 = createMockExecutionCtx();
  const partialSseRes = await sendJson(partialSseId, { accept: "text/event-stream", transcript: "Buy eggs and add lunch", ctx: ctx1.ctx });
  const partialLiveEvents = await createIncrementalSseReader(partialSseRes).readAll();
  await ctx1.flush();
  const partialLive = partialLiveEvents.at(-1)?.data as { status: number; body: Record<string, unknown> };
  expect(partialLiveEvents.at(-1)?.event).toBe("error");
  expect(partialLive.status).toBe(partialJsonRes.status);
  expect(normalizeCapture(partialLive.body)).toEqual(normalizeCapture(partialJsonBody));
  expect(partialLive.body.outcome).toBe("partial");
  expect(partialLive.body.confirmed_action_count).toBe(1);

  const partialReplayRes = await sendJson(partialSseId, { accept: "text/event-stream", transcript: "Buy eggs and add lunch" });
  const partialReplay = (await createIncrementalSseReader(partialReplayRes).readAll()).at(-1)?.data as {
    status: number;
    body: Record<string, unknown>;
  };
  expect(partialReplay.status).toBe(partialJsonRes.status);
  expect(normalizeCapture(partialReplay.body)).toEqual(normalizeCapture(partialJsonBody));

  // 2. Unknown outcome (lost write response)
  let taskCalls = 0;
  const setupUnknownRouter = () => {
    let idx = 0;
    installFetchRouter({
      gemini: (_req, url) => {
        const i = idx++;
        if (i === 0) {
          return geminiReply(url, [
            geminiChunk([{ functionCall: { name: "load_tools", args: { tool_names: [createTaskFn] } } }]),
          ]);
        }
        return geminiReply(url, [
          geminiChunk([{ functionCall: { name: createTaskFn, args: { title: "Pay rent" } } }]),
        ]);
      },
      tasks: () => {
        taskCalls += 1;
        throw new Error("socket closed");
      },
    });
  };

  setupUnknownRouter();
  const unknownJsonRes = await sendJson(nextCaptureId(), { accept: "application/json", transcript: "Pay rent" });
  const unknownJsonBody = (await unknownJsonRes.json()) as Record<string, unknown>;
  expect(unknownJsonRes.status).toBe(409);

  taskCalls = 0;
  setupUnknownRouter();
  const unknownSseId = nextCaptureId();
  const ctx2 = createMockExecutionCtx();
  const unknownSseRes = await sendJson(unknownSseId, { accept: "text/event-stream", transcript: "Pay rent", ctx: ctx2.ctx });
  const unknownLiveEvents = await createIncrementalSseReader(unknownSseRes).readAll();
  await ctx2.flush();
  const unknownLive = unknownLiveEvents.at(-1)?.data as { status: number; body: Record<string, unknown> };
  expect(unknownLive.status).toBe(409);
  expect(normalizeCapture(unknownLive.body)).toEqual(normalizeCapture(unknownJsonBody));
  expect(unknownLive.body.error).toBe("write_outcome_unknown");
  expect(taskCalls).toBe(1);

  const unknownReplayRes = await sendJson(unknownSseId, { accept: "text/event-stream", transcript: "Pay rent" });
  const unknownReplay = (await createIncrementalSseReader(unknownReplayRes).readAll()).at(-1)?.data as {
    status: number;
    body: Record<string, unknown>;
  };
  expect(unknownReplay.status).toBe(409);
  expect(unknownReplay.body.error).toBe("write_outcome_unknown");
  expect(taskCalls).toBe(1);

  // 3. Authorization details survive live errors (401 -> 403 connection_authorization_required)
  const authUser = `${userId}_auth`;
  const authToken = await provisionDevice(authUser);
  const { calendar: authCal, fn: authFn } = await connectGoogle(authUser, {
    expiresAt: new Date(Date.now() - 10_000).toISOString(),
  });
  const authListEventsFn = authFn("list_events");
  let authTurn = 0;
  installFetchRouter({
    gemini: () => {
      const i = authTurn++;
      if (i === 0) {
        return geminiSseResponse([
          geminiChunk([{ functionCall: { name: "load_tools", args: { tool_names: [authListEventsFn] } } }]),
        ]);
      }
      return geminiSseResponse([
        geminiChunk([{ functionCall: { name: authListEventsFn, args: {} } }]),
      ]);
    },
    oauthToken: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    calendar: () => Response.json({ error: "unauthorized" }, { status: 401 }),
  });
  const authCtx = createMockExecutionCtx();
  const authSseRes = await sendJson(nextCaptureId(), {
    accept: "text/event-stream",
    transcript: "Check my calendar",
    token: authToken,
    ctx: authCtx.ctx,
  });
  const authEvents = await createIncrementalSseReader(authSseRes).readAll();
  await authCtx.flush();
  const authError = authEvents.at(-1);
  expect(authError?.event).toBe("error");
  expect(authError?.data).toMatchObject({
    status: 403,
    body: {
      error: "connection_authorization_required",
      connection_id: authCal.connection.id,
      connection_name: "Google Calendar",
      tool_name: "list_events",
    },
  });
}, 15_000);

it("returns search_used without source count when attribution is missing, and blocks bad partial text on late functionCall", async () => {
  env = { ...env, GEMINI_SEARCH_ENABLED: "true" };

  // 1. Grounded search missing searchEntryPoint returns answer with search_used and no source count/suggestions
  installFetchRouter({
    gemini: () =>
      geminiSseResponse([
        geminiChunk(
          [
            {
              text: finalJsonText({
                transcript: "Latest news?",
                display_summary: "News",
                answer: "HEADLINES_WITHOUT_SUGGESTIONS",
              }),
            },
          ],
          {
            groundingMetadata: {
              webSearchQueries: ["latest news"],
              groundingChunks: [{ web: { uri: "https://example.com/news" } }],
            },
          },
        ),
      ]),
  });
  {
    const { ctx, flush } = createMockExecutionCtx();
    const res = await sendAudio(nextCaptureId(), { accept: "text/event-stream", ctx });
    const events = await createIncrementalSseReader(res).readAll();
    await flush();
    expect(events.at(-1)).toMatchObject({
      event: "result",
      data: {
        answer: "HEADLINES_WITHOUT_SUGGESTIONS",
        search_used: true,
      },
    });
    const body = events.at(-1)?.data as Record<string, unknown>;
    expect(body.search_source_count).toBeUndefined();
    expect(body.search_suggestions_html).toBeUndefined();
  }

  // 2. Late functionCall after plausible answer-looking JSON prefix
  let lateCallIdx = 0;
  installFetchRouter({
    gemini: () => {
      const i = lateCallIdx++;
      if (i === 0) {
        return geminiSseResponse([
          geminiChunk([
            {
              text: finalJsonText({
                transcript: "Save note",
                display_summary: "Saved",
                answer: "PREMATURE_ANSWER_BEFORE_TOOL",
              }),
            },
          ]),
          geminiChunk([
            {
              functionCall: {
                name: "note_search",
                args: { query: "test" },
              },
            },
          ]),
        ]);
      }
      return geminiSseResponse([
        geminiChunk([
          {
            text: finalJsonText({
              transcript: "Save note",
              display_summary: "Done",
              answer: "REAL_VALIDATED_ANSWER",
            }),
          },
        ]),
      ]);
    },
  });
  {
    const { ctx, flush } = createMockExecutionCtx();
    const res = await sendAudio(nextCaptureId(), { accept: "text/event-stream", ctx });
    const events = await createIncrementalSseReader(res).readAll();
    await flush();
    const deltas = events
      .filter((e) => e.event === "answer_delta")
      .map((e) => (e.data as { text: string }).text)
      .join("");
    expect(deltas).toBe("REAL_VALIDATED_ANSWER");
    expect(JSON.stringify(events)).not.toContain("PREMATURE_ANSWER_BEFORE_TOOL");
    expect(events.at(-1)?.event).toBe("result");
  }

  // 3. Late missing attribution after complete answer-looking JSON text chunk
  installFetchRouter({
    gemini: () =>
      geminiSseResponse([
        geminiChunk([
          {
            text: finalJsonText({
              transcript: "Score?",
              display_summary: "Score",
              answer: "LATE_UNATTRIBUTED_ANSWER",
            }),
          },
        ]),
        geminiChunk([], {
          groundingMetadata: {
            webSearchQueries: ["live score"],
            groundingChunks: [{ web: { uri: "https://example.com/score" } }],
          },
        }),
      ]),
  });
  {
    const { ctx, flush } = createMockExecutionCtx();
    const res = await sendAudio(nextCaptureId(), { accept: "text/event-stream", ctx });
    const events = await createIncrementalSseReader(res).readAll();
    await flush();
    expect(events.at(-1)).toMatchObject({
      event: "result",
      data: {
        answer: "LATE_UNATTRIBUTED_ANSWER",
        search_used: true,
      },
    });
    const body = events.at(-1)?.data as Record<string, unknown>;
    expect(body.search_source_count).toBeUndefined();
    expect(body.search_suggestions_html).toBeUndefined();
  }
});

it("buffers answer_delta until EOF on tool-enabled turns and falls back silently on unexpected JSON key order", async () => {
  // 1. Pause upstream Gemini SSE stream before EOF — verify NO answer_delta arrives before EOF
  const controlled = createControlledGeminiStream();
  installFetchRouter({
    gemini: () => controlled.response,
  });
  const ctx1 = createMockExecutionCtx();
  const bufferedRes = await sendAudio(nextCaptureId(), { accept: "text/event-stream", ctx: ctx1.ctx });
  assertSseHeaders(bufferedRes);
  const reader = createIncrementalSseReader(bufferedRes);

  const analyzing = await reader.next();
  expect(analyzing).toEqual({ event: "stage", data: { stage: "analyzing", label: "Thinking..." } });

  // Push complete valid final JSON, but DO NOT close the upstream stream yet.
  controlled.push(
    geminiChunk([
      {
        text: finalJsonText({
          transcript: "Hello",
          display_summary: "Hi",
          answer: "Buffered until validation completes.",
        }),
      },
    ]),
  );

  // Give microtasks/timers a moment; buffered mode must NOT release answer_delta pre-EOF.
  let releasedEarly = false;
  const racePromise = reader.next().then((ev) => {
    releasedEarly = true;
    return ev;
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(releasedEarly).toBe(false);

  controlled.close();
  const nextEvent = await racePromise;
  const rest = await reader.readAll();
  await ctx1.flush();
  const afterAnalyzing = [nextEvent, ...rest].filter((e): e is ParsedSseEvent => e !== null);
  const deltas = afterAnalyzing
    .filter((e) => e.event === "answer_delta")
    .map((e) => (e.data as { text: string }).text)
    .join("");
  expect(deltas).toBe("Buffered until validation completes.");
  expect(afterAnalyzing.at(-1)?.event).toBe("result");

  // 2. Unexpected JSON key order silently skips streaming deltas and succeeds with terminal result
  installFetchRouter({
    gemini: () =>
      geminiSseResponse([
        geminiChunk([
          {
            text: JSON.stringify({
              answer: "Key order fallback answer.",
              status: "ok",
              transcript: "Order test",
              display_summary: "Done",
              display_subtitle: "",
            }),
          },
        ]),
      ]),
  });
  const ctx2 = createMockExecutionCtx();
  const unorderedRes = await sendAudio(nextCaptureId(), { accept: "text/event-stream", ctx: ctx2.ctx });
  const unorderedEvents = await createIncrementalSseReader(unorderedRes).readAll();
  await ctx2.flush();
  expect(unorderedEvents.filter((e) => e.event === "answer_delta")).toHaveLength(0);
  expect(unorderedEvents.at(-1)?.event).toBe("result");
  expect((unorderedEvents.at(-1)?.data as CaptureResponse).answer).toBe("Key order fallback answer.");
});

it("preserves Accept: application/json parity for UploadCaptureWorker and omits secrets/memory text from stage events and logs", async () => {
  const captureId = nextCaptureId();
  let callIdx = 0;
  installFetchRouter({
    gemini: () => {
      const i = callIdx++;
      if (i === 0) {
        return geminiSseResponse([
          geminiChunk([
            {
              functionCall: {
                name: "note_add",
                args: { title: "Secret", content: SENTINEL_MEMORY_TEXT, tags: ["private"] },
              },
            },
          ]),
        ]);
      }
      return geminiSseResponse([
        geminiChunk([
          {
            text: finalJsonText({
              transcript: "Remember this private note",
              display_summary: "Note saved",
              answer: "Saved your note.",
            }),
          },
        ]),
      ]);
    },
  });

  // SSE run with memory write to verify redaction
  const ctx = createMockExecutionCtx();
  const sseRes = await sendAudio(captureId, { accept: "text/event-stream", ctx: ctx.ctx });
  const sseEvents = await createIncrementalSseReader(sseRes).readAll();
  await ctx.flush();
  expect(sseEvents.at(-1)?.event).toBe("result");
  assertNoSensitiveDataInStagesOrLogs(sseEvents, [
    SENTINEL_GEMINI_KEY,
    SENTINEL_ACCESS_TOKEN,
    SENTINEL_REFRESH_TOKEN,
    SENTINEL_MEMORY_TEXT,
    "Remember this private note",
  ]);

  // Accept: application/json parity for UploadCaptureWorker (calls non-streaming generateContent)
  const jsonId = nextCaptureId();
  const jsonFetch = installFetchRouter({
    gemini: async (_req, url) => {
      expect(url.pathname).toContain(":generateContent");
      expect(url.pathname).not.toContain(":streamGenerateContent");
      return Response.json(
        geminiChunk([
          {
            text: finalJsonText({
              transcript: "Upload worker test",
              display_summary: "OK",
              answer: "JSON mode intact.",
            }),
          },
        ]),
      );
    },
  });
  const firstJson = await sendAudio(jsonId, { accept: "application/json" });
  expect(firstJson.status).toBe(201);
  expect(firstJson.headers.get("Content-Type")).toContain("application/json");
  const firstBody = (await firstJson.json()) as CaptureResponse;
  expect(firstBody.answer).toBe("JSON mode intact.");
  expect(jsonFetch).toHaveBeenCalledTimes(1);

  const repeatJson = await sendAudio(jsonId, { accept: "application/json" });
  expect(repeatJson.status).toBe(200);
  expect(await repeatJson.json()).toEqual(firstBody);
  expect(jsonFetch).toHaveBeenCalledTimes(1);
});
