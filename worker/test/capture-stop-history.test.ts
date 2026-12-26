import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { sha256Hex } from "../src/auth";
import {
  claimCaptureState,
  createSession,
  requestCaptureStop,
  saveCaptureStoppedTranscript,
} from "../src/db";
import { deleteConversation, getConversation, saveHistoryTurn } from "../src/history";
import { renderHistoryDetailHtml, renderHistoryListHtml } from "../src/ui/historyView";
import { McpExecutionError } from "../src/integrations/dispatcher";
import { STOPPED_DISPLAY_SUMMARY, type CaptureResponse } from "../src/types/capture";
import type { DynamicMcpDispatchResult, DynamicMcpExecutionSummary } from "../src/types/integrations";
import type { Env } from "../src/types/env";
import { runCaptureAgent } from "../src/agent";
import { createMockD1, resetMockD1 } from "./helpers/mockD1";
import { installTimingSafeEqualShim } from "./helpers/timingSafeEqual";

vi.mock("../src/agent", () => ({ runCaptureAgent: vi.fn() }));

const id1 = "990e8400-e29b-41d4-a716-446655440001";
const id2 = "990e8400-e29b-41d4-a716-446655440002";
const id3 = "990e8400-e29b-41d4-a716-446655440003";
const id4 = "990e8400-e29b-41d4-a716-446655440004";
const id5 = "990e8400-e29b-41d4-a716-446655440005";

const basePayload = (clientCaptureId = id1, extra: Record<string, unknown> = {}) => ({
  transcript: "Book a flight to Tokyo",
  recorded_at: "2026-12-26T04:00:00Z",
  timezone: "UTC",
  client_capture_id: clientCaptureId,
  ...extra,
});

const mcpSummary = (
  overrides: Partial<DynamicMcpExecutionSummary> = {},
): DynamicMcpExecutionSummary => ({
  invocationId: "inv_1",
  connectionId: "conn_tasks",
  connectionName: "Todoist",
  toolName: "create_task",
  isReadOnly: false,
  isError: false,
  summary: "Created task: Buy milk",
  truncated: false,
  undoAvailable: false,
  ...overrides,
});

function parseSseFrames(raw: string): Array<{ event: string; data: unknown }> {
  const frames: Array<{ event: string; data: unknown }> = [];
  for (const block of raw.split("\n\n")) {
    if (!block.trim()) continue;
    let event = "";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice("event:".length).trim();
      if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).replace(/^ /, ""));
    }
    if (event || dataLines.length) {
      frames.push({ event, data: JSON.parse(dataLines.join("\n")) });
    }
  }
  return frames;
}

let db: D1Database;
let dispose: () => Promise<void>;
let env: Env;
let restoreTimingSafeEqual: (() => void) | undefined;

const postCapture = (
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  app.request(
    "/v1/capture",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer alice-token",
        "Content-Type": "application/json",
        "Idempotency-Key": String(payload.client_capture_id),
        ...headers,
      },
      body: JSON.stringify(payload),
    },
    env,
  );

const postStop = (clientCaptureId: string) =>
  app.request(
    "/v1/capture/stop",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer alice-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ client_capture_id: clientCaptureId }),
    },
    env,
  );

const countOutbox = async (jobTypes: string[]) => {
  const placeholders = jobTypes.map(() => "?").join(",");
  return (
    await db
      .prepare(`SELECT count(*) AS n FROM outbox WHERE user_id = 'alice' AND job_type IN (${placeholders})`)
      .bind(...jobTypes)
      .first<{ n: number }>()
  )!.n;
};

const countPushOutbox = async () =>
  (
    await db
      .prepare("SELECT count(*) AS n FROM outbox WHERE user_id = 'alice' AND job_type = 'memory.notify'")
      .first<{ n: number }>()
  )!.n;

const countTurns = async (clientCaptureId: string) =>
  (
    await db
      .prepare("SELECT count(*) AS n FROM conversation_turns WHERE user_id = 'alice' AND client_capture_id = ?")
      .bind(clientCaptureId)
      .first<{ n: number }>()
  )!.n;

beforeAll(async () => {
  ({ db, dispose } = await createMockD1());
});

afterAll(async () => {
  await dispose?.();
});

beforeEach(async () => {
  await resetMockD1(db);
  await db
    .prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('alice','sub_alice','2026','2026')")
    .run();
  await db
    .prepare("INSERT INTO devices(id,user_id,label,token_hash,created_at) VALUES('d_alice','alice','watch',?,'2026')")
    .bind(await sha256Hex("alice-token"))
    .run();
  await createSession(db, {
    id: "sess_alice",
    token_hash: await sha256Hex("alice-session"),
    user_id: "alice",
    csrf_token: "csrf_tok",
    expires_at: "2099-01-01T00:00:00.000Z",
    created_at: "2026-12-26T00:00:00.000Z",
  });
  env = {
    DB: db,
    GEMINI_MODEL: "test",
    GEMINI_API_KEY: "key",
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "csecret",
  };
  vi.mocked(runCaptureAgent).mockReset();
  restoreTimingSafeEqual = installTimingSafeEqualShim();
});

afterEach(() => {
  restoreTimingSafeEqual?.();
  restoreTimingSafeEqual = undefined;
  vi.restoreAllMocks();
});

describe("WKR-072 stopped turn persistence, recovery, context exclusion, and web history", () => {
  it("persists one terminal stopped outcome matching across SSE result, JSON replay, Stop reconciliation, and web history while discarding unfinished answer", async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => { entered = r; });
    const blocked = new Promise<void>((r) => { release = r; });
    vi.mocked(runCaptureAgent).mockImplementationOnce(async (_env, _userId, input) => {
      entered();
      input.onStreamEvent?.({ type: "answer_delta", data: { text: "Partial secret draft answer" } });
      await blocked;
      return {
        status: "ok",
        transcript: "Plan my weekend",
        answer: "Unfinished answer that must be discarded",
        actions: [],
        display_summary: "Unfinished summary",
        display_subtitle: "Should never appear",
      };
    });

    const sseRes = await postCapture(basePayload(id1, { transcript: "Plan my weekend" }), {
      Accept: "text/event-stream",
    });
    expect(sseRes.status).toBe(200);
    await started;

    const stopPending = await postStop(id1);
    expect(stopPending.status).toBe(202);
    release();

    const frames = parseSseFrames(await sseRes.text());
    const resultFrame = frames.find((f) => f.event === "result");
    expect(resultFrame).toBeDefined();
    const sseBody = resultFrame!.data as CaptureResponse;
    expect(sseBody).toMatchObject({
      client_capture_id: id1,
      conversation_id: id1,
      transcript: "Plan my weekend",
      actions: [],
      confirmed_action_count: 0,
      undo_available: "unavailable",
      outcome: "stopped",
      display_summary: STOPPED_DISPLAY_SUMMARY,
      display_subtitle: "",
    });
    expect(sseBody.answer).toBeUndefined();
    expect(JSON.stringify(sseBody)).not.toContain("Unfinished answer");
    expect(JSON.stringify(sseBody)).not.toContain("Partial secret draft answer");

    // JSON replay returns exact same payload
    const jsonReplay = await postCapture(basePayload(id1, { transcript: "Plan my weekend" }));
    expect(jsonReplay.status).toBe(200);
    expect(await jsonReplay.json()).toEqual(sseBody);

    // Stop reconciliation returns exact same payload
    const stopReplay = await postStop(id1);
    expect(stopReplay.status).toBe(200);
    expect(await stopReplay.json()).toEqual(sseBody);

    // DB turn row has answer = NULL, zero extraction / push rows, single row
    expect(await countTurns(id1)).toBe(1);
    const dbTurn = await db
      .prepare("SELECT question, answer FROM conversation_turns WHERE user_id = 'alice' AND client_capture_id = ?")
      .bind(id1)
      .first<{ question: string; answer: string | null }>();
    expect(dbTurn).toEqual({ question: "Plan my weekend", answer: null });
    expect(await countOutbox(["memory.extract"])).toBe(0);
    expect(await countPushOutbox()).toBe(0);

    // Web history detail page renders transcript + "You stopped this response."
    const htmlRes = await app.request(`/setup/history/${id1}`, {
      headers: { Cookie: "setup_session=alice-session" },
    }, env);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("Plan my weekend");
    expect(html).toContain("You stopped this response.");
    expect(html).not.toContain("Unfinished answer");
    expect(html).not.toContain("Partial secret draft answer");
  });

  it("saves stopped active capture without transcript and shows the stop message alone in web history", async () => {
    vi.mocked(runCaptureAgent).mockImplementationOnce(async () => ({
      status: "stopped",
      transcript: "",
      actions: [],
      display_summary: STOPPED_DISPLAY_SUMMARY,
      display_subtitle: "",
    }));

    // Simulate stop arriving right before execution completes by marking stop_requested_at inside mock
    vi.mocked(runCaptureAgent).mockReset().mockImplementationOnce(async () => {
      await requestCaptureStop(db, {
        userId: "alice",
        clientCaptureId: id1,
        captureId: "cap_ignored",
        nowIso: new Date().toISOString(),
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      return {
        status: "stopped",
        transcript: "",
        actions: [],
        display_summary: STOPPED_DISPLAY_SUMMARY,
        display_subtitle: "",
      };
    });

    const res = await postCapture(basePayload(id1, { transcript: "ignored when stopped before transcript" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as CaptureResponse;
    expect(body).toMatchObject({
      client_capture_id: id1,
      conversation_id: id1,
      transcript: "",
      outcome: "stopped",
      confirmed_action_count: 0,
      display_summary: STOPPED_DISPLAY_SUMMARY,
      display_subtitle: "",
    });
    expect(body.answer).toBeUndefined();

    // Replay and Stop return identical outcome
    expect(await (await postStop(id1)).json()).toEqual(body);
    expect(await (await postCapture(basePayload(id1, { transcript: "ignored when stopped before transcript" }))).json()).toEqual(body);

    expect(await countTurns(id1)).toBe(1);
    const convo = await getConversation(db, "alice", id1);
    expect(convo?.title).toBe("Stopped response");
    expect(convo?.turns[0]).toMatchObject({ question: "", answer: null, outcome: "stopped" });

    // Web history omits empty user question block and renders stop message alone
    const htmlRes = await app.request(`/setup/history/${id1}`, {
      headers: { Cookie: "setup_session=alice-session" },
    }, env);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("You stopped this response.");
    expect(html).not.toContain("You (Watch)");
    expect(html).toContain("Stopped response");

    const listHtml = renderHistoryListHtml({
      nav: { signedIn: true, userLabel: "alice", csrfToken: "csrf", activeTab: "history" },
      rows: [{ conversation_id: id1, title: "", updated_at: "2026-12-26T04:00:00.000Z" }],
      nextCursor: null,
    });
    expect(listHtml).toContain("Conversation");
  });

  it("saves early tool transcript when no final transcript arrived and prefers final transcript when available", async () => {
    // Case 1: early tool transcript preserved when agent stops with empty transcript
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => { entered = r; });
    const blocked = new Promise<void>((r) => { release = r; });
    vi.mocked(runCaptureAgent).mockImplementationOnce(async (_env, _userId, input) => {
      input.onStreamEvent?.({ type: "transcript", data: { text: "Early tool transcript" } });
      entered();
      await blocked;
      return {
        status: "stopped",
        transcript: "",
        actions: [],
        display_summary: STOPPED_DISPLAY_SUMMARY,
        display_subtitle: "",
      };
    });

    const sseRes = await postCapture(basePayload(id1, { transcript: "Early tool transcript" }), {
      Accept: "text/event-stream",
    });
    await started;
    expect((await postStop(id1)).status).toBe(202);
    release();
    const frames = parseSseFrames(await sseRes.text());
    expect((frames.find((f) => f.event === "result")?.data as CaptureResponse).transcript).toBe(
      "Early tool transcript",
    );

    // Case 2: final transcript preferred over early stopped_transcript
    vi.mocked(runCaptureAgent).mockImplementationOnce(async (_env, _userId, input) => {
      input.onStreamEvent?.({ type: "transcript", data: { text: "Early chunk" } });
      await requestCaptureStop(db, {
        userId: "alice",
        clientCaptureId: id2,
        captureId: "cap_2",
        nowIso: new Date().toISOString(),
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      return {
        status: "stopped",
        transcript: "Full final transcript",
        actions: [],
        display_summary: STOPPED_DISPLAY_SUMMARY,
        display_subtitle: "",
      };
    });
    const sseRes2 = await postCapture(basePayload(id2, { transcript: "Full final transcript" }), {
      Accept: "text/event-stream",
    });
    const frames2 = parseSseFrames(await sseRes2.text());
    expect((frames2.find((f) => f.event === "result")?.data as CaptureResponse).transcript).toBe(
      "Full final transcript",
    );
  });

  it("preserves confirmed actions, counts, and uncertain write warning separately in API and web history", async () => {
    vi.mocked(runCaptureAgent).mockImplementationOnce(async () => {
      await requestCaptureStop(db, {
        userId: "alice",
        clientCaptureId: id1,
        captureId: "cap_act",
        nowIso: new Date().toISOString(),
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      return {
        status: "stopped",
        transcript: "Save note and create task",
        actions: [
          {
            domain: "memory",
            op: "create",
            title: "Packing list",
            external_id: "note_1",
            detail: "",
            reversible: false,
          },
          {
            domain: "assistant-memory",
            op: "create",
            title: "Memory",
            external_id: "mem_1",
            detail: "Prefers aisle seats",
            reversible: false,
          },
        ],
        mcpActions: [
          mcpSummary({ invocationId: "inv_write", isReadOnly: false, isError: false }),
          mcpSummary({ invocationId: "inv_read", toolName: "list_tasks", isReadOnly: true, isError: false, summary: "Listed 3" }),
          mcpSummary({ invocationId: "inv_err", toolName: "delete_task", isReadOnly: false, isError: true, summary: "Not found" }),
        ],
        failure: new McpExecutionError("write_outcome_unknown", "Timed out waiting for response", {
          connectionId: "conn_cal",
          connectionName: "Calendar",
          toolName: "create_event",
        }),
        display_summary: STOPPED_DISPLAY_SUMMARY,
        display_subtitle: "",
      };
    });

    const res = await postCapture(basePayload(id1, { transcript: "Save note and create task" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as CaptureResponse;
    expect(body).toMatchObject({
      outcome: "stopped",
      confirmed_action_count: 3, // 2 native + 1 write confirmed MCP (read & error excluded)
      error: "write_outcome_unknown",
      connection_id: "conn_cal",
      connection_name: "Calendar",
      tool_name: "create_event",
      display_summary: STOPPED_DISPLAY_SUMMARY,
      display_subtitle: "Check the integration",
    });
    expect(body.actions).toHaveLength(2);
    expect(body.mcp_actions).toHaveLength(3);
    expect(body.answer).toBeUndefined();

    // Replay & Stop reconciliation return HTTP 200 with outcome: "stopped" even with write_outcome_unknown
    const replayRes = await postStop(id1);
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toEqual(body);

    // Web history renders all sections distinctly
    const htmlRes = await app.request(`/setup/history/${id1}`, {
      headers: { Cookie: "setup_session=alice-session" },
    }, env);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("You stopped this response.");
    expect(html).toContain("3 actions completed before stop");
    expect(html).toContain("Packing list");
    expect(html).toContain("Prefers aisle seats");
    expect(html).toContain("Created task: Buy milk");
    expect(html).toContain("Outcome unknown; check the integration before retrying");
    expect(html).toContain("Calendar · create_event");
    expect(html).toContain('role="alert"');

    // Legacy row safety: even if answer column were somehow populated, stopped turn never renders it
    const forcedHtml = renderHistoryDetailHtml({
      nav: { signedIn: true, userLabel: "alice", csrfToken: "csrf", activeTab: "history" },
      conversationId: id1,
      title: "Safety check",
      turns: [
        {
          client_capture_id: id1,
          question: "Check",
          answer: "Leaked partial draft",
          created_at: "2026-12-26T04:00:00.000Z",
          actions: [],
          outcome: "stopped",
          input_tokens: null,
          output_tokens: null,
        },
      ],
    });
    expect(forcedHtml).toContain("You stopped this response.");
    expect(forcedHtml).not.toContain("Leaked partial draft");
  });

  it("preserves grounded search metadata on stopped turn and replays 200 stopped instead of 409 search_replay_unavailable", async () => {
    vi.mocked(runCaptureAgent).mockImplementationOnce(async (_env, _userId, _input, journal) => {
      await journal?.put("search-nonreplayable", true);
      await requestCaptureStop(db, {
        userId: "alice",
        clientCaptureId: id1,
        captureId: "cap_g",
        nowIso: new Date().toISOString(),
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      return {
        status: "stopped",
        transcript: "Latest train times",
        actions: [],
        search_used: true,
        search_source_count: 4,
        search_suggestions_html: "<div>ephemeral google html</div>",
        display_summary: STOPPED_DISPLAY_SUMMARY,
        display_subtitle: "",
      };
    });

    const live = await postCapture(basePayload(id1, { transcript: "Latest train times" }));
    expect(live.status).toBe(200);
    const body = (await live.json()) as CaptureResponse;
    expect(body).toMatchObject({
      client_capture_id: id1,
      conversation_id: id1,
      outcome: "stopped",
      search_used: true,
      search_source_count: 4,
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });
    expect(body.search_suggestions_html).toBeUndefined();
    expect(body.answer).toBeUndefined();

    // Replay and Stop return 200 outcome: "stopped", NOT 409 search_replay_unavailable
    const replay = await postCapture(basePayload(id1, { transcript: "Latest train times" }));
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(body);
    const stopReplay = await postStop(id1);
    expect(stopReplay.status).toBe(200);
    expect(await stopReplay.json()).toEqual(body);

    const htmlRes = await app.request(`/setup/history/${id1}`, {
      headers: { Cookie: "setup_session=alice-session" },
    }, env);
    const html = await htmlRes.text();
    expect(html).toContain("Searched the web · 4 sources");
    expect(html).toContain("You stopped this response.");
    expect(html).not.toContain("ephemeral google html");
  });

  it("excludes unfinished answer and stop status message from follow-up model context while retaining confirmed actions", async () => {
    // Turn 1: normal answer
    vi.mocked(runCaptureAgent).mockResolvedValueOnce({
      status: "ok",
      transcript: "Start thread",
      answer: "Ready to help",
      actions: [],
      display_summary: "Ready",
      display_subtitle: "",
    });
    expect((await postCapture(basePayload(id1, { transcript: "Start thread" }))).status).toBe(201);

    const baseMs = Date.now();
    // Turn 2: stopped with transcript + confirmed action + corrupted answer column in DB
    await saveHistoryTurn(db, {
      userId: "alice",
      clientCaptureId: id2,
      previousClientCaptureId: id1,
      question: "Add reminder to buy coffee",
      answer: "CORRUPTED_PARTIAL_ANSWER",
      createdAt: new Date(baseMs + 1_000).toISOString(),
      actions: [
        {
          domain: "memory",
          op: "create",
          title: "Coffee reminder",
          external_id: "note_coffee",
          detail: "",
          reversible: false,
        },
      ],
      responseJson: JSON.stringify({
        outcome: "stopped",
        display_summary: STOPPED_DISPLAY_SUMMARY,
        mcp_actions: [mcpSummary({ invocationId: "inv_c" })],
      }),
      extract: false,
    });

    // Turn 3: blank-only stopped turn (must be completely skipped from model context)
    await saveHistoryTurn(db, {
      userId: "alice",
      clientCaptureId: id3,
      previousClientCaptureId: id2,
      question: "   ",
      answer: "ANOTHER_BAD_ANSWER",
      createdAt: new Date(baseMs + 2_000).toISOString(),
      actions: [],
      responseJson: JSON.stringify({
        outcome: "stopped",
        display_summary: STOPPED_DISPLAY_SUMMARY,
      }),
      extract: false,
    });

    // Turn 4: stopped with transcript only (no actions -> user message only, no model message)
    await saveHistoryTurn(db, {
      userId: "alice",
      clientCaptureId: id4,
      previousClientCaptureId: id3,
      question: "Wait never mind",
      createdAt: new Date(baseMs + 3_000).toISOString(),
      actions: [],
      responseJson: JSON.stringify({
        outcome: "stopped",
        display_summary: STOPPED_DISPLAY_SUMMARY,
      }),
      extract: false,
    });

    // Turn 5: follow-up checks exact model context passed to runCaptureAgent
    vi.mocked(runCaptureAgent).mockResolvedValueOnce({
      status: "ok",
      transcript: "What did we do?",
      answer: "Added coffee reminder.",
      actions: [],
      display_summary: "Done",
      display_subtitle: "",
    });
    expect(
      (await postCapture(basePayload(id5, { transcript: "What did we do?", previous_client_capture_id: id4 }))).status,
    ).toBe(201);

    const context = vi.mocked(runCaptureAgent).mock.calls[1]?.[2].context ?? [];
    const serialized = JSON.stringify(context);
    expect(serialized).not.toContain(STOPPED_DISPLAY_SUMMARY);
    expect(serialized).not.toContain("CORRUPTED_PARTIAL_ANSWER");
    expect(serialized).not.toContain("ANOTHER_BAD_ANSWER");
    expect(context).toEqual([
      { role: "user", parts: [{ text: "Start thread" }] },
      { role: "model", parts: [{ text: JSON.stringify({ answer: "Ready to help", actions: [] }) }] },
      { role: "user", parts: [{ text: "Add reminder to buy coffee" }] },
      {
        role: "model",
        parts: [
          {
            text: JSON.stringify({
              actions: [{ domain: "memory", op: "create", title: "Coffee reminder" }],
              integrations: [{ provider: "Todoist", tool: "create_task", result: "write confirmed" }],
            }),
          },
        ],
      },
      { role: "user", parts: [{ text: "Wait never mind" }] },
    ]);
  });

  it("respects deleted parent thread on stopped follow-ups (404 when no actions, omitted conversation_id when actions exist)", async () => {
    vi.mocked(runCaptureAgent).mockResolvedValueOnce({
      status: "ok",
      transcript: "Root",
      answer: "Root answer",
      actions: [],
      display_summary: "Root",
      display_subtitle: "",
    });
    expect((await postCapture(basePayload(id1, { transcript: "Root" }))).status).toBe(201);

    // Case A: stopped follow-up with NO actions whose parent thread is deleted during run -> 404
    const nowIso = new Date().toISOString();
    await claimCaptureState(db, {
      userId: "alice",
      clientCaptureId: id2,
      captureId: "cap_del_noact",
      fingerprint: "fp_del_noact",
      previousClientCaptureId: id1,
      leaseToken: "dead",
      leaseUntil: "2000-01-01T00:00:00.000Z",
      nowIso,
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    await saveCaptureStoppedTranscript(db, "alice", id2, "Follow up", "dead");

    // Case B: stopped follow-up WITH confirmed action whose parent thread is deleted -> omit conversation_id
    await claimCaptureState(db, {
      userId: "alice",
      clientCaptureId: id3,
      captureId: "cap_del_act",
      fingerprint: "fp_del_act",
      previousClientCaptureId: id1,
      leaseToken: "dead3",
      leaseUntil: "2000-01-01T00:00:00.000Z",
      nowIso,
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    await saveCaptureStoppedTranscript(db, "alice", id3, "Follow up with action", "dead3");
    await db
      .prepare(
        `INSERT INTO memories(user_id,memory_id,title,content,tags_json,created_at,updated_at,recorded_at,source_capture_id,version)
         VALUES('alice','note_del','Kept note','Body','[]',?,?,?, ?,1)`,
      )
      .bind(nowIso, nowIso, nowIso, id3)
      .run();
    await db
      .prepare(
        `INSERT INTO memory_mutation_replay(user_id,client_capture_id,step_key,operation,claim_token,fingerprint,memory_id,version)
         VALUES('alice',?,'step1','create','tok1','fp1','note_del',1)`,
      )
      .bind(id3)
      .run();

    // Delete parent conversation
    expect(await deleteConversation(db, "alice", id1, nowIso)).toBe(true);

    const noActRes = await postStop(id2);
    expect(noActRes.status).toBe(404);
    expect(await noActRes.json()).toEqual({
      error: "context_not_found",
      display_summary: "Conversation unavailable",
    });
    expect(await countTurns(id2)).toBe(0);

    const actRes = await postStop(id3);
    expect(actRes.status).toBe(200);
    const actBody = (await actRes.json()) as CaptureResponse;
    expect(actBody.outcome).toBe("stopped");
    expect(actBody.conversation_id).toBeUndefined();
    expect(actBody.actions).toHaveLength(1);
    expect(actBody.actions[0]?.title).toBe("Kept note");
    expect(await countTurns(id3)).toBe(0);
    expect(await getConversation(db, "alice", id1)).toBeNull();
  });

  it("recovers interrupted finalization from D1 without running Gemini, preserving notes, assistant memories, MCP actions, unknown write, grounded search, and cancelling pending approvals", async () => {
    const nowIso = "2026-12-26T04:00:00.000Z";
    await claimCaptureState(db, {
      userId: "alice",
      clientCaptureId: id1,
      captureId: "cap_crash",
      fingerprint: "fp_crash",
      leaseToken: "crashed-lease",
      leaseUntil: "2000-01-01T00:00:00.000Z", // expired
      nowIso,
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    await saveCaptureStoppedTranscript(db, "alice", id1, "Recovered utterance", "crashed-lease");
    await db
      .prepare("UPDATE capture_state SET search_nonreplayable = 1, search_source_count = 3 WHERE user_id = 'alice' AND client_capture_id = ?")
      .bind(id1)
      .run();

    // Native Notes: create (included), update v2 (included), unchanged update v1 (excluded), delete (included)
    await db
      .prepare(
        `INSERT INTO memories(user_id,memory_id,title,content,tags_json,created_at,updated_at,recorded_at,source_capture_id,version)
         VALUES('alice','n_create','Groceries','Milk','[]',?,?,?,?,1),
               ('alice','n_update','Updated title','Body','[]',?,?,?,?,2),
               ('alice','n_noop','Noop note','Same','[]',?,?,?,?,1)`,
      )
      .bind(nowIso, nowIso, nowIso, id1, nowIso, nowIso, nowIso, id1, nowIso, nowIso, nowIso, id1)
      .run();
    await db
      .prepare(
        `INSERT INTO memory_mutation_replay(user_id,client_capture_id,step_key,operation,claim_token,fingerprint,memory_id,version)
         VALUES('alice',?,'s1','create','c1','f1','n_create',1),
               ('alice',?,'s2','update','c2','f2','n_update',2),
               ('alice',?,'s3','update','c3','f3','n_noop',1),
               ('alice',?,'s4','delete','c4','f4','n_deleted',3)`,
      )
      .bind(id1, id1, id1, id1)
      .run();

    // Assistant Memories: create (included), changed update (included), unchanged update (excluded)
    await db
      .prepare(
        `INSERT INTO assistant_memories(user_id,memory_id,content,is_core,created_at,updated_at,version,source)
         VALUES('alice','m_create','Likes jazz',0,?,?,1,'explicit'),
               ('alice','m_update','Lives in Berlin',0,?,?,2,'explicit'),
               ('alice','m_noop','Same fact',0,?,?,2,'explicit')`,
      )
      .bind(nowIso, nowIso, nowIso, nowIso, nowIso, nowIso)
      .run();
    await db
      .prepare(
        `INSERT INTO assistant_memory_plans(user_id,client_capture_id,step_key,fingerprint,plan)
         VALUES('alice',?,'am1','af1','{"op":"create","id":"m_create","version":0,"detail":"Likes jazz"}'),
               ('alice',?,'am2','af2','{"op":"update","id":"m_update","version":1,"detail":"Lives in Berlin"}'),
               ('alice',?,'am3','af3','{"op":"update","id":"m_noop","version":2,"detail":"Same fact"}')`,
      )
      .bind(id1, id1, id1)
      .run();
    await db
      .prepare(
        `INSERT INTO assistant_memory_mutation_replay(user_id,client_capture_id,step_key,operation,fingerprint,claim_token,memory_id,version)
         VALUES('alice',?,'am1','create','af1','ac1','m_create',1),
               ('alice',?,'am2','update','af2','ac2','m_update',2),
               ('alice',?,'am3','update','af3','ac3','m_noop',2)`,
      )
      .bind(id1, id1, id1)
      .run();

    // MCP invocations: completed write, completed read, failed, claimed (unknown!), pending_approval (cancelled)
    const completedWrite: DynamicMcpDispatchResult = {
      summary: mcpSummary({ invocationId: "inv_done", summary: "Created event" }),
      response: { ok: true },
    };
    const completedRead: DynamicMcpDispatchResult = {
      summary: mcpSummary({ invocationId: "inv_read", toolName: "list_events", isReadOnly: true, summary: "Read 2 events" }),
      response: { items: [] },
    };
    await db
      .prepare(
        `INSERT INTO mcp_execution_invocations(
           invocation_id,user_id,client_capture_id,step_key,connection_id,connection_name,
           grant_id,catalog_revision,tool_name,material_hash,arguments_json,is_read_only,
           local_approved,approval_id,elicitation_json,status,result_json,error_code,error_message,
           created_at,updated_at
         ) VALUES
           ('inv_done','alice',?,'mcp1','conn_1','Todoist',NULL,1,'create_task','h1','{}',0,0,NULL,NULL,'completed',?,NULL,NULL,?,?),
           ('inv_read','alice',?,'mcp2','conn_1','Todoist',NULL,1,'list_events','h2','{}',1,0,NULL,NULL,'completed',?,NULL,NULL,?,?),
           ('inv_fail','alice',?,'mcp3','conn_2','Slack',NULL,1,'post_msg','h3','{}',0,0,NULL,NULL,'failed',NULL,'request_rejected','Bad channel',?,?),
           ('inv_claimed','alice',?,'mcp4','conn_3','Notion',NULL,1,'append_page','h4','{}',0,0,NULL,NULL,'claimed',NULL,NULL,NULL,?,?),
           ('inv_pending','alice',?,'mcp5','conn_4','Gmail',NULL,1,'send_email','h5','{}',0,0,'appr_1',NULL,'pending_approval',NULL,NULL,NULL,?,?)`,
      )
      .bind(
        id1, JSON.stringify(completedWrite), nowIso, nowIso,
        id1, JSON.stringify(completedRead), nowIso, nowIso,
        id1, nowIso, nowIso,
        id1, nowIso, nowIso,
        id1, nowIso, nowIso,
      )
      .run();

    // Trigger concurrent recovery Stop calls
    const [r1, r2] = await Promise.all([postStop(id1), postStop(id1)]);
    expect([r1.status, r2.status].sort().every((s) => s === 200 || s === 202)).toBe(true);
    expect([r1.status, r2.status]).toContain(200);

    const settledRes = await postStop(id1);
    expect(settledRes.status).toBe(200);
    const body = (await settledRes.json()) as CaptureResponse;

    expect(runCaptureAgent).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      capture_id: "cap_crash",
      client_capture_id: id1,
      conversation_id: id1,
      transcript: "Recovered utterance",
      outcome: "stopped",
      search_used: true,
      search_source_count: 3,
      confirmed_action_count: 6, // 3 notes + 2 assistant memories + 1 completed MCP write
      error: "write_outcome_unknown",
      connection_id: "conn_3",
      connection_name: "Notion",
      tool_name: "append_page",
      message: "Outcome unknown; check the integration before retrying",
      display_summary: STOPPED_DISPLAY_SUMMARY,
      display_subtitle: "Check the integration",
    });

    // Exact reconstructed actions with no duplicates and no no-op updates
    expect(body.actions).toEqual([
      { domain: "memory", op: "create", title: "Groceries", external_id: "n_create", detail: "", reversible: false },
      { domain: "memory", op: "update", title: "Updated title", external_id: "n_update", detail: "", reversible: false },
      { domain: "memory", op: "delete", title: "Note", external_id: "n_deleted", detail: "", reversible: false },
      { domain: "assistant-memory", op: "create", title: "Memory", external_id: "m_create", detail: "Likes jazz", reversible: false },
      { domain: "assistant-memory", op: "update", title: "Memory", external_id: "m_update", detail: "Lives in Berlin", reversible: false },
    ]);
    expect(body.mcp_actions?.map((a) => a.invocationId)).toEqual(["inv_done", "inv_read"]);

    // Pending approval was cancelled; claimed row was NOT silently re-run
    const pendingRow = await db
      .prepare("SELECT status FROM mcp_execution_invocations WHERE invocation_id = 'inv_pending'")
      .first<{ status: string }>();
    expect(pendingRow?.status).toBe("cancelled");

    // Exactly one history turn, zero extraction/push jobs
    expect(await countTurns(id1)).toBe(1);
    expect(await countOutbox(["memory.extract"])).toBe(0);
    expect(await countPushOutbox()).toBe(0);
  });

  it("persists search_nonreplayable immediately on journal.put so crash recovery keeps search_used: true", async () => {
    vi.mocked(runCaptureAgent).mockImplementationOnce(async (_env, _userId, _input, journal) => {
      await journal?.put("search-nonreplayable", true);
      // Verify D1 already recorded search_nonreplayable = 1 BEFORE the turn settles
      const mid = await db
        .prepare("SELECT search_nonreplayable FROM capture_state WHERE user_id = 'alice' AND client_capture_id = ?")
        .bind(id1)
        .first<{ search_nonreplayable: number }>();
      expect(mid?.search_nonreplayable).toBe(1);

      await requestCaptureStop(db, {
        userId: "alice",
        clientCaptureId: id1,
        captureId: "cap_mid_search",
        nowIso: new Date().toISOString(),
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      return {
        status: "stopped",
        transcript: "Check weather",
        actions: [],
        display_summary: STOPPED_DISPLAY_SUMMARY,
        display_subtitle: "",
      };
    });

    const res = await postCapture(basePayload(id1, { transcript: "Check weather" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as CaptureResponse;
    expect(body).toMatchObject({
      outcome: "stopped",
      search_used: true,
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });
    expect(body.search_source_count).toBeUndefined();

    // Replay still returns 200 stopped, NOT 409 search_replay_unavailable
    const replay = await postCapture(basePayload(id1, { transcript: "Check weather" }));
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(body);
  });
});
