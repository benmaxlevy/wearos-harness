import { afterEach, expect, it, vi } from "vitest";
import { createTask, listTasks, updateTask, revertTaskEntry } from "../../src/sinks/googleTasks";
import type { Env } from "../../src/types/env";
import { mockFetch } from "../helpers/mockFetch";
import { mockKv } from "../helpers/mockKv";
import { mockMcp } from "../helpers/mockMcp";

const zone = "America/New_York";
const recorded = "2026-12-16T00:10:00Z";

async function testEnv() {
  const env = { PIPELINE_KV: mockKv(), DEFAULT_TASKS_LIST: "My Tasks" } as Env;
  await env.PIPELINE_KV.put("oauth:google:access_token:alice", "token");
  return env;
}
afterEach(() => vi.unstubAllGlobals());

it("uses the recording's local date even near midnight UTC and ignores cached REST IDs", async () => {
  const env = await testEnv();
  await env.PIPELINE_KV.put("cache:gtasks:lists:alice", JSON.stringify([{ id: "rest-list", title: "My Tasks" }]));
  const seen = vi.fn();
  const mock = mockFetch([mockMcp("tasks", ({ params }) => {
    seen(params.name, params.arguments);
    if (params.name === "list_task_lists") return { taskLists: [{ id: "~default", title: "My Tasks" }] };
    return { id: "mcp-task", ...params.arguments };
  })]);
  const result = await createTask(env, "alice", {
    title: "Trash", scheduled_iso: "tomorrowT19:00:00", due_iso: "2026-12-18", notes: "Use the blue bin",
  }, recorded, zone);
  expect(seen).toHaveBeenLastCalledWith("create_task", {
    taskListId: "~default", title: "Trash", description: "Use the blue bin",
    scheduledDate: "2026-12-16", scheduledTime: "19:00:00", timeZone: zone, deadlineDate: "2026-12-18",
  });
  expect(result.undoEntry).toMatchObject({ backend: "mcp", external_id: "mcp-task", container_id: "~default" });
  expect(await env.PIPELINE_KV.get("cache:gtasks:mcp:lists:alice", "json")).toEqual([
    { backend: "mcp", id: "~default", title: "My Tasks" },
  ]);
  mock.assertCalls(3);
});

it("filters across pages and respects completed tasks", async () => {
  const env = await testEnv();
  mockFetch([mockMcp("tasks", ({ params }) => {
    expect(params.arguments.filter).toEqual({ state: "UNCOMPLETED" });
    return params.arguments.pageToken ?
      { tasks: [{ id: "3", title: "Get milk", taskListId: "list" }] } :
      { tasks: [{ id: "1", title: "Get bread" }, { id: "2", title: "Get milk", completed: true }], nextPageToken: "next" };
  })]);
  expect(await listTasks(env, "alice", { query: "milk" })).toMatchObject([{ id: "3", backend: "mcp", list_id: "list" }]);
});

it("restores a previous schedule and clears fields that were absent", async () => {
  const env = await testEnv();
  const task = { id: "task", title: "Trash", taskListId: "~default", scheduledDate: "2026-03-07",
    scheduledTime: "19:00:00", timeZone: zone };
  const patches: Record<string, unknown>[] = [];
  mockFetch([mockMcp("tasks", ({ params }) => {
    if (params.name === "get_task") return task;
    expect(params.name).toBe("update_task");
    patches.push(params.arguments);
    return { ...task, ...params.arguments };
  })]);
  const updated = await updateTask(env, "alice", {
    task_id: "task", list_id: "~default", scheduled_iso: "tomorrowT20:00:00", due_iso: "tomorrow",
  }, "2026-03-08T00:30:00Z", zone);
  expect(patches[0]).toEqual({ taskId: "task", scheduledDate: "2026-03-08",
    scheduledTime: "20:00:00", deadlineDate: "2026-03-08", timeZone: zone });
  await revertTaskEntry(env, "alice", updated.undoEntry);
  expect(patches[1]).toEqual({ taskId: "task", scheduledDate: "2026-03-07",
    scheduledTime: "19:00:00", deadlineDate: "", timeZone: zone });
});
