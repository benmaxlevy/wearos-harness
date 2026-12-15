import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/types/env";
import { createTask, deleteTask, formatTaskDueAndNotes, listTasks, resolveTaskListId, revertTaskEntry, updateTask } from "../../src/sinks/googleTasks";
import { mockFetch } from "../helpers/mockFetch";
import { mockKv } from "../helpers/mockKv";

const base = "https://tasks.googleapis.com/tasks/v1";
const listsUrl = `${base}/users/@me/lists`;
const tasksUrl = `${base}/lists/l1/tasks`;
const taskUrl = `${tasksUrl}/t1`;
const json = (value: unknown) => Response.json(value);
let kv: KVNamespace;
let env: Env;

beforeEach(async () => {
  kv = mockKv();
  env = { PIPELINE_KV: kv, DEFAULT_TASKS_LIST: "My Tasks" } as Env;
  await kv.put("oauth:google:access_token:alice", "alice-token");
  await kv.put("oauth:google:access_token:bob", "bob-token");
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("Google Tasks sink", () => {
  it("caches lists for 900 seconds independently for each user", async () => {
    vi.useFakeTimers();
    const put = vi.spyOn(kv, "put");
    const fetch = mockFetch([{ method: "GET", url: listsUrl, response: request => json({ items: [{ id: request.headers.get("Authorization") === "Bearer a" ? "a" : "b", title: "My Tasks" }] }) }]);
    expect(await resolveTaskListId(env, "alice", "a", "MY TASKS")).toBe("a");
    expect(await resolveTaskListId(env, "alice", "a")).toBe("a");
    expect(await resolveTaskListId(env, "alice", "a", "missing")).toBe("a");
    expect(await resolveTaskListId(env, "bob", "b")).toBe("b");
    expect(put).toHaveBeenCalledWith("cache:gtasks:lists:alice", JSON.stringify([{ id: "a", title: "My Tasks" }]), { expirationTtl: 900 });
    fetch.assertCalls(2);
    vi.advanceTimersByTime(900_000);
    await resolveTaskListId(env, "alice", "a");
    fetch.assertCalls(3);
  });

  it("formats time in notes and sends the date when creating", async () => {
    expect(formatTaskDueAndNotes("2026-12-15T00:05:00-05:00", "hello")).toEqual({ due: "2026-12-15T00:00:00.000Z", notes: "[12:05 AM] hello" });
    expect(formatTaskDueAndNotes("2026-12-15T13:30:00Z")).toEqual({ due: "2026-12-15T00:00:00.000Z", notes: "[1:30 PM]" });
    await kv.put("cache:gtasks:lists:alice", JSON.stringify([{ id: "l1", title: "My Tasks" }]));
    let body: unknown;
    mockFetch([{ method: "POST", url: tasksUrl, response: async request => { body = await request.json(); return json({ id: "t1", title: "Task" }); } }]);
    const result = await createTask(env, "alice", { title: "Task", list_name: "My Tasks", due_iso: "2026-12-15T13:30:00Z", notes: "hello" });
    expect(body).toEqual({ title: "Task", due: "2026-12-15T00:00:00.000Z", notes: "[1:30 PM] hello" });
    expect(result.undoEntry).toMatchObject({ op: "create", external_id: "t1", container_id: "l1", before_snapshot: null });
  });

  it("filters completed and query results across pages and lists, capped at 15", async () => {
    await kv.put("cache:gtasks:lists:alice", JSON.stringify([{ id: "l1", title: "One" }, { id: "l2", title: "Two" }]));
    mockFetch([
      { method: "GET", url: `${tasksUrl}?showCompleted=false`, response: json({ items: [{ id: "done", title: "match", status: "completed" }, { id: "skip", title: "other" }], nextPageToken: "p2" }) },
      { method: "GET", url: `${tasksUrl}?showCompleted=false&pageToken=p2`, response: json({ items: Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, title: "Match" })) }) },
      { method: "GET", url: `${base}/lists/l2/tasks?showCompleted=false`, response: json({ items: Array.from({ length: 10 }, (_, i) => ({ id: `b${i}`, title: "match" })) }) },
      { method: "GET", url: `${tasksUrl}?showCompleted=true&showHidden=true`, response: json({ items: [{ id: "done", title: "match", status: "completed" }] }) },
    ]);
    const found = await listTasks(env, "alice", { query: "MATCH" });
    expect(found).toHaveLength(15);
    expect(found.every(task => task.id !== "done" && task.list_id)).toBe(true);
    expect(found[10]?.list_id).toBe("l2");
    expect(await listTasks(env, "alice", { list_name: "One", include_completed: true })).toMatchObject([{ id: "done", list_id: "l1" }]);
  });

  it("snapshots before update and delete, and reverses all three mutations", async () => {
    const events: string[] = [];
    const bodies: unknown[] = [];
    const snapshot = { id: "t1", title: "Old", notes: "[9:00 AM] preserved", etag: "read-only" };
    mockFetch([
      { method: "GET", url: taskUrl, response: () => { events.push("GET"); return json(snapshot); } },
      { method: "PATCH", url: taskUrl, response: async request => { events.push("PATCH"); bodies.push(await request.json()); return json({ id: "t1", title: "New" }); } },
      { method: "DELETE", url: taskUrl, response: () => { events.push("DELETE"); return new Response(null, { status: 204 }); } },
      { method: "POST", url: tasksUrl, response: async request => { events.push("POST"); bodies.push(await request.json()); return json({ id: "new", title: "Old" }); } },
    ]);
    const updated = await updateTask(env, "alice", { list_id: "l1", task_id: "t1", title: "New", due_iso: "2026-12-15T13:30:00Z" });
    expect(events).toEqual(["GET", "PATCH"]);
    expect(updated.undoEntry.before_snapshot).toEqual(snapshot);
    expect(bodies[0]).toEqual({ title: "New", due: "2026-12-15T00:00:00.000Z", notes: "[1:30 PM] preserved" });
    const deleted = await deleteTask(env, "alice", { list_id: "l1", task_id: "t1" });
    expect(events.slice(2)).toEqual(["GET", "DELETE"]);
    expect(deleted.undoEntry.before_snapshot).toEqual(snapshot);
    await revertTaskEntry(env, "alice", { domain: "tasks", op: "create", external_id: "t1", container_id: "l1", before_snapshot: null, undone: false });
    await revertTaskEntry(env, "alice", updated.undoEntry);
    await revertTaskEntry(env, "alice", deleted.undoEntry);
    expect(events.slice(4)).toEqual(["DELETE", "PATCH", "POST"]);
    expect(bodies[1]).toEqual({ title: "Old", notes: "[9:00 AM] preserved", due: null, status: null });
    expect(bodies[2]).toEqual({ title: "Old", notes: "[9:00 AM] preserved" });
  });
});
