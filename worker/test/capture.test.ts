import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { sha256Hex } from "../src/auth";
import { mockKv } from "./helpers/mockKv";
import type { Env } from "../src/types/env";
import { runCaptureAgent } from "../src/agent";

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
  env = { PIPELINE_KV: mockKv(), AUTH_SETUP_SECRET: "secret" } as Env;
  await env.PIPELINE_KV.put(
    `apikey:${await sha256Hex("token")}`,
    JSON.stringify({ userId: "alice", active: true }),
  );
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
it("provisions a hashed key that immediately authenticates", async () => {
  const response = await app.request(
    "/admin/keys",
    {
      method: "POST",
      headers: {
        "X-Admin-Secret": "secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_id: "bob" }),
    },
    env,
  );
  expect(response.status).toBe(201);
  const key = ((await response.json()) as { api_key: string }).api_key;
  expect(
    await env.PIPELINE_KV.get(`apikey:${await sha256Hex(key)}`),
  ).not.toContain(key);
  expect((await post(body, { Authorization: `Bearer ${key}` })).status).toBe(
    201,
  );
  expect((await post(body, { Authorization: "Bearer unknown" })).status).toBe(
    401,
  );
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
  "compensates mutations when %s persistence fails",
  async (failedKey) => {
    const undo = await import("../src/undo");
    const revert = vi.spyOn(undo, "revertEntries").mockResolvedValue();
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
    vi.spyOn(env.PIPELINE_KV, "put").mockImplementation(
      async (key, value, options) => {
        if (key.startsWith(`${failedKey}:`)) throw new Error("storage secret");
        return originalPut(key, value, options);
      },
    );
    const response = await post();
    expect(response.status).toBe(502);
    expect(revert).toHaveBeenCalledWith(env, "alice", entries);
    expect(JSON.stringify(await response.json())).not.toContain(
      "storage secret",
    );
  },
);
