import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { sha256Hex } from "../src/auth";
import {
  admitCaptureWork,
  claimCaptureState,
  claimStopFinalizationLease,
  getCaptureState,
  isCaptureStopRequested,
  releaseCaptureLease,
  requestCaptureStop,
  saveCaptureResponse,
  saveCaptureStoppedTranscript,
} from "../src/db";
import { deleteConversation, getConversation, saveHistoryTurn } from "../src/history";
import { STOPPED_DISPLAY_SUMMARY, type CaptureResponse } from "../src/types/capture";
import type { Env } from "../src/types/env";
import { runCaptureAgent } from "../src/agent";
import { createMockD1, resetMockD1 } from "./helpers/mockD1";
import { installTimingSafeEqualShim } from "./helpers/timingSafeEqual";

vi.mock("../src/agent", () => ({ runCaptureAgent: vi.fn() }));

const capId = "770e8400-e29b-41d4-a716-446655440000";
const capId2 = "770e8400-e29b-41d4-a716-446655440001";
const capId3 = "770e8400-e29b-41d4-a716-446655440002";

const baseBody = {
  transcript: "Tell me a story",
  recorded_at: "2026-12-26T04:00:00Z",
  timezone: "UTC",
  client_capture_id: capId,
};

let db: D1Database;
let dispose: () => Promise<void>;
let env: Env;
let restoreTimingSafeEqual: (() => void) | undefined;

const postCapture = (
  payload: Record<string, unknown> = baseBody,
  token = "alice-token",
  headers: Record<string, string> = {},
) => {
  const id = String(payload.client_capture_id ?? capId);
  return app.request(
    "/v1/capture",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": id,
        ...headers,
      },
      body: JSON.stringify(payload),
    },
    env,
  );
};

const postStop = (
  body: unknown,
  token: string | null = "alice-token",
  headers: Record<string, string> = {},
) =>
  app.request(
    "/v1/capture/stop",
    {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    env,
  );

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

const extractionCount = async (userId = "alice") =>
  (
    await db
      .prepare("SELECT count(*) AS n FROM outbox WHERE user_id = ? AND job_type = 'memory.extract'")
      .bind(userId)
      .first<{ n: number }>()
  )!.n;

const turnCount = async (userId = "alice", clientCaptureId = capId) =>
  (
    await db
      .prepare("SELECT count(*) AS n FROM conversation_turns WHERE user_id = ? AND client_capture_id = ?")
      .bind(userId, clientCaptureId)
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
    .prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('bob','sub_bob','2026','2026')")
    .run();
  await db
    .prepare("INSERT INTO devices(id,user_id,label,token_hash,created_at) VALUES('d_alice','alice','watch',?,'2026')")
    .bind(await sha256Hex("alice-token"))
    .run();
  await db
    .prepare("INSERT INTO devices(id,user_id,label,token_hash,created_at) VALUES('d_bob','bob','watch',?,'2026')")
    .bind(await sha256Hex("bob-token"))
    .run();
  env = {
    DB: db,
    GEMINI_MODEL: "test",
    GEMINI_API_KEY: "key",
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "csecret",
  };
  vi.mocked(runCaptureAgent).mockReset().mockResolvedValue({
    status: "ok",
    transcript: "Tell me a story",
    answer: "Once upon a time",
    actions: [],
    display_summary: "Story",
    display_subtitle: "",
  });
  restoreTimingSafeEqual = installTimingSafeEqualShim();
});

afterEach(() => {
  restoreTimingSafeEqual?.();
  restoreTimingSafeEqual = undefined;
  vi.restoreAllMocks();
});

describe("WKR-070 durable Stop request and completion race", () => {
  it("requires valid watch authentication and rejects invalid payloads", async () => {
    expect((await postStop({ client_capture_id: capId }, null)).status).toBe(401);
    expect((await postStop({ client_capture_id: capId }, "bad-token")).status).toBe(401);

    for (const [body, headers] of [
      [{ client_capture_id: "not-a-uuid" }, {}],
      [{ client_capture_id: 123 }, {}],
      [{}, {}],
      [[capId], {}],
      ["{broken", {}],
      [JSON.stringify({ client_capture_id: capId, pad: "x".repeat(5000) }), {}],
      [{ client_capture_id: capId }, { "Content-Type": "text/plain" }],
    ] as const) {
      const res = await postStop(body, "alice-token", headers);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_request", display_summary: "Invalid request" });
    }
  });

  it("handles early Stop before upload, prevents later JSON/SSE/audio execution, and is idempotent", async () => {
    const firstStop = await postStop({ client_capture_id: capId });
    expect(firstStop.status).toBe(200);
    const stoppedBody = (await firstStop.json()) as CaptureResponse;
    expect(stoppedBody).toMatchObject({
      client_capture_id: capId,
      transcript: "",
      actions: [],
      outcome: "stopped",
      confirmed_action_count: 0,
      undo_available: "unavailable",
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });
    expect(stoppedBody.capture_id).toMatch(/^cap_/);

    // Duplicate Stop / lost acknowledgment retry returns the exact same authoritative terminal outcome.
    const secondStop = await postStop({ client_capture_id: capId });
    expect(secondStop.status).toBe(200);
    expect(await secondStop.json()).toEqual(stoppedBody);

    // Later JSON upload with any fingerprint must NOT run Gemini or return 400.
    const lateJson = await postCapture(baseBody);
    expect(lateJson.status).toBe(200);
    expect(await lateJson.json()).toEqual(stoppedBody);

    // Later SSE upload returns a single result event with stopped outcome.
    const lateSse = await postCapture(
      { ...baseBody, transcript: "Different text" },
      "alice-token",
      { Accept: "text/event-stream" },
    );
    expect(lateSse.status).toBe(200);
    expect(parseSseFrames(await lateSse.text())).toEqual([
      { event: "result", data: stoppedBody },
    ]);

    // Later multipart audio upload also returns stopped outcome without running Gemini.
    const form = new FormData();
    form.set("audio", new File([new Uint8Array([1, 2, 3])], "clip.m4a", { type: "audio/mp4" }));
    form.set("recorded_at", baseBody.recorded_at);
    form.set("timezone", baseBody.timezone);
    form.set("client_capture_id", capId);
    const lateAudio = await app.request(
      "/v1/capture",
      {
        method: "POST",
        headers: { Authorization: "Bearer alice-token", "Idempotency-Key": capId },
        body: form,
      },
      env,
    );
    expect(lateAudio.status).toBe(200);
    expect(await lateAudio.json()).toEqual(stoppedBody);
    expect(runCaptureAgent).not.toHaveBeenCalled();
    expect(await extractionCount()).toBe(0);
    expect(await turnCount()).toBe(0);
  });

  it("settles an unsettled early-stop tombstone on later POST /v1/capture without running Gemini", async () => {
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    await requestCaptureStop(db, {
      userId: "alice",
      clientCaptureId: capId,
      captureId: "cap_tombstone",
      nowIso,
      expiresAt,
    });
    const res = await postCapture(baseBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      capture_id: "cap_tombstone",
      client_capture_id: capId,
      outcome: "stopped",
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });
    expect(runCaptureAgent).not.toHaveBeenCalled();
  });

  it("returns 202 while active in the same isolate, then settles stopped without extraction outbox rows", async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => { entered = r; });
    const blocked = new Promise<void>((r) => { release = r; });
    vi.mocked(runCaptureAgent).mockImplementationOnce(async () => {
      entered();
      await blocked;
      return {
        status: "ok",
        transcript: "Stop me please",
        answer: "Should never be saved",
        actions: [],
        display_summary: "Done",
        display_subtitle: "",
      };
    });

    const capturePromise = postCapture(baseBody);
    await started;

    // First and repeated Stop calls during active run return 202 (not 409).
    const stop1 = await postStop({ client_capture_id: capId });
    expect(stop1.status).toBe(202);
    expect(await stop1.json()).toEqual({ status: "stopping", client_capture_id: capId });

    const stop2 = await postStop({ client_capture_id: capId });
    expect(stop2.status).toBe(202);
    expect(await stop2.json()).toEqual({ status: "stopping", client_capture_id: capId });

    release();
    const captureRes = await capturePromise;
    expect(captureRes.status).toBe(200);
    const captureBody = (await captureRes.json()) as CaptureResponse;
    expect(captureBody).toMatchObject({
      client_capture_id: capId,
      transcript: "Stop me please",
      outcome: "stopped",
      actions: [],
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });
    expect(captureBody.answer).toBeUndefined();
    expect(captureBody.conversation_id).toBe(capId);

    // Subsequent Stop retrieves the exact authoritative terminal result.
    const finalStop = await postStop({ client_capture_id: capId });
    expect(finalStop.status).toBe(200);
    expect(await finalStop.json()).toEqual(captureBody);

    expect(await turnCount()).toBe(1);
    expect(await extractionCount()).toBe(0);
    const convo = await getConversation(db, "alice", capId);
    expect(convo?.turns).toHaveLength(1);
    expect(convo?.turns[0]).toMatchObject({
      client_capture_id: capId,
      question: "Stop me please",
      answer: null,
      outcome: "stopped",
    });
  });

  it("isolates Stop requests across users", async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => { entered = r; });
    const blocked = new Promise<void>((r) => { release = r; });
    vi.mocked(runCaptureAgent).mockImplementationOnce(async () => {
      entered();
      await blocked;
      return {
        status: "ok",
        transcript: "Alice secret",
        answer: "Alice answer",
        actions: [],
        display_summary: "Answer",
        display_subtitle: "",
      };
    });

    const aliceCapture = postCapture(baseBody, "alice-token");
    await started;

    // Bob stops the same UUID under Bob's own account.
    const bobStop = await postStop({ client_capture_id: capId }, "bob-token");
    expect(bobStop.status).toBe(200);
    expect(await bobStop.json()).toMatchObject({
      client_capture_id: capId,
      outcome: "stopped",
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });

    // Alice's capture is completely unaffected and completes normally.
    expect(await isCaptureStopRequested(db, "alice", capId)).toBe(false);
    release();
    const aliceRes = await aliceCapture;
    expect(aliceRes.status).toBe(201);
    expect(await aliceRes.json()).toMatchObject({
      client_capture_id: capId,
      answer: "Alice answer",
      outcome: "answer",
    });
    expect(await isCaptureStopRequested(db, "alice", capId)).toBe(false);
  });

  it("lets completed captures (history, non-history, grounded) win over late Stop", async () => {
    // 1. History capture
    const capRes = await postCapture(baseBody);
    expect(capRes.status).toBe(201);
    const completed = (await capRes.json()) as CaptureResponse;

    const lateStop = await postStop({ client_capture_id: capId });
    expect(lateStop.status).toBe(200);
    expect(await lateStop.json()).toEqual(completed);
    expect(await isCaptureStopRequested(db, "alice", capId)).toBe(false);

    // 2. Non-history capture
    vi.mocked(runCaptureAgent).mockResolvedValueOnce({
      status: "ok",
      transcript: "hi",
      actions: [],
      display_summary: "No changes",
      display_subtitle: "",
    });
    const nonHistoryRes = await postCapture({ ...baseBody, client_capture_id: capId2 });
    expect(nonHistoryRes.status).toBe(201);
    const nonHistoryCompleted = (await nonHistoryRes.json()) as CaptureResponse;
    const lateStop2 = await postStop({ client_capture_id: capId2 });
    expect(lateStop2.status).toBe(200);
    expect(await lateStop2.json()).toEqual(nonHistoryCompleted);
    expect(await isCaptureStopRequested(db, "alice", capId2)).toBe(false);

    // 3. Grounded non-history capture (response_json IS NULL, search_block_json IS NOT NULL)
    vi.mocked(runCaptureAgent).mockResolvedValueOnce({
      status: "ok",
      transcript: "weather?",
      actions: [],
      search_used: true,
      search_source_count: 2,
      display_summary: "Grounded",
      display_subtitle: "",
    });
    const groundedRes = await postCapture({ ...baseBody, client_capture_id: capId3 });
    expect(groundedRes.status).toBe(201);
    const lateStop3 = await postStop({ client_capture_id: capId3 });
    expect(lateStop3.status).toBe(409);
    expect(await lateStop3.json()).toMatchObject({ error: "search_replay_unavailable" });
    expect(await isCaptureStopRequested(db, "alice", capId3)).toBe(false);
  });

  it("serializes completion race and prevents stale lease holders from writing history or responses", async () => {
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const leaseUntil = new Date(Date.now() + 60_000).toISOString();

    const { claimed } = await claimCaptureState(db, {
      userId: "alice",
      clientCaptureId: capId,
      captureId: "cap_race",
      fingerprint: "fp1",
      leaseToken: "lease-1",
      leaseUntil,
      nowIso,
      expiresAt,
    });
    expect(claimed).toBe(true);
    expect(await admitCaptureWork(db, "alice", capId, "lease-1")).toBe(true);
    expect(await admitCaptureWork(db, "alice", capId, "wrong-lease")).toBe(false);

    // Stop requested while lease-1 is active.
    await requestCaptureStop(db, {
      userId: "alice",
      clientCaptureId: capId,
      captureId: "cap_ignored",
      nowIso,
      expiresAt,
    });
    expect(await admitCaptureWork(db, "alice", capId, "lease-1")).toBe(false);
    expect(await isCaptureStopRequested(db, "alice", capId)).toBe(true);

    // Completion attempt by lease-1 with requireNotStopped=true must fail and leave no rows.
    const stored = await saveHistoryTurn(db, {
      userId: "alice",
      clientCaptureId: capId,
      question: "Race Q",
      answer: "Race A",
      createdAt: nowIso,
      actions: [],
      responseJson: JSON.stringify({ capture_id: "cap_race", client_capture_id: capId, transcript: "Race Q", actions: [], answer: "Race A", display_summary: "Race", display_subtitle: "" }),
      extract: true,
      leaseToken: "lease-1",
      requireNotStopped: true,
    });
    expect(stored).toBeNull();
    expect(await turnCount()).toBe(0);
    expect(await extractionCount()).toBe(0);
    expect(await db.prepare("SELECT 1 FROM conversations WHERE user_id='alice' AND conversation_id=?").bind(capId).first()).toBeNull();

    const savedResp = await saveCaptureResponse(db, {
      userId: "alice",
      clientCaptureId: capId,
      responseJson: JSON.stringify({ outcome: "completed" }),
      responseStatus: 200,
      expiresAt,
      extractionTranscript: "Race Q",
      leaseToken: "lease-1",
      requireNotStopped: true,
    });
    expect(savedResp).toBe(false);
    expect(await extractionCount()).toBe(0);

    // claimCaptureState must NOT overwrite a stop-requested row even if lease expired.
    await db
      .prepare("UPDATE capture_state SET in_flight_until = '2000-01-01T00:00:00.000Z' WHERE user_id = 'alice' AND client_capture_id = ?")
      .bind(capId)
      .run();
    const reclaim = await claimCaptureState(db, {
      userId: "alice",
      clientCaptureId: capId,
      captureId: "cap_new",
      fingerprint: "fp1",
      leaseToken: "lease-2",
      leaseUntil,
      nowIso,
      expiresAt,
    });
    expect(reclaim.claimed).toBe(false);
    expect(reclaim.row.capture_id).toBe("cap_race");
    expect(reclaim.row.stop_requested_at).toBeTruthy();

    // First non-blank transcript wins under the active stop finalization lease.
    const claimedStop = await claimStopFinalizationLease(db, {
      userId: "alice",
      clientCaptureId: capId,
      leaseToken: "stop-lease",
      leaseUntil,
      nowIso,
      expiresAt,
    });
    expect(claimedStop?.lease_token).toBe("stop-lease");
    expect(await saveCaptureStoppedTranscript(db, "alice", capId, "   ", "stop-lease")).toBe(false);
    expect(await saveCaptureStoppedTranscript(db, "alice", capId, "First", "wrong-lease")).toBe(false);
    expect(await saveCaptureStoppedTranscript(db, "alice", capId, "First", "stop-lease")).toBe(true);
    expect(await saveCaptureStoppedTranscript(db, "alice", capId, "Second", "stop-lease")).toBe(false);

    // Stale lease-1 releasing does not clear stop-lease.
    await releaseCaptureLease(db, "alice", capId, "lease-1");
    expect((await getCaptureState(db, "alice", capId, nowIso))?.lease_token).toBe("stop-lease");
  });

  it("recovers expired leases cleanly under concurrent Stop requests with no duplicate rows", async () => {
    const expiredIso = "2000-01-01T00:00:00.000Z";
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    await claimCaptureState(db, {
      userId: "alice",
      clientCaptureId: capId,
      captureId: "cap_expired",
      fingerprint: "fp-exp",
      leaseToken: "dead-lease",
      leaseUntil: expiredIso,
      nowIso,
      expiresAt,
    });
    await saveCaptureStoppedTranscript(db, "alice", capId, "Partial utterance", "dead-lease");

    const [r1, r2] = await Promise.all([
      postStop({ client_capture_id: capId }),
      postStop({ client_capture_id: capId }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses.every((s) => s === 200 || s === 202)).toBe(true);
    expect(statuses).toContain(200);

    const settledRes = await postStop({ client_capture_id: capId });
    expect(settledRes.status).toBe(200);
    const settled = (await settledRes.json()) as CaptureResponse;
    expect(settled).toMatchObject({
      capture_id: "cap_expired",
      client_capture_id: capId,
      transcript: "Partial utterance",
      outcome: "stopped",
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });
    expect(runCaptureAgent).not.toHaveBeenCalled();
    expect(await turnCount()).toBe(1);
    expect(await extractionCount()).toBe(0);
  });

  it("preserves previous_client_capture_id / conversation_id link when a follow-up is stopped", async () => {
    // Seed first turn in conversation capId.
    const t1 = await postCapture(baseBody);
    expect(t1.status).toBe(201);

    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => { entered = r; });
    const blocked = new Promise<void>((r) => { release = r; });
    vi.mocked(runCaptureAgent).mockImplementationOnce(async () => {
      entered();
      await blocked;
      return {
        status: "ok",
        transcript: "Follow up question",
        answer: "Should not be stored",
        actions: [],
        display_summary: "Follow up",
        display_subtitle: "",
      };
    });

    const t2Promise = postCapture({
      ...baseBody,
      client_capture_id: capId2,
      previous_client_capture_id: capId,
      transcript: "Follow up question",
    });
    await started;

    const midRow = await getCaptureState(db, "alice", capId2, new Date().toISOString());
    expect(midRow?.previous_client_capture_id).toBe(capId);

    expect((await postStop({ client_capture_id: capId2 })).status).toBe(202);
    release();
    const t2Res = await t2Promise;
    expect(t2Res.status).toBe(200);
    expect(await t2Res.json()).toMatchObject({
      client_capture_id: capId2,
      conversation_id: capId,
      transcript: "Follow up question",
      outcome: "stopped",
      display_summary: STOPPED_DISPLAY_SUMMARY,
    });

    const convo = await getConversation(db, "alice", capId);
    expect(convo?.turns.map((t) => ({ id: t.client_capture_id, outcome: t.outcome }))).toEqual([
      { id: capId, outcome: "answer" },
      { id: capId2, outcome: "stopped" },
    ]);

    // claimCaptureState preserves previous_client_capture_id across lease takeover.
    const future = new Date(Date.now() + 60_000).toISOString();
    const past = "2000-01-01T00:00:00.000Z";
    await claimCaptureState(db, {
      userId: "alice",
      clientCaptureId: capId3,
      captureId: "cap_link",
      fingerprint: "fp-link",
      previousClientCaptureId: capId,
      leaseToken: "l1",
      leaseUntil: past,
      nowIso: new Date().toISOString(),
      expiresAt: future,
    });
    const taken = await claimCaptureState(db, {
      userId: "alice",
      clientCaptureId: capId3,
      captureId: "cap_link_ignored",
      fingerprint: "fp-link",
      previousClientCaptureId: null,
      leaseToken: "l2",
      leaseUntil: future,
      nowIso: new Date().toISOString(),
      expiresAt: future,
    });
    expect(taken.claimed).toBe(true);
    expect(taken.row.previous_client_capture_id).toBe(capId);
  });

  it("returns 404 context_not_found for deleted conversations and never resurrects them", async () => {
    expect((await postCapture(baseBody)).status).toBe(201);
    expect(await deleteConversation(db, "alice", capId, new Date().toISOString())).toBe(true);

    const stopRes = await postStop({ client_capture_id: capId });
    expect(stopRes.status).toBe(404);
    expect(await stopRes.json()).toEqual({
      error: "context_not_found",
      display_summary: "Conversation unavailable",
    });
    expect(await getConversation(db, "alice", capId)).toBeNull();
    expect(await turnCount()).toBe(0);
  });

  it("respects outbox retention rules when pruning expired capture_state rows during Stop", async () => {
    const expiredId = "770e8400-e29b-41d4-a716-4466554400aa";
    const retainedId = "770e8400-e29b-41d4-a716-4466554400bb";
    await db
      .prepare(
        `INSERT INTO capture_state(user_id,client_capture_id,capture_id,fingerprint,created_at,expires_at)
         VALUES('alice',?,'cap_exp','fp','2000','2000')`,
      )
      .bind(expiredId)
      .run();
    await db
      .prepare(
        `INSERT INTO capture_state(user_id,client_capture_id,capture_id,fingerprint,created_at,expires_at)
         VALUES('alice',?,'cap_ret','fp','2000','2000')`,
      )
      .bind(retainedId)
      .run();
    await db
      .prepare(
        `INSERT INTO outbox(job_id,user_id,job_type,dedupe_key,payload_json,status,created_at,updated_at)
         VALUES('job-1','alice','memory.extract',?,'{"captureId":"x"}','pending',1,1)`,
      )
      .bind(retainedId)
      .run();

    await postStop({ client_capture_id: capId });
    expect(
      await db.prepare("SELECT 1 FROM capture_state WHERE user_id='alice' AND client_capture_id=?").bind(expiredId).first(),
    ).toBeNull();
    expect(
      await db.prepare("SELECT 1 FROM capture_state WHERE user_id='alice' AND client_capture_id=?").bind(retainedId).first(),
    ).toBeTruthy();
  });
});
