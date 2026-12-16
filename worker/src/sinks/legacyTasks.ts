import { getGoogleAccessToken } from "../auth";
import type { Env } from "../types/env";
import type { UndoEntry } from "../types/sinks";
import { bearerHeaders, fetchOk, jsonRequest } from "../utils/http";

const base = "https://tasks.googleapis.com/tasks/v1";
const listUrl = (id: string) => `${base}/lists/${encodeURIComponent(id)}/tasks`;
const taskUrl = (list: string, id: string) => `${listUrl(list)}/${encodeURIComponent(id)}`;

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
