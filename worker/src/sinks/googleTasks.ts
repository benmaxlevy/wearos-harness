import type { Env } from "../types/env";
import type { GoogleAdapterContext } from "../types/integrations";
import type {
  CreateTaskInput, DeleteTaskInput, ListTasksInput, McpTask, McpTaskInput, McpTaskList,
  SinkMutationResult, TaskItem, UndoEntry, UpdateTaskInput,
} from "../types/sinks";
import { UpstreamError } from "../utils/http";
import { captureTime } from "../utils/time";
import { DEFAULT_TASKS_LIST, TaskUpdateInterrupted, createAdapterCaller } from "./googleAdapter";

export { TaskUpdateInterrupted };

export const taskListCacheKey = (userId: string, connectionId: string, grantId: string | null) =>
  `cache:gtasks:mcp:lists:${userId}:${connectionId}:${grantId ?? "none"}`;
type Client = ReturnType<typeof createAdapterCaller>;

async function resolveList(
  env: Env,
  userId: string,
  context: GoogleAdapterContext,
  mcp: Client,
  name?: string,
): Promise<string> {
  // Resolve through the invocation journal on each capture so an Ask or Deny
  // setting applies to this lookup and its exact result is reused on replay.
  const { taskLists } = await mcp<{ taskLists?: { id: string; title: string }[] }>("list_task_lists", { pageSize: 100 });
  const cached: McpTaskList[] = (taskLists ?? []).map(list => ({ ...list, backend: "mcp" }));
  const key = taskListCacheKey(userId, context.connectionId, context.grantId);
  await env.PIPELINE_KV.put(key, JSON.stringify(cached), { expirationTtl: 900 });
  const target = (name || DEFAULT_TASKS_LIST).toLowerCase();
  const matches = cached.filter(list => list.backend === "mcp" && list.title.toLowerCase() === target);
  if (matches.length === 1) return matches[0]!.id;
  if (!matches.length && target === "my tasks") return "~default";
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

export async function listTasks(
  env: Env,
  userId: string,
  input: ListTasksInput,
  context: GoogleAdapterContext,
): Promise<TaskItem[]> {
  const mcp = createAdapterCaller(env, userId, context);
  const taskListId = input.list_name
    ? await resolveList(env, userId, context, mcp, input.list_name)
    : undefined;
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
  op: "create" | "update" | "delete",
  listId: string,
  task: McpTask,
  before: McpTask | null,
  context: GoogleAdapterContext,
  changed?: string[],
): SinkMutationResult {
  if (!task.id) throw new UpstreamError(502, "google_tasks");
  const detail = [task.scheduledDate, task.scheduledTime?.slice(0, 5), task.timeZone].filter(Boolean).join(" ");
  return {
    action: { domain: "tasks", op, title: task.title ?? "", external_id: task.id, backend: "mcp", detail, provider: "Google Tasks", connection_id: context.connectionId, connection_name: context.connectionName, reversible: true },
    undoEntry: {
      domain: "tasks",
      op,
      external_id: task.id,
      backend: "mcp",
      connection_id: context.connectionId,
      grant_id: context.grantId,
      container_id: task.taskListId ?? listId,
      before_snapshot: before && { ...before, title: before.title ?? "" },
      changed,
      undone: false,
    },
  };
}

export async function createTask(
  env: Env,
  userId: string,
  input: CreateTaskInput,
  recordedAt: string,
  zone: string,
  context: GoogleAdapterContext,
): Promise<SinkMutationResult> {
  const mcp = createAdapterCaller(env, userId, context);
  const taskListId = await resolveList(env, userId, context, mcp, input.list_name);
  const task = await mcp<McpTask>("create_task", { ...schedule(input, recordedAt, zone), taskListId }, true);
  return result("create", taskListId, task, null, context);
}

export async function updateTask(
  env: Env,
  userId: string,
  input: UpdateTaskInput,
  recordedAt: string,
  zone: string,
  context: GoogleAdapterContext,
): Promise<SinkMutationResult> {
  const mcp = createAdapterCaller(env, userId, context);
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
      throw new TaskUpdateInterrupted(result("update", input.list_id, task, before, context, changed), error);
    }
  }
  return result("update", input.list_id, task, before, context, changed);
}

export async function deleteTask(
  env: Env,
  userId: string,
  input: DeleteTaskInput,
  context: GoogleAdapterContext,
): Promise<SinkMutationResult> {
  const mcp = createAdapterCaller(env, userId, context);
  const taskId = input.task_id;
  const before = await mcp<McpTask>("get_task", { taskId });
  if (before.id !== taskId || before.deleted) throw new UpstreamError(502, "google_tasks_snapshot");
  const deleted = await mcp<McpTask>("delete_task", { taskId }, true);
  if (deleted.id !== taskId || deleted.deleted !== true) throw new UpstreamError(502, "google_tasks");
  return result("delete", input.list_id, before, before, context);
}

export async function revertTaskEntry(
  env: Env,
  userId: string,
  entry: UndoEntry,
  context: GoogleAdapterContext,
): Promise<void> {
  if (entry.domain !== "tasks") throw new Error("Expected task undo entry");
  if (entry.backend !== "mcp") throw new Error("Legacy REST task Undo is unavailable");
  const mcp = createAdapterCaller(env, userId, context);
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
