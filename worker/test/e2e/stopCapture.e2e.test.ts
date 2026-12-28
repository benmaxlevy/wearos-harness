import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CaptureCoordinator, captureFetch } from "../../src/capture-coordinator";
import { app } from "../../src/index";
import { sha256Hex } from "../../src/auth";
import { claimCaptureState, createSession, getCaptureState } from "../../src/db";
import { deleteConversation } from "../../src/history";
import { listEnabledCatalogToolsForUser } from "../../src/integrations/registry";
import { encryptIntegrationRowJson } from "../../src/integrations/crypto";
import { buildDynamicToolCatalog } from "../../src/integrations/schema";
import {
  STOPPED_DISPLAY_SUMMARY,
  type CaptureApprovalRequiredPayload,
  type CaptureResponse,
  type CaptureStopPendingResponse,
  type CaptureStreamEvent,
} from "../../src/types/capture";
import type { Env } from "../../src/types/env";
import type { HistoryTurn } from "../../src/types/history";
import { createMockD1 } from "../helpers/mockD1";
import {
  ensureTestUser,
  seedGoogleMcpConnection,
  TEST_INTEGRATION_KEY,
} from "../helpers/mockGoogleConnections";
import { mockMcp, type MockCall } from "../helpers/mockMcp";
import { installTimingSafeEqualShim } from "../helpers/timingSafeEqual";

const WORKER_ORIGIN = "https://worker.example";
const BASE_TIME = new Date("2026-12-26T04:00:00Z");
const RECORDED_AT = "2026-12-25T23:00:00-05:00";
const TIMEZONE = "America/New_York";
const CAPTURE_LEASE_MS = 60_000;
const E2E_TIMEOUT_MS = 15_000;

type ParsedSseEvent = {
  event: CaptureStreamEvent["type"];
  data: unknown;
};

type ControlledStream = {
  response: Response;
  push: (payload: unknown) => void;
  close: () => void;
  wasCancelled: () => boolean;
};

function createControlledGeminiStream(onCancel?: () => void): ControlledStream {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    cancel() {
      cancelled = true;
      onCancel?.();
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    }),
    push(payload: unknown) {
      if (cancelled) return;
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
    },
    close() {
      if (cancelled) return;
      controller.close();
    },
    wasCancelled() {
      return cancelled;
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

function geminiChunk(
  parts: unknown[],
  extra?: {
    finishReason?: string;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  },
) {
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
    async readUntil(predicate: (event: ParsedSseEvent) => boolean): Promise<ParsedSseEvent[]> {
      const seen: ParsedSseEvent[] = [];
      while (true) {
        const event = await this.next();
        if (!event) {
          throw new Error(`SSE stream ended before predicate matched. Seen: ${JSON.stringify(seen)}`);
        }
        seen.push(event);
        if (predicate(event)) return seen;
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

function buildAudioForm(captureId: string, bytes: number[] = [1, 2, 3, 4], previousCaptureId?: string): FormData {
  const form = new FormData();
  form.set("audio", new File([new Uint8Array(bytes)], "voice.m4a", { type: "audio/mp4" }));
  form.set("recorded_at", RECORDED_AT);
  form.set("timezone", TIMEZONE);
  form.set("client_capture_id", captureId);
  if (previousCaptureId) form.set("previous_client_capture_id", previousCaptureId);
  return form;
}

function makeUuid(suffix: number): string {
  return `aa0e8400-e29b-41d4-a716-${String(suffix).padStart(12, "0")}`;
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

let db: D1Database;
let disposeD1: () => Promise<void>;
let restoreTimingSafeEqual: (() => void) | undefined;
let env: Env;
let userSeq = 0;
let captureSeq = 0;
let userId = "";
let deviceToken = "";
let sessionToken = "";

const nextCaptureId = () => makeUuid(++captureSeq);

async function provisionUserAndAuth(targetUserId: string) {
  const tok = `tok_${crypto.randomUUID()}`;
  const sess = `sess_${crypto.randomUUID()}`;
  await ensureTestUser(db, targetUserId);
  await db
    .prepare(
      "INSERT INTO devices (id, user_id, label, token_hash, created_at) VALUES (?, ?, 'watch', ?, '2026-01-01T00:00:00Z')",
    )
    .bind(crypto.randomUUID(), targetUserId, await sha256Hex(tok))
    .run();
  await createSession(db, {
    id: `sid_${crypto.randomUUID()}`,
    token_hash: await sha256Hex(sess),
    user_id: targetUserId,
    csrf_token: "csrf_stop_e2e",
    expires_at: "2099-01-01T00:00:00.000Z",
    created_at: BASE_TIME.toISOString(),
  });
  return { deviceToken: tok, sessionToken: sess };
}

async function connectGoogle(
  targetUserId: string,
  options: {
    tasksPermissions?: Partial<Record<string, "deny" | "ask" | "allow">>;
    calendarPermissions?: Partial<Record<string, "deny" | "ask" | "allow">>;
    expiresAt?: string | null;
  } = {},
) {
  await seedGoogleMcpConnection({
    db,
    env,
    userId: targetUserId,
    service: "tasks",
    accessToken: "test-access-token",
    refreshToken: "test-refresh-token",
    expiresAt: options.expiresAt,
    permissions: options.tasksPermissions,
  });
  await seedGoogleMcpConnection({
    db,
    env,
    userId: targetUserId,
    service: "calendar",
    accessToken: "test-access-token",
    refreshToken: "test-refresh-token",
    expiresAt: options.expiresAt,
    permissions: options.calendarPermissions,
  });
  const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, targetUserId));
  const fn = (toolName: string) => {
    const match = [...catalog.byFunctionName.values()].find((b) => b.toolName === toolName);
    if (!match) throw new Error(`Missing tool ${toolName}`);
    return match.functionName;
  };
  return { fn };
}

function workerFetch(path: string, init: RequestInit = {}, ctx?: ExecutionContext): Promise<Response> {
  return Promise.resolve(app.fetch(new Request(`${WORKER_ORIGIN}${path}`, init), env, ctx));
}

function sendAudio(
  captureId: string,
  options: {
    accept?: string;
    headers?: Record<string, string>;
    ctx?: ExecutionContext;
    previousCaptureId?: string;
  } = {},
): Promise<Response> {
  return workerFetch(
    "/v1/capture",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        "Idempotency-Key": captureId,
        ...(options.accept ? { Accept: options.accept } : {}),
        ...options.headers,
      },
      body: buildAudioForm(captureId, [1, 2, 3, 4], options.previousCaptureId),
    },
    options.ctx,
  );
}

function sendJson(
  captureId: string,
  options: {
    accept?: string;
    transcript?: string;
    previousCaptureId?: string;
    headers?: Record<string, string>;
    ctx?: ExecutionContext;
  } = {},
): Promise<Response> {
  return workerFetch(
    "/v1/capture",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": captureId,
        ...(options.accept ? { Accept: options.accept } : {}),
        ...options.headers,
      },
      body: JSON.stringify({
        transcript: options.transcript ?? "What time is lunch?",
        recorded_at: RECORDED_AT,
        timezone: TIMEZONE,
        client_capture_id: captureId,
        ...(options.previousCaptureId
          ? { previous_client_capture_id: options.previousCaptureId }
          : {}),
      }),
    },
    options.ctx,
  );
}

function sendStop(captureId: string): Promise<Response> {
  return workerFetch("/v1/capture/stop", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${deviceToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ client_capture_id: captureId }),
  });
}

async function getWatchHistory(conversationId: string) {
  const res = await workerFetch(`/v1/conversations/${conversationId}`, {
    headers: { Authorization: `Bearer ${deviceToken}` },
  });
  return {
    status: res.status,
    body: (await res.json()) as { conversation_id?: string; title?: string; turns?: HistoryTurn[] },
  };
}

async function getWebHistoryHtml(conversationId: string) {
  const res = await workerFetch(`/setup/history/${conversationId}`, {
    headers: { Cookie: `setup_session=${sessionToken}` },
  });
  return { status: res.status, html: await res.text() };
}

async function countHistoryRows(captureId: string) {
  const turns = await db
    .prepare("SELECT COUNT(*) AS n FROM conversation_turns WHERE user_id = ? AND client_capture_id = ?")
    .bind(userId, captureId)
    .first<{ n: number }>();
  const convs = await db
    .prepare("SELECT COUNT(*) AS n FROM conversations WHERE user_id = ? AND conversation_id = ?")
    .bind(userId, captureId)
    .first<{ n: number }>();
  return { turns: turns?.n ?? 0, conversations: convs?.n ?? 0 };
}

async function countOutboxRows(targetUserId = userId) {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM outbox WHERE user_id = ? AND job_type IN ('memory.extract', 'memory.notify')",
    )
    .bind(targetUserId)
    .first<{ n: number }>();
  return row?.n ?? 0;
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
  userId = `stop_e2e_user_${userSeq}`;
  env = {
    DB: db,
    GOOGLE_CLIENT_ID: "google-signin-client",
    GOOGLE_CLIENT_SECRET: "google-signin-secret",
    GEMINI_MODEL: "gemini-stop-e2e",
    GEMINI_API_KEY: "test-gemini-key",
    INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
  };
  const objects = new Map<string, CaptureCoordinator>();
  env.CAPTURE_COORDINATOR = {
    idFromName: (name: string) => name,
    get: (id: string) => {
      let object = objects.get(id);
      if (!object) {
        object = new CaptureCoordinator({} as DurableObjectState, env);
        objects.set(id, object);
      }
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => object.fetch(new Request(input, init)),
      };
    },
  } as unknown as DurableObjectNamespace;
  ({ deviceToken, sessionToken } = await provisionUserAndAuth(userId));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Wave 23 stop capture E2E", () => {
  it("orders a paused admission and a stale caller against Stop without waiting for provider headers", async () => {
    const clientCaptureId = nextCaptureId();
    const identity = { userId, clientCaptureId };
    const leaseToken = crypto.randomUUID();
    const nowIso = BASE_TIME.toISOString();
    await claimCaptureState(db, {
      ...identity, leaseToken, nowIso, captureId: crypto.randomUUID(), fingerprint: "test",
      leaseUntil: new Date(BASE_TIME.getTime() + CAPTURE_LEASE_MS).toISOString(),
      expiresAt: new Date(BASE_TIME.getTime() + 86400000).toISOString(),
    });
    const transport = captureFetch(env, identity, leaseToken)!;
    const provider = createDeferred<Response>();
    const started = createDeferred();
    const outbound = vi.fn((request: Request) => {
      expect(request.headers.has("x-capture-coordinator")).toBe(false);
      started.resolve();
      return provider.promise;
    });
    vi.stubGlobal("fetch", outbound);
    const first = transport("https://provider.example/first");
    await started.promise;
    expect((await sendStop(clientCaptureId)).status).toBe(202);
    await expect(transport("https://provider.example/late")).rejects.toMatchObject({ name: "CaptureStoppedError" });
    expect(outbound).toHaveBeenCalledTimes(1);
    provider.resolve(new Response("settled"));
    expect(await (await first).text()).toBe("settled");
  }, E2E_TIMEOUT_MS);

  it("handles Stop before upload with durable tombstone and zero Gemini, tool, history, or outbox activity", async () => {
    await connectGoogle(userId, { tasksPermissions: { create_task: "allow" } });
    const captureId = nextCaptureId();
    let geminiCalls = 0;
    let mcpCalls = 0;

    installFetchRouter({
      gemini: () => {
        geminiCalls += 1;
        throw new Error("Gemini must not be invoked after early Stop");
      },
      tasks: () => {
        mcpCalls += 1;
        throw new Error("MCP must not be invoked after early Stop");
      },
    });

    // 1. Stop arrives before upload -> durable tombstone settles immediately as stopped.
    const stopRes = await sendStop(captureId);
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as CaptureResponse;
    expect(stopBody).toMatchObject({
      client_capture_id: captureId,
      outcome: "stopped",
      transcript: "",
      confirmed_action_count: 0,
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });
    expect(stopBody.answer).toBeUndefined();

    // 2. Subsequent SSE upload replays stopped result without calling Gemini or tools.
    const { ctx: sseCtx, flush: flushSse } = createMockExecutionCtx();
    const sseRes = await sendAudio(captureId, { accept: "text/event-stream", ctx: sseCtx });
    expect(sseRes.status).toBe(200);
    const sseEvents = await createIncrementalSseReader(sseRes).readAll();
    await flushSse();
    expect(sseEvents).toHaveLength(1);
    expect(sseEvents[0]?.event).toBe("result");
    expect(sseEvents[0]?.data).toMatchObject({
      client_capture_id: captureId,
      outcome: "stopped",
      transcript: "",
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });

    // 3. Subsequent JSON upload replays the exact same stopped result without running anything.
    const jsonRes = await sendJson(captureId, { transcript: "Add milk to tasks" });
    expect(jsonRes.status).toBe(200);
    const jsonBody = (await jsonRes.json()) as CaptureResponse;
    expect(jsonBody).toMatchObject({
      client_capture_id: captureId,
      outcome: "stopped",
      transcript: "",
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });

    // 4. Repeated Stop is idempotent.
    const stopAgain = await sendStop(captureId);
    expect(stopAgain.status).toBe(200);
    expect(await stopAgain.json()).toEqual(stopBody);

    expect(geminiCalls).toBe(0);
    expect(mcpCalls).toBe(0);
    expect(await countHistoryRows(captureId)).toEqual({ turns: 0, conversations: 0 });
    expect(await countOutboxRows()).toBe(0);
  }, E2E_TIMEOUT_MS);

  it("stops mid-Gemini SSE generation, cancels reader, suppresses unfinished answer text, and skips outbox", async () => {
    const captureId = nextCaptureId();
    const partialAnswer = "Quantum computing uses qubits in superpos";
    const geminiStarted = createDeferred();
    const readerCancelled = createDeferred();
    let abortSignalFired = false;
    let geminiCalls = 0;

    const controlled = createControlledGeminiStream(() => {
      readerCancelled.resolve();
    });

    installFetchRouter({
      gemini: async (request) => {
        geminiCalls += 1;
        request.signal.addEventListener(
          "abort",
          () => {
            abortSignalFired = true;
          },
          { once: true },
        );
        geminiStarted.resolve();
        // Push partial JSON mid-generation and keep the stream open.
        controlled.push(
          geminiChunk([
            {
              text: `{"status":"ok","transcript":"Explain quantum computing","answer":"${partialAnswer}`,
            },
          ]),
        );
        return controlled.response;
      },
    });

    const { ctx, flush } = createMockExecutionCtx();
    const sseRes = await sendAudio(captureId, { accept: "text/event-stream", ctx });
    expect(sseRes.status).toBe(200);
    const sse = createIncrementalSseReader(sseRes);
    await geminiStarted.promise;

    const stopRes = await sendStop(captureId);
    expect(stopRes.status).toBe(202);
    expect((await stopRes.json()) as CaptureStopPendingResponse).toEqual({
      status: "stopping",
      client_capture_id: captureId,
    });

    // Late chunk emitted after Stop must be suppressed/discarded.
    controlled.push(geminiChunk([{ text: 'ition to process data.","display_summary":"Quantum"}' }]));
    await readerCancelled.promise;
    expect(abortSignalFired || controlled.wasCancelled()).toBe(true);

    const events = await sse.readAll();
    await flush();

    // Unfinished answer text must never leak into deltas or terminal result.
    const streamedAnswer = events
      .filter((e) => e.event === "answer_delta")
      .map((e) => (e.data as { text: string }).text)
      .join("");
    expect(streamedAnswer).toBe("");

    const terminal = events.at(-1);
    expect(terminal?.event).toBe("result");
    const result = terminal?.data as CaptureResponse;
    expect(result).toMatchObject({
      client_capture_id: captureId,
      outcome: "stopped",
      confirmed_action_count: 0,
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });
    expect(result.answer).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(partialAnswer);

    // Stop reconciliation and JSON replay match without invoking Gemini again.
    const settledStop = await sendStop(captureId);
    expect(settledStop.status).toBe(200);
    expect(await settledStop.json()).toEqual(result);

    const replayJson = await sendAudio(captureId, { accept: "application/json" });
    expect(replayJson.status).toBe(200);
    expect(await replayJson.json()).toEqual(result);

    // Verify no duplicate history rows, no answer text in either history view, and zero outbox rows.
    expect(await countHistoryRows(captureId)).toEqual({ turns: 1, conversations: 1 });
    expect(await countOutboxRows()).toBe(0);
    const watchHistory = await getWatchHistory(captureId);
    expect(watchHistory.status).toBe(200);
    expect(watchHistory.body.turns).toHaveLength(1);
    expect(watchHistory.body.turns?.[0]?.outcome).toBe("stopped");
    expect(watchHistory.body.turns?.[0]?.answer).toBeNull();
    expect(JSON.stringify(watchHistory.body)).not.toContain(partialAnswer);

    const webHistory = await getWebHistoryHtml(captureId);
    expect(webHistory.status).toBe(200);
    expect(webHistory.html).toContain(STOPPED_DISPLAY_SUMMARY);
    expect(webHistory.html).not.toContain(partialAnswer);
    expect(webHistory.html).not.toContain('class="turn-block">');
    expect(geminiCalls).toBe(1);
  }, E2E_TIMEOUT_MS);

  it("stops between calls in a multi-tool batch, preserves tool 0, skips tool 1, and renders both history views", async () => {
    const { fn } = await connectGoogle(userId, {
      tasksPermissions: { create_task: "allow" },
      calendarPermissions: { list_events: "allow" },
    });
    const createTaskFn = fn("create_task");
    const listEventsFn = fn("list_events");
    const captureId = nextCaptureId();
    const tool0Started = createDeferred();
    const releaseTool0 = createDeferred();
    let geminiCalls = 0;
    let taskCalls = 0;
    let calendarCalls = 0;

    installFetchRouter({
      gemini: () => {
        const idx = geminiCalls++;
        if (idx === 0) {
          return geminiSseResponse([
            geminiChunk([
              {
                functionCall: {
                  name: "load_tools",
                  args: {
                    tool_names: [createTaskFn, listEventsFn],
                    transcript: "Add a dessert task and check lunch",
                  },
                },
              },
            ]),
          ]);
        }
        if (idx === 1) {
          return geminiSseResponse([
            geminiChunk([
              {
                functionCall: {
                  name: createTaskFn,
                  args: { title: "Bring dessert" },
                },
              },
              {
                functionCall: {
                  name: listEventsFn,
                  args: { query: "lunch" },
                },
              },
            ]),
          ]);
        }
        throw new Error(`Unexpected Gemini turn #${idx} after Stop`);
      },
      tasks: async (rpc) => {
        if (rpc.params.name === "create_task") {
          taskCalls += 1;
          tool0Started.resolve();
          await releaseTool0.promise;
          return { task: { id: "task-1", title: "Bring dessert" } };
        }
        throw new Error(`Unexpected Tasks tool: ${rpc.params.name}`);
      },
      calendar: () => {
        calendarCalls += 1;
        throw new Error("Tool 1 (list_events) must not be dispatched after Stop");
      },
    });

    const { ctx, flush } = createMockExecutionCtx();
    const sseRes = await sendAudio(captureId, { accept: "text/event-stream", ctx });
    const sse = createIncrementalSseReader(sseRes);
    await tool0Started.promise;

    const beforeStop = await sse.readUntil(
      (event) => event.event === "stage" && (event.data as { stage: string }).stage === "running_tool",
    );
    expect(beforeStop.some((e) => e.event === "transcript")).toBe(true);

    const stopRes = await sendStop(captureId);
    expect(stopRes.status).toBe(202);
    expect(await stopRes.json()).toEqual({
      status: "stopping",
      client_capture_id: captureId,
    });

    releaseTool0.resolve();
    const rest = await sse.readAll();
    await flush();

    const terminal = rest.at(-1);
    expect(terminal?.event).toBe("result");
    const result = terminal?.data as CaptureResponse;
    expect(result).toMatchObject({
      client_capture_id: captureId,
      transcript: "Add a dessert task and check lunch",
      outcome: "stopped",
      confirmed_action_count: 1,
      display_summary: STOPPED_DISPLAY_SUMMARY,
      display_subtitle: "1 action completed",
    });
    expect(result.mcp_actions).toHaveLength(1);
    expect(result.mcp_actions?.[0]).toMatchObject({
      toolName: "create_task",
      isReadOnly: false,
      isError: false,
    });
    expect(result.answer).toBeUndefined();

    // Zero tool 1 calls, zero subsequent Gemini turns, zero outbox rows.
    expect(taskCalls).toBe(1);
    expect(calendarCalls).toBe(0);
    expect(geminiCalls).toBe(2);
    expect(await countHistoryRows(captureId)).toEqual({ turns: 1, conversations: 1 });
    expect(await countOutboxRows()).toBe(0);

    // Watch JSON history view shows stopped message + confirmed action + count.
    const watchHistory = await getWatchHistory(captureId);
    expect(watchHistory.status).toBe(200);
    expect(watchHistory.body.turns).toHaveLength(1);
    expect(watchHistory.body.turns?.[0]).toMatchObject({
      client_capture_id: captureId,
      question: "Add a dessert task and check lunch",
      answer: null,
      outcome: "stopped",
      confirmed_action_count: 1,
    });
    expect(watchHistory.body.turns?.[0]?.mcp_actions?.[0]).toMatchObject({
      toolName: "create_task",
      isError: false,
      isReadOnly: false,
    });

    // Web HTML history view renders stopped message separately alongside confirmed action and count.
    const webHistory = await getWebHistoryHtml(captureId);
    expect(webHistory.status).toBe(200);
    expect(webHistory.html).toContain("Add a dessert task and check lunch");
    expect(webHistory.html).toContain(STOPPED_DISPLAY_SUMMARY);
    expect(webHistory.html).toContain("1 action completed before stop");
    expect(webHistory.html).toContain("Write confirmed");
    expect(webHistory.html).toContain("create_task");
    expect(webHistory.html).not.toContain("list_events");

    // Stop reconciliation matches terminal SSE result.
    const stopAgain = await sendStop(captureId);
    expect(stopAgain.status).toBe(200);
    expect(await stopAgain.json()).toEqual(result);
  }, E2E_TIMEOUT_MS);

  it("stops during confirmed write and uncertain write_outcome_unknown without retry or second Gemini turn", async () => {
    const { fn } = await connectGoogle(userId, {
      tasksPermissions: { create_task: "allow" },
    });
    const createTaskFn = fn("create_task");

    // Subcase A: already-started write finishes cleanly.
    {
      const captureId = nextCaptureId();
      const writeStarted = createDeferred();
      const releaseWrite = createDeferred();
      let geminiCalls = 0;
      let taskCalls = 0;

      installFetchRouter({
        gemini: () => {
          const idx = geminiCalls++;
          if (idx === 0) {
            return geminiSseResponse([
              geminiChunk([
                {
                  functionCall: {
                    name: "load_tools",
                    args: { tool_names: [createTaskFn], transcript: "Add milk" },
                  },
                },
              ]),
            ]);
          }
          if (idx === 1) {
            return geminiSseResponse([
              geminiChunk([{ functionCall: { name: createTaskFn, args: { title: "Milk" } } }]),
            ]);
          }
          throw new Error("Gemini must not run again after in-flight write settles under Stop");
        },
        tasks: async (rpc) => {
          taskCalls += 1;
          expect(rpc.params.name).toBe("create_task");
          writeStarted.resolve();
          await releaseWrite.promise;
          return { task: { id: "t-confirmed", title: "Milk" } };
        },
      });

      const { ctx, flush } = createMockExecutionCtx();
      const sseRes = await sendAudio(captureId, { accept: "text/event-stream", ctx });
      const sse = createIncrementalSseReader(sseRes);
      await writeStarted.promise;

      const stopRes = await sendStop(captureId);
      expect(stopRes.status).toBe(202);
      releaseWrite.resolve();

      const events = await sse.readAll();
      await flush();
      const result = events.at(-1)?.data as CaptureResponse;
      expect(result).toMatchObject({
        outcome: "stopped",
        transcript: "Add milk",
        confirmed_action_count: 1,
        display_summary: STOPPED_DISPLAY_SUMMARY,
        display_subtitle: "1 action completed",
      });
      expect(result.error).toBeUndefined();
      expect(taskCalls).toBe(1);
      expect(geminiCalls).toBe(2);

      const watchHistory = await getWatchHistory(captureId);
      expect(watchHistory.body.turns?.[0]).toMatchObject({
        outcome: "stopped",
        confirmed_action_count: 1,
        answer: null,
      });
      const webHistory = await getWebHistoryHtml(captureId);
      expect(webHistory.html).toContain(STOPPED_DISPLAY_SUMMARY);
      expect(webHistory.html).toContain("1 action completed before stop");
      expect(webHistory.html).toContain("Write confirmed");
      expect(await countOutboxRows()).toBe(0);
    }

    // Subcase B: already-started write fails ambiguously -> write_outcome_unknown preserved, no retry.
    {
      const captureId = nextCaptureId();
      const writeStarted = createDeferred();
      const releaseWrite = createDeferred();
      let geminiCalls = 0;
      let taskCalls = 0;

      installFetchRouter({
        gemini: () => {
          const idx = geminiCalls++;
          if (idx === 0) {
            return geminiSseResponse([
              geminiChunk([
                {
                  functionCall: {
                    name: "load_tools",
                    args: { tool_names: [createTaskFn], transcript: "Pay rent" },
                  },
                },
              ]),
            ]);
          }
          if (idx === 1) {
            return geminiSseResponse([
              geminiChunk([{ functionCall: { name: createTaskFn, args: { title: "Pay rent" } } }]),
            ]);
          }
          throw new Error("Gemini must not run again after uncertain write under Stop");
        },
        tasks: async () => {
          taskCalls += 1;
          writeStarted.resolve();
          await releaseWrite.promise;
          throw new TypeError("connection reset mid-write");
        },
      });

      const { ctx, flush } = createMockExecutionCtx();
      const sseRes = await sendAudio(captureId, { accept: "text/event-stream", ctx });
      const sse = createIncrementalSseReader(sseRes);
      await writeStarted.promise;

      const stopRes = await sendStop(captureId);
      expect(stopRes.status).toBe(202);
      releaseWrite.resolve();

      const events = await sse.readAll();
      await flush();
      const terminal = events.at(-1);
      expect(terminal?.event).toBe("error");
      const errorPayload = terminal?.data as { status: number; body: CaptureResponse };
      expect(errorPayload.status).toBe(409);
      const result = errorPayload.body;
      expect(result).toMatchObject({
        outcome: "stopped",
        transcript: "Pay rent",
        confirmed_action_count: 0,
        error: "write_outcome_unknown",
        display_summary: STOPPED_DISPLAY_SUMMARY,
        display_subtitle: "Check the integration",
      });
      expect(taskCalls).toBe(1);
      expect(geminiCalls).toBe(2);

      const watchHistory = await getWatchHistory(captureId);
      expect(watchHistory.body.turns?.[0]).toMatchObject({
        outcome: "stopped",
        error: "write_outcome_unknown",
        confirmed_action_count: 0,
        answer: null,
      });
      const webHistory = await getWebHistoryHtml(captureId);
      expect(webHistory.html).toContain(STOPPED_DISPLAY_SUMMARY);
      expect(webHistory.html).toContain('role="alert"');
      expect(webHistory.html).toContain("Outcome unknown; check the integration before retrying");
      expect(await countOutboxRows()).toBe(0);
    }
  }, E2E_TIMEOUT_MS);

  it("stops during approval resubmission, invalidates pending approval, and executes zero remote MCP calls", async () => {
    const { fn } = await connectGoogle(userId, {
      tasksPermissions: { create_task: "ask" },
      expiresAt: "2020-01-01T00:00:00.000Z", // Expired token triggers OAuth refresh right before MCP dispatch.
    });
    const createTaskFn = fn("create_task");
    const captureId = nextCaptureId();
    const refreshStarted = createDeferred();
    const releaseRefresh = createDeferred();
    let geminiCalls = 0;
    let taskCalls = 0;

    installFetchRouter({
      gemini: () => {
        const idx = geminiCalls++;
        if (idx === 0) {
          return geminiSseResponse([
            geminiChunk([
              {
                functionCall: {
                  name: "load_tools",
                  args: { tool_names: [createTaskFn], transcript: "Add groceries" },
                },
              },
            ]),
          ]);
        }
        if (idx === 1) {
          return geminiSseResponse([
            geminiChunk([{ functionCall: { name: createTaskFn, args: { title: "Groceries" } } }]),
          ]);
        }
        throw new Error(`Unexpected Gemini turn #${idx}`);
      },
      oauthToken: async () => {
        refreshStarted.resolve();
        await releaseRefresh.promise;
        return Response.json({
          access_token: "refreshed-access-token",
          expires_in: 3600,
          token_type: "Bearer",
        });
      },
      tasks: () => {
        taskCalls += 1;
        throw new Error("Remote MCP tool must not execute after Stop wins during approval submission");
      },
    });

    // 1. Initial capture pauses at approval_required.
    const { ctx: ctx1, flush: flush1 } = createMockExecutionCtx();
    const res1 = await sendAudio(captureId, { accept: "text/event-stream", ctx: ctx1 });
    const events1 = await createIncrementalSseReader(res1).readAll();
    await flush1();
    const approvalEvent = events1.at(-1);
    expect(approvalEvent?.event).toBe("approval_required");
    const approvalId = (approvalEvent?.data as CaptureApprovalRequiredPayload).approval.id;
    expect(geminiCalls).toBe(2);
    expect(taskCalls).toBe(0);

    // 2. Resubmit approval (allow_once); Stop wins while OAuth refresh runs before MCP dispatch.
    const { ctx: ctx2, flush: flush2 } = createMockExecutionCtx();
    const res2 = await sendAudio(captureId, {
      accept: "text/event-stream",
      ctx: ctx2,
      headers: {
        "X-Approval-Id": approvalId,
        "X-Approval-Decision": "allow_once",
      },
    });
    const sse2 = createIncrementalSseReader(res2);
    await refreshStarted.promise;

    const stopRes = await sendStop(captureId);
    expect(stopRes.status).toBe(202);
    releaseRefresh.resolve();

    const events2 = await sse2.readAll();
    await flush2();
    const terminal2 = events2.at(-1);
    expect(terminal2?.event).toBe("result");
    expect(terminal2?.data).toMatchObject({
      client_capture_id: captureId,
      outcome: "stopped",
      confirmed_action_count: 0,
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });

    // Pending approval is invalidated and zero MCP calls occurred.
    const approvalRow = await db
      .prepare(
        `SELECT i.status, i.approval_id, i.key_version, i.payload_ciphertext, i.invocation_id
         FROM mcp_invocation_approvals_v2 a
         JOIN mcp_execution_invocations_v2 i ON i.invocation_id = a.invocation_id
         WHERE a.user_id = ? AND a.approval_id = ?`,
      )
      .bind(userId, approvalId)
      .first<{
        status: string;
        approval_id: string | null;
        key_version: string;
        payload_ciphertext: string;
        invocation_id: string;
      }>();
    expect(approvalRow).toMatchObject({
      status: "cancelled",
      approval_id: null,
    });
    expect(taskCalls).toBe(0);
    expect(geminiCalls).toBe(2);

    // 3. Subsequent approval retry also returns stopped with zero execution.
    const retryRes = await sendAudio(captureId, {
      accept: "application/json",
      headers: {
        "X-Approval-Id": approvalId,
        "X-Approval-Decision": "allow_once",
      },
    });
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toMatchObject({
      client_capture_id: captureId,
      outcome: "stopped",
      confirmed_action_count: 0,
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });
    expect(taskCalls).toBe(0);
    expect(geminiCalls).toBe(2);
    expect(await countOutboxRows()).toBe(0);
  }, E2E_TIMEOUT_MS);

  it("recovers interrupted finalization after disconnect and expired lease, handles completion-first race, renders no-transcript history, excludes stopped text from follow-up context, and respects deletion", async () => {
    const { fn } = await connectGoogle(userId, {
      tasksPermissions: { create_task: "allow" },
    });
    const createTaskFn = fn("create_task");

    // A. Client disconnects mid-SSE, Stop recorded, simulate expired lease with persisted stopped_transcript + completed write (no response_json).
    const recoveredId = nextCaptureId();
    const expiredAt = new Date(BASE_TIME.getTime() + CAPTURE_LEASE_MS - 1_000).toISOString();
    const completedResultJson = JSON.stringify({
      summary: {
        invocationId: "inv_rec_1",
        connectionId: "conn_tasks",
        connectionName: "Google Tasks",
        toolName: "create_task",
        isReadOnly: false,
        isError: false,
        summary: "Created task: Call dentist",
        truncated: false,
        undoAvailable: false,
      },
    });
    await db
      .prepare(
        `INSERT INTO capture_state (
           user_id, client_capture_id, capture_id, fingerprint,
           response_json, response_status,
           in_flight_until, lease_token, created_at, expires_at,
           stop_requested_at, previous_client_capture_id, stopped_transcript
         ) VALUES (?, ?, 'cap_rec_1', 'fp_rec_1', NULL, NULL, ?, 'dead_lease', ?, ?, ?, NULL, ?)`,
      )
      .bind(
        userId,
        recoveredId,
        expiredAt,
        BASE_TIME.toISOString(),
        new Date(BASE_TIME.getTime() + 86_400_000).toISOString(),
        BASE_TIME.toISOString(),
        "Save my dentist appointment",
      )
      .run();
    const encRec = await encryptIntegrationRowJson(
      env,
      {
        v: 1,
        connectionName: "Google Tasks",
        toolName: "create_task",
        argumentsJson: "{}",
        elicitationJson: null,
        resultJson: completedResultJson,
        errorCode: null,
        errorMessage: null,
      },
      { table: "mcp_execution_invocations_v2", userId, invocationId: "inv_rec_1" },
    );
    await db
      .prepare(
        `INSERT INTO mcp_execution_invocations_v2 (
           invocation_id, user_id, client_capture_id, step_key,
           connection_id, grant_id, catalog_revision, tool_id,
           material_hash, is_read_only, local_approved, approval_id,
           status, key_version, payload_ciphertext, created_at, updated_at
         ) VALUES ('inv_rec_1', ?, ?, 'tool:0', 'conn_tasks', NULL, 1, 'tol_rec_1', 'hash1', 0, 1, NULL, 'completed', ?, ?, ?, ?)`,
      )
      .bind(userId, recoveredId, encRec.keyVersion, encRec.ciphertext, BASE_TIME.toISOString(), BASE_TIME.toISOString())
      .run();

    // Advance past the expired lease so Stop can reclaim and finalize purely from D1.
    vi.setSystemTime(new Date(BASE_TIME.getTime() + CAPTURE_LEASE_MS + 5_000));

    let geminiCalls = 0;
    const seenGeminiBodies: string[] = [];
    installFetchRouter({
      gemini: async (request) => {
        geminiCalls += 1;
        seenGeminiBodies.push(await request.text());
        return Response.json(
          geminiChunk([
            {
              text: finalJsonText({
                transcript: "Follow up question",
                display_summary: "Answer",
                answer: "Here is your follow-up answer.",
              }),
            },
          ]),
        );
      },
      tasks: async () => {
        throw new Error("MCP must not execute during recovery");
      },
    });

    const recoverRes = await sendStop(recoveredId);
    expect(recoverRes.status).toBe(200);
    const recoveredBody = (await recoverRes.json()) as CaptureResponse;
    expect(recoveredBody).toMatchObject({
      capture_id: "cap_rec_1",
      client_capture_id: recoveredId,
      transcript: "Save my dentist appointment",
      outcome: "stopped",
      confirmed_action_count: 1,
      display_summary: STOPPED_DISPLAY_SUMMARY,
      display_subtitle: "1 action completed",
    });
    expect(geminiCalls).toBe(0);

    // Repeated Stop is idempotent and leaves 1 history row.
    const recoverAgain = await sendStop(recoveredId);
    expect(recoverAgain.status).toBe(200);
    expect(await recoverAgain.json()).toEqual(recoveredBody);
    expect(await countHistoryRows(recoveredId)).toEqual({ turns: 1, conversations: 1 });

    // B. Follow-up turn excludes "You stopped this response." and unfinished text from Gemini context.
    const followUpId = nextCaptureId();
    const followUpRes = await sendJson(followUpId, {
      transcript: "Follow up question",
      previousCaptureId: recoveredId,
    });
    expect(followUpRes.status).toBe(201);
    expect(geminiCalls).toBe(1);
    expect(seenGeminiBodies[0]).toContain("Save my dentist appointment");
    expect(seenGeminiBodies[0]).not.toContain(STOPPED_DISPLAY_SUMMARY);

    // C. Client disconnect mid-SSE followed by Stop settles cleanly without another Gemini call.
    const outboxBeforeDisconnect = await countOutboxRows();
    const disconnectId = nextCaptureId();
    const toolStarted = createDeferred();
    const releaseTool = createDeferred();
    installFetchRouter({
      gemini: () => {
        geminiCalls += 1;
        return geminiSseResponse([
          geminiChunk([
            {
              functionCall: {
                name: "load_tools",
                args: { tool_names: [createTaskFn], transcript: "Remind me later" },
              },
            },
          ]),
        ]);
      },
      tasks: async () => {
        toolStarted.resolve();
        await releaseTool.promise;
        return { task: { id: "t-disc", title: "Later" } };
      },
    });
    const { ctx: discCtx, flush: flushDisc } = createMockExecutionCtx();
    const discRes = await sendAudio(disconnectId, { accept: "text/event-stream", ctx: discCtx });
    const discSse = createIncrementalSseReader(discRes);
    const seenBeforeDisconnect = await discSse.readUntil((e) => e.event === "transcript");
    expect(seenBeforeDisconnect.at(-1)?.data).toEqual({ text: "Remind me later" });
    await discSse.cancel();
    releaseTool.resolve();

    const discStop = await sendStop(disconnectId);
    await flushDisc();
    expect([200, 202]).toContain(discStop.status);
    const finalDiscStop = discStop.status === 202 ? await sendStop(disconnectId) : discStop;
    expect(finalDiscStop.status).toBe(200);
    expect(await finalDiscStop.json()).toMatchObject({
      client_capture_id: disconnectId,
      transcript: "Remind me later",
      outcome: "stopped",
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });
    expect(await countOutboxRows()).toBe(outboxBeforeDisconnect);

    // D. Completion-first race returns original completed capture unchanged.
    const completedId = nextCaptureId();
    installFetchRouter({
      gemini: () =>
        Response.json(
          geminiChunk([
            {
              text: finalJsonText({
                transcript: "Capital of France?",
                display_summary: "Paris",
                answer: "Paris is the capital of France.",
              }),
            },
          ]),
        ),
    });
    const completeRes = await sendJson(completedId, { transcript: "Capital of France?" });
    expect(completeRes.status).toBe(201);
    const completedBody = (await completeRes.json()) as CaptureResponse;
    expect(completedBody.outcome).toBe("answer");
    expect(completedBody.answer).toBe("Paris is the capital of France.");

    const lateStopRes = await sendStop(completedId);
    expect(lateStopRes.status).toBe(200);
    const lateStopBody = (await lateStopRes.json()) as CaptureResponse;
    expect(lateStopBody).toMatchObject({
      client_capture_id: completedId,
      outcome: "answer",
      answer: "Paris is the capital of France.",
    });
    expect((await getCaptureState(db, userId, completedId, new Date().toISOString()))?.stop_requested_at).toBeNull();

    // E. Deleted conversation is respected by Stop (404 context_not_found).
    await deleteConversation(db, userId, recoveredId, new Date().toISOString());
    const deletedStop = await sendStop(recoveredId);
    expect(deletedStop.status).toBe(404);
    expect(await deletedStop.json()).toMatchObject({ error: "context_not_found" });
  }, E2E_TIMEOUT_MS);

  it("preserves completed-round input and output tokens on a stopped turn without counting aborted round", async () => {
    const captureId = nextCaptureId();
    const { fn } = await connectGoogle(userId);
    const listEventsFn = fn("list_events");
    const secondCallStarted = createDeferred<void>();
    const releaseSecondCall = createDeferred<void>();
    let callIdx = 0;

    installFetchRouter({
      gemini: async (request) => {
        const idx = callIdx++;
        if (idx === 0) {
          return geminiSseResponse([
            geminiChunk(
              [
                {
                  functionCall: {
                    name: "load_tools",
                    args: { tool_names: [listEventsFn], transcript: "Check my afternoon" },
                  },
                },
              ],
              { finishReason: "STOP", usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 18 } },
            ),
          ]);
        }
        secondCallStarted.resolve();
        await new Promise<void>((resolve) => {
          const onAbort = () => resolve();
          if (request.signal.aborted) return resolve();
          request.signal.addEventListener("abort", onAbort, { once: true });
          void releaseSecondCall.promise.then(resolve);
        });
        return geminiSseResponse([
          geminiChunk(
            [{ text: finalJsonText({ transcript: "Check my afternoon", answer: "Should not be counted." }) }],
            { finishReason: "STOP", usageMetadata: { promptTokenCount: 999, candidatesTokenCount: 888 } },
          ),
        ]);
      },
      calendar: () => ({ events: [] }),
    });

    const { ctx, flush } = createMockExecutionCtx();
    const streamRes = await sendAudio(captureId, { accept: "text/event-stream", ctx });
    const sse = createIncrementalSseReader(streamRes);
    await secondCallStarted.promise;

    const stopRes = await sendStop(captureId);
    expect([200, 202]).toContain(stopRes.status);
    releaseSecondCall.resolve();
    await sse.readAll();
    await flush();

    const captureUsage = await db
      .prepare("SELECT prompt_tokens, output_tokens FROM capture_state WHERE user_id = ? AND client_capture_id = ?")
      .bind(userId, captureId)
      .first<{ prompt_tokens: number | null; output_tokens: number | null }>();
    const turnRow = await db
      .prepare("SELECT prompt_tokens, output_tokens, response_json FROM conversation_turns WHERE user_id = ? AND client_capture_id = ?")
      .bind(userId, captureId)
      .first<{ prompt_tokens: number | null; output_tokens: number | null; response_json: string | null }>();
    expect(captureUsage).toEqual({ prompt_tokens: 120, output_tokens: 18 });
    expect(turnRow?.prompt_tokens).toBe(120);
    expect(turnRow?.output_tokens).toBe(18);
    expect(JSON.parse(turnRow?.response_json ?? "{}")).toMatchObject({ outcome: "stopped" });
  }, E2E_TIMEOUT_MS);
});
