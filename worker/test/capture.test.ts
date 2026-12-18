import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { mockDeviceAuth } from "./helpers/mockDeviceAuth";
import { mockKv } from "./helpers/mockKv";
import type { Env } from "../src/types/env";
import { runCaptureAgent } from "../src/agent";
import { McpExecutionError } from "../src/integrations/dispatcher";

vi.mock("../src/agent", () => ({ runCaptureAgent: vi.fn() }));
const id = "550e8400-e29b-41d4-a716-446655440000";
const body = {
  transcript: "hello",
  recorded_at: "2026-12-15T17:33:00-05:00",
  timezone: "America/New_York",
  client_capture_id: id,
};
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
beforeEach(async () => {
  const devices = mockDeviceAuth();
  env = { PIPELINE_KV: mockKv(), DB: devices.db } as Env;
  await devices.add("token", "alice");
  vi.mocked(runCaptureAgent)
    .mockReset()
    .mockResolvedValue({
      status: "ok",
      transcript: "hello",
      actions: [],
      undoEntries: [],
      display_summary: "s".repeat(90),
      display_subtitle: "t".repeat(60),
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
it("rejects removed administrative routes and unknown credentials", async () => {
  for (const [method, path] of [["POST", "/admin/keys"], ["POST", "/admin/migrate-owner"], ["GET", "/auth/login"], ["GET", "/auth/callback"], ["POST", "/setup/google/connect"], ["GET", "/setup/google/callback"]] as const) {
    expect((await app.request(path, { method }, env)).status).toBe(404);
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
it("creates bounded displays and caches per user with 24 hour snapshots", async () => {
  const put = vi.spyOn(env.PIPELINE_KV, "put");
  const first = await post();
  expect(first.status).toBe(201);
  const result = (await first.json()) as {
    capture_id: string;
    display_summary: string;
    display_subtitle: string;
  };
  expect(result.display_summary.length).toBeLessThanOrEqual(48);
  expect(result.display_subtitle.length).toBeLessThanOrEqual(32);
  expect(put).toHaveBeenCalledWith(`undo:alice:${result.capture_id}`, "[]", {
    expirationTtl: 86400,
  });
  expect(put).toHaveBeenCalledWith(`idem:alice:${id}`, expect.any(String), {
    expirationTtl: 86400,
  });
  expect(await (await post()).json()).toEqual(result);
  expect((await post()).status).toBe(200);
  expect(runCaptureAgent).toHaveBeenCalledTimes(1);
});

it("classifies generic reads, errors, and confirmed writes separately for Undo metadata", async () => {
  const summary = {
    invocationId: "inv-1", connectionId: "conn-1", connectionName: "Remote",
    toolName: "lookup", isReadOnly: true, isError: false, summary: "Read completed",
    truncated: false, undoAvailable: false as const,
  };
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok", transcript: "hello", actions: [], undoEntries: [], mcpActions: [summary],
    display_summary: "Read completed", display_subtitle: "",
  });
  const readResponse = await post(body, { "Idempotency-Key": id });
  expect(await readResponse.json()).toMatchObject({ undo_available: "unavailable", mcp_actions: [{ isReadOnly: true, isError: false }] });
  const readCaptureId = (await env.PIPELINE_KV.get<{ capture_id: string }>(`idem:alice:${id}`, "json"))!.capture_id;
  expect(await env.PIPELINE_KV.get(`undo-meta:alice:${readCaptureId}`, "json")).toMatchObject({ irreversible_count: 0 });

  const errorId = "550e8400-e29b-41d4-a716-446655440001";
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok", transcript: "hello", actions: [], undoEntries: [],
    mcpActions: [{ ...summary, invocationId: "inv-2", isReadOnly: false, isError: true, summary: "Remote rejected" }],
    display_summary: "Remote rejected", display_subtitle: "",
  });
  expect(await (await post({ ...body, client_capture_id: errorId }, { "Idempotency-Key": errorId })).json()).toMatchObject({ undo_available: "unavailable", outcome: "failed", confirmed_action_count: 0, mcp_actions: [{ isError: true }] });

  const writeId = "550e8400-e29b-41d4-a716-446655440002";
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: "ok", transcript: "hello", actions: [], undoEntries: [],
    mcpActions: [{ ...summary, invocationId: "inv-3", isReadOnly: false, summary: "Remote write confirmed" }],
    display_summary: "Remote write confirmed", display_subtitle: "",
  });
  const writeResponse = await post({ ...body, client_capture_id: writeId }, { "Idempotency-Key": writeId });
  const writeResult = await writeResponse.json() as { capture_id: string; undo_available: string };
  expect(writeResult.undo_available).toBe("unavailable");
  expect(await env.PIPELINE_KV.get(`undo-meta:alice:${writeResult.capture_id}`, "json")).toMatchObject({ irreversible_count: 1 });
});
it("keeps a partial capture awaiting connection authorization resumable under its original ID", async () => {
  const summary = { invocationId: "inv-1", connectionId: "conn-1", connectionName: "Remote", toolName: "write", isReadOnly: false, isError: false, summary: "Write confirmed", truncated: false, undoAvailable: false as const };
  const result = { status: "ok" as const, transcript: "hello", actions: [], undoEntries: [], mcpActions: [summary], display_summary: "Done", display_subtitle: "" };
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({ ...result, failure: new McpExecutionError("connection_authorization_required", "Reconnect another server", { connectionId: "conn-2", connectionName: "Second" }) }).mockResolvedValueOnce(result);
  const pending = await post();
  expect(pending.status).toBe(403);
  const pendingBody = await pending.json() as { capture_id: string };
  expect(pendingBody).toMatchObject({ error: "connection_authorization_required", outcome: "partial", irreversible_count: 1 });
  expect(await env.PIPELINE_KV.get(`idem:alice:${id}`)).toBeNull();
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
    undoEntries: [],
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
it("maps storage failures to 502", async () => {
  vi.spyOn(env.PIPELINE_KV, "get").mockRejectedValueOnce(new Error("secret"));
  const response = await post();
  expect(response.status).toBe(502);
  expect(JSON.stringify(await response.json())).not.toContain("secret");
});

it("rejects an in-flight duplicate and serves its later retry from cache", async () => {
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
    undoEntries: [],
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

it.each(["undo", "idem"])(
  "retries capture result storage when %s persistence fails",
  async (failedKey) => {
    const entries = [
      {
        domain: "tasks" as const,
        op: "create" as const,
        external_id: "task",
        container_id: "list",
        before_snapshot: null,
        undone: false,
      },
    ];
    vi.mocked(runCaptureAgent).mockResolvedValue({
      status: "ok",
      transcript: "hello",
      actions: [],
      undoEntries: entries,
      display_summary: "ok",
      display_subtitle: "ok",
    });
    const originalPut = env.PIPELINE_KV.put.bind(env.PIPELINE_KV);
    let fail = true;
    vi.spyOn(env.PIPELINE_KV, "put").mockImplementation(
      async (key, value, options) => {
        if (fail && key.startsWith(`${failedKey}:`)) {
          fail = false;
          throw new Error("storage secret");
        }
        return originalPut(key, value, options);
      },
    );
    const response = await post();
    expect(response.status).toBe(502);
    expect((await post()).status).toBe(201);
    expect(JSON.stringify(await response.json())).not.toContain(
      "storage secret",
    );
  },
);

it("preserves full answers and bounded follow-up context across retries", async () => {
  const answer = "Long answer. ".repeat(30);
  vi.mocked(runCaptureAgent).mockResolvedValue({ status: "ok", transcript: "question", actions: [], undoEntries: [], display_summary: "Answer", display_subtitle: "", answer });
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
  await post();
  const otherId = "550e8400-e29b-41d4-a716-446655440002";
  const missing = "550e8400-e29b-41d4-a716-446655440003";
  expect((await post({ ...body, client_capture_id: otherId, previous_client_capture_id: missing }, { "Idempotency-Key": otherId })).status).toBe(404);
  const devices = mockDeviceAuth();
  await devices.add("bob-token", "bob");
  env.DB = devices.db;
  expect((await post({ ...body, client_capture_id: otherId, previous_client_capture_id: id }, { Authorization: "Bearer bob-token", "Idempotency-Key": otherId })).status).toBe(404);
  await devices.add("token", "alice");
  const form = new FormData();
  form.set("audio", new File(["a"], "a.m4a", { type: "audio/mp4" }));
  form.set("recorded_at", body.recorded_at);
  form.set("timezone", body.timezone);
  form.set("client_capture_id", "550e8400-e29b-41d4-a716-446655440004");
  form.set("previous_client_capture_id", id);
  expect((await app.request("/v1/capture", { method: "POST", headers: { Authorization: "Bearer token", "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440004" }, body: form }, env)).status).toBe(201);
});

it("limits a chain of follow-ups to four recent exchanges", async () => {
  let previous = id;
  expect((await post()).status).toBe(201);
  for (let n = 1; n <= 5; n++) {
    const next = `550e8400-e29b-41d4-a716-44665544001${n}`;
    expect((await post({ ...body, client_capture_id: next, previous_client_capture_id: previous }, { "Idempotency-Key": next })).status).toBe(201);
    previous = next;
  }
  expect(vi.mocked(runCaptureAgent).mock.calls[5]?.[2].context).toHaveLength(8);
});

it("returns live search attribution without persisting grounded content", async () => {
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({ status: "ok", transcript: "question", actions: [], undoEntries: [], display_summary: "Answer", display_subtitle: "", answer: "grounded answer", search_used: true, search_source_count: 2, search_suggestions_html: "<div>suggestion</div>" });
  const response = await post();
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ answer: "grounded answer", search_used: true, search_source_count: 2, search_suggestions_html: "<div>suggestion</div>" });
  expect(await env.PIPELINE_KV.get(`idem:alice:${id}`)).toBeNull();
  expect(await env.PIPELINE_KV.get(`context:alice:${id}`)).toBeNull();
  const retry = await post();
  expect(retry.status).toBe(409);
  expect(await retry.json()).toMatchObject({ error: "search_replay_unavailable", actions: [] });
  expect(runCaptureAgent).toHaveBeenCalledOnce();
});
