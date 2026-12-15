import type { Env } from "../types/env";
import type { CreateNoteInput, DeleteNoteInput, KeepNoteItem, SearchNotesInput, SearchNotesOutput, SinkMutationResult, UndoEntry, UpdateNoteInput } from "../types/sinks";
import { bearerHeaders, fetchJson, fetchOk, jsonRequest, UpstreamError } from "../utils/http";

function bridge(env: Env, userId: string, path: string, method = "GET", body?: unknown): [string, RequestInit] {
  if (!env.KEEP_BRIDGE_URL?.trim() || !env.KEEP_BRIDGE_TOKEN?.trim()) throw new UpstreamError(502, "keep_bridge");
  const init = body === undefined ? { headers: bearerHeaders(env.KEEP_BRIDGE_TOKEN) } : jsonRequest(body, env.KEEP_BRIDGE_TOKEN);
  (init.headers as Headers).set("X-User-Id", userId);
  return [`${env.KEEP_BRIDGE_URL.replace(/\/$/, "")}${path}`, { ...init, method }];
}

function notePath(id: string): string {
  return `/notes/${encodeURIComponent(id)}`;
}

function result(op: "create" | "update" | "delete", note: KeepNoteItem, snapshot: KeepNoteItem | null): SinkMutationResult {
  return {
    action: { domain: "keep", op, title: note.title, external_id: note.id, detail: "Keep" },
    undoEntry: { domain: "keep", op, external_id: note.id, container_id: "", before_snapshot: snapshot, undone: false },
  };
}

export async function searchNotes(env: Env, userId: string, input: SearchNotesInput): Promise<SearchNotesOutput> {
  const params = new URLSearchParams({ q: input.query });
  for (const label of input.labels ?? []) params.append("labels", label);
  if (input.include_archived !== undefined) params.set("include_archived", String(input.include_archived));
  const [url, init] = bridge(env, userId, `/notes/search?${params}`);
  const response = await fetchJson<unknown>(url, init, "keep_bridge");
  if (!response || typeof response !== "object" || !("notes" in response) || !Array.isArray(response.notes)) throw new UpstreamError(502, "keep_bridge");
  return (response.notes as SearchNotesOutput).slice(0, 5);
}

export async function createNote(env: Env, userId: string, input: CreateNoteInput): Promise<SinkMutationResult> {
  const [url, init] = bridge(env, userId, "/notes", "POST", input);
  const note = await fetchJson<KeepNoteItem>(url, init, "keep_bridge");
  return result("create", note, null);
}

export async function updateNote(env: Env, userId: string, input: UpdateNoteInput): Promise<SinkMutationResult> {
  const path = notePath(input.note_id);
  const [url, get] = bridge(env, userId, path);
  const snapshot = await fetchJson<KeepNoteItem>(url, get, "keep_bridge");
  const { note_id: _id, ...operations } = input;
  const [, patch] = bridge(env, userId, path, "PATCH", operations);
  const note = await fetchJson<KeepNoteItem>(url, patch, "keep_bridge");
  return result("update", note, snapshot);
}

export async function deleteNote(env: Env, userId: string, input: DeleteNoteInput): Promise<SinkMutationResult> {
  const path = notePath(input.note_id);
  const [url, get] = bridge(env, userId, path);
  const snapshot = await fetchJson<KeepNoteItem>(url, get, "keep_bridge");
  const [trashUrl, post] = bridge(env, userId, `${path}/trash`, "POST");
  await fetchOk(trashUrl, post, "keep_bridge");
  return result("delete", snapshot, snapshot);
}

export async function revertNoteEntry(env: Env, userId: string, entry: UndoEntry): Promise<void> {
  if (entry.domain !== "keep") throw new Error("Expected Keep undo entry");
  const path = notePath(entry.external_id);
  if (entry.op === "update") {
    if (!entry.before_snapshot) throw new Error("Missing Keep snapshot");
    const snapshot = entry.before_snapshot;
    const [url, init] = bridge(env, userId, path, "PATCH", {
      title: snapshot.title,
      body: snapshot.body ?? null,
      list_items: snapshot.list_items ?? [],
      labels: snapshot.labels ?? [],
    });
    await fetchOk(url, init, "keep_bridge");
  } else {
    const [url, init] = bridge(env, userId, `${path}/${entry.op === "create" ? "trash" : "untrash"}`, "POST");
    await fetchOk(url, init, "keep_bridge");
  }
}
