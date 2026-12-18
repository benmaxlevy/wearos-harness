import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createTask, listTasks, updateTask, revertTaskEntry, taskListCacheKey } from "../../src/sinks/googleTasks";
import type { Env } from "../../src/types/env";
import { createMockD1 } from "../helpers/mockD1";
import { ensureTestUser, seedGoogleMcpConnection, TEST_INTEGRATION_KEY } from "../helpers/mockGoogleConnections";
import { mockFetch } from "../helpers/mockFetch";
import { mockKv } from "../helpers/mockKv";
import { mockMcp } from "../helpers/mockMcp";
import { McpApprovalRequired } from "../../src/integrations/dispatcher";
import { runWithAdapterGate } from "../../src/sinks/googleAdapter";
import { saveConnectionSecrets } from "../../src/integrations/registry";

const zone = "America/New_York";
const recorded = "2026-12-16T00:10:00Z";

let db: D1Database;
let dispose: () => Promise<void>;
let seq = 0;

beforeAll(async () => {
  ({ db, dispose } = await createMockD1());
});

afterAll(async () => {
  await dispose?.();
});

async function testSetup() {
  seq += 1;
  const userId = `alice_${seq}`;
  await ensureTestUser(db, userId);
  const env: Env = {
    PIPELINE_KV: mockKv(),
    DB: db,
    GEMINI_MODEL: "test",
    GEMINI_API_KEY: "key",
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "csecret",
    INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
  };
  const seeded = await seedGoogleMcpConnection({
    db,
    env,
    userId,
    service: "tasks",
    accessToken: `tasks-token-${seq}`,
  });
  return { env, userId, ...seeded };
}

afterEach(() => vi.unstubAllGlobals());

it("uses the recording's local date even near midnight UTC, scopes list cache by connection, and ignores legacy REST IDs", async () => {
  const { env, userId, connection, grantId, context } = await testSetup();
  await env.PIPELINE_KV.put(`cache:gtasks:lists:${userId}`, JSON.stringify([{ id: "rest-list", title: "My Tasks" }]));
  const seen = vi.fn();
  const mock = mockFetch([
    mockMcp("tasks", ({ params }, req) => {
      expect(req.headers.get("Authorization")).toBe(`Bearer tasks-token-${seq}`);
      seen(params.name, params.arguments);
      if (params.name === "list_task_lists") return { taskLists: [{ id: "~default", title: "My Tasks" }] };
      return { id: "mcp-task", ...params.arguments };
    }),
  ]);
  const result = await createTask(
    env,
    userId,
    { title: "Trash", scheduled_iso: "tomorrowT19:00:00", due_iso: "2026-12-18", notes: "Use the blue bin" },
    recorded,
    zone,
    context,
  );
  expect(seen).toHaveBeenLastCalledWith("create_task", {
    taskListId: "~default",
    title: "Trash",
    description: "Use the blue bin",
    scheduledDate: "2026-12-16",
    scheduledTime: "19:00:00",
    timeZone: zone,
    deadlineDate: "2026-12-18",
  });
  expect(result.undoEntry).toMatchObject({
    backend: "mcp",
    connection_id: connection.id,
    grant_id: grantId,
    external_id: "mcp-task",
    container_id: "~default",
  });
  expect(await env.PIPELINE_KV.get(taskListCacheKey(userId, connection.id, grantId), "json")).toEqual([
    { backend: "mcp", id: "~default", title: "My Tasks" },
  ]);
  // SDK performs server/discover + tools/call for list_task_lists, then server/discover + tools/call for create_task
  mock.assertCalls(4);
});

it("filters across pages and respects completed tasks", async () => {
  const { env, userId, context } = await testSetup();
  mockFetch([
    mockMcp("tasks", ({ params }) => {
      expect(params.arguments.filter).toEqual({ state: "UNCOMPLETED" });
      return params.arguments.pageToken
        ? { tasks: [{ id: "3", title: "Get milk", taskListId: "list" }] }
        : { tasks: [{ id: "1", title: "Get bread" }, { id: "2", title: "Get milk", completed: true }], nextPageToken: "next" };
    }),
  ]);
  expect(await listTasks(env, userId, { query: "milk" }, context)).toMatchObject([
    { id: "3", backend: "mcp", list_id: "list" },
  ]);
});

it("requires its own Ask decision for a secondary read tool", async () => {
  const userId = `alice_${++seq}`;
  await ensureTestUser(db, userId);
  const env: Env = { PIPELINE_KV: mockKv(), DB: db, GEMINI_MODEL: "test", GEMINI_API_KEY: "key", GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "secret", INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY };
  const seeded = await seedGoogleMcpConnection({ db, env, userId, service: "tasks", accessToken: "token", defaultPermission: "allow", permissions: { list_task_lists: "ask" } });
  const called = vi.fn();
  mockFetch([mockMcp("tasks", ({ params }) => {
    called(params.name);
    return params.name === "list_task_lists" ? { taskLists: [{ id: "list", title: "My Tasks" }] } : { tasks: [] };
  })]);
  const args = { list_name: "My Tasks" };
  const pending = await listTasks(env, userId, args, seeded.context).catch((error: unknown) => error);
  expect(pending).toBeInstanceOf(McpApprovalRequired);
  expect(called).not.toHaveBeenCalled();
  if (!(pending instanceof McpApprovalRequired)) throw new Error("Expected approval");
  seeded.context.decision = { id: pending.prompt.id, choice: "allow_once" };
  await expect(listTasks(env, userId, args, seeded.context)).resolves.toEqual([]);
  expect(called.mock.calls).toEqual([["list_task_lists"], ["list_tasks"]]);
});

it("rejects a resumed adapter step with a changed connection or arguments", async () => {
  const { env, userId, context } = await testSetup();
  const other = await seedGoogleMcpConnection({ db, env, userId, service: "tasks", name: "Other Tasks" });
  const execute = vi.fn(async () => { throw new McpApprovalRequired({} as never); });
  const request = { env, userId, context, primaryToolName: "create_task", adapterArgs: { title: "Original" }, execute };
  await expect(runWithAdapterGate(request)).rejects.toBeInstanceOf(McpApprovalRequired);
  await expect(runWithAdapterGate({ ...request, context: other.context })).rejects.toMatchObject({ code: "approval_invalidated" });
  await expect(runWithAdapterGate({ ...request, adapterArgs: { title: "Changed" } })).rejects.toMatchObject({ code: "approval_invalidated" });
  const replacement = await saveConnectionSecrets(db, env, userId, context.connectionId, {
    kind: "oauth", issuer: "https://accounts.google.com", accessToken: "other-account", refreshToken: "new-refresh",
    clientId: "google-oauth-client-id", clientSecret: "google-oauth-client-secret", tokenEndpoint: "https://oauth2.googleapis.com/token",
  });
  await expect(runWithAdapterGate({ ...request, context: { ...context, grantId: replacement!.activeGrantId } })).rejects.toMatchObject({ code: "authorization_changed" });
  expect(execute).toHaveBeenCalledOnce();
});

it("restores a previous schedule and clears fields that were absent", async () => {
  const { env, userId, context } = await testSetup();
  const task = {
    id: "task",
    title: "Trash",
    taskListId: "~default",
    scheduledDate: "2026-03-07",
    scheduledTime: "19:00:00",
    timeZone: zone,
  };
  const patches: Record<string, unknown>[] = [];
  mockFetch([
    mockMcp("tasks", ({ params }) => {
      if (params.name === "get_task") return task;
      expect(params.name).toBe("update_task");
      patches.push(params.arguments);
      return { ...task, ...params.arguments };
    }),
  ]);
  const updated = await updateTask(
    env,
    userId,
    { task_id: "task", list_id: "~default", scheduled_iso: "tomorrowT20:00:00", due_iso: "tomorrow" },
    "2026-03-08T00:30:00Z",
    zone,
    context,
  );
  expect(patches[0]).toEqual({
    taskId: "task",
    scheduledDate: "2026-03-08",
    scheduledTime: "20:00:00",
    deadlineDate: "2026-03-08",
    timeZone: zone,
  });
  await revertTaskEntry(env, userId, updated.undoEntry, {
    ...context,
    clientCaptureId: "undo:cap-1",
    stepPrefix: "undo:cap-1:0",
  });
  expect(patches[1]).toEqual({
    taskId: "task",
    scheduledDate: "2026-03-07",
    scheduledTime: "19:00:00",
    deadlineDate: "",
    timeZone: zone,
  });
});
