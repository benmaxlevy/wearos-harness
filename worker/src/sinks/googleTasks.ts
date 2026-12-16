import { googleMcp, type Journal } from "../mcp";
import type { Env } from "../types/env";
import type {
  CreateTaskInput, DeleteTaskInput, ListTasksInput, McpTask, McpTaskInput, McpTaskList,
  SinkMutationResult, TaskItem, UndoEntry, UpdateTaskInput,
} from "../types/sinks";
import { UpstreamError } from "../utils/http";
import { captureTime } from "../utils/time";
import { revertTaskEntry as revertLegacyTask } from "./legacyTasks";

const taskListKey = (userId: string) => `cache:gtasks:mcp:lists:${userId}`;
type Client = ReturnType<typeof googleMcp>;

export class TaskUpdateInterrupted extends Error {
  constructor(public readonly mutation: SinkMutationResult, cause: unknown) {
    super("The task fields changed before the status update completed", { cause });
  }
}

async function resolveList(env: Env, userId: string, mcp: Client, name?: string): Promise<string> {
  const key = taskListKey(userId);
  let cached = await env.PIPELINE_KV.get<McpTaskList[]>(key, "json");
  if (!cached) {
    const { taskLists } = await mcp<{ taskLists?: { id: string; title: string }[] }>("list_task_lists", { pageSize: 100 });
    cached = (taskLists ?? []).map(list => ({ ...list, backend: "mcp" }));
    await env.PIPELINE_KV.put(key, JSON.stringify(cached), { expirationTtl: 900 });
  }
  const matches = cached.filter(list => list.backend === "mcp" &&
    list.title.toLowerCase() === (name || env.DEFAULT_TASKS_LIST).toLowerCase());
  if (matches.length === 1) return matches[0]!.id;
  if (!matches.length && (name || env.DEFAULT_TASKS_LIST).toLowerCase() === "my tasks")
    return "~default";
  throw new UpstreamError(502, "google_tasks_list");
}

function schedule(input: McpTaskInput, recordedAt: string, zone: string, updating = false): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (input.scheduled_iso || (updating && input.scheduled_iso === "")) {
    const when = input.scheduled_iso ? captureTime(input.scheduled_iso, recordedAt, zone) : "";
    const [date, time] = when.split("T");
    body.scheduledDate = date;
    if (time || !when) body.scheduledTime = time ?? "";
  }
  if (input.due_iso || (updating && input.due_iso === ""))
    body.deadlineDate = input.due_iso ? captureTime(input.due_iso, recordedAt, zone).slice(0, 10) : "";
  if (Object.keys(body).length) body.timeZone = zone;
  return {
    ...body, ...(input.title !== undefined && { title: input.title }),
    ...(input.notes !== undefined && { description: input.notes }),
  };
}

export async function listTasks(env: Env, userId: string, input: ListTasksInput, journal?: Journal): Promise<TaskItem[]> {
  const mcp = googleMcp(env, userId, "tasks", journal);
  const taskListId = input.list_name ? await resolveList(env, userId, mcp, input.list_name) : undefined;
  const result: TaskItem[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 12; page++) {
    const response = await mcp<{ tasks?: McpTask[]; nextPageToken?: string }>("list_tasks", {
      filter: { taskListId, state: input.include_completed ? "ALL" : "UNCOMPLETED" }, pageSize: 100, pageToken,
    }, false, `page-${page}`);
    for (const task of response.tasks ?? []) {
      if (task.deleted || (!input.include_completed && task.completed) ||
          (input.query && !(task.title ?? "").toLowerCase().includes(input.query.toLowerCase()))) continue;
      result.push({ ...task, title: task.title ?? "", list_id: task.taskListId ?? taskListId ?? "~default", backend: "mcp" });
      if (result.length === 15) return result;
    }
    pageToken = response.nextPageToken;
    if (!pageToken) return result;
  }
  // An incomplete search cannot safely establish uniqueness.
  throw new UpstreamError(502, "google_tasks_pagination");
}

function result(
  op: "create" | "update" | "delete", listId: string, task: McpTask,
  before: McpTask | null, changed?: string[],
): SinkMutationResult {
  if (!task.id) throw new UpstreamError(502, "google_tasks");
  const detail = [task.scheduledDate, task.scheduledTime?.slice(0, 5), task.timeZone].filter(Boolean).join(" ");
  return {
    action: { domain: "tasks", op, title: task.title ?? "", external_id: task.id, backend: "mcp", detail },
    undoEntry: {
      domain: "tasks", op, external_id: task.id, backend: "mcp", container_id: task.taskListId ?? listId,
      before_snapshot: before && { ...before, title: before.title ?? "" }, changed, undone: false,
    },
  };
}

export async function createTask(
  env: Env, userId: string, input: CreateTaskInput, recordedAt: string, zone: string, journal?: Journal,
): Promise<SinkMutationResult> {
  const mcp = googleMcp(env, userId, "tasks", journal);
  const resolve = () => resolveList(env, userId, mcp, input.list_name);
  const taskListId = journal ? await journal.memo("list-id", resolve) : await resolve();
  const task = await mcp<McpTask>("create_task", { ...schedule(input, recordedAt, zone), taskListId }, true);
  return result("create", taskListId, task, null);
}

export async function updateTask(
  env: Env, userId: string, input: UpdateTaskInput, recordedAt: string, zone: string, journal?: Journal,
): Promise<SinkMutationResult> {
  const mcp = googleMcp(env, userId, "tasks", journal);
  const taskId = input.task_id;
  const before = await mcp<McpTask>("get_task", { taskId });
  if (before.id !== taskId || before.deleted) throw new UpstreamError(502, "google_tasks_snapshot");
  const patch = schedule(input, recordedAt, zone, true);
  const changed = Object.keys(patch);
  let task = changed.length ? await mcp<McpTask>("update_task", { taskId, ...patch }, true) : before;
  if (input.status && (input.status === "completed") !== !!before.completed) {
    try {
      task = await mcp<McpTask>(input.status === "completed" ? "complete_task" : "uncomplete_task", { taskId: task.id }, true);
      changed.push("completed");
    } catch (error) {
      if (!changed.length) throw error;
      throw new TaskUpdateInterrupted(result("update", input.list_id, task, before, changed), error);
    }
  }
  return result("update", input.list_id, task, before, changed);
}

export async function deleteTask(env: Env, userId: string, input: DeleteTaskInput, journal?: Journal): Promise<SinkMutationResult> {
  const mcp = googleMcp(env, userId, "tasks", journal);
  const taskId = input.task_id;
  const before = await mcp<McpTask>("get_task", { taskId });
  if (before.id !== taskId || before.deleted) throw new UpstreamError(502, "google_tasks_snapshot");
  const deleted = await mcp<McpTask>("delete_task", { taskId }, true);
  if (deleted.id !== taskId || deleted.deleted !== true) throw new UpstreamError(502, "google_tasks");
  return result("delete", input.list_id, before, before);
}

export async function revertTaskEntry(env: Env, userId: string, entry: UndoEntry, journal?: Journal): Promise<void> {
  if (entry.domain !== "tasks") throw new Error("Expected task undo entry");
  if (entry.backend !== "mcp") return revertLegacyTask(env, userId, entry);
  const mcp = googleMcp(env, userId, "tasks", journal);
  const taskId = entry.external_id;
  if (entry.op === "create" || entry.op === "delete") {
    const task = await mcp<McpTask>(entry.op === "create" ? "delete_task" : "undelete_task", { taskId }, true);
    if (task.id !== taskId || !!task.deleted !== (entry.op === "create"))
      throw new UpstreamError(502, "google_tasks");
    return;
  }
  const before = entry.before_snapshot;
  if (!before) throw new Error("Missing task snapshot");
  const patch: Record<string, unknown> = {};
  for (const field of ["title", "description", "scheduledDate", "scheduledTime", "deadlineDate", "timeZone"] as const)
    if (entry.changed?.includes(field)) patch[field] = before[field] ?? (field === "timeZone" ? "UTC" : "");
  let restoredId = taskId;
  if (Object.keys(patch).length)
    restoredId = (await mcp<McpTask>("update_task", { taskId, ...patch }, true)).id;
  if (!restoredId) throw new UpstreamError(502, "google_tasks");
  if (entry.changed?.includes("completed")) {
    const task = await mcp<McpTask>(before.completed ? "complete_task" : "uncomplete_task", { taskId: restoredId }, true);
    if (!task.id || !!task.completed !== !!before.completed) throw new UpstreamError(502, "google_tasks");
  }
}
