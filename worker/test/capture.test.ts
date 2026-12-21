import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { sha256Hex } from "../src/auth";
import { claimCaptureState, getCaptureState, putCaptureJournalStep } from "../src/db";
import { deleteConversation } from "../src/history";
import {
  createPendingApprovalInvocation,
  denyPendingInvocation,
  hasApprovalForCapture,
} from "../src/integrations/journal";
import type { Env } from "../src/types/env";
import { runCaptureAgent } from "../src/agent";
import { runBackgroundMemoryExtraction } from "../src/assistant-memory/background";
import { McpApprovalRequired, McpExecutionError } from "../src/integrations/dispatcher";
import { UpstreamError } from "../src/utils/http";
import { createMockD1 } from "./helpers/mockD1";

vi.mock("../src/agent", () => ({ runCaptureAgent: vi.fn() }));
vi.mock("../src/assistant-memory/background", () => ({
  runBackgroundMemoryExtraction: vi.fn().mockResolvedValue({
    outcome: "completed",
    savedCount: 0,
    skippedCount: 0,
    ambiguousCount: 0,
    errorCount: 0,
    indexed: false,
  }),
}));
const id = "550e8400-e29b-41d4-a716-446655440000";
const body = {
  transcript: "hello",
  recorded_at: "2026-12-15T17:33:00-05:00",
  timezone: "America/New_York",
  client_capture_id: id,
};
let db: D1Database;
let dispose: () => Promise<void>;
let env: Env;
const original = Object.getOwnPropertyDescriptor(
  crypto.subtle,
  "timingSafeEqual",
);
const post = (payload: unknown = body, headers: Record<string, string> = {}) =>
  app.request(
    "/v1/capture",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer token",
        "Content-Type": "application/json",
        "Idempotency-Key": id,
        ...headers,
      },
      body: JSON.stringify(payload),
    },
    env,
  );
beforeAll(async () => {
  ({ db, dispose } = await createMockD1());
});
afterAll(async () => {
  await dispose?.();
});
beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM capture_journal_steps"),
    db.prepare("DELETE FROM capture_state"),
    db.prepare("DELETE FROM conversation_turns"),
    db.prepare("DELETE FROM conversations"),
    db.prepare("DELETE FROM deleted_conversation_captures"),
    db.prepare("DELETE FROM devices"),
    db.prepare("DELETE FROM users"),
  ]);
  await db.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('alice','sub_alice','2026','2026')").run();
  await db.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('bob','sub_bob','2026','2026')").run();
  await db.prepare("INSERT INTO devices(id,user_id,label,token_hash,created_at) VALUES('d_alice','alice','watch',?,'2026')").bind(await sha256Hex("token")).run();
  await db.prepare("INSERT INTO devices(id,user_id,label,token_hash,created_at) VALUES('d_bob','bob','watch',?,'2026')").bind(await sha256Hex("bob-token")).run();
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
      transcript: "hello",
      actions: [],
      display_summary: "s".repeat(90),
      display_subtitle: "t".repeat(60),
    });
  vi.mocked(runBackgroundMemoryExtraction).mockReset().mockResolvedValue({
    outcome: "completed",
    savedCount: 0,
    skippedCount: 0,
    ambiguousCount: 0,
    errorCount: 0,
    indexed: false,
  });
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    configurable: true,
    value: (a: Uint8Array, b: Uint8Array) => a.every((v, i) => v === b[i]),
  });
});
afterEach(() => {
  if (original)
    Object.defineProperty(crypto.subtle, "timingSafeEqual", original);
  else Reflect.deleteProperty(crypto.subtle, "timingSafeEqual");
  vi.restoreAllMocks();
});
it("rejects removed administrative and undo routes and unknown credentials", async () => {
  for (const [method, path] of [
    ["POST", "/admin/keys"],
    ["POST", "/admin/migrate-owner"],
    ["GET", "/auth/login"],
    ["GET", "/auth/callback"],
    ["POST", "/setup/google/connect"],
    ["GET", "/setup/google/callback"],
    ["DELETE", "/v1/capture/cap_any"],
  ] as const) {
    expect((await app.request(path, { method, headers: { Authorization: "Bearer token" } }, env)).status).toBe(404);
  }
  expect((await post(body, { Authorization: "Bearer unknown" })).status).toBe(401);
});
it("validates JSON metadata and exact content type before calling the agent", async () => {
  for (const invalid of [
    { ...body, recorded_at: "2026-01-01" },
    { ...body, timezone: "bad/time" },
    { ...body, client_capture_id: "bad" },
    { ...body, transcript: 123 },
  ])
    expect((await post(invalid)).status).toBe(400);
  expect((await post(body, { "Idempotency-Key": "wrong" })).status).toBe(400);
  expect(
    (await post(body, { "Content-Type": "application/json-xyz" })).status,
  ).toBe(400);
  expect(await (await post({ ...body, transcript: "  " })).json()).toEqual({
    error: "empty_transcript",
    display_summary: "No speech detected",
  });
  expect(runCaptureAgent).not.toHaveBeenCalled();
});
it("creates bounded displays and caches non-history completions in D1 capture_state", async () => {
  const first = await post();
  expect(first.status).toBe(201);
  const result = (await first.json()) as {
    capture_id: string;
    display_summary: string;
    display_subtitle: string;
  };
  expect(result.display_summary.length).toBeLessThanOrEqual(48);
  expect(result.display_subtitle.length).toBeLessThanOrEqual(32);
  const row = await getCaptureState(db, "alice", id, new Date().toISOString());
  expect(row?.capture_id).toBe(result.capture_id);
  expect(row?.response_json).toBeTruthy();
  const replay = await post();
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(result);
  expect(runCaptureAgent).toHaveBeenCalledTimes(1);
});

it("classifies generic reads, errors, and confirmed writes accurately", async () => {
  const summary = {
    invocationId: "inv-1", connectionId: "conn-1", connectionName: "Remote",
    toolName: "lookup", isReadOnly: true, isError: false, summary: "Read completed",
    truncated: false, undoAvailable: false as const,
  };
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok", transcript: "hello", actions: [], mcpActions: [summary],
    display_summary: "Read completed", display_subtitle: "",
  });
  const readResponse = await post(body, { "Idempotency-Key": id });
  expect(await readResponse.json()).toMatchObject({
    actions: [],
    undo_available: "unavailable",
    confirmed_action_count: 0,
    outcome: "no_changes",
    mcp_actions: [{ isReadOnly: true, isError: false }],
  });

  const errorId = "550e8400-e29b-41d4-a716-446655440001";
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok", transcript: "hello", actions: [],
    mcpActions: [{ ...summary, invocationId: "inv-2", isReadOnly: false, isError: true, summary: "Remote rejected" }],
    display_summary: "Remote rejected", display_subtitle: "",
  });
  expect(await (await post({ ...body, client_capture_id: errorId }, { "Idempotency-Key": errorId })).json()).toMatchObject({
    actions: [],
    undo_available: "unavailable",
    outcome: "failed",
    confirmed_action_count: 0,
    mcp_actions: [{ isError: true }],
  });

  const writeId = "550e8400-e29b-41d4-a716-446655440002";
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok", transcript: "hello", actions: [],
    mcpActions: [{ ...summary, invocationId: "inv-3", isReadOnly: false, summary: "Remote write confirmed" }],
    display_summary: "Remote write confirmed", display_subtitle: "",
  });
  const writeResponse = await post({ ...body, client_capture_id: writeId }, { "Idempotency-Key": writeId });
  expect(await writeResponse.json()).toMatchObject({
    actions: [],
    undo_available: "unavailable",
    confirmed_action_count: 1,
    outcome: "completed",
  });
});
it("returns a distinct rate limit error and retains partial writes on replay", async () => {
  vi.mocked(runCaptureAgent).mockRejectedValueOnce(new UpstreamError(429, "gemini"));
  const limited = await post();
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({
    error: "ai_rate_limited", display_summary: "AI rate limit reached",
  });

  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok", transcript: "hello", actions: [], display_summary: "", display_subtitle: "",
    failure: new UpstreamError(429, "gemini"),
    mcpActions: [{
      invocationId: "inv-rate", connectionId: "conn-1", connectionName: "Remote",
      toolName: "write", isReadOnly: false, isError: false, summary: "Write confirmed",
      truncated: false, undoAvailable: false,
    }],
  });
  const partial = await post();
  expect(partial.status).toBe(429);
  const result = await partial.json();
  expect(result).toMatchObject({
    error: "ai_rate_limited", outcome: "partial", confirmed_action_count: 1,
    display_summary: "Some changes completed", display_subtitle: "AI rate limit reached",
  });
  const replay = await post();
  expect(replay.status).toBe(429);
  expect(await replay.json()).toEqual(result);
  expect(runCaptureAgent).toHaveBeenCalledTimes(2);
});
it("keeps a partial capture awaiting connection authorization resumable under its original ID", async () => {
  const summary = { invocationId: "inv-1", connectionId: "conn-1", connectionName: "Remote", toolName: "write", isReadOnly: false, isError: false, summary: "Write confirmed", truncated: false, undoAvailable: false as const };
  const result = { status: "ok" as const, transcript: "hello", actions: [], mcpActions: [summary], display_summary: "Done", display_subtitle: "" };
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({ ...result, failure: new McpExecutionError("connection_authorization_required", "Reconnect another server", { connectionId: "conn-2", connectionName: "Second" }) }).mockResolvedValueOnce(result);
  const pending = await post();
  expect(pending.status).toBe(403);
  const pendingBody = await pending.json() as { capture_id: string };
  expect(pendingBody).toMatchObject({ error: "connection_authorization_required", outcome: "partial", confirmed_action_count: 1 });
  const row = await getCaptureState(db, "alice", id, new Date().toISOString());
  expect(row?.response_json).toBeNull();
  const resumed = await post();
  expect(resumed.status).toBe(201);
  expect(await resumed.json()).toMatchObject({ capture_id: pendingBody.capture_id, outcome: "completed", confirmed_action_count: 1 });
  expect(runCaptureAgent).toHaveBeenCalledTimes(2);
});
it("validates audio size and MIME", async () => {
  const send = (size: number, type: string) => {
    const f = new FormData();
    f.set("audio", new File([new Uint8Array(size)], "a", { type }));
    for (const [k, v] of Object.entries(body))
      if (k !== "transcript") f.set(k, v);
    return app.request(
      "/v1/capture",
      {
        method: "POST",
        headers: { Authorization: "Bearer token", "Idempotency-Key": id },
        body: f,
      },
      env,
    );
  };
  expect((await send(2 * 1024 * 1024 + 1, "audio/mp4")).status).toBe(413);
  expect((await send(1, "audio/wav")).status).toBe(400);
  expect((await send(1, "audio/mp4")).status).toBe(201);
});
it.each([
  ["empty_transcript", 400, "No speech detected"],
  ["target_not_found", 404, "Item not found"],
  ["ambiguous_target", 409, "Multiple matches found"],
  ["no_integrations", 409, "No integrations"],
] as const)("maps %s", async (status, code, summary) => {
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status,
    transcript: "",
    actions: [],
    display_summary: "",
    display_subtitle: "",
  });
  const response = await post();
  expect(response.status).toBe(code);
  expect(await response.json()).toEqual({
    error: status,
    display_summary: summary,
  });
});
it("maps storage failures to 502 without leaking secrets", async () => {
  const originalDb = env.DB;
  env.DB = new Proxy(originalDb, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          if (query.includes("capture_state")) throw new Error("secret");
          return target.prepare(query);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    const response = await post();
    expect(response.status).toBe(502);
    expect(JSON.stringify(await response.json())).not.toContain("secret");
  } finally {
    env.DB = originalDb;
  }
});

it("rejects an in-flight duplicate and serves its later retry from D1 cache", async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const result = {
    status: "ok" as const,
    transcript: "hello",
    actions: [],
    display_summary: "ok",
    display_subtitle: "ok",
  };
  vi.mocked(runCaptureAgent).mockImplementationOnce(async () => {
    entered();
    await blocked;
    return result;
  });
  const first = post();
  await started;
  expect((await post()).status).toBe(502);
  release();
  expect((await first).status).toBe(201);
  expect((await post()).status).toBe(200);
  expect(runCaptureAgent).toHaveBeenCalledTimes(1);
});

it("retries capture result storage when D1 response persistence fails", async () => {
  const originalDb = env.DB;
  let fail = true;
  env.DB = new Proxy(originalDb, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          if (fail && query.includes("SET response_json = ?")) {
            fail = false;
            throw new Error("storage secret");
          }
          return target.prepare(query);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    const response = await post();
    expect(response.status).toBe(502);
    expect(JSON.stringify(await response.json())).not.toContain("storage secret");
    expect((await post()).status).toBe(201);
  } finally {
    env.DB = originalDb;
  }
});

it("preserves full answers and bounded follow-up context across retries", async () => {
  const answer = "Long answer. ".repeat(30);
  vi.mocked(runCaptureAgent).mockResolvedValue({ status: "ok", transcript: "question", actions: [], display_summary: "Answer", display_subtitle: "", answer });
  const first = await post();
  expect((await first.json() as { answer: string }).answer).toBe(answer);
  const nextId = "550e8400-e29b-41d4-a716-446655440001";
  const next = { ...body, client_capture_id: nextId, previous_client_capture_id: id, transcript: "and tomorrow?" };
  expect((await post(next, { "Idempotency-Key": nextId })).status).toBe(201);
  expect(vi.mocked(runCaptureAgent).mock.calls[1]?.[2].context).toEqual([
    { role: "user", parts: [{ text: "question" }] },
    { role: "model", parts: [{ text: JSON.stringify({ answer, actions: [] }) }] },
  ]);
  expect((await post(next, { "Idempotency-Key": nextId })).status).toBe(200);
  expect((await post({ ...next, previous_client_capture_id: undefined }, { "Idempotency-Key": nextId })).status).toBe(400);
  expect(runCaptureAgent).toHaveBeenCalledTimes(2);
});

it("rejects unavailable or other-account follow-up context and supports multipart references", async () => {
  vi.mocked(runCaptureAgent).mockResolvedValue({ status: "ok", transcript: "question", actions: [], display_summary: "Answer", display_subtitle: "", answer: "An answer" });
  expect((await post()).status).toBe(201);
  const otherId = "550e8400-e29b-41d4-a716-446655440002";
  const missing = "550e8400-e29b-41d4-a716-446655440003";
  expect((await post({ ...body, client_capture_id: otherId, previous_client_capture_id: missing }, { "Idempotency-Key": otherId })).status).toBe(404);
  expect((await post({ ...body, client_capture_id: otherId, previous_client_capture_id: id }, { Authorization: "Bearer bob-token", "Idempotency-Key": otherId })).status).toBe(404);
  const form = new FormData();
  form.set("audio", new File(["a"], "a.m4a", { type: "audio/mp4" }));
  form.set("recorded_at", body.recorded_at);
  form.set("timezone", body.timezone);
  form.set("client_capture_id", "550e8400-e29b-41d4-a716-446655440004");
  form.set("previous_client_capture_id", id);
  expect((await app.request("/v1/capture", { method: "POST", headers: { Authorization: "Bearer token", "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440004" }, body: form }, env)).status).toBe(201);
});

it("limits a chain of follow-ups to four recent exchanges", async () => {
  vi.mocked(runCaptureAgent).mockResolvedValue({ status: "ok", transcript: "question", actions: [], display_summary: "Answer", display_subtitle: "", answer: "An answer" });
  let previous = id;
  expect((await post()).status).toBe(201);
  for (let n = 1; n <= 5; n++) {
    const next = `550e8400-e29b-41d4-a716-44665544001${n}`;
    expect((await post({ ...body, client_capture_id: next, previous_client_capture_id: previous }, { "Idempotency-Key": next })).status).toBe(201);
    previous = next;
  }
  expect(vi.mocked(runCaptureAgent).mock.calls[5]?.[2].context).toHaveLength(8);
});

it("returns live search attribution without persisting grounded suggestions in D1", async () => {
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok", transcript: "question", actions: [], display_summary: "Answer", display_subtitle: "",
    answer: "grounded answer", search_used: true, search_source_count: 2, search_suggestions_html: "<div>suggestion</div>",
  });
  const response = await post();
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({
    answer: "grounded answer", search_used: true, search_source_count: 2, search_suggestions_html: "<div>suggestion</div>",
  });
  const row = await getCaptureState(db, "alice", id, new Date().toISOString());
  expect(row?.search_nonreplayable).toBe(1);
  expect(row?.response_json).toBeNull();
  const replay = await post();
  expect(replay.status).toBe(200);
  const replayBody = (await replay.json()) as Record<string, unknown>;
  expect(replayBody).toMatchObject({ answer: "grounded answer", search_used: true, search_source_count: 2 });
  expect(replayBody.search_suggestions_html).toBeUndefined();
  expect(runCaptureAgent).toHaveBeenCalledOnce();

  const nonHistoryId = "550e8400-e29b-41d4-a716-446655440020";
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok", transcript: "question", actions: [], display_summary: "Answer", display_subtitle: "",
    search_used: true, search_source_count: 1, search_suggestions_html: "<div>ephemeral</div>",
  });
  expect((await post({ ...body, client_capture_id: nonHistoryId }, { "Idempotency-Key": nonHistoryId })).status).toBe(201);
  const retry = await post({ ...body, client_capture_id: nonHistoryId }, { "Idempotency-Key": nonHistoryId });
  expect(retry.status).toBe(409);
  expect(await retry.json()).toMatchObject({ error: "search_replay_unavailable", actions: [] });
});

it("enforces cross-isolate D1 leases, takes over expired leases, and extends parent expiry for journal steps", async () => {
  const leaseCapId = "550e8400-e29b-41d4-a716-446655440030";
  const fp = await sha256Hex(JSON.stringify([body.recorded_at, body.timezone, "text", body.transcript, ""]));
  const nowMs = Date.now();
  await claimCaptureState(db, {
    userId: "alice",
    clientCaptureId: leaseCapId,
    captureId: "cap_active_lease",
    fingerprint: fp,
    leaseToken: "other-isolate-token",
    leaseUntil: new Date(nowMs + 60_000).toISOString(),
    nowIso: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 60_000).toISOString(),
  });
  const blocked = await post({ ...body, client_capture_id: leaseCapId }, { "Idempotency-Key": leaseCapId });
  expect(blocked.status).toBe(502);
  expect(runCaptureAgent).not.toHaveBeenCalled();

  const extendedExpiry = new Date(nowMs + 172_800_000).toISOString();
  await putCaptureJournalStep(db, {
    userId: "alice",
    clientCaptureId: leaseCapId,
    stepKey: "gemini-0",
    value: { ok: true },
    expiresAt: extendedExpiry,
  });
  expect((await getCaptureState(db, "alice", leaseCapId, new Date(nowMs).toISOString()))?.expires_at).toBe(extendedExpiry);

  // Expire the other isolate's lease and confirm takeover succeeds.
  await db
    .prepare("UPDATE capture_state SET in_flight_until = ? WHERE user_id = 'alice' AND client_capture_id = ?")
    .bind(new Date(nowMs - 1_000).toISOString(), leaseCapId)
    .run();
  const takenOver = await post({ ...body, client_capture_id: leaseCapId }, { "Idempotency-Key": leaseCapId });
  expect(takenOver.status).toBe(201);
  expect(runCaptureAgent).toHaveBeenCalledTimes(1);
  const afterRelease = await getCaptureState(db, "alice", leaseCapId, new Date(nowMs).toISOString());
  expect(afterRelease?.lease_token).toBeNull();
  expect(afterRelease?.in_flight_until).toBeNull();
});

it("does not create capture_state when rejecting unknown approval IDs or missing context", async () => {
  const badApprovalCap = "550e8400-e29b-41d4-a716-446655440031";
  const badApproval = await post(
    { ...body, client_capture_id: badApprovalCap },
    {
      "Idempotency-Key": badApprovalCap,
      "X-Approval-Id": "550e8400-e29b-41d4-a716-446655440099",
      "X-Approval-Decision": "allow_once",
    },
  );
  expect(badApproval.status).toBe(404);
  expect(await getCaptureState(db, "alice", badApprovalCap, new Date().toISOString())).toBeNull();

  const badCtxCap = "550e8400-e29b-41d4-a716-446655440032";
  const badCtx = await post(
    { ...body, client_capture_id: badCtxCap, previous_client_capture_id: "550e8400-e29b-41d4-a716-446655440098" },
    { "Idempotency-Key": badCtxCap },
  );
  expect(badCtx.status).toBe(404);
  expect(await getCaptureState(db, "alice", badCtxCap, new Date().toISOString())).toBeNull();
  expect(runCaptureAgent).not.toHaveBeenCalled();
});

it("returns 409 search_replay_unavailable with mcp_actions on retry after grounded follow-up thread is deleted", async () => {
  const rootId = "550e8400-e29b-41d4-a716-446655440040";
  const followId = "550e8400-e29b-41d4-a716-446655440041";
  const summary = {
    invocationId: "inv-g1",
    connectionId: "conn-1",
    connectionName: "Remote",
    toolName: "write",
    isReadOnly: false,
    isError: false,
    summary: "Write confirmed",
    truncated: false,
    undoAvailable: false as const,
  };
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok",
    transcript: "Root question",
    actions: [],
    display_summary: "Answer",
    display_subtitle: "",
    answer: "Root answer",
  });
  expect((await post({ ...body, client_capture_id: rootId }, { "Idempotency-Key": rootId })).status).toBe(201);

  vi.mocked(runCaptureAgent).mockImplementationOnce(async () => {
    await deleteConversation(db, "alice", rootId, new Date().toISOString());
    return {
      status: "ok",
      transcript: "Follow up",
      actions: [],
      mcpActions: [summary],
      display_summary: "Done",
      display_subtitle: "",
      answer: "Grounded follow-up",
      search_used: true,
      search_source_count: 1,
      search_suggestions_html: "<div>ephemeral</div>",
    };
  });
  const first = await post(
    { ...body, client_capture_id: followId, previous_client_capture_id: rootId, transcript: "Follow up" },
    { "Idempotency-Key": followId },
  );
  expect(first.status).toBe(201);
  const retry = await post(
    { ...body, client_capture_id: followId, previous_client_capture_id: rootId, transcript: "Follow up" },
    { "Idempotency-Key": followId },
  );
  expect(retry.status).toBe(409);
  expect(await retry.json()).toMatchObject({
    error: "search_replay_unavailable",
    mcp_actions: [summary],
  });
  expect(runCaptureAgent).toHaveBeenCalledTimes(2);
});

it("keeps denied approval IDs recognizable in D1 after capture_state is deleted", async () => {
  const approvalCap = "550e8400-e29b-41d4-a716-446655440042";
  const invId = "550e8400-e29b-41d4-a716-446655440043";
  await createPendingApprovalInvocation(db, {
    invocationId: invId,
    userId: "alice",
    clientCaptureId: approvalCap,
    stepKey: "tool-0-0",
    connectionId: "conn-1",
    connectionName: "Remote",
    grantId: "grant-1",
    catalogRevision: 1,
    toolName: "write",
    materialHash: "hash-1",
    argumentsJson: "{}",
    isReadOnly: false,
  });
  expect(await denyPendingInvocation(db, "alice", invId, invId)).toBe(true);
  await db.prepare("DELETE FROM capture_state WHERE user_id = 'alice' AND client_capture_id = ?").bind(approvalCap).run();
  expect(await hasApprovalForCapture(db, "alice", approvalCap, invId)).toBe(true);
  expect(await hasApprovalForCapture(db, "bob", approvalCap, invId)).toBe(false);
  expect(await hasApprovalForCapture(db, "alice", "550e8400-e29b-41d4-a716-446655440099", invId)).toBe(false);
});

it("triggers background memory extraction only for eligible ok captures and never on replays or failures", async () => {
  const createCtx = () => {
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      passThroughOnException: () => {},
      props: {},
    } as ExecutionContext;
    return { ctx, flush: () => Promise.all(pending) };
  };
  const sendWithCtx = async (
    payload: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) => {
    const { ctx, flush } = createCtx();
    const res = await app.request(
      "/v1/capture",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer token",
          "Content-Type": "application/json",
          "Idempotency-Key": String(payload.client_capture_id),
          ...headers,
        },
        body: JSON.stringify(payload),
      },
      env,
      ctx,
    );
    await flush();
    return res;
  };

  // Eligible ok capture triggers extraction.
  const okId = "550e8400-e29b-41d4-a716-446655440500";
  expect((await sendWithCtx({ ...body, client_capture_id: okId })).status).toBe(201);
  expect(runBackgroundMemoryExtraction).toHaveBeenCalledTimes(1);
  expect(runBackgroundMemoryExtraction).toHaveBeenLastCalledWith(
    env,
    expect.objectContaining({ userId: "alice", clientCaptureId: okId, transcript: "hello" }),
  );

  // Replay from capture_state.response_json skips extraction.
  expect((await sendWithCtx({ ...body, client_capture_id: okId })).status).toBe(200);
  expect(runBackgroundMemoryExtraction).toHaveBeenCalledTimes(1);

  // Search-grounded ok capture triggers extraction, but its history replay skips extraction.
  const searchId = "550e8400-e29b-41d4-a716-446655440501";
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok",
    transcript: "what is the weather in Tokyo?",
    actions: [],
    display_summary: "Weather",
    display_subtitle: "",
    answer: "Sunny",
    search_used: true,
    search_source_count: 1,
    search_suggestions_html: "<div>suggest</div>",
  });
  expect((await sendWithCtx({ ...body, client_capture_id: searchId })).status).toBe(201);
  expect(runBackgroundMemoryExtraction).toHaveBeenCalledTimes(2);
  expect(runBackgroundMemoryExtraction).toHaveBeenLastCalledWith(
    env,
    expect.objectContaining({
      userId: "alice",
      clientCaptureId: searchId,
      transcript: "what is the weather in Tokyo?",
    }),
  );
  // Replay via priorResponse skips extraction.
  expect((await sendWithCtx({ ...body, client_capture_id: searchId })).status).toBe(200);
  expect(runBackgroundMemoryExtraction).toHaveBeenCalledTimes(2);

  // Non-assistant-memory actions still trigger extraction.
  const taskId = "550e8400-e29b-41d4-a716-446655440502";
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok",
    transcript: "add milk to tasks",
    actions: [{ domain: "tasks", op: "create", title: "Milk", external_id: "t1", detail: "" }],
    display_summary: "Added",
    display_subtitle: "",
  });
  expect((await sendWithCtx({ ...body, client_capture_id: taskId })).status).toBe(201);
  expect(runBackgroundMemoryExtraction).toHaveBeenCalledTimes(3);

  // Non-ok statuses, McpApprovalRequired, failures, whitespace transcript, and assistant-memory actions all skip.
  const skipCases: {
    name: string;
    id: string;
    setup: () => void;
    expectedStatus: number;
  }[] = [
    {
      name: "empty_transcript",
      id: "550e8400-e29b-41d4-a716-446655440510",
      expectedStatus: 400,
      setup: () =>
        vi.mocked(runCaptureAgent).mockResolvedValueOnce({
          status: "empty_transcript",
          transcript: "   ",
          actions: [],
          display_summary: "",
          display_subtitle: "",
        }),
    },
    {
      name: "no_integrations",
      id: "550e8400-e29b-41d4-a716-446655440511",
      expectedStatus: 409,
      setup: () =>
        vi.mocked(runCaptureAgent).mockResolvedValueOnce({
          status: "no_integrations",
          transcript: "hello",
          actions: [],
          display_summary: "",
          display_subtitle: "",
        }),
    },
    {
      name: "target_not_found",
      id: "550e8400-e29b-41d4-a716-446655440512",
      expectedStatus: 404,
      setup: () =>
        vi.mocked(runCaptureAgent).mockResolvedValueOnce({
          status: "target_not_found",
          transcript: "hello",
          actions: [],
          display_summary: "",
          display_subtitle: "",
        }),
    },
    {
      name: "ambiguous_target",
      id: "550e8400-e29b-41d4-a716-446655440513",
      expectedStatus: 409,
      setup: () =>
        vi.mocked(runCaptureAgent).mockResolvedValueOnce({
          status: "ambiguous_target",
          transcript: "hello",
          actions: [],
          display_summary: "",
          display_subtitle: "",
        }),
    },
    {
      name: "McpApprovalRequired thrown",
      id: "550e8400-e29b-41d4-a716-446655440514",
      expectedStatus: 409,
      setup: () =>
        vi.mocked(runCaptureAgent).mockRejectedValueOnce(
          new McpApprovalRequired({
            id: "550e8400-e29b-41d4-a716-446655440599",
            kind: "mcp_tool",
            source: "local_permission",
            service: "remote",
            connection_id: "conn-1",
            connection_name: "Remote",
            tool: "write",
            action_label: "Write",
            message: "Approval required",
            question: "Allow?",
            arguments_preview: "{}",
            redacted_arguments: {},
            allow_once: true,
          }),
        ),
    },
    {
      name: "result.failure defined",
      id: "550e8400-e29b-41d4-a716-446655440515",
      expectedStatus: 429,
      setup: () =>
        vi.mocked(runCaptureAgent).mockResolvedValueOnce({
          status: "ok",
          transcript: "hello",
          actions: [],
          display_summary: "",
          display_subtitle: "",
          failure: new UpstreamError(429, "gemini"),
        }),
    },
    {
      name: "whitespace transcript",
      id: "550e8400-e29b-41d4-a716-446655440516",
      expectedStatus: 201,
      setup: () =>
        vi.mocked(runCaptureAgent).mockResolvedValueOnce({
          status: "ok",
          transcript: "   \t\n  ",
          actions: [],
          display_summary: "ok",
          display_subtitle: "",
        }),
    },
    {
      name: "assistant-memory remember",
      id: "550e8400-e29b-41d4-a716-446655440517",
      expectedStatus: 201,
      setup: () =>
        vi.mocked(runCaptureAgent).mockResolvedValueOnce({
          status: "ok",
          transcript: "remember I like jasmine tea",
          actions: [
            {
              domain: "assistant-memory",
              op: "create",
              title: "Memory",
              external_id: "m1",
              detail: "User likes jasmine tea",
            },
          ],
          display_summary: "Saved",
          display_subtitle: "",
        }),
    },
    {
      name: "assistant-memory forget",
      id: "550e8400-e29b-41d4-a716-446655440518",
      expectedStatus: 201,
      setup: () =>
        vi.mocked(runCaptureAgent).mockResolvedValueOnce({
          status: "ok",
          transcript: "forget my tea preference",
          actions: [
            {
              domain: "assistant-memory",
              op: "delete",
              title: "Memory",
              external_id: "m1",
              detail: "User likes jasmine tea",
            },
          ],
          display_summary: "Forgotten",
          display_subtitle: "",
        }),
    },
  ];

  for (const tc of skipCases) {
    tc.setup();
    const res = await sendWithCtx({ ...body, client_capture_id: tc.id });
    expect(res.status, tc.name).toBe(tc.expectedStatus);
    expect(runBackgroundMemoryExtraction, tc.name).toHaveBeenCalledTimes(3);
  }

  // Background extraction failure never fails the capture response.
  const failBgId = "550e8400-e29b-41d4-a716-446655440520";
  vi.mocked(runBackgroundMemoryExtraction).mockResolvedValueOnce({
    outcome: "failed",
    savedCount: 0,
    skippedCount: 0,
    ambiguousCount: 0,
    errorCount: 1,
    indexed: false,
  });
  expect((await sendWithCtx({ ...body, client_capture_id: failBgId })).status).toBe(201);
  expect(runBackgroundMemoryExtraction).toHaveBeenCalledTimes(4);

  // Replay short-circuit via saved.response_json returned from claimCaptureState skips extraction.
  const savedReplayId = "550e8400-e29b-41d4-a716-446655440521";
  const savedFp = await sha256Hex(
    JSON.stringify([body.recorded_at, body.timezone, "text", body.transcript, ""]),
  );
  const savedPayload = {
    capture_id: "cap_saved_replay",
    client_capture_id: savedReplayId,
    transcript: "hello",
    actions: [],
    undo_available: "unavailable",
    confirmed_action_count: 0,
    outcome: "no_changes",
    display_summary: "Saved replay",
    display_subtitle: "",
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
                          capture_id: "cap_saved_replay",
                          fingerprint: savedFp,
                          search_nonreplayable: 0,
                          search_block_json: null,
                          response_json: JSON.stringify(savedPayload),
                          response_status: 200,
                          prompt_tokens: null,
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
    const savedReplay = await sendWithCtx({ ...body, client_capture_id: savedReplayId });
    expect(savedReplay.status).toBe(200);
    expect(await savedReplay.json()).toEqual(savedPayload);
    expect(runBackgroundMemoryExtraction).toHaveBeenCalledTimes(4);
  } finally {
    env.DB = originalDb;
  }

  // Follow-up whose conversation was deleted mid-flight (404 context_not_found) skips extraction.
  const rootDelId = "550e8400-e29b-41d4-a716-446655440530";
  const followDelId = "550e8400-e29b-41d4-a716-446655440531";
  const followDelWithActionId = "550e8400-e29b-41d4-a716-446655440532";
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok",
    transcript: "Root question",
    actions: [],
    display_summary: "Answer",
    display_subtitle: "",
    answer: "Root answer",
  });
  expect((await sendWithCtx({ ...body, client_capture_id: rootDelId })).status).toBe(201);
  expect(runBackgroundMemoryExtraction).toHaveBeenCalledTimes(5);

  vi.mocked(runCaptureAgent).mockImplementationOnce(async () => {
    await deleteConversation(db, "alice", rootDelId, new Date().toISOString());
    return {
      status: "ok",
      transcript: "Follow up after delete",
      actions: [],
      display_summary: "Answer",
      display_subtitle: "",
      answer: "Should return 404",
    };
  });
  const deleted404 = await sendWithCtx({
    ...body,
    client_capture_id: followDelId,
    previous_client_capture_id: rootDelId,
    transcript: "Follow up after delete",
  });
  expect(deleted404.status).toBe(404);
  expect(await deleted404.json()).toMatchObject({ error: "context_not_found" });
  expect(runBackgroundMemoryExtraction).toHaveBeenCalledTimes(5);

  // Follow-up with mcp_actions whose conversation was deleted mid-flight sets threadDeleted and skips extraction.
  const rootDelActionId = "550e8400-e29b-41d4-a716-446655440533";
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok",
    transcript: "Root question 2",
    actions: [],
    display_summary: "Answer",
    display_subtitle: "",
    answer: "Root answer 2",
  });
  expect((await sendWithCtx({ ...body, client_capture_id: rootDelActionId })).status).toBe(201);
  expect(runBackgroundMemoryExtraction).toHaveBeenCalledTimes(6);

  vi.mocked(runCaptureAgent).mockImplementationOnce(async () => {
    await deleteConversation(db, "alice", rootDelActionId, new Date().toISOString());
    return {
      status: "ok",
      transcript: "Follow up with action after delete",
      actions: [],
      mcpActions: [
        {
          invocationId: "inv-del-1",
          connectionId: "conn-1",
          connectionName: "Remote",
          toolName: "write",
          isReadOnly: false,
          isError: false,
          summary: "Write confirmed",
          truncated: false,
          undoAvailable: false,
        },
      ],
      display_summary: "Done",
      display_subtitle: "",
    };
  });
  const deletedWithAction = await sendWithCtx({
    ...body,
    client_capture_id: followDelWithActionId,
    previous_client_capture_id: rootDelActionId,
    transcript: "Follow up with action after delete",
  });
  expect(deletedWithAction.status).toBe(201);
  expect(runBackgroundMemoryExtraction).toHaveBeenCalledTimes(6);
});
