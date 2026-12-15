import { getGoogleAccessToken } from "../auth";
import type { Env } from "../types/env";
import type { CreateTaskInput, DeleteTaskInput, GoogleTaskListsResponse, GoogleTasksResponse, ListTasksInput, SinkMutationResult, TaskItem, TaskListEntry, TaskSnapshot, UndoEntry, UpdateTaskInput } from "../types/sinks";
import { bearerHeaders, fetchJson, fetchOk, jsonRequest, UpstreamError } from "../utils/http";

const base = "https://tasks.googleapis.com/tasks/v1";
const listUrl = (id: string) => `${base}/lists/${encodeURIComponent(id)}/tasks`;
const taskUrl = (list: string, id: string) => `${listUrl(list)}/${encodeURIComponent(id)}`;

async function lists(env: Env, userId: string, token: string): Promise<TaskListEntry[]> {
  const key = `cache:gtasks:lists:${userId}`;
  const cached = await env.PIPELINE_KV.get<TaskListEntry[]>(key, "json");
  if (cached) return cached;
  const result: TaskListEntry[] = [];
  let page: string | undefined;
  do {
    const url = new URL(`${base}/users/@me/lists`);
    if (page) url.searchParams.set("pageToken", page);
    const response = await fetchJson<GoogleTaskListsResponse>(url.toString(), { headers: bearerHeaders(token) }, "google_tasks");
    result.push(...(response.items ?? []).map(({ id, title }) => ({ id, title })));
    page = response.nextPageToken;
  } while (page);
  await env.PIPELINE_KV.put(key, JSON.stringify(result), { expirationTtl: 900 });
  return result;
}

export async function resolveTaskListId(env: Env, userId: string, accessToken: string, listName?: string): Promise<string> {
  const available = await lists(env, userId, accessToken);
  const find = (name: string) => available.find(item => item.title.toLowerCase() === name.toLowerCase());
  const match = (listName ? find(listName) : undefined) ?? find(env.DEFAULT_TASKS_LIST);
  if (!match) throw new UpstreamError(502, "google_tasks");
  return match.id;
}

export function formatTaskDueAndNotes(dueIso?: string, notes?: string): { due?: string; notes?: string } {
  if (!dueIso) return notes === undefined ? {} : { notes };
  const date = dueIso.slice(0, 10);
  const match = /T(\d{2}):(\d{2})/.exec(dueIso);
  const marker = match ? `[${Number(match[1]) % 12 || 12}:${match[2]} ${Number(match[1]) < 12 ? "AM" : "PM"}]` : undefined;
  return { due: `${date}T00:00:00.000Z`, ...(marker ? { notes: notes ? `${marker} ${notes}` : marker } : notes === undefined ? {} : { notes }) };
}

export async function listTasks(env: Env, userId: string, input: ListTasksInput): Promise<TaskItem[]> {
  const token = await getGoogleAccessToken(env, userId);
  const selected = input.list_name ? [{ id: await resolveTaskListId(env, userId, token, input.list_name), title: input.list_name }] : await lists(env, userId, token);
  const result: TaskItem[] = [];
  for (const list of selected) {
    let page: string | undefined;
    do {
      const url = new URL(listUrl(list.id));
      url.searchParams.set("showCompleted", String(!!input.include_completed));
      if (input.include_completed) url.searchParams.set("showHidden", "true");
      if (page) url.searchParams.set("pageToken", page);
      const response = await fetchJson<GoogleTasksResponse>(url.toString(), { headers: bearerHeaders(token) }, "google_tasks");
      for (const task of response.items ?? []) {
        if ((!input.include_completed && task.status === "completed") || (input.query && !task.title.toLowerCase().includes(input.query.toLowerCase()))) continue;
        result.push({ ...task, list_id: list.id });
        if (result.length === 15) return result;
      }
      page = response.nextPageToken;
    } while (page);
  }
  return result;
}

function result(op: "create" | "update" | "delete", listId: string, task: TaskSnapshot, snapshot: TaskSnapshot | null): SinkMutationResult {
  return {
    action: { domain: "tasks", op, title: task.title, external_id: task.id, detail: "" },
    undoEntry: { domain: "tasks", op, external_id: task.id, container_id: listId, before_snapshot: snapshot, undone: false },
  };
}

export async function createTask(env: Env, userId: string, input: CreateTaskInput): Promise<SinkMutationResult> {
  const token = await getGoogleAccessToken(env, userId);
  const listId = await resolveTaskListId(env, userId, token, input.list_name);
  const task = await fetchJson<TaskSnapshot>(listUrl(listId), { ...jsonRequest({ title: input.title, ...formatTaskDueAndNotes(input.due_iso, input.notes) }, token), method: "POST" }, "google_tasks");
  return result("create", listId, task, null);
}

export async function updateTask(env: Env, userId: string, input: UpdateTaskInput): Promise<SinkMutationResult> {
  const token = await getGoogleAccessToken(env, userId);
  const url = taskUrl(input.list_id, input.task_id);
  const before = await fetchJson<TaskSnapshot>(url, { headers: bearerHeaders(token) }, "google_tasks");
  const notes = input.notes ?? (input.due_iso ? before.notes?.replace(/^\[\d{1,2}:\d{2} (?:AM|PM)\](?:\s+|$)/, "") : undefined);
  const body = { ...(input.title === undefined ? {} : { title: input.title }), ...(input.status === undefined ? {} : { status: input.status }), ...formatTaskDueAndNotes(input.due_iso, notes) };
  const task = await fetchJson<TaskSnapshot>(url, { ...jsonRequest(body, token), method: "PATCH" }, "google_tasks");
  return result("update", input.list_id, task, before);
}

export async function deleteTask(env: Env, userId: string, input: DeleteTaskInput): Promise<SinkMutationResult> {
  const token = await getGoogleAccessToken(env, userId);
  const url = taskUrl(input.list_id, input.task_id);
  const before = await fetchJson<TaskSnapshot>(url, { headers: bearerHeaders(token) }, "google_tasks");
  await fetchOk(url, { method: "DELETE", headers: bearerHeaders(token) }, "google_tasks");
  return result("delete", input.list_id, before, before);
}

export async function revertTaskEntry(env: Env, userId: string, entry: UndoEntry): Promise<void> {
  if (entry.domain !== "tasks") throw new Error("Invalid task undo entry");
  const token = await getGoogleAccessToken(env, userId);
  if (entry.op === "create") {
    await fetchOk(taskUrl(entry.container_id, entry.external_id), { method: "DELETE", headers: bearerHeaders(token) }, "google_tasks");
    return;
  }
  if (!entry.before_snapshot) throw new Error("Missing task snapshot");
  const { title, notes, due, status } = entry.before_snapshot;
  const body = entry.op === "update" ? { title, notes: notes ?? null, due: due ?? null, status: status ?? null } : { title, ...(notes === undefined ? {} : { notes }), ...(due === undefined ? {} : { due }), ...(status === undefined ? {} : { status }) };
  const url = new URL(entry.op === "update" ? taskUrl(entry.container_id, entry.external_id) : listUrl(entry.container_id));
  if (entry.op === "delete" && typeof entry.before_snapshot.parent === "string") url.searchParams.set("parent", entry.before_snapshot.parent);
  await fetchOk(url.toString(), { ...jsonRequest(body, token), method: entry.op === "update" ? "PATCH" : "POST" }, "google_tasks");
}
