import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { sha256Hex } from "../src/auth";
import {
  claimCaptureState,
  getCaptureState,
  requestCaptureStop,
  saveCaptureResponse,
} from "../src/db";
import { runCaptureAgent } from "../src/agent";
import { dispatchMemory } from "../src/memories/dispatch";
import { dispatchAssistantMemory } from "../src/assistant-memory/tools";
import {
  McpApprovalRequired,
  McpExecutionError,
  dispatchDynamicMcpTool,
  replayExistingMcpInvocation,
} from "../src/integrations/dispatcher";
import {
  claimApprovedInvocation,
  claimDirectInvocation,
  createPendingApprovalInvocation,
  getInvocationByStep,
  invalidatePendingApprovalsForCapture,
} from "../src/integrations/journal";
import { listEnabledCatalogToolsForUser, setToolPermission } from "../src/integrations/registry";
import { buildDynamicToolCatalog } from "../src/integrations/schema";
import { STOPPED_DISPLAY_SUMMARY, type CaptureAgentJournal, type CaptureResponse, type CaptureStreamEvent } from "../src/types/capture";
import type { Env } from "../src/types/env";
import type { McpClientSession } from "../src/types/mcpClient";
import { CaptureStoppedError } from "../src/utils/http";
import { createMockD1, resetMockD1 } from "./helpers/mockD1";
import {
  TEST_INTEGRATION_KEY,
  ensureTestUser,
  seedGoogleMcpConnection,
} from "./helpers/mockGoogleConnections";
import { installTimingSafeEqualShim } from "./helpers/timingSafeEqual";

let db: D1Database;
let dispose: () => Promise<void>;
let env: Env;
let userId: string;
let restoreTimingSafeEqual: (() => void) | undefined;

const NOW = "2026-12-26T04:00:00Z";
const EXPIRES = "2026-12-27T04:00:00Z";
const LEASE_UNTIL = "2026-12-26T04:01:00Z";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function modelTurn(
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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function controlledSseResponse() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    cancel() {
      cancelled = true;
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
    wasCancelled: () => cancelled,
  };
}

function makeMemoryJournal(overrides?: Partial<CaptureAgentJournal>) {
  const store = new Map<string, unknown>();
  const puts: string[] = [];
  const journal: CaptureAgentJournal = {
    get: async <T>(key: string) => (store.has(key) ? (store.get(key) as T) : null),
    put: async (key: string, value: unknown) => {
      puts.push(key);
      store.set(key, value);
    },
    ...overrides,
  };
  return { journal, store, puts };
}

async function seedClaimedCapture(captureId: string, leaseToken = "lease-1", fingerprint = "fp-1") {
  await claimCaptureState(db, {
    userId,
    clientCaptureId: captureId,
    captureId: `cap_${captureId}`,
    fingerprint,
    leaseToken,
    leaseUntil: LEASE_UNTIL,
    nowIso: NOW,
    expiresAt: EXPIRES,
  });
  return { captureId, leaseToken };
}

async function triggerStopInDb(captureId: string) {
  await requestCaptureStop(db, {
    userId,
    clientCaptureId: captureId,
    captureId: `cap_${captureId}`,
    nowIso: NOW,
    expiresAt: EXPIRES,
  });
}

async function seedDevice(token = "alice-token") {
  const tokenHash = await sha256Hex(token);
  await db
    .prepare(
      "INSERT OR IGNORE INTO devices (id, user_id, label, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind("dev-alice", userId, "Watch", tokenHash, NOW)
    .run();
}

async function getCalendarBinding(permission: "allow" | "ask" = "allow") {
  const { connection: conn } = await seedGoogleMcpConnection({
    db,
    env,
    userId,
    service: "calendar",
    defaultPermission: permission,
    nowIso: NOW,
  });
  const tools = await listEnabledCatalogToolsForUser(db, userId);
  const catalog = await buildDynamicToolCatalog(tools);
  const binding = [...catalog.byFunctionName.values()].find((b) => b.toolName === "create_event")!;
  return { conn, binding };
}

async function getTasksBinding(permission: "allow" | "ask" = "allow") {
  const { connection: conn } = await seedGoogleMcpConnection({
    db,
    env,
    userId,
    service: "tasks",
    defaultPermission: permission,
    nowIso: NOW,
  });
  const tools = await listEnabledCatalogToolsForUser(db, userId);
  const catalog = await buildDynamicToolCatalog(tools);
  const binding = [...catalog.byFunctionName.values()].find((b) => b.toolName === "create_task")!;
  return { conn, binding };
}

function fakeSession(callTool: McpClientSession["callTool"], onClose?: () => void): McpClientSession {
  return {
    era: "2026-07-28",
    protocolVersion: "2026-07-28",
    listTools: async () => [],
    callTool,
    terminateSession: async () => {},
    close: async () => {
      onClose?.();
    },
  } as unknown as McpClientSession;
}

beforeAll(async () => {
  restoreTimingSafeEqual = installTimingSafeEqualShim();
  const created = await createMockD1();
  db = created.db;
  dispose = created.dispose;
});

afterAll(async () => {
  await dispose();
  restoreTimingSafeEqual?.();
});

beforeEach(async () => {
  await resetMockD1(db);
  env = {
    DB: db,
    GEMINI_API_KEY: "test-gemini-key",
    GEMINI_MODEL: "gemini-test",
    GEMINI_SEARCH_ENABLED: "false",
    GOOGLE_CLIENT_ID: "test-client-id",
    GOOGLE_CLIENT_SECRET: "test-client-secret",
    INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
  };
  userId = "alice";
  await ensureTestUser(db, userId, NOW);
  await seedDevice("alice-token");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("WKR-071 stop Gemini and reject undispatched tools", () => {
  it("1. pauses before initial Gemini request and makes 0 Gemini calls once Stop wins", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440001";
    const { leaseToken } = await seedClaimedCapture(captureId);
    const gate = deferred<void>();
    let fetchCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      fetchCalls++;
      return jsonResponse(modelTurn([{ text: JSON.stringify({ status: "ok", transcript: "Hi", display_summary: "Hi", display_subtitle: "", answer: "Should not run" }) }]));
    });

    let admissionChecks = 0;
    const { journal } = makeMemoryJournal({
      leaseToken,
      checkAdmission: async () => {
        admissionChecks++;
        if (admissionChecks === 1) {
          await gate.promise;
        }
        const row = await getCaptureState(db, userId, captureId, NOW);
        return Boolean(row && !row.stop_requested_at && row.lease_token === leaseToken);
      },
    });

    const runPromise = runCaptureAgent(
      env,
      userId,
      {
        kind: "text",
        transcript: "Hello",
        recordedAt: NOW,
        timezone: "UTC",
        clientCaptureId: captureId,
      },
      journal,
    );

    await triggerStopInDb(captureId);
    gate.resolve();
    const res = await runPromise;

    expect(res.status).toBe("stopped");
    expect(res.display_summary).toBe(STOPPED_DISPLAY_SUMMARY);
    expect(res.answer).toBeUndefined();
    expect(res.actions).toEqual([]);
    expect(fetchCalls).toBe(0);
  });

  it("2. cancels mid-Gemini SSE stream, suppresses late deltas and tool calls, and emits no answer", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440002";
    const { leaseToken } = await seedClaimedCapture(captureId);
    const stopController = new AbortController();
    const sse = controlledSseResponse();
    const streamStarted = deferred<void>();
    const events: CaptureStreamEvent[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      streamStarted.resolve();
      return sse.response;
    });

    const { journal, puts } = makeMemoryJournal({ leaseToken });
    const runPromise = runCaptureAgent(
      env,
      userId,
      {
        kind: "text",
        transcript: "Write a story",
        recordedAt: NOW,
        timezone: "UTC",
        clientCaptureId: captureId,
        stopSignal: stopController.signal,
        onStreamEvent: (e) => events.push(e),
      },
      journal,
    );

    await streamStarted.promise;
    await triggerStopInDb(captureId);
    stopController.abort(new CaptureStoppedError());

    // Push late chunks containing text and a tool call after Stop
    try {
      sse.push(
        modelTurn([
          { text: '{"status":"ok","transcript":"Write a story","display_summary":"Done","display_subtitle":"","answer":"Late secret answer"}' },
          { functionCall: { name: "memory_add", args: { title: "Late", content: "Nope", tags: [] } } },
        ]),
      );
    } catch {
      // Stream may already be cancelled synchronously
    }

    const res = await runPromise;
    expect(sse.wasCancelled()).toBe(true);
    expect(res.status).toBe("stopped");
    expect(res.answer).toBeUndefined();
    expect(res.actions).toEqual([]);
    expect(events.some((e) => e.type === "answer_delta")).toBe(false);
    expect(puts).toEqual([]);
  });

  it("3. aborts before Gemini 5xx retry and performs 0 retries when Stop wins", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440003";
    const { leaseToken } = await seedClaimedCapture(captureId);
    const firstAttemptReturned = deferred<void>();
    const stopController = new AbortController();
    let fetchCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      fetchCalls++;
      firstAttemptReturned.resolve();
      return jsonResponse({ error: { status: "UNAVAILABLE" } }, 503);
    });

    const { journal } = makeMemoryJournal({ leaseToken });
    const runPromise = runCaptureAgent(
      env,
      userId,
      {
        kind: "text",
        transcript: "Retry test",
        recordedAt: NOW,
        timezone: "UTC",
        clientCaptureId: captureId,
        stopSignal: stopController.signal,
      },
      journal,
    );

    await firstAttemptReturned.promise;
    await triggerStopInDb(captureId);
    stopController.abort(new CaptureStoppedError());

    const res = await runPromise;
    expect(res.status).toBe("stopped");
    expect(fetchCalls).toBe(1);
    expect(res.answer).toBeUndefined();
  });

  it("4a. stops before discovery correction and performs 0 correction calls", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440004";
    const { leaseToken } = await seedClaimedCapture(captureId);
    await seedGoogleMcpConnection({
      db,
      env,
      userId,
      service: "calendar",
      defaultPermission: "allow",
      nowIso: NOW,
    });
    let fetchCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      fetchCalls++;
      // Mixed load_tools + memory_add triggers discovery correction
      await triggerStopInDb(captureId);
      return jsonResponse(
        modelTurn([
          { functionCall: { name: "load_tools", args: { tool_names: ["calendar_create_event"] } } },
          { functionCall: { name: "memory_add", args: { title: "X", content: "Y", tags: [] } } },
        ]),
      );
    });

    const { journal, puts } = makeMemoryJournal({ leaseToken });
    const res = await runCaptureAgent(
      env,
      userId,
      {
        kind: "text",
        transcript: "Schedule and note",
        recordedAt: NOW,
        timezone: "UTC",
        clientCaptureId: captureId,
      },
      journal,
    );

    expect(res.status).toBe("stopped");
    expect(fetchCalls).toBe(1);
    expect(puts).toEqual([]);
  });

  it("4b. stops before mixed-search correction and performs 0 correction calls", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440005";
    env = { ...env, GEMINI_SEARCH_ENABLED: "true" };
    const { leaseToken } = await seedClaimedCapture(captureId);
    let fetchCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      fetchCalls++;
      await triggerStopInDb(captureId);
      return jsonResponse(
        modelTurn(
          [{ functionCall: { name: "memory_add", args: { title: "X", content: "Y", tags: [] } } }],
          { groundingMetadata: { webSearchQueries: ["weather"] } },
        ),
      );
    });

    const { journal, puts } = makeMemoryJournal({ leaseToken });
    const res = await runCaptureAgent(
      env,
      userId,
      {
        kind: "text",
        transcript: "Check weather and save note",
        recordedAt: NOW,
        timezone: "UTC",
        clientCaptureId: captureId,
      },
      journal,
    );

    expect(res.status).toBe("stopped");
    expect(fetchCalls).toBe(1);
    expect(puts).toEqual([]);
  });

  it("5. stops before load_tools discovery turn without persisting discovery", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440006";
    const { leaseToken } = await seedClaimedCapture(captureId);
    const { binding } = await getCalendarBinding("allow");
    const events: CaptureStreamEvent[] = [];
    let fetchCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      fetchCalls++;
      const sse = controlledSseResponse();
      sse.push(
        modelTurn([
          { functionCall: { name: "load_tools", args: { tool_names: [binding.functionName] } } },
        ]),
      );
      sse.close();
      await triggerStopInDb(captureId);
      return sse.response;
    });

    const { journal, puts } = makeMemoryJournal({ leaseToken });
    const res = await runCaptureAgent(
      env,
      userId,
      {
        kind: "text",
        transcript: "Check calendar",
        recordedAt: NOW,
        timezone: "UTC",
        clientCaptureId: captureId,
        onStreamEvent: (e) => events.push(e),
      },
      journal,
    );

    expect(res.status).toBe("stopped");
    expect(fetchCalls).toBe(1);
    expect(puts).toEqual([]);
    expect(events.some((e) => e.type === "stage" && e.data.stage === "loading_tools")).toBe(false);
  });

  it("6. multi-tool batch: lets tool 0 finish and preserves its outcome, rejects tool 1, 0 further Gemini calls", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440007";
    const { leaseToken } = await seedClaimedCapture(captureId);
    const { conn: calConn, binding: cal } = await getCalendarBinding("allow");
    const { conn: taskConn, binding: task } = await getTasksBinding("allow");
    const grantByConn = new Map<string, string>([
      [calConn.id, calConn.activeGrantId!],
      [taskConn.id, taskConn.activeGrantId!],
    ]);
    const callsMade: string[] = [];
    let geminiCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      geminiCalls++;
      if (geminiCalls === 1) {
        return jsonResponse(
          modelTurn([
            { functionCall: { name: "load_tools", args: { tool_names: [cal.functionName, task.functionName] } } },
          ]),
        );
      }
      return jsonResponse(
        modelTurn([
          { functionCall: { name: cal.functionName, args: { summary: "Standup", start: "2026-12-26T09:00:00Z" } } },
          { functionCall: { name: task.functionName, args: { title: "Follow up" } } },
        ]),
      );
    });

    const { journal } = makeMemoryJournal({ leaseToken });
    const res = await runCaptureAgent(
      env,
      userId,
      {
        kind: "text",
        transcript: "Add standup and task",
        recordedAt: NOW,
        timezone: "UTC",
        clientCaptureId: captureId,
        mcpDispatchOptions: {
          getAuthHeadersFn: async (_db, _env, _uid, connId) => ({
            kind: "headers",
            grantId: grantByConn.get(connId)!,
            headers: { Authorization: "Bearer test-token" },
            refreshed: false,
            expiresAt: null,
          }),
          connectMcpClientFn: async () =>
            fakeSession(async (toolName) => {
              callsMade.push(toolName);
              if (toolName === "create_event") {
                // Stop wins while tool 0 is already underway!
                await triggerStopInDb(captureId);
              }
              return {
                kind: "complete",
                isError: false,
                content: [{ type: "text", text: "Created" }],
                text: "Created",
                structuredContent: { ok: true },
                googleErrorReasons: [],
              };
            }),
        },
      },
      journal,
    );

    expect(res.status).toBe("stopped");
    expect(callsMade).toEqual(["create_event"]);
    expect(res.mcpActions).toHaveLength(1);
    expect(res.mcpActions![0]!.toolName).toBe("create_event");
    expect(res.mcpActions![0]!.isError).toBe(false);
    expect(geminiCalls).toBe(2);
  });

  it("7a. blocks stale admission checks atomically in SQL for MCP claimDirectInvocation, claimApprovedInvocation, and createPendingApprovalInvocation", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440008";
    const { leaseToken } = await seedClaimedCapture(captureId);
    const { conn, binding: cal } = await getCalendarBinding("allow");
    await setToolPermission(db, userId, conn.id, "create_event", "ask");

    // Seed an existing pending approval BEFORE stop
    const pending = await createPendingApprovalInvocation(db, {
      invocationId: "inv-pending-1",
      userId,
      clientCaptureId: captureId,
      stepKey: "tool-0-0",
      connectionId: conn.id,
      connectionName: conn.name,
      grantId: cal.activeGrantId,
      catalogRevision: cal.catalogRevision,
      toolName: "create_event",
      materialHash: cal.materialHash,
      argumentsJson: JSON.stringify({ summary: "Before stop", start: "2026-12-26T09:00:00Z" }),
      isReadOnly: false,
      leaseToken,
      nowIso: NOW,
    });

    // Now Stop wins in D1 while caller still holds a stale leaseToken/checkAdmission=()=>true
    await triggerStopInDb(captureId);

    // createPendingApprovalInvocation blocked atomically in SQL
    await expect(
      createPendingApprovalInvocation(db, {
        invocationId: "inv-pending-2",
        userId,
        clientCaptureId: captureId,
        stepKey: "tool-0-1",
        connectionId: conn.id,
        connectionName: conn.name,
        grantId: cal.activeGrantId,
        catalogRevision: cal.catalogRevision,
        toolName: "create_event",
        materialHash: cal.materialHash,
        argumentsJson: JSON.stringify({ summary: "After stop", start: "2026-12-26T10:00:00Z" }),
        isReadOnly: false,
        leaseToken,
        nowIso: NOW,
      }),
    ).rejects.toBeInstanceOf(CaptureStoppedError);
    expect(await getInvocationByStep(db, userId, captureId, "tool-0-1")).toBeNull();

    // claimApprovedInvocation blocked atomically in SQL
    const approvedClaim = await claimApprovedInvocation(db, {
      userId,
      invocationId: pending.invocation_id,
      approvalId: pending.approval_id!,
      leaseToken,
      nowIso: NOW,
    });
    expect(approvedClaim.claimed).toBe(false);

    // claimDirectInvocation blocked atomically in SQL
    await setToolPermission(db, userId, conn.id, "create_event", "allow");
    const directClaim = await claimDirectInvocation(db, {
      invocationId: "inv-direct-1",
      userId,
      clientCaptureId: captureId,
      stepKey: "tool-0-2",
      connectionId: conn.id,
      connectionName: conn.name,
      grantId: cal.activeGrantId,
      catalogRevision: cal.catalogRevision,
      toolName: "create_event",
      materialHash: cal.materialHash,
      argumentsJson: JSON.stringify({ summary: "Direct", start: "2026-12-26T11:00:00Z" }),
      isReadOnly: false,
      leaseToken,
      nowIso: NOW,
    });
    expect(directClaim.claimed).toBe(false);
    expect(await getInvocationByStep(db, userId, captureId, "tool-0-2")).toBeNull();

    // dispatcher with stale checkAdmission: () => true still fails cleanly via SQL guard
    let connectCalled = false;
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: captureId,
        stepKey: "tool-0-3",
        binding: cal,
        args: { summary: "Via dispatcher", start: "2026-12-26T12:00:00Z" },
        options: {
          leaseToken,
          checkAdmission: async () => true,
          getAuthHeadersFn: async () => ({ kind: "none", headers: {} }),
          connectMcpClientFn: async () => {
            connectCalled = true;
            return fakeSession(async () => ({
              kind: "complete",
              isError: false,
              content: [{ type: "text", text: "ok" }],
              text: "ok",
              googleErrorReasons: [],
            }));
          },
        },
      }),
    ).rejects.toBeInstanceOf(CaptureStoppedError);
    expect(connectCalled).toBe(false);
  });

  it("7b. rejects native Note and Assistant Memory mutations when admission fails or Stop wins in SQL", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440009";
    const { leaseToken } = await seedClaimedCapture(captureId);
    await triggerStopInDb(captureId);

    // dispatchMemory with stale checkAdmission: () => true blocked atomically via leaseToken
    await expect(
      dispatchMemory(
        env,
        userId,
        captureId,
        "tool-0-0",
        NOW,
        "memory_add",
        { title: "Blocked", content: "Should not persist", tags: [] },
        { leaseToken, checkAdmission: async () => true },
      ),
    ).rejects.toBeInstanceOf(CaptureStoppedError);

    // dispatchAssistantMemory with stale checkAdmission: () => true blocked atomically via leaseToken
    await expect(
      dispatchAssistantMemory(
        env,
        userId,
        captureId,
        "tool-0-1",
        "remember",
        { content: "Blocked memory fact", core: false },
        { leaseToken, checkAdmission: async () => true },
      ),
    ).rejects.toBeInstanceOf(CaptureStoppedError);

    const notesCount = await db
      .prepare("SELECT COUNT(*) AS n FROM memories WHERE user_id = ?")
      .bind(userId)
      .first<{ n: number }>();
    const memCount = await db
      .prepare("SELECT COUNT(*) AS n FROM assistant_memories WHERE user_id = ?")
      .bind(userId)
      .first<{ n: number }>();
    const planCount = await db
      .prepare("SELECT COUNT(*) AS n FROM assistant_memory_plans WHERE user_id = ?")
      .bind(userId)
      .first<{ n: number }>();
    expect(notesCount?.n).toBe(0);
    expect(memCount?.n).toBe(0);
    expect(planCount?.n).toBe(0);
  });

  it("8. rejects approval resubmission after Stop wins, invalidates pending approval, and makes 0 remote calls", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440010";
    const { leaseToken } = await seedClaimedCapture(captureId);
    const { conn, binding: cal } = await getCalendarBinding("ask");

    const pending = await createPendingApprovalInvocation(db, {
      invocationId: "inv-approval-resubmit",
      userId,
      clientCaptureId: captureId,
      stepKey: "tool-0-0",
      connectionId: conn.id,
      connectionName: conn.name,
      grantId: cal.activeGrantId,
      catalogRevision: cal.catalogRevision,
      toolName: "create_event",
      materialHash: cal.materialHash,
      argumentsJson: JSON.stringify({ summary: "Needs approval", start: "2026-12-26T09:00:00Z" }),
      isReadOnly: false,
      leaseToken,
      nowIso: NOW,
    });

    // Also seed a claimed and completed row to confirm invalidatePendingApprovalsForCapture never touches them
    await db
      .prepare(
        `INSERT INTO mcp_execution_invocations (
           invocation_id, user_id, client_capture_id, step_key,
           connection_id, connection_name, grant_id, catalog_revision,
           tool_name, material_hash, arguments_json, is_read_only,
           local_approved, approval_id, elicitation_json,
           status, result_json, error_code, error_message, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, 0, NULL, NULL, 'claimed', NULL, NULL, NULL, ?, ?)`,
      )
      .bind("inv-claimed-keep", userId, captureId, "tool-0-1", conn.id, conn.name, cal.activeGrantId, cal.catalogRevision, "create_event", cal.materialHash, NOW, NOW)
      .run();
    await db
      .prepare(
        `INSERT INTO mcp_execution_invocations (
           invocation_id, user_id, client_capture_id, step_key,
           connection_id, connection_name, grant_id, catalog_revision,
           tool_name, material_hash, arguments_json, is_read_only,
           local_approved, approval_id, elicitation_json,
           status, result_json, error_code, error_message, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, 0, NULL, NULL, 'completed', '{}', NULL, NULL, ?, ?)`,
      )
      .bind("inv-completed-keep", userId, captureId, "tool-0-2", conn.id, conn.name, cal.activeGrantId, cal.catalogRevision, "create_event", cal.materialHash, NOW, NOW)
      .run();

    await triggerStopInDb(captureId);
    const invalidated = await invalidatePendingApprovalsForCapture(db, userId, captureId, NOW);
    expect(invalidated).toBe(1);

    const pendingAfter = await getInvocationByStep(db, userId, captureId, "tool-0-0");
    expect(pendingAfter?.status).toBe("cancelled");
    expect(pendingAfter?.approval_id).toBeNull();
    expect(pendingAfter?.error_code).toBe("approval_invalidated");

    expect((await getInvocationByStep(db, userId, captureId, "tool-0-1"))?.status).toBe("claimed");
    expect((await getInvocationByStep(db, userId, captureId, "tool-0-2"))?.status).toBe("completed");

    // Re-running dispatcher with the old approval_id fails cleanly without calling remote MCP
    let callToolCalled = false;
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: captureId,
        stepKey: "tool-0-0",
        binding: cal,
        args: { summary: "Needs approval", start: "2026-12-26T09:00:00Z" },
        decision: { id: pending.approval_id!, choice: "allow_once" },
        options: {
          leaseToken,
          getAuthHeadersFn: async () => ({ kind: "none", headers: {} }),
          connectMcpClientFn: async () =>
            fakeSession(async () => {
              callToolCalled = true;
              return { kind: "complete", isError: false, content: [{ type: "text", text: "nope" }], text: "nope", googleErrorReasons: [] };
            }),
        },
      }),
    ).rejects.toMatchObject({ code: "approval_invalidated" });
    expect(callToolCalled).toBe(false);
  });

  it("9. preserves unknown_outcome from an already-started MCP write when Stop arrives mid-call, without retrying", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440011";
    const { leaseToken } = await seedClaimedCapture(captureId);
    const { conn: calConn, binding: cal } = await getCalendarBinding("allow");
    let geminiCalls = 0;
    let toolCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      geminiCalls++;
      if (geminiCalls === 1) {
        return jsonResponse(
          modelTurn([
            { functionCall: { name: "load_tools", args: { tool_names: [cal.functionName] } } },
          ]),
        );
      }
      return jsonResponse(
        modelTurn([
          { functionCall: { name: cal.functionName, args: { summary: "Uncertain", start: "2026-12-26T09:00:00Z" } } },
        ]),
      );
    });

    const { journal } = makeMemoryJournal({ leaseToken });
    const res = await runCaptureAgent(
      env,
      userId,
      {
        kind: "text",
        transcript: "Create uncertain event",
        recordedAt: NOW,
        timezone: "UTC",
        clientCaptureId: captureId,
        mcpDispatchOptions: {
          getAuthHeadersFn: async () => ({
            kind: "headers",
            grantId: calConn.activeGrantId!,
            headers: { Authorization: "Bearer test-token" },
            refreshed: false,
            expiresAt: null,
          }),
          connectMcpClientFn: async () =>
            fakeSession(async () => {
              toolCalls++;
              await triggerStopInDb(captureId);
              throw new Error("socket reset mid-write");
            }),
        },
      },
      journal,
    );

    expect(res.status).toBe("stopped");
    expect(res.failure).toBeInstanceOf(McpExecutionError);
    expect((res.failure as McpExecutionError).code).toBe("write_outcome_unknown");
    expect(toolCalls).toBe(1);
    expect(geminiCalls).toBe(2);

    const row = await getInvocationByStep(db, userId, captureId, "tool-0-0");
    expect(row?.status).toBe("unknown_outcome");
  });

  it("10. suppresses pending approval prompt when Stop wins before emitting approval_required", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440012";
    const { leaseToken } = await seedClaimedCapture(captureId);
    const { binding: cal } = await getCalendarBinding("ask");
    let admissionChecks = 0;

    // Simulate Stop winning right after createPendingApprovalInvocation succeeds, before McpApprovalRequired throws
    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: captureId,
        stepKey: "tool-0-0",
        binding: cal,
        args: { summary: "Ask event", start: "2026-12-26T09:00:00Z" },
        options: {
          leaseToken,
          checkAdmission: async () => {
            admissionChecks++;
            // First check (before insert) passes; second check (before throwing approval_required) sees Stop
            if (admissionChecks === 2) {
              await triggerStopInDb(captureId);
              return false;
            }
            return true;
          },
        },
      }),
    ).rejects.toBeInstanceOf(CaptureStoppedError);

    const row = await getInvocationByStep(db, userId, captureId, "tool-0-0");
    expect(row?.status).toBe("cancelled");
    expect(row?.approval_id).toBeNull();
    expect(row?.error_code).toBe("approval_invalidated");

    // Also verify runCaptureAgent suppresses McpApprovalRequired and returns stopped
    const captureId2 = "880e8400-e29b-41d4-a716-446655440013";
    const { leaseToken: lt2 } = await seedClaimedCapture(captureId2, "lease-2");
    let gCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      gCalls++;
      if (gCalls === 1) {
        return jsonResponse(modelTurn([{ functionCall: { name: "load_tools", args: { tool_names: [cal.functionName] } } }]));
      }
      return jsonResponse(modelTurn([{ functionCall: { name: cal.functionName, args: { summary: "Ask 2", start: "2026-12-26T09:00:00Z" } } }]));
    });
    const { journal } = makeMemoryJournal({
      leaseToken: lt2,
      checkAdmission: async () => {
        // Trigger Stop once the pending approval row has been written, right before throwing McpApprovalRequired
        const pendingRow = await getInvocationByStep(db, userId, captureId2, "tool-0-0");
        if (pendingRow) {
          await triggerStopInDb(captureId2);
          return false;
        }
        return true;
      },
    });
    const res = await runCaptureAgent(
      env,
      userId,
      {
        kind: "text",
        transcript: "Create ask event",
        recordedAt: NOW,
        timezone: "UTC",
        clientCaptureId: captureId2,
      },
      journal,
    );
    expect(res.status).toBe("stopped");
    expect(res.failure).toBeUndefined();
    const row2 = await getInvocationByStep(db, userId, captureId2, "tool-0-0");
    expect(row2?.status).toBe("cancelled");
  });

  it("11. when connectFn succeeds and Stop arrives before session.callTool, cancels cleanly without calling callTool or marking unknown_outcome", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440014";
    const { leaseToken } = await seedClaimedCapture(captureId);
    const { conn: calConn, binding: cal } = await getCalendarBinding("allow");
    let callToolInvoked = false;
    let sessionClosed = false;

    await expect(
      dispatchDynamicMcpTool({
        env,
        userId,
        clientCaptureId: captureId,
        stepKey: "tool-0-0",
        binding: cal,
        args: { summary: "No send", start: "2026-12-26T09:00:00Z" },
        options: {
          leaseToken,
          getAuthHeadersFn: async () => ({
            kind: "headers",
            grantId: calConn.activeGrantId!,
            headers: { Authorization: "Bearer test-token" },
            refreshed: false,
            expiresAt: null,
          }),
          connectMcpClientFn: async () => {
            // Stop wins AFTER connectMcpClient succeeds, BEFORE session.callTool!
            await triggerStopInDb(captureId);
            return fakeSession(
              async () => {
                callToolInvoked = true;
                return { kind: "complete", isError: false, content: [{ type: "text", text: "SHOULD NOT RUN" }], text: "SHOULD NOT RUN", googleErrorReasons: [] };
              },
              () => {
                sessionClosed = true;
              },
            );
          },
        },
      }),
    ).rejects.toBeInstanceOf(CaptureStoppedError);

    expect(callToolInvoked).toBe(false);
    expect(sessionClosed).toBe(true);
    const row = await getInvocationByStep(db, userId, captureId, "tool-0-0");
    expect(row?.status).toBe("cancelled");
    expect(row?.error_code).toBe("approval_invalidated");
  });

  it("12. replay after Stop returns stopped without running Gemini or tools", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440015";
    const { leaseToken } = await seedClaimedCapture(captureId);
    await triggerStopInDb(captureId);

    // Direct replayExistingMcpInvocation check
    await expect(
      replayExistingMcpInvocation(db, userId, captureId, "tool-0-0", { leaseToken }),
    ).rejects.toBeInstanceOf(CaptureStoppedError);

    // HTTP POST /v1/capture replay after Stop
    const payload = {
      transcript: "Replay after stop",
      recorded_at: NOW,
      timezone: "UTC",
      client_capture_id: "880e8400-e29b-41d4-a716-446655440016",
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Gemini must not be called"));

    const stopRes = await app.request(
      "/v1/capture/stop",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer alice-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ client_capture_id: payload.client_capture_id }),
      },
      env,
    );
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as CaptureResponse;
    expect(stopBody.outcome).toBe("stopped");

    const replayRes = await app.request(
      "/v1/capture",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer alice-token",
          "Content-Type": "application/json",
          "Idempotency-Key": payload.client_capture_id,
        },
        body: JSON.stringify(payload),
      },
      env,
    );
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as CaptureResponse;
    expect(replayBody.outcome).toBe("stopped");
    expect(replayBody.display_summary).toBe(STOPPED_DISPLAY_SUMMARY);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Ensure settled stopped capture also never triggers extraction outbox jobs
    const outbox = await db
      .prepare("SELECT COUNT(*) AS n FROM outbox WHERE user_id = ? AND job_type = 'memory.extract'")
      .bind(userId)
      .first<{ n: number }>();
    expect(outbox?.n).toBe(0);

    // Silence unused import warnings
    void McpApprovalRequired;
    void saveCaptureResponse;
  });

  it("13. same-isolate SSE POST /v1/capture + POST /v1/capture/stop aborts active Gemini stream and settles stopped", async () => {
    const captureId = "880e8400-e29b-41d4-a716-446655440017";
    const sse = controlledSseResponse();
    const geminiStarted = deferred<void>();

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      geminiStarted.resolve();
      return sse.response;
    });

    const captureRes = await app.request(
      "/v1/capture",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer alice-token",
          Accept: "text/event-stream",
          "Content-Type": "application/json",
          "Idempotency-Key": captureId,
        },
        body: JSON.stringify({
          transcript: "Stream me",
          recorded_at: NOW,
          timezone: "UTC",
          client_capture_id: captureId,
        }),
      },
      env,
    );
    expect(captureRes.status).toBe(200);
    await geminiStarted.promise;

    const stopRes = await app.request(
      "/v1/capture/stop",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer alice-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ client_capture_id: captureId }),
      },
      env,
    );
    expect([200, 202]).toContain(stopRes.status);

    const streamText = await captureRes.text();
    expect(sse.wasCancelled()).toBe(true);
    expect(streamText).toContain('"outcome":"stopped"');
    expect(streamText).not.toContain('"answer":');

    const outbox = await db
      .prepare("SELECT COUNT(*) AS n FROM outbox WHERE user_id = ? AND job_type = 'memory.extract'")
      .bind(userId)
      .first<{ n: number }>();
    expect(outbox?.n).toBe(0);
  });
});
