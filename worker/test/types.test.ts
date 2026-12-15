import { expect, expectTypeOf, test } from "vitest";
import type * as A from "../src/types/auth";
import type * as C from "../src/types/capture";
import type * as S from "../src/types/sinks";
import type * as G from "../src/types/gemini";

test("auth and capture contracts", () => {
  const key: A.ApiKeyRecord = { userId: "u", label: "l", active: true, createdAt: "now" };
  const state: A.OAuthStateRecord = { userId: "u" };
  const issue: A.IssueApiKeyRequest = { user_id: "u", label: "l" };
  const issued: A.IssueApiKeyResponse = { api_key: "k", user_id: "u", label: "l" };
  const token: A.GoogleTokenResponse = { access_token: "a", expires_in: 3600, refresh_token: "r" };
  const request: C.CaptureJsonRequest = { transcript: "t", recorded_at: "r", timezone: "UTC", client_capture_id: "c" };
  const result: C.CaptureResponse = { capture_id: "c", client_capture_id: "c", transcript: "t", actions: [{ domain: "tasks", op: "create", title: "t", external_id: "i", detail: "d" }], display_summary: "s", display_subtitle: "s" };
  const undo: C.UndoResponse = { capture_id: "c", undone: true, reverted_count: 1 };
  const health: C.HealthResponse = { status: "ok", oauth_configured: true, keep_configured: false };
  expect([key.userId, state.userId, issue.user_id, issued.user_id, token.expires_in, request.transcript, result.actions.length, undo.reverted_count, health.status]).toEqual(["u", "u", "u", "u", 3600, "t", 1, 1, "ok"]);
});

test("tool inputs, outputs and snapshots", () => {
  const task: S.TaskSnapshot = { id: "t", title: "task", status: "needsAction", due: "d", notes: "n", extra: true };
  const event: S.EventSnapshot = { id: "e", summary: "s", start: { dateTime: "a", timeZone: "UTC" }, end: { date: "b" }, location: "l", description: "d", attendees: [{ email: "a" }], extra: true };
  const note: S.NoteSnapshot = { id: "n", title: "n", body: "b", list_items: [{ text: "i", checked: false }], labels: ["l"] };
  const entries: S.UndoEntry[] = [
    { domain: "tasks", op: "update", external_id: "t", container_id: "l", before_snapshot: task, undone: false },
    { domain: "calendar", op: "delete", external_id: "e", container_id: "c", before_snapshot: event, undone: false },
    { domain: "keep", op: "update", external_id: "n", container_id: "", before_snapshot: note, undone: false },
    { domain: "keep", op: "create", external_id: "n", container_id: "", before_snapshot: null, undone: false },
  ];
  const mutation: S.SinkMutationResult = { action: { domain: "tasks", op: "update", title: "t", external_id: "t", detail: "d" }, undoEntry: entries[0]! };
  const inputs = [
    { list_name: "l", query: "q", include_completed: true } satisfies S.ListTasksInput,
    { title: "t", due_iso: "d", notes: "n", list_name: "l" } satisfies S.CreateTaskInput,
    { task_id: "t", list_id: "l", title: "t", due_iso: "d", notes: "n", status: "completed" } satisfies S.UpdateTaskInput,
    { task_id: "t", list_id: "l" } satisfies S.DeleteTaskInput,
    { time_min_iso: "a", time_max_iso: "b", query: "q", calendar_id: "c" } satisfies S.ListEventsInput,
    { summary: "s", start_iso: "a", end_iso: "b", all_day: true, location: "l", description: "d", calendar_id: "c" } satisfies S.CreateEventInput,
    { event_id: "e", calendar_id: "c", summary: "s", start_iso: "a", end_iso: "b", all_day: true, location: "l", description: "d" } satisfies S.UpdateEventInput,
    { event_id: "e", calendar_id: "c" } satisfies S.DeleteEventInput,
    { query: "q", labels: ["l"], include_archived: true } satisfies S.SearchNotesInput,
    { title: "n", body: "b", list_items: ["i"], labels: ["l"] } satisfies S.CreateNoteInput,
    { note_id: "n", title: "t", replace_body: "b", append_text: "a", add_list_items: ["a"], remove_list_items: ["r"], check_list_items: ["c"] } satisfies S.UpdateNoteInput,
    { note_id: "n" } satisfies S.DeleteNoteInput,
  ];
  const tasks: S.ListTasksOutput = [{ ...task, list_id: "l" }];
  const events: S.ListEventsOutput = [event];
  const notes: S.SearchNotesOutput = [note];
  const raw: S.GoogleTasksResponse = { items: [task] };
  const outputs: [S.CreateTaskOutput, S.UpdateTaskOutput, S.DeleteTaskOutput, S.CreateEventOutput, S.UpdateEventOutput, S.DeleteEventOutput, S.CreateNoteOutput, S.UpdateNoteOutput, S.DeleteNoteOutput] = [mutation, mutation, mutation, mutation, mutation, mutation, mutation, mutation, mutation];
  expectTypeOf<S.TaskItem["list_id"]>().toEqualTypeOf<string>();
  expectTypeOf<Extract<S.UndoEntry, { domain: "tasks" }>["before_snapshot"]>().toEqualTypeOf<S.TaskSnapshot | null>();
  expectTypeOf<Extract<S.UndoEntry, { domain: "calendar" }>["before_snapshot"]>().toEqualTypeOf<S.EventSnapshot | null>();
  expectTypeOf<Extract<S.UndoEntry, { domain: "keep" }>["before_snapshot"]>().toEqualTypeOf<S.NoteSnapshot | null>();
  expect([inputs.length, tasks.length, events.length, notes.length, outputs.length, raw.items?.length]).toEqual([12, 1, 1, 1, 9, 1]);
});

test("Gemini and agent variants", () => {
  const audio: G.AgentInput = { kind: "audio", buffer: new ArrayBuffer(0), mimeType: "audio/mp4", recordedAt: "now", timezone: "UTC" };
  const text: G.AgentInput = { kind: "text", transcript: "hello", recordedAt: "now", timezone: "UTC" };
  const parts: G.GeminiPart[] = [
    { text: "thinking", thought: true, thoughtSignature: "sig" },
    { inlineData: { mimeType: audio.mimeType, data: "base64" } },
    { functionCall: { name: "list_tasks", args: {}, id: "1" } },
    { functionResponse: { name: "list_tasks", response: { items: [] }, id: "1" } },
  ];
  const request: G.GeminiGenerateRequest = { contents: [{ role: "user", parts }], generationConfig: { temperature: 0.1 } };
  const response: G.GeminiGenerateResponse = { candidates: [{ content: { role: "model", parts } }] };
  const result: G.AgentResult = { status: "ok", transcript: text.transcript, actions: [], undoEntries: [], display_summary: "done", display_subtitle: "" };
  expect(request.contents[0]?.parts).toHaveLength(4);
  expect(response.candidates?.[0]?.content.role).toBe("model");
  expect(result.status).toBe("ok");
});
