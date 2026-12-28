import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { sha256Hex } from "../src/auth";
import { wantsEventStream } from "../src/capture-routes";
import { claimCaptureState, getCaptureState, releaseCaptureLease } from "../src/db";
import type { CaptureStreamEvent } from "../src/types/capture";
import type { Env } from "../src/types/env";
import { runCaptureAgent } from "../src/agent";
import { McpApprovalRequired, McpExecutionError } from "../src/integrations/dispatcher";
import { UpstreamError } from "../src/utils/http";
import { createMockD1 } from "./helpers/mockD1";
import { installTimingSafeEqualShim } from "./helpers/timingSafeEqual";

vi.mock("../src/agent", () => ({ runCaptureAgent: vi.fn() }));

const baseId = "660e8400-e29b-41d4-a716-446655440000";
const baseBody = {
  transcript: "What time is lunch?",
  recorded_at: "2026-12-15T12:00:00-05:00",
  timezone: "America/New_York",
  client_capture_id: baseId,
};

const sampleApprovalPrompt = {
  id: "660e8400-e29b-41d4-a716-446655440099",
  kind: "mcp_tool" as const,
  source: "local_permission" as const,
  service: "google_calendar",
  connection_id: "conn-cal",
  connection_name: "Calendar",
  tool: "delete_event",
  action_label: "Delete event",
  message: "Approval required",
  question: "Delete Lunch?",
  arguments_preview: "{\"event_id\":\"evt-1\"}",
  redacted_arguments: { event_id: "evt-1" },
  allow_once: true,
};

type ParsedSseEvent = { event: string; data: unknown };

function parseSseFrames(raw: string): ParsedSseEvent[] {
  const frames: ParsedSseEvent[] = [];
  for (const block of raw.split("\n\n")) {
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
    if (eventName || dataLines.length > 0) {
      frames.push({
        event: eventName,
        data: JSON.parse(dataLines.join("\n")),
      });
    }
  }
  return frames;
}

function createMockExecutionCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
    passThroughOnException: () => {},
    props: {},
  } as ExecutionContext;
  const flush = async () => {
    while (pending.length > 0) {
      const batch = pending.splice(0, pending.length);
      await Promise.all(batch);
    }
  };
  return { ctx, flush, count: () => pending.length };
}

function assertSseHeaders(res: Response) {
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("text/event-stream; charset=utf-8");
  expect(res.headers.get("Cache-Control")).toBe("no-cache, no-transform");
  expect(res.headers.get("X-Accel-Buffering")).toBe("no");
}

let db: D1Database;
let dispose: () => Promise<void>;
let env: Env;
let restoreTimingSafeEqual: (() => void) | undefined;

const postCapture = (
  payload: unknown = baseBody,
  headers: Record<string, string> = {},
  ctx?: ExecutionContext,
) => {
  const captureId =
    payload && typeof payload === "object" && "client_capture_id" in payload
      ? String((payload as Record<string, unknown>).client_capture_id)
      : baseId;
  return app.request(
    "/v1/capture",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer token",
        "Content-Type": "application/json",
        "Idempotency-Key": captureId,
        ...headers,
      },
      body: JSON.stringify(payload),
    },
    env,
    ctx,
  );
};

beforeAll(async () => {
  ({ db, dispose } = await createMockD1());
});

afterAll(async () => {
  await dispose?.();
});

beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM outbox"),
    db.prepare("DELETE FROM capture_journal_steps"),
    db.prepare("DELETE FROM capture_state"),
    db.prepare("DELETE FROM conversation_turns"),
    db.prepare("DELETE FROM conversations"),
    db.prepare("DELETE FROM deleted_conversation_captures"),
    db.prepare("DELETE FROM devices"),
    db.prepare("DELETE FROM users"),
  ]);
  await db
    .prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('alice','sub_alice','2026','2026')")
    .run();
  await db
    .prepare("INSERT INTO devices(id,user_id,label,token_hash,created_at) VALUES('d_alice','alice','watch',?,'2026')")
    .bind(await sha256Hex("token"))
    .run();
  env = {
    DB: db,
    GEMINI_MODEL: "test",
    GEMINI_API_KEY: "key",
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "csecret",
  };
  vi.mocked(runCaptureAgent)
    .mockReset()
    .mockResolvedValue({
      status: "ok",
      transcript: baseBody.transcript,
      actions: [],
      answer: "Lunch is at noon.",
      display_summary: "Lunch is at noon",
      display_subtitle: "",
    });
  restoreTimingSafeEqual = installTimingSafeEqualShim();
});

afterEach(() => {
  restoreTimingSafeEqual?.();
  restoreTimingSafeEqual = undefined;
  vi.restoreAllMocks();
});

describe("Accept negotiation", () => {
  it.each([
    ["text/event-stream", true],
    ["TEXT/EVENT-STREAM", true],
    ["text/event-stream;q=0.8", true],
    ["text/event-stream; charset=utf-8", true],
    ["application/json, text/event-stream;q=0.5", true],
    ["text/event-stream; q=1.000", true],
    ["text/event-stream; q=0.001", true],
    ["text/event-stream; q=0, text/event-stream; q=0.5", true],
    ["text/event-stream; q=bad, text/event-stream; q=0.5", true],
    ["*/*", false],
    ["text/*", false],
    ["application/json, */*", false],
    ["text/event-stream;q=0", false],
    ["text/event-stream; q=0.0", false],
    ["text/event-stream; q=0.000", false],
    ["text/event-stream; q=1.5", false],
    ["text/event-stream; q=1.001", false],
    ["text/event-stream; q=-0.1", false],
    ["text/event-stream; q=abc", false],
    ["text/event-stream; q=", false],
    ["text/event-stream; q=0.1234", false],
    ["text/event-stream; q=0.5; q=0", false],
    ["application/json", false],
    ["", false],
    [undefined, false],
  ])("wantsEventStream(%j) === %s", (header, expected) => {
    expect(wantsEventStream(header)).toBe(expected);
  });

  it("keeps JSON responses for wildcards, zero q, invalid q, and omitted Accept", async () => {
    const cases: { id: string; headers: Record<string, string> }[] = [
      { id: "660e8400-e29b-41d4-a716-446655440010", headers: {} },
      { id: "660e8400-e29b-41d4-a716-446655440011", headers: { Accept: "*/*" } },
      { id: "660e8400-e29b-41d4-a716-446655440012", headers: { Accept: "text/*" } },
      { id: "660e8400-e29b-41d4-a716-446655440013", headers: { Accept: "text/event-stream;q=0" } },
      { id: "660e8400-e29b-41d4-a716-446655440014", headers: { Accept: "text/event-stream;q=nope" } },
    ];
    for (const tc of cases) {
      const res = await postCapture({ ...baseBody, client_capture_id: tc.id }, tc.headers);
      expect(res.status).toBe(201);
      expect(res.headers.get("Content-Type")).toContain("application/json");
      const json = (await res.json()) as { answer: string };
      expect(json.answer).toBe("Lunch is at noon.");
    }
    for (const call of vi.mocked(runCaptureAgent).mock.calls) {
      expect(call[2].onStreamEvent).toBeUndefined();
    }
  });
});

describe("pre-stream validation and auth", () => {
  it("keeps 401, 400, 404, and 413 as normal HTTP JSON even when SSE is requested", async () => {
    const unauth = await postCapture(baseBody, {
      Authorization: "Bearer wrong",
      Accept: "text/event-stream",
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("Content-Type")).toContain("application/json");

    const badReq = await postCapture(
      { ...baseBody, recorded_at: "not-a-timestamp" },
      { Accept: "text/event-stream" },
    );
    expect(badReq.status).toBe(400);
    expect(badReq.headers.get("Content-Type")).toContain("application/json");

    const missingCtx = await postCapture(
      { ...baseBody, previous_client_capture_id: "660e8400-e29b-41d4-a716-446655440088" },
      { Accept: "text/event-stream" },
    );
    expect(missingCtx.status).toBe(404);
    expect(missingCtx.headers.get("Content-Type")).toContain("application/json");

    const form = new FormData();
    form.set("audio", new File([new Uint8Array(2 * 1024 * 1024 + 1)], "big.m4a", { type: "audio/mp4" }));
    form.set("recorded_at", baseBody.recorded_at);
    form.set("timezone", baseBody.timezone);
    form.set("client_capture_id", baseId);
    const tooLarge = await app.request(
      "/v1/capture",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer token",
          "Idempotency-Key": baseId,
          Accept: "text/event-stream",
        },
        body: form,
      },
      env,
    );
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.headers.get("Content-Type")).toContain("application/json");
    expect(runCaptureAgent).not.toHaveBeenCalled();
  });
});

describe("live SSE streaming", () => {
  it("streams analyzing -> early transcript -> tools -> answer_delta -> persisted result", async () => {
    const { ctx, flush } = createMockExecutionCtx();
    vi.mocked(runCaptureAgent).mockImplementationOnce(async (_env, _userId, input) => {
      const emit = input.onStreamEvent!;
      emit({ type: "stage", data: { stage: "analyzing", label: "Thinking..." } });
      emit({ type: "transcript", data: { text: "What time is lunch?" } });
      emit({ type: "stage", data: { stage: "loading_tools", label: "Loading Calendar..." } });
      emit({ type: "stage", data: { stage: "running_tool", label: "Checking Calendar..." } });
      emit({ type: "answer_delta", data: { text: "Lunch is " } });
      emit({ type: "answer_delta", data: { text: "at noon." } });
      // Late duplicate or post-terminal events must be harmless.
      return {
        status: "ok",
        transcript: "What time is lunch?",
        actions: [],
        answer: "Lunch is at noon.",
        display_summary: "Lunch is at noon",
        display_subtitle: "",
      };
    });

    const res = await postCapture(
      baseBody,
      { Accept: "application/json, text/event-stream;q=0.5" },
      ctx,
    );
    assertSseHeaders(res);
    const raw = await res.text();
    await flush();

    const frames = parseSseFrames(raw);
    expect(frames.map((f) => f.event)).toEqual([
      "stage",
      "transcript",
      "stage",
      "stage",
      "answer_delta",
      "answer_delta",
      "result",
    ]);
    expect(frames[0]?.data).toEqual({ stage: "analyzing", label: "Thinking..." });
    expect(frames[1]?.data).toEqual({ text: "What time is lunch?" });
    expect(frames[2]?.data).toEqual({ stage: "loading_tools", label: "Loading Calendar..." });
    expect(frames[3]?.data).toEqual({ stage: "running_tool", label: "Checking Calendar..." });
    expect(frames[4]?.data).toEqual({ text: "Lunch is " });
    expect(frames[5]?.data).toEqual({ text: "at noon." });
    expect(frames[6]?.data).toMatchObject({
      client_capture_id: baseId,
      conversation_id: baseId,
      transcript: "What time is lunch?",
      answer: "Lunch is at noon.",
      outcome: "answer",
    });

    // History row persisted in D1 and replay emits single terminal result without progress.
    const replay = await postCapture(baseBody, { Accept: "text/event-stream" }, ctx);
    assertSseHeaders(replay);
    const replayFrames = parseSseFrames(await replay.text());
    expect(replayFrames).toEqual([frames[6]]);
    expect(runCaptureAgent).toHaveBeenCalledTimes(1);
  });

  it("forwards source_count in live SSE result and replays only the terminal event from conversation_turns and capture_state", async () => {
    const { ctx, flush } = createMockExecutionCtx();
    const turnsId = "660e8400-e29b-41d4-a716-446655440070";
    vi.mocked(runCaptureAgent).mockImplementationOnce(async (_env, _userId, input) => {
      input.onStreamEvent?.({ type: "stage", data: { stage: "analyzing", label: "Thinking..." } });
      input.onStreamEvent?.({ type: "transcript", data: { text: "Latest headlines?" } });
      input.onStreamEvent?.({ type: "answer_delta", data: { text: "Here are the headlines." } });
      return {
        status: "ok",
        transcript: "Latest headlines?",
        actions: [],
        answer: "Here are the headlines.",
        memory_recall_count: 1,
        source_count: 4,
        display_summary: "Headlines",
        display_subtitle: "",
      };
    });

    const liveRes = await postCapture(
      { ...baseBody, client_capture_id: turnsId, transcript: "Latest headlines?" },
      { Accept: "text/event-stream" },
      ctx,
    );
    assertSseHeaders(liveRes);
    const liveFrames = parseSseFrames(await liveRes.text());
    await flush();
    expect(liveFrames.map((f) => f.event)).toEqual(["stage", "transcript", "answer_delta", "result"]);
    expect(liveFrames[3]?.data).toMatchObject({
      conversation_id: turnsId,
      answer: "Here are the headlines.",
      memory_recall_count: 1,
      source_count: 4,
    });

    // Replay from conversation_turns.response_json emits only the terminal result event.
    const turnsReplay = await postCapture(
      { ...baseBody, client_capture_id: turnsId, transcript: "Latest headlines?" },
      { Accept: "text/event-stream" },
      ctx,
    );
    assertSseHeaders(turnsReplay);
    expect(parseSseFrames(await turnsReplay.text())).toEqual([liveFrames[3]]);
    expect(runCaptureAgent).toHaveBeenCalledTimes(1);

    // Replay from capture_state.response_json (no history turn row) emits only the terminal result event with source_count.
    const stateId = "660e8400-e29b-41d4-a716-446655440071";
    const stateFp = await sha256Hex(
      JSON.stringify([baseBody.recorded_at, baseBody.timezone, "text", "Cached state?", ""]),
    );
    const statePayload = {
      capture_id: "cap_src_state",
      client_capture_id: stateId,
      transcript: "Cached state?",
      actions: [],
      undo_available: "unavailable",
      confirmed_action_count: 0,
      outcome: "answer",
      answer: "Cached answer.",
      source_count: 6,
      display_summary: "Cached",
      display_subtitle: "",
    };
    const nowIso = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO capture_state(user_id,client_capture_id,capture_id,fingerprint,response_json,response_status,created_at,expires_at)
         VALUES('alice',?,'cap_src_state',?,?,200,?,?)`,
      )
      .bind(stateId, stateFp, JSON.stringify(statePayload), nowIso, new Date(Date.now() + 60_000).toISOString())
      .run();
    const stateReplay = await postCapture(
      { ...baseBody, client_capture_id: stateId, transcript: "Cached state?" },
      { Accept: "text/event-stream" },
      ctx,
    );
    assertSseHeaders(stateReplay);
    expect(parseSseFrames(await stateReplay.text())).toEqual([{ event: "result", data: statePayload }]);
    expect(runCaptureAgent).toHaveBeenCalledTimes(1);
  });

  it("supports final-only fallback when no early transcript is emitted and suppresses late events", async () => {
    let savedEmit: ((e: CaptureStreamEvent) => void) | undefined;
    const { ctx, flush } = createMockExecutionCtx();
    vi.mocked(runCaptureAgent).mockImplementationOnce(async (_env, _userId, input) => {
      savedEmit = input.onStreamEvent;
      savedEmit?.({ type: "stage", data: { stage: "analyzing", label: "Thinking..." } });
      return {
        status: "ok",
        transcript: "Final transcript only",
        actions: [],
        answer: "Direct answer.",
        display_summary: "Direct answer",
        display_subtitle: "",
      };
    });

    const res = await postCapture(baseBody, { Accept: "text/event-stream;q=0.8" }, ctx);
    assertSseHeaders(res);
    const frames = parseSseFrames(await res.text());
    await flush();
    savedEmit?.({ type: "answer_delta", data: { text: "late chunk" } });
    savedEmit?.({
      type: "error",
      data: { status: 502, body: { error: "upstream_error", display_summary: "late" } },
    });

    expect(frames.map((f) => f.event)).toEqual(["stage", "result"]);
    expect(frames[1]?.data).toMatchObject({
      transcript: "Final transcript only",
      answer: "Direct answer.",
    });
  });

  it("works when ExecutionContext is absent (e.g. app.request without 4th arg)", async () => {
    const res = await postCapture(baseBody, { Accept: "text/event-stream" });
    assertSseHeaders(res);
    const frames = parseSseFrames(await res.text());
    expect(frames.map((f) => f.event)).toEqual(["result"]);
    expect(frames[0]?.data).toMatchObject({ answer: "Lunch is at noon." });
  });
});

describe("idempotent replay", () => {
  it("replays capture_state.response_json and saved.response_json during claim as a single terminal event", async () => {
    const stateOnlyId = "660e8400-e29b-41d4-a716-446655440020";
    vi.mocked(runCaptureAgent).mockResolvedValueOnce({
      status: "ok",
      transcript: "noop",
      actions: [],
      display_summary: "Nothing changed",
      display_subtitle: "",
    });
    const first = await postCapture(
      { ...baseBody, client_capture_id: stateOnlyId, transcript: "noop" },
      { Accept: "application/json" },
    );
    expect(first.status).toBe(201);
    const firstJson = await first.json();

    const replay = await postCapture(
      { ...baseBody, client_capture_id: stateOnlyId, transcript: "noop" },
      { Accept: "text/event-stream" },
    );
    assertSseHeaders(replay);
    const replayFrames = parseSseFrames(await replay.text());
    expect(replayFrames).toEqual([{ event: "result", data: firstJson }]);
    expect(runCaptureAgent).toHaveBeenCalledTimes(1);

    // Replay short-circuit via saved.response_json returned during claimCaptureState.
    const savedReplayId = "660e8400-e29b-41d4-a716-446655440021";
    const savedFp = await sha256Hex(
      JSON.stringify([baseBody.recorded_at, baseBody.timezone, "text", baseBody.transcript, ""]),
    );
    const savedErrorPayload = {
      capture_id: "cap_saved_err",
      client_capture_id: savedReplayId,
      transcript: baseBody.transcript,
      actions: [],
      undo_available: "unavailable",
      confirmed_action_count: 1,
      outcome: "partial",
      error: "ai_rate_limited",
      display_summary: "Some changes completed",
      display_subtitle: "AI rate limit reached",
    };
    const originalDb = env.DB;
    let injected = false;
    const wrapTarget = <T extends object>(source: T): T =>
      new Proxy(source, {
        get(target, prop) {
          if (prop === "withSession") {
            return (...args: unknown[]) =>
              wrapTarget(
                (Reflect.get(target, prop, target) as (...a: unknown[]) => object).apply(target, args),
              );
          }
          if (prop === "prepare") {
            return (query: string) => {
              const stmt = (Reflect.get(target, prop, target) as (q: string) => D1PreparedStatement).call(
                target,
                query,
              );
              if (query.includes("SELECT * FROM capture_state")) {
                return {
                  bind: (...args: unknown[]) => {
                    const bound = stmt.bind(...args);
                    return {
                      ...bound,
                      first: async () => {
                        if (!injected && args[1] === savedReplayId) {
                          injected = true;
                          return null;
                        }
                        if (args[1] === savedReplayId) {
                          return {
                            user_id: "alice",
                            client_capture_id: savedReplayId,
                            capture_id: "cap_saved_err",
                            fingerprint: savedFp,
                            response_json: JSON.stringify(savedErrorPayload),
                            response_status: 429,
                            prompt_tokens: null,
                            output_tokens: null,
                            in_flight_until: null,
                            lease_token: null,
                            created_at: new Date().toISOString(),
                            expires_at: new Date(Date.now() + 60_000).toISOString(),
                          };
                        }
                        return bound.first();
                      },
                    };
                  },
                };
              }
              return stmt;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    env.DB = wrapTarget(originalDb);
    try {
      const savedRes = await postCapture(
        { ...baseBody, client_capture_id: savedReplayId },
        { Accept: "text/event-stream" },
      );
      assertSseHeaders(savedRes);
      expect(parseSseFrames(await savedRes.text())).toEqual([
        { event: "error", data: { status: 429, body: savedErrorPayload } },
      ]);
      expect(runCaptureAgent).toHaveBeenCalledTimes(1);
    } finally {
      env.DB = originalDb;
    }
  });

  it("emits approval_required for thrown and partial McpApprovalRequired and replays saved approval", async () => {
    const directId = "660e8400-e29b-41d4-a716-446655440030";
    vi.mocked(runCaptureAgent).mockRejectedValueOnce(new McpApprovalRequired(sampleApprovalPrompt));
    const direct = await postCapture(
      { ...baseBody, client_capture_id: directId },
      { Accept: "text/event-stream" },
    );
    assertSseHeaders(direct);
    const directFrames = parseSseFrames(await direct.text());
    expect(directFrames).toEqual([
      {
        event: "approval_required",
        data: {
          error: "approval_required",
          display_summary: "Calendar approval needed",
          approval: sampleApprovalPrompt,
        },
      },
    ]);

    const partialId = "660e8400-e29b-41d4-a716-446655440031";
    const completedAction = {
      invocationId: "inv-1",
      connectionId: "conn-1",
      connectionName: "Tasks",
      toolName: "create_task",
      isReadOnly: false,
      isError: false,
      summary: "Created task",
      truncated: false,
      undoAvailable: false as const,
    };
    vi.mocked(runCaptureAgent).mockImplementationOnce(async (_e, _u, input) => {
      input.onStreamEvent?.({ type: "stage", data: { stage: "running_tool", label: "Running Tasks..." } });
      return {
        status: "ok",
        transcript: baseBody.transcript,
        actions: [],
        mcpActions: [completedAction],
        display_summary: "Partial",
        display_subtitle: "",
        failure: new McpApprovalRequired(sampleApprovalPrompt),
      };
    });
    const partial = await postCapture(
      { ...baseBody, client_capture_id: partialId },
      { Accept: "text/event-stream" },
    );
    assertSseHeaders(partial);
    const partialFrames = parseSseFrames(await partial.text());
    expect(partialFrames.map((f) => f.event)).toEqual(["stage", "approval_required"]);
    expect(partialFrames[1]?.data).toMatchObject({
      error: "approval_required",
      display_summary: "Calendar approval needed",
      approval: sampleApprovalPrompt,
      mcp_actions: [completedAction],
      undo_available: "unavailable",
    });

    // If an approval payload is present in saved response_json, replay emits approval_required.
    const replayId = "660e8400-e29b-41d4-a716-446655440032";
    const fp = await sha256Hex(
      JSON.stringify([baseBody.recorded_at, baseBody.timezone, "text", baseBody.transcript, ""]),
    );
    const savedApproval = {
      error: "approval_required",
      display_summary: "Calendar approval needed",
      approval: sampleApprovalPrompt,
      capture_id: "cap_saved_approval",
    };
    const nowIso = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO capture_state(user_id,client_capture_id,capture_id,fingerprint,response_json,response_status,created_at,expires_at)
         VALUES('alice',?,'cap_saved_approval',?,?,409,?,?)`,
      )
      .bind(
        replayId,
        fp,
        JSON.stringify(savedApproval),
        nowIso,
        new Date(Date.now() + 60_000).toISOString(),
      )
      .run();
    const replayed = await postCapture(
      { ...baseBody, client_capture_id: replayId },
      { Accept: "text/event-stream" },
    );
    assertSseHeaders(replayed);
    expect(parseSseFrames(await replayed.text())).toEqual([
      { event: "approval_required", data: savedApproval },
    ]);
  });

  it("preserves partial actions, confirmed counts, unknown outcomes, and auth fields matching JSON", async () => {
    const unknownId = "660e8400-e29b-41d4-a716-446655440040";
    const writeSummary = {
      invocationId: "inv-u1",
      connectionId: "conn-cal",
      connectionName: "Calendar",
      toolName: "create_event",
      isReadOnly: false,
      isError: false,
      summary: "Created event",
      truncated: false,
      undoAvailable: false as const,
    };
    vi.mocked(runCaptureAgent).mockResolvedValueOnce({
      status: "ok",
      transcript: baseBody.transcript,
      actions: [],
      mcpActions: [writeSummary],
      display_summary: "",
      display_subtitle: "",
      failure: new McpExecutionError("write_outcome_unknown", "Timed out after submit", {
        connectionId: "conn-cal",
        connectionName: "Calendar",
        toolName: "update_event",
      }),
    });
    const liveSse = await postCapture(
      { ...baseBody, client_capture_id: unknownId },
      { Accept: "text/event-stream" },
    );
    assertSseHeaders(liveSse);
    const liveFrames = parseSseFrames(await liveSse.text());
    expect(liveFrames).toHaveLength(1);
    expect(liveFrames[0]?.event).toBe("error");
    const liveData = liveFrames[0]?.data as { status: number; body: Record<string, unknown> };
    expect(liveData.status).toBe(409);
    expect(liveData.body).toMatchObject({
      error: "write_outcome_unknown",
      outcome: "unknown",
      confirmed_action_count: 1,
      connection_id: "conn-cal",
      connection_name: "Calendar",
      tool_name: "update_event",
      mcp_actions: [writeSummary],
    });

    // Replayed JSON matches live SSE body verbatim.
    const jsonReplay = await postCapture(
      { ...baseBody, client_capture_id: unknownId },
      { Accept: "application/json" },
    );
    expect(jsonReplay.status).toBe(409);
    expect(await jsonReplay.json()).toEqual(liveData.body);

    // Authorization-required 403 preserves details.
    const authId = "660e8400-e29b-41d4-a716-446655440041";
    vi.mocked(runCaptureAgent).mockResolvedValueOnce({
      status: "ok",
      transcript: baseBody.transcript,
      actions: [],
      mcpActions: [writeSummary],
      display_summary: "",
      display_subtitle: "",
      failure: new McpExecutionError("connection_authorization_required", "Reconnect Calendar", {
        connectionId: "conn-cal",
        connectionName: "Calendar",
        toolName: "create_event",
      }),
    });
    const authSse = await postCapture(
      { ...baseBody, client_capture_id: authId },
      { Accept: "text/event-stream" },
    );
    assertSseHeaders(authSse);
    const authFrames = parseSseFrames(await authSse.text());
    expect(authFrames[0]).toMatchObject({
      event: "error",
      data: {
        status: 403,
        body: {
          error: "connection_authorization_required",
          outcome: "partial",
          confirmed_action_count: 1,
          connection_id: "conn-cal",
          connection_name: "Calendar",
          tool_name: "create_event",
        },
      },
    });
  });

  it("converts unexpected post-header exceptions into sanitized terminal error events", async () => {
    const errId = "660e8400-e29b-41d4-a716-446655440045";
    vi.mocked(runCaptureAgent).mockRejectedValueOnce(new Error("TOP_SECRET_DB_PASSWORD stack trace"));
    const res = await postCapture(
      { ...baseBody, client_capture_id: errId },
      { Accept: "text/event-stream" },
    );
    assertSseHeaders(res);
    const raw = await res.text();
    expect(raw).not.toContain("TOP_SECRET_DB_PASSWORD");
    expect(parseSseFrames(raw)).toEqual([
      {
        event: "error",
        data: {
          status: 502,
          body: {
            error: "upstream_error",
            display_summary: "Service unavailable",
          },
        },
      },
    ]);

    // Upstream 429 matches JSON mode.
    const rateId = "660e8400-e29b-41d4-a716-446655440046";
    vi.mocked(runCaptureAgent).mockRejectedValueOnce(new UpstreamError(429, "gemini"));
    const rateRes = await postCapture(
      { ...baseBody, client_capture_id: rateId },
      { Accept: "text/event-stream" },
    );
    assertSseHeaders(rateRes);
    expect(parseSseFrames(await rateRes.text())).toEqual([
      {
        event: "error",
        data: {
          status: 429,
          body: {
            error: "ai_rate_limited",
            display_summary: "AI rate limit reached",
          },
        },
      },
    ]);
  });
});

describe("disconnect safety, stalled writer, conflicts, and lease recovery", () => {
  it("completes D1 persistence and holds inFlight until waitUntil settles after client disconnect", async () => {
    const discId = "660e8400-e29b-41d4-a716-446655440050";
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    vi.mocked(runCaptureAgent).mockImplementationOnce(async (_e, _u, input) => {
      input.onStreamEvent?.({ type: "stage", data: { stage: "analyzing", label: "Thinking..." } });
      entered();
      await gate;
      input.onStreamEvent?.({ type: "answer_delta", data: { text: "Persisted after disconnect." } });
      return {
        status: "ok",
        transcript: baseBody.transcript,
        actions: [],
        answer: "Persisted after disconnect.",
        display_summary: "Done",
        display_subtitle: "",
      };
    });

    const { ctx, flush } = createMockExecutionCtx();
    const res = await postCapture(
      { ...baseBody, client_capture_id: discId },
      { Accept: "text/event-stream" },
      ctx,
    );
    assertSseHeaders(res);
    const reader = res.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    await started;

    // Client disconnects mid-stream.
    await reader.cancel();

    // inFlight lock must remain held until workPromise finishes!
    const sseConflict = await postCapture(
      { ...baseBody, client_capture_id: discId },
      { Accept: "text/event-stream" },
    );
    expect(sseConflict.status).toBe(409);
    expect(sseConflict.headers.get("Content-Type")).toContain("application/json");
    expect(await sseConflict.json()).toEqual({
      error: "capture_in_progress",
      display_summary: "Still working...",
    });

    const jsonConflict = await postCapture(
      { ...baseBody, client_capture_id: discId },
      { Accept: "application/json" },
    );
    expect(jsonConflict.status).toBe(502);
    expect(await jsonConflict.json()).toEqual({
      error: "upstream_error",
      display_summary: "Upstream error",
    });

    release();
    await flush();

    // Lease released and persisted outcome replays cleanly.
    const state = await getCaptureState(db, "alice", discId, new Date().toISOString());
    expect(state?.lease_token).toBeNull();
    expect(state?.in_flight_until).toBeNull();

    const replay = await postCapture(
      { ...baseBody, client_capture_id: discId },
      { Accept: "text/event-stream" },
    );
    assertSseHeaders(replay);
    const frames = parseSseFrames(await replay.text());
    expect(frames).toHaveLength(1);
    expect(frames[0]?.event).toBe("result");
    expect(frames[0]?.data).toMatchObject({ answer: "Persisted after disconnect." });
    expect(runCaptureAgent).toHaveBeenCalledTimes(1);
  });

  it("detaches a stalled/backpressured writer without blocking persistence or lease release", async () => {
    const stallId = "660e8400-e29b-41d4-a716-446655440055";
    vi.mocked(runCaptureAgent).mockImplementationOnce(async (_e, _u, input) => {
      for (let i = 0; i < 120; i++) {
        input.onStreamEvent?.({ type: "answer_delta", data: { text: `chunk-${i} ` } });
      }
      return {
        status: "ok",
        transcript: baseBody.transcript,
        actions: [],
        answer: "Final answer despite stalled reader.",
        display_summary: "Done",
        display_subtitle: "",
      };
    });

    const { ctx, flush } = createMockExecutionCtx();
    // Intentionally never read res.body to simulate a completely stalled client.
    const res = await postCapture(
      { ...baseBody, client_capture_id: stallId },
      { Accept: "text/event-stream" },
      ctx,
    );
    assertSseHeaders(res);
    await flush();

    const state = await getCaptureState(db, "alice", stallId, new Date().toISOString());
    expect(state?.lease_token).toBeNull();
    expect(state?.in_flight_until).toBeNull();

    const replay = await postCapture(
      { ...baseBody, client_capture_id: stallId },
      { Accept: "application/json" },
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ answer: "Final answer despite stalled reader." });
  });

  it("detaches when pending bytes exceed the byte cap without blocking persistence", async () => {
    const byteStallId = "660e8400-e29b-41d4-a716-446655440056";
    const bigChunk = "x".repeat(40 * 1024);
    vi.mocked(runCaptureAgent).mockImplementationOnce(async (_e, _u, input) => {
      for (let i = 0; i < 20; i++) {
        input.onStreamEvent?.({ type: "answer_delta", data: { text: bigChunk } });
      }
      return {
        status: "ok",
        transcript: baseBody.transcript,
        actions: [],
        answer: "Saved after byte cap.",
        display_summary: "Done",
        display_subtitle: "",
      };
    });

    const { ctx, flush } = createMockExecutionCtx();
    const res = await postCapture(
      { ...baseBody, client_capture_id: byteStallId },
      { Accept: "text/event-stream" },
      ctx,
    );
    assertSseHeaders(res);
    await flush();

    const state = await getCaptureState(db, "alice", byteStallId, new Date().toISOString());
    expect(state?.lease_token).toBeNull();
    const replay = await postCapture(
      { ...baseBody, client_capture_id: byteStallId },
      { Accept: "application/json" },
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ answer: "Saved after byte cap." });
  });

  it("returns 409 capture_in_progress for SSE and 502 for JSON on unclaimed active D1 lease, then recovers after expiry", async () => {
    const leaseId = "660e8400-e29b-41d4-a716-446655440060";
    const fp = await sha256Hex(
      JSON.stringify([baseBody.recorded_at, baseBody.timezone, "text", baseBody.transcript, ""]),
    );
    const nowMs = Date.now();
    await claimCaptureState(db, {
      userId: "alice",
      clientCaptureId: leaseId,
      captureId: "cap_orphaned_lease",
      fingerprint: fp,
      leaseToken: "stale-owner-token",
      leaseUntil: new Date(nowMs + 60_000).toISOString(),
      nowIso: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 60_000).toISOString(),
    });

    // Active unclaimed D1 lease conflict in both modes.
    const sseConflict = await postCapture(
      { ...baseBody, client_capture_id: leaseId },
      { Accept: "text/event-stream" },
    );
    expect(sseConflict.status).toBe(409);
    expect(sseConflict.headers.get("Content-Type")).toContain("application/json");
    expect(await sseConflict.json()).toEqual({
      error: "capture_in_progress",
      display_summary: "Still working...",
    });

    const jsonConflict = await postCapture(
      { ...baseBody, client_capture_id: leaseId },
      { Accept: "application/json" },
    );
    expect(jsonConflict.status).toBe(502);
    expect(await jsonConflict.json()).toEqual({
      error: "upstream_error",
      display_summary: "Upstream error",
    });
    expect(runCaptureAgent).not.toHaveBeenCalled();

    // Simulate interruption without cleanup: expire the lease and retry.
    await db
      .prepare("UPDATE capture_state SET in_flight_until = ? WHERE user_id = 'alice' AND client_capture_id = ?")
      .bind(new Date(nowMs - 1_000).toISOString(), leaseId)
      .run();

    let duringReclaimEntered!: () => void;
    let duringReclaimRelease!: () => void;
    const reclaimStarted = new Promise<void>((r) => {
      duringReclaimEntered = r;
    });
    const reclaimGate = new Promise<void>((r) => {
      duringReclaimRelease = r;
    });
    vi.mocked(runCaptureAgent).mockImplementationOnce(async () => {
      duringReclaimEntered();
      await reclaimGate;
      return {
        status: "ok",
        transcript: baseBody.transcript,
        actions: [],
        answer: "Recovered after expiry.",
        display_summary: "Recovered",
        display_subtitle: "",
      };
    });

    const { ctx, flush } = createMockExecutionCtx();
    const reclaimed = await postCapture(
      { ...baseBody, client_capture_id: leaseId },
      { Accept: "text/event-stream" },
      ctx,
    );
    assertSseHeaders(reclaimed);
    await reclaimStarted;

    // A stale owner trying to release its old token cannot clear the newer claim.
    await releaseCaptureLease(db, "alice", leaseId, "stale-owner-token");
    const midState = await getCaptureState(db, "alice", leaseId, new Date().toISOString());
    expect(midState?.lease_token).toBeTruthy();
    expect(midState?.lease_token).not.toBe("stale-owner-token");

    duringReclaimRelease();
    const reclaimedFrames = parseSseFrames(await reclaimed.text());
    await flush();
    expect(reclaimedFrames).toEqual([
      {
        event: "result",
        data: expect.objectContaining({
          capture_id: "cap_orphaned_lease",
          answer: "Recovered after expiry.",
        }),
      },
    ]);
    const finalState = await getCaptureState(db, "alice", leaseId, new Date().toISOString());
    expect(finalState?.lease_token).toBeNull();
  });
});
