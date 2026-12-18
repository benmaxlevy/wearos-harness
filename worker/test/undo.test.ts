import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from "vitest";
import { executeUndo } from "../src/undo";
import { app } from "../src/index";
import { sha256Hex } from "../src/auth";
import { createMockD1 } from "./helpers/mockD1";
import { ensureTestUser, seedGoogleMcpConnection, TEST_INTEGRATION_KEY } from "./helpers/mockGoogleConnections";
import { mockKv } from "./helpers/mockKv";
import type { Env } from "../src/types/env";
import type { UndoEntry } from "../src/types/sinks";
import { revertTaskEntry } from "../src/sinks/googleTasks";
import { revertEventEntry } from "../src/sinks/googleCalendar";
import { McpApprovalRequired } from "../src/integrations/dispatcher";

vi.mock("../src/sinks/googleTasks", () => ({ revertTaskEntry: vi.fn() }));
vi.mock("../src/sinks/googleCalendar", () => ({ revertEventEntry: vi.fn() }));

let db: D1Database;
let dispose: () => Promise<void>;
let env: Env;
let entries: UndoEntry[];
let tasksConnId: string;
let calConnId: string;

beforeAll(async () => {
  ({ db, dispose } = await createMockD1());
  await ensureTestUser(db, "alice");
  await ensureTestUser(db, "bob");
});

afterAll(async () => {
  await dispose?.();
});

beforeEach(async () => {
  vi.clearAllMocks();
  env = {
    PIPELINE_KV: mockKv(),
    DB: db,
    INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
  } as Env;
  const tasksConn = await seedGoogleMcpConnection({ db, env, userId: "alice", service: "tasks" });
  const calConn = await seedGoogleMcpConnection({ db, env, userId: "alice", service: "calendar" });
  tasksConnId = tasksConn.connection.id;
  calConnId = calConn.connection.id;
  entries = [
    {
      domain: "tasks",
      backend: "mcp",
      connection_id: tasksConnId,
      grant_id: tasksConn.grantId,
      op: "create",
      external_id: "task-1",
      container_id: "~default",
      before_snapshot: null,
      undone: false,
    },
    {
      domain: "calendar",
      backend: "mcp",
      connection_id: calConnId,
      grant_id: calConn.grantId,
      op: "create",
      external_id: "event-1",
      container_id: "primary",
      before_snapshot: null,
      undone: false,
    },
  ];
  await env.PIPELINE_KV.put("undo:alice:cap", JSON.stringify(entries));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("reverts in reverse order, skips completed entries, and is idempotent", async () => {
  const order: string[] = [];
  vi.mocked(revertTaskEntry).mockImplementation(async () => {
    order.push("tasks");
  });
  vi.mocked(revertEventEntry).mockImplementation(async () => {
    order.push("calendar");
  });
  const put = vi.spyOn(env.PIPELINE_KV, "put");
  expect(await executeUndo(env, "alice", "cap")).toMatchObject({
    capture_id: "cap",
    undone: true,
    reverted_count: 2,
  });
  expect(order).toEqual(["calendar", "tasks"]);
  expect(put).toHaveBeenCalledTimes(1);
  expect(put).toHaveBeenCalledWith("undo:alice:cap", expect.any(String), {
    expirationTtl: 86400,
  });
  expect(await executeUndo(env, "alice", "cap")).toMatchObject({
    capture_id: "cap",
    undone: true,
    reverted_count: 0,
  });
  expect(put).toHaveBeenCalledTimes(1);
});

it("persists successful reverts once after failure and skips them on retry", async () => {
  vi.mocked(revertTaskEntry).mockRejectedValueOnce(new Error("upstream"));
  const put = vi.spyOn(env.PIPELINE_KV, "put");
  await expect(executeUndo(env, "alice", "cap")).rejects.toThrow("upstream");
  expect(put).toHaveBeenCalledTimes(1);
  expect(await executeUndo(env, "alice", "cap")).toMatchObject({
    capture_id: "cap",
    undone: true,
    reverted_count: 1,
  });
  expect(revertEventEntry).toHaveBeenCalledTimes(1);
  expect(revertTaskEntry).toHaveBeenCalledTimes(2);
});

it("isolates missing, expired, and other users' captures through the router", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await db
    .prepare(
      "INSERT OR REPLACE INTO devices (id, user_id, label, token_hash, created_at) VALUES (?, ?, 'watch', ?, '2026-01-01T00:00:00Z')",
    )
    .bind("dev_alice", "alice", await sha256Hex("alice"))
    .run();
  await db
    .prepare(
      "INSERT OR REPLACE INTO devices (id, user_id, label, token_hash, created_at) VALUES (?, ?, 'watch', ?, '2026-01-01T00:00:00Z')",
    )
    .bind("dev_bob", "bob", await sha256Hex("bob"))
    .run();
  await env.PIPELINE_KV.put("undo:alice:expired", "[]", { expirationTtl: 60 });
  vi.advanceTimersByTime(61000);
  const del = (id: string, token: string) =>
    app.request(
      `/v1/capture/${id}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${token}` } },
      env,
    );
  expect((await del("cap", "unknown")).status).toBe(401);
  expect((await del("cap", "bob")).status).toBe(404);
  expect((await del("missing", "alice")).status).toBe(404);
  expect((await del("expired", "alice")).status).toBe(404);
  expect((await del("cap", "alice")).status).toBe(200);
  expect((await del("cap", "alice")).status).toBe(200);
});

it("fails explicitly on legacy Keep Undo records without calling any bridge", async () => {
  await env.PIPELINE_KV.put(
    "undo:alice:legacy-keep",
    JSON.stringify([
      { domain: "keep", op: "create", external_id: "n1", container_id: "", before_snapshot: null, undone: false },
    ]),
  );
  await expect(executeUndo(env, "alice", "legacy-keep")).rejects.toMatchObject({
    code: "legacy_integration_removed",
  });
});

it("reports irreversible-only and mixed legacy/MCP Undo availability accurately", async () => {
  await env.PIPELINE_KV.put("undo:alice:irreversible", "[]");
  await env.PIPELINE_KV.put("undo-meta:alice:irreversible", JSON.stringify({ irreversible_count: 1 }));
  await expect(executeUndo(env, "alice", "irreversible")).resolves.toMatchObject({ undone: false, undo_available: "unavailable", irreversible_count: 1, reverted_count: 0 });
  const legacy = { domain: "keep", op: "create", external_id: "old", container_id: "", before_snapshot: null, undone: false };
  await env.PIPELINE_KV.put("undo:alice:mixed-legacy", JSON.stringify([
    legacy, ...entries,
  ]));
  await expect(executeUndo(env, "alice", "mixed-legacy")).resolves.toMatchObject({ undone: false, partial: true, irreversible_count: 1, reverted_count: 2, remaining_count: 0 });
  await expect(executeUndo(env, "alice", "mixed-legacy")).resolves.toMatchObject({ undone: false, partial: true, irreversible_count: 1, reverted_count: 0, remaining_count: 0 });
});

it("persists refreshed grant lineage when Undo pauses for approval", async () => {
  const newGrantId = "grant_rotated";
  vi.mocked(revertEventEntry).mockImplementationOnce(async (_env, _userId, _entry, context) => {
    context.onGrantRefreshed?.(context.grantId!, newGrantId);
    throw new McpApprovalRequired({} as never);
  });
  await expect(executeUndo(env, "alice", "cap")).rejects.toBeInstanceOf(McpApprovalRequired);
  const saved = await env.PIPELINE_KV.get<UndoEntry[]>("undo:alice:cap", "json");
  const calendarEntry = saved?.find((entry) => entry.domain === "calendar");
  expect(calendarEntry?.domain === "calendar" ? calendarEntry.grant_id : undefined).toBe(newGrantId);
  const taskEntry = saved?.find((entry) => entry.domain === "tasks");
  expect(taskEntry?.domain === "tasks" ? taskEntry.grant_id : undefined).toBe(
    entries[0]?.domain === "tasks" ? entries[0].grant_id : undefined,
  );
});
