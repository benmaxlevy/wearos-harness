import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app } from "../../src/index";
import { sha256Hex } from "../../src/auth";
import type { Env } from "../../src/types/env";
import type { CaptureResponse } from "../../src/types/capture";
import type { IssueApiKeyResponse } from "../../src/types/auth";
import type { UndoEntry } from "../../src/types/sinks";
import { mockKv } from "../helpers/mockKv";
import { mockMcp, type MockCall } from "../helpers/mockMcp";
import { eventInstant } from "../../src/utils/time";
import { mockFetch } from "../helpers/mockFetch";

const id = "550e8400-e29b-41d4-a716-446655440000";
const subtleDescriptor = Object.getOwnPropertyDescriptor(
  crypto.subtle,
  "timingSafeEqual",
);
const json = (value: unknown) => Response.json(value);
const call = (name: string, args: Record<string, unknown>) => ({
  functionCall: { name, args },
});
const reply = (...parts: unknown[]) =>
  json({ candidates: [{ content: { role: "model", parts } }] });
const final = {
  text: JSON.stringify({
    status: "ok",
    transcript: "hello",
    display_summary: "Done",
    display_subtitle: "",
  }),
};
let env: Env;
let key: string;
let parts: unknown[][];
let requests: unknown[];
let mutations: string[];
let notes: {
  id: string;
  title: string;
  list_items: { text: string; checked: boolean }[];
  labels: string[];
  body: string | null;
  trashed?: boolean;
}[];
let event: Record<string, unknown>;
let created: Set<string>;
let tokenRequests: string[];
let taskBearer: string | null;
let deletedTask: Record<string, unknown> | null;
let deletedEvent: Record<string, unknown> | null;
let restoring: boolean;
let approvalTool: string | undefined;
let approvalCalls: MockCall[];
let dropCreateResponse: boolean;

function maybeAsk(rpc: MockCall) {
  if (rpc.params.name !== approvalTool) return;
  approvalCalls.push(rpc);
  if (rpc.params.inputResponses) return;
  return json({ jsonrpc: "2.0", id: rpc.id, result: {
    resultType: "input_required", requestState: '{"opaque":"bound to the call"}',
    inputRequests: { approval_choice: {
      method: "elicitation/create", params: { mode: "form", message: "Review this action",
        requestedSchema: { properties: { approval_choice: {
          title: "Allow once?", enum: ["ALLOW_ONCE", "DENY_ONCE"],
        } } },
      },
    } },
  } });
}

function eventFields(args: Record<string, unknown>, previous?: Record<string, unknown>) {
  const start = args.startTime as string | undefined;
  const end = args.endTime as string | undefined;
  const zone = args.timeZone as string ?? "UTC";
  const asInstant = (date: string) => new Date(eventInstant(date, zone)).toISOString();
  const oldStart = (previous?.start as { dateTime: string })?.dateTime;
  const oldEnd = (previous?.end as { dateTime: string })?.dateTime;
  return {
    ...previous,
    ...(args.summary !== undefined && { summary: args.summary }),
    ...(typeof args.description === "string" && args.description !== "" && { description: args.description }),
    ...(args.description === "" && { description: null }),
    ...(args.location !== undefined && { location: args.location }),
    ...(args.attendees !== undefined && { attendees: args.attendees }),
    ...(args.overrideReminders !== undefined && { overrideReminders: args.overrideReminders }),
    ...(args.useDefaultReminders !== undefined && { useDefaultReminders: args.useDefaultReminders }),
    ...(start && { start: { dateTime: asInstant(start) } }),
    ...(end ? { end: { dateTime: asInstant(end) } } : start && oldStart && oldEnd ?
      { end: { dateTime: new Date(Date.parse(asInstant(start)) + Date.parse(oldEnd) - Date.parse(oldStart)).toISOString() } } : {}),
  };
}

async function provision(user: string) {
  const response = await app.request(
    "/admin/keys",
    {
      method: "POST",
      headers: {
        "X-Admin-Secret": "secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_id: user }),
    },
    env,
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as IssueApiKeyResponse).api_key;
}
async function oauth(user: string) {
  const login = await app.request(
    `/auth/login?secret=secret&user_id=${user}`,
    {},
    env,
  );
  expect(login.status).toBe(302);
  const state = new URL(login.headers.get("location")!).searchParams.get(
    "state",
  )!;
  expect(await env.PIPELINE_KV.get(`oauth:state:${state}`, "json")).toEqual({
    userId: user,
  });
  expect(
    (await app.request(`/auth/callback?code=code&state=${state}`, {}, env))
      .status,
  ).toBe(200);
  expect(await env.PIPELINE_KV.get(`oauth:state:${state}`)).toBeNull();
}
function capture(token = key, captureId = id, headers = {}, transcript = "hello") {
  return app.request(
    "/v1/capture",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": captureId,
        ...headers,
      },
      body: JSON.stringify({
        transcript,
        recorded_at: "2026-12-15T17:33:00-05:00",
        timezone: "America/New_York",
        client_capture_id: captureId,
      }),
    },
    env,
  );
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-15T22:33:00Z"));
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    configurable: true,
    value: (a: Uint8Array, b: Uint8Array) => a.every((v, i) => v === b[i]),
  });
  env = {
    PIPELINE_KV: mockKv(),
    AUTH_SETUP_SECRET: "secret",
    GOOGLE_CLIENT_ID: "client",
    GOOGLE_CLIENT_SECRET: "client-secret",
    GOOGLE_REDIRECT_URI: "https://worker/auth/callback",
    GEMINI_MODEL: "test",
    GEMINI_API_KEY: "gemini",
    DEFAULT_TASKS_LIST: "My Tasks",
    DEFAULT_CALENDAR_ID: "primary",
    KEEP_BRIDGE_URL: "https://keep.example",
    KEEP_BRIDGE_TOKEN: "bridge",
  } as Env;
  parts = [];
  requests = [];
  mutations = [];
  created = new Set();
  tokenRequests = [];
  taskBearer = null;
  restoring = false;
  approvalTool = undefined;
  approvalCalls = [];
  dropCreateResponse = false;
  deletedTask = {
    id: "old-task",
    title: "Task to delete",
    description: "Remember",
    taskListId: "list",
  };
  deletedEvent = {
    id: "old-event",
    summary: "Dentist",
    start: { dateTime: "2026-12-16T10:00:00Z" },
    end: { dateTime: "2026-12-16T11:00:00Z" },
    location: "Office",
    attendees: [{ email: "a@example.com" }],
  };
  notes = [
    {
      id: "existing",
      title: "Shopping",
      list_items: [{ text: "Milk", checked: true }],
      labels: [],
      body: null,
    },
  ];
  event = {
    id: "existing-event",
    summary: "Dentist",
    start: { dateTime: "2026-12-16T10:00:00Z" },
    end: { dateTime: "2026-12-16T11:00:00Z" },
    location: "Office",
    attendees: [{ email: "a@example.com" }],
  };
  mockFetch([
    {
      method: "POST",
      url: "https://oauth2.googleapis.com/token",
      response: async (r) => {
        const raw = await r.text();
        tokenRequests.push(raw);
        const p = new URLSearchParams(raw);
        return json({
          access_token:
            p.get("grant_type") === "refresh_token" ? "refreshed" : "access",
          refresh_token: "refresh",
          expires_in: 180,
        });
      },
    },
    {
      method: "POST",
      url: "https://generativelanguage.googleapis.com/v1beta/models/test:generateContent",
      response: async (r) => {
        requests.push(await r.json());
        const next = parts.shift();
        if (!next) throw new Error("Unexpected Gemini call");
        return reply(...next);
      },
    },
    mockMcp("tasks", (rpc, request) => {
      const { name, arguments: args } = rpc.params;
      taskBearer = request.headers.get("authorization");
      const approval = maybeAsk(rpc);
      if (approval) return approval;
      switch (name) {
        case "list_task_lists": return { taskLists: [{ id: "list", title: "My Tasks" }] };
        case "list_tasks": return { tasks: deletedTask ? [deletedTask] : [] };
        case "get_task": return deletedTask;
        case "create_task":
          mutations.push("task:create");
          created.add("task");
          if (dropCreateResponse) throw new Error("socket closed after the write");
          return { id: "task", ...args };
        case "delete_task":
          if (args.taskId === "old-task") {
            mutations.push("task:remove");
            deletedTask = { ...deletedTask, deleted: true };
          } else {
            mutations.push("task:delete");
            created.delete("task");
          }
          return { id: args.taskId, deleted: true };
        case "undelete_task":
          mutations.push("task:restore");
          deletedTask = { ...deletedTask, deleted: false };
          return deletedTask;
        default: throw new Error("Unexpected Tasks tool " + name);
      }
    }),
    mockMcp("calendar", rpc => {
      const { name, arguments: args, inputResponses } = rpc.params;
      const approval = maybeAsk(rpc);
      if (approval) return approval;
      if (inputResponses?.approval_choice && (inputResponses.approval_choice as { action: string }).action === "decline")
        return json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", isError: true,
          content: [{ type: "text", text: "Action canceled. The user declined the confirmation request." }] } });
      switch (name) {
        case "list_events": return { events: [restoring ? deletedEvent : event] };
        case "get_event": return args.eventId === "old-event" ? deletedEvent : event;
        case "create_event":
          if (restoring) {
            mutations.push("event:restore");
            deletedEvent = { id: "new-event", ...eventFields(args) };
            return deletedEvent;
          }
          mutations.push("event:create");
          created.add("event");
          return { id: "event", ...eventFields(args) };
        case "delete_event":
          if (args.eventId === "old-event") {
            mutations.push("event:remove");
            deletedEvent = null;
          } else {
            mutations.push("event:delete");
            created.delete("event");
          }
          return { id: args.eventId, status: "cancelled" };
        case "update_event":
          mutations.push("event:patch");
          event = eventFields(args, event);
          return event;
        default: throw new Error("Unexpected Calendar tool " + name);
      }
    }),
    {
      method: "POST",
      url: "https://keep.example/notes",
      response: async (r) => {
        mutations.push("note:create");
        created.add("note");
        return json({ id: "note", ...((await r.json()) as object) });
      },
    },
    {
      method: "POST",
      url: "https://keep.example/notes/note/trash",
      response: () => {
        mutations.push("note:trash");
        created.delete("note");
        return new Response(null, { status: 204 });
      },
    },
    {
      method: "GET",
      url: "https://keep.example/notes/search?q=Shopping",
      response: () => json({ notes: notes.filter((n) => !n.trashed) }),
    },
    {
      method: "GET",
      url: "https://keep.example/notes/existing",
      response: () => json(notes[0]),
    },
    {
      method: "PATCH",
      url: "https://keep.example/notes/existing",
      response: async (r) => {
        const body = (await r.json()) as {
          add_list_items?: string[];
          list_items?: (typeof notes)[0]["list_items"];
          title?: string;
          labels?: string[];
          body?: string | null;
        };
        mutations.push("note:patch");
        if (body.add_list_items)
          notes[0]!.list_items.push(
            ...body.add_list_items.map((text) => ({ text, checked: false })),
          );
        if (body.list_items) notes[0]!.list_items = body.list_items;
        if (body.title) notes[0]!.title = body.title;
        return json(notes[0]);
      },
    },
    {
      method: "POST",
      url: "https://keep.example/notes/existing/trash",
      response: () => {
        mutations.push("note:trash-existing");
        notes[0]!.trashed = true;
        return new Response(null, { status: 204 });
      },
    },
    {
      method: "POST",
      url: "https://keep.example/notes/existing/untrash",
      response: () => {
        mutations.push("note:untrash");
        notes[0]!.trashed = false;
        return new Response(null, { status: 204 });
      },
    },
  ]);
  key = await provision("user_a");
});
it("moves an event and appends a checklist, then restores snapshots in reverse order", async () => {
  await oauth("user_a");
  parts.push(
    [
      call("list_events", { query: "Dentist" }),
      call("search_notes", { query: "Shopping" }),
    ],
    [
      call("update_event", {
        event_id: "existing-event",
        start_iso: "2026-12-17T10:00:00Z",
        description: "New detail",
      }),
      call("update_note", { note_id: "existing", add_list_items: ["Bread"] }),
    ],
    [final],
  );
  const response = await capture();
  expect(response.status).toBe(201);
  const result = (await response.json()) as CaptureResponse;
  expect(event.start).toMatchObject({ dateTime: "2026-12-17T10:00:00.000Z" });
  expect(event.end).toMatchObject({ dateTime: "2026-12-17T11:00:00.000Z" });
  expect(event.description).toBe("New detail");
  expect(event.location).toBe("Office");
  expect(event.attendees).toEqual([{ email: "a@example.com" }]);
  expect(notes[0]!.list_items.map((x) => x.text)).toEqual(["Milk", "Bread"]);
  const entries = await env.PIPELINE_KV.get<UndoEntry[]>(
    `undo:user_a:${result.capture_id}`,
    "json",
  );
  const before = mutations.length;
  expect(
    (
      await app.request(
        `/v1/capture/${result.capture_id}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${key}` } },
        env,
      )
    ).status,
  ).toBe(200);
  expect(mutations.slice(before)).toEqual(
    entries!
      .map((e) => (e.domain === "calendar" ? "event:patch" : "note:patch"))
      .reverse(),
  );
  expect(notes[0]!.list_items).toEqual([{ text: "Milk", checked: true }]);
  expect(event.start).toMatchObject({ dateTime: "2026-12-16T10:00:00.000Z" });
  expect(event.location).toBe("Office");
  expect(event.description).toBeNull();
  expect(event.attendees).toEqual([{ email: "a@example.com" }]);
});
it.each([0, 1, 2])("guards deletion with %i search matches", async (count) => {
  notes = Array.from({ length: count }, (_, i) => ({
    id: i ? "other" : "existing",
    title: "Shopping",
    list_items: [],
    labels: [],
    body: null,
  }));
  parts.push(
    [call("search_notes", { query: "Shopping" })],
    [call("delete_note", { note_id: "existing" })],
  );
  if (count === 1) parts.push([final]);
  const response = await capture();
  expect(response.status).toBe(count === 0 ? 404 : count === 1 ? 201 : 409);
  if (count !== 1) {
    expect(mutations).toEqual([]);
    expect(await response.json()).toMatchObject({
      error: count === 0 ? "target_not_found" : "ambiguous_target",
    });
    return;
  }
  const result = (await response.json()) as CaptureResponse;
  expect(notes[0]!.trashed).toBe(true);
  expect(
    (
      await app.request(
        `/v1/capture/${result.capture_id}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${key}` } },
        env,
      )
    ).status,
  ).toBe(200);
  expect(notes[0]!.trashed).toBe(false);
  expect(mutations).toEqual(["note:trash-existing", "note:untrash"]);
});
it("undeletes a task and recreates a deleted event in reverse order only once", async () => {
  await oauth("user_a");
  restoring = true;
  parts.push(
    [
      call("list_tasks", { query: "Task to delete" }),
      call("list_events", { query: "Dentist" }),
    ],
    [
      call("delete_task", { task_id: "old-task", list_id: "list" }),
      call("delete_event", { event_id: "old-event" }),
    ],
    [final],
  );
  const response = await capture();
  expect(response.status).toBe(201);
  const result = (await response.json()) as CaptureResponse;
  expect(deletedTask).toMatchObject({ id: "old-task", deleted: true });
  expect(deletedEvent).toBeNull();
  const entries = await env.PIPELINE_KV.get<UndoEntry[]>(
    `undo:user_a:${result.capture_id}`,
    "json",
  );
  const undo = () =>
    app.request(
      `/v1/capture/${result.capture_id}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${key}` } },
      env,
    );
  const start = mutations.length;
  expect((await undo()).status).toBe(200);
  expect(mutations.slice(start)).toEqual(
    entries!
      .map((e) => (e.domain === "tasks" ? "task:restore" : "event:restore"))
      .reverse(),
  );
  expect(deletedTask).toMatchObject({
    id: "old-task", deleted: false, title: "Task to delete", description: "Remember", taskListId: "list",
  });
  expect(deletedEvent).toMatchObject({
    id: "new-event",
    summary: "Dentist",
    start: { dateTime: "2026-12-16T10:00:00.000Z" },
    end: { dateTime: "2026-12-16T11:00:00.000Z" },
    location: "Office",
    attendees: [{ email: "a@example.com" }],
  });
  const writes = mutations.length;
  expect((await undo()).status).toBe(200);
  expect(mutations).toHaveLength(writes);
});
afterEach(() => {
  if (subtleDescriptor)
    Object.defineProperty(crypto.subtle, "timingSafeEqual", subtleDescriptor);
  else Reflect.deleteProperty(crypto.subtle, "timingSafeEqual");
  vi.unstubAllGlobals();
  vi.useRealTimers();
  expect(parts).toEqual([]);
});
it("provisions OAuth, reports health and refreshes an expired token", async () => {
  await oauth("user_a");
  expect(await env.PIPELINE_KV.get("oauth:google:refresh_token:user_a")).toBe(
    "refresh",
  );
  const health = await (await app.request("/health", {}, env)).json();
  expect(health).toEqual({
    status: "ok",
    oauth_configured: true,
    keep_configured: true,
  });
  expect(JSON.stringify(health)).not.toContain("refresh");
  vi.advanceTimersByTime(61_000);
  parts.push([call("create_task", { title: "Task", list_name: "My Tasks" })]);
  expect((await capture()).status).toBe(201);
  expect(await env.PIPELINE_KV.get("oauth:google:access_token:user_a")).toBe(
    "refreshed",
  );
  expect(new URLSearchParams(tokenRequests[1]).get("grant_type")).toBe(
    "refresh_token",
  );
  expect(new URLSearchParams(tokenRequests[1]).get("refresh_token")).toBe(
    "refresh",
  );
  expect(taskBearer).toBe("Bearer refreshed");
});
it("rejects missing, invalid and inactive credentials on both routes", async () => {
  await env.PIPELINE_KV.put(
    `apikey:${await sha256Hex("inactive")}`,
    JSON.stringify({ userId: "user_a", active: false }),
  );
  for (const token of ["", "invalid", "inactive"])
    for (const method of ["POST", "DELETE"]) {
      const response = await app.request(
        method === "POST" ? "/v1/capture" : "/v1/capture/cap_missing",
        { method, headers: token ? { Authorization: `Bearer ${token}` } : {} },
        env,
      );
      expect(response.status).toBe(401);
    }
});
it("creates across domains, caches per user and undoes in reverse order", async () => {
  await oauth("user_a");
  parts.push([
    call("create_task", { title: "Task", list_name: "My Tasks" }),
    call("create_event", {
      summary: "Event",
      start_iso: "2026-12-16T10:00:00Z",
    }),
    call("create_note", { title: "Note" }),
  ]);
  const first = await capture();
  expect(first.status).toBe(201);
  const result = (await first.json()) as CaptureResponse;
  expect(result.actions).toHaveLength(3);
  const count = requests.length;
  const writes = mutations.length;
  expect(created.size).toBe(3);
  const retry = await capture();
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual(result);
  expect(requests).toHaveLength(count);
  expect(mutations).toHaveLength(writes);
  const other = await provision("user_b");
  expect(
    (
      await app.request(
        `/v1/capture/${result.capture_id}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${other}` } },
        env,
      )
    ).status,
  ).toBe(404);
  parts.push([final]);
  const second = await capture(other);
  expect(second.status).toBe(201);
  expect(((await second.json()) as CaptureResponse).capture_id).not.toBe(
    result.capture_id,
  );
  expect(await env.PIPELINE_KV.get(`idem:user_a:${id}`)).not.toBeNull();
  expect(await env.PIPELINE_KV.get(`idem:user_b:${id}`)).not.toBeNull();
  const entries = await env.PIPELINE_KV.get<UndoEntry[]>(
    `undo:user_a:${result.capture_id}`,
    "json",
  );
  const before = mutations.length;
  const undo = () =>
    app.request(
      `/v1/capture/${result.capture_id}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${key}` } },
      env,
    );
  expect((await undo()).status).toBe(200);
  const expected = entries!
    .map(
      (e) =>
        ({
          tasks: "task:delete",
          calendar: "event:delete",
          keep: "note:trash",
        })[e.domain],
    )
    .reverse();
  expect(mutations.slice(before)).toEqual(expected);
  expect(created.size).toBe(0);
  expect((await undo()).status).toBe(200);
  expect(mutations.slice(before)).toEqual(expected);
});
it("accepts watch audio and rejects oversized uploads", async () => {
  const send = (size: number) => {
    const form = new FormData();
    form.set(
      "audio",
      new File([new Uint8Array(size)], "voice.m4a", { type: "audio/mp4" }),
    );
    form.set("recorded_at", "2026-12-15T17:33:00-05:00");
    form.set("timezone", "America/New_York");
    form.set("client_capture_id", id);
    return app.request(
      "/v1/capture",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Idempotency-Key": id },
        body: form,
      },
      env,
    );
  };
  expect((await send(2 * 1024 * 1024 + 1)).status).toBe(413);
  parts.push([final]);
  expect((await send(2)).status).toBe(201);
  expect(requests[0]).toMatchObject({
    contents: [{ parts: [{ inlineData: { mimeType: "audio/m4a" } }] }],
  });
});

it("resumes a pending capture and a pending Undo only after explicit approval", async () => {
  await oauth("user_a");
  approvalTool = "create_event";
  parts.push([
    call("create_task", { title: "Trash", scheduled_iso: "tomorrowT19:00:00" }),
    call("create_event", { summary: "Dinner", start_iso: "tomorrowT19:00:00", popup_reminder_minutes: 5 }),
  ]);
  const pending = await capture();
  expect(pending.status).toBe(409);
  const payload = await pending.json() as { error: string; approval: { id: string; allow_once: boolean } };
  expect(payload).toMatchObject({ error: "approval_required", approval: { allow_once: true, tool: "create_event" } });
  expect(JSON.stringify(payload)).not.toContain("opaque");
  expect(mutations).toEqual(["task:create"]);
  expect((await capture()).status).toBe(409);
  const headers = { "X-Approval-Id": payload.approval.id, "X-Approval-Decision": "allow_once" };
  expect((await capture(key, id, headers, "changed command")).status).toBe(400);
  const other = await provision("user_b");
  const otherResponse = await capture(other, id, headers);
  expect(otherResponse.status).toBe(404);
  const approved = await capture(key, id, headers);
  expect(approved.status).toBe(201);
  expect(approvalCalls[1]?.params.arguments).toEqual(approvalCalls[0]?.params.arguments);
  expect(approvalCalls[1]?.params).toMatchObject({
    requestState: '{"opaque":"bound to the call"}',
    inputResponses: { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
  });
  const complete = await approved.json() as CaptureResponse;
  expect(complete.actions.map(action => action.backend)).toEqual(["mcp", "mcp"]);
  expect(mutations).toEqual(["task:create", "event:create"]);
  expect((await capture(key, id, headers)).status).toBe(200);
  expect(requests).toHaveLength(1);

  approvalTool = "delete_event";
  const undo = (extra = {}) => app.request(`/v1/capture/${complete.capture_id}`, {
    method: "DELETE", headers: { Authorization: `Bearer ${key}`, ...extra },
  }, env);
  const pendingUndo = await undo();
  expect(pendingUndo.status).toBe(409);
  const undoBody = await pendingUndo.json() as { approval: { id: string } };
  expect(undoBody).toMatchObject({ error: "approval_required", undone: false });
  expect((await undo(headers)).status).toBe(404);
  expect(created.size).toBe(2);
  const approvedUndo = await undo({ "X-Approval-Id": undoBody.approval.id, "X-Approval-Decision": "allow_once" });
  expect(await approvedUndo.json()).toMatchObject({ undone: true, reverted_count: 2 });
  expect(created.size).toBe(0);
  expect(await (await undo()).json()).toMatchObject({ undone: true, reverted_count: 0 });
});

it("reports denial without performing the write or asking Gemini to retry it", async () => {
  await oauth("user_a");
  approvalTool = "create_event";
  parts.push([call("create_event", { summary: "Dinner", start_iso: "+5m" })]);
  const pending = await capture();
  const { approval } = await pending.json() as { approval: { id: string } };
  const denied = await capture(key, id, { "X-Approval-Id": approval.id, "X-Approval-Decision": "deny" });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ error: "approval_denied" });
  expect((await capture()).status).toBe(403);
  expect(requests).toHaveLength(1);
  expect(mutations).toEqual([]);
});

it("does not repeat an MCP write after a lost response", async () => {
  await oauth("user_a");
  dropCreateResponse = true;
  parts.push([call("create_task", { title: "Trash", scheduled_iso: "+5m" })]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await capture();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "write_outcome_unknown" });
  }
  expect(requests).toHaveLength(1);
  expect(mutations).toEqual(["task:create"]);
});

it("recovers capture result storage after a confirmed write without repeating it", async () => {
  await oauth("user_a");
  parts.push([call("create_task", { title: "Trash", scheduled_iso: "+5m" })]);
  const put = env.PIPELINE_KV.put.bind(env.PIPELINE_KV);
  let fail = true;
  vi.spyOn(env.PIPELINE_KV, "put").mockImplementation(async (key, value, options) => {
    if (fail && key.startsWith("idem:")) {
      fail = false;
      throw new Error("storage failure");
    }
    await put(key, value, options);
  });
  try {
    expect((await capture()).status).toBe(502);
    expect((await capture()).status).toBe(201);
    expect((await capture()).status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(mutations).toEqual(["task:create"]);
  } finally {
    vi.mocked(env.PIPELINE_KV.put).mockRestore();
  }
});

it("can Undo the completed part of a capture while another write waits for approval", async () => {
  await oauth("user_a");
  approvalTool = "create_event";
  parts.push([
    call("create_task", { title: "Trash", scheduled_iso: "+5m" }),
    call("create_event", { summary: "Dinner", start_iso: "+8m" }),
  ]);
  const response = await capture();
  const pending = await response.json() as { capture_id: string; approval: { id: string } };
  expect(response.status).toBe(409);
  expect(pending).toMatchObject({ actions: [{ domain: "tasks", external_id: "task", backend: "mcp" }] });
  const undo = await app.request(`/v1/capture/${pending.capture_id}`, {
    method: "DELETE", headers: { Authorization: `Bearer ${key}` },
  }, env);
  expect(await undo.json()).toMatchObject({ undone: true, reverted_count: 1 });
  const declined = await capture(key, id, { "X-Approval-Id": pending.approval.id, "X-Approval-Decision": "allow_once" });
  expect(declined.status).toBe(409);
  expect(await declined.json()).toMatchObject({ error: "capture_cancelled" });
  expect(mutations).toEqual(["task:create", "task:delete"]);
});

it("replays the exact Calendar delete after the unique lookup and Google approval", async () => {
  await oauth("user_a");
  restoring = true;
  approvalTool = "delete_event";
  parts.push(
    [call("list_events", { query: "Dentist" })],
    [call("delete_event", { event_id: "old-event" })],
    [final],
  );
  const pending = await capture();
  expect(pending.status).toBe(409);
  const data = await pending.json() as { approval: { id: string } };
  expect(data).toMatchObject({ error: "approval_required", approval: { tool: "delete_event" } });
  expect(mutations).toEqual([]);
  expect(requests).toHaveLength(2);
  const resumed = await capture(key, id, { "X-Approval-Id": data.approval.id, "X-Approval-Decision": "allow_once" });
  expect(resumed.status).toBe(201);
  expect(requests).toHaveLength(3);
  expect(mutations).toEqual(["event:remove"]);
  expect(approvalCalls[0]?.params.arguments).toEqual(approvalCalls[1]?.params.arguments);
});
