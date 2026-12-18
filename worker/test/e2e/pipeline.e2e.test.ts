import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { app } from "../../src/index";
import { sha256Hex } from "../../src/auth";
import { setToolPermission } from "../../src/integrations/registry";
import type { Env } from "../../src/types/env";
import type { CaptureResponse } from "../../src/types/capture";
import type { UndoEntry } from "../../src/types/sinks";
import { createMockD1 } from "../helpers/mockD1";
import { ensureTestUser, seedGoogleMcpConnection, TEST_INTEGRATION_KEY } from "../helpers/mockGoogleConnections";
import { mockKv } from "../helpers/mockKv";
import { mockMcp, type MockCall } from "../helpers/mockMcp";
import { eventInstant } from "../../src/utils/time";
import { mockFetch } from "../helpers/mockFetch";

const id = "550e8400-e29b-41d4-a716-446655440000";
const subtleDescriptor = Object.getOwnPropertyDescriptor(crypto.subtle, "timingSafeEqual");
const json = (value: unknown) => Response.json(value);
const call = (name: string, args: Record<string, unknown>) => ({ functionCall: { name, args } });
const reply = (...parts: unknown[]) => json({ candidates: [{ content: { role: "model", parts } }] });
const final = {
  text: JSON.stringify({
    status: "ok",
    transcript: "hello",
    display_summary: "Done",
    display_subtitle: "",
  }),
};

let db: D1Database;
let disposeD1: () => Promise<void>;
let env: Env;
let key: string;
let parts: unknown[][];
let requests: Array<{ tools?: Array<{ functionDeclarations?: Array<{ name: string }> }>; contents?: unknown[] }>;
let mutations: string[];
let tasksList: Record<string, unknown>[];
let event: Record<string, unknown>;
let eventsList: Record<string, unknown>[];
let created: Set<string>;
let tokenRequests: string[];
let taskBearer: string | null;
let deletedTask: Record<string, unknown> | null;
let deletedEvent: Record<string, unknown> | null;
let restoring: boolean;
let approvalTool: string | undefined;
let approvalCalls: MockCall[];
let dropCreateResponse: boolean;
let userSeq = 0;

function maybeAsk(rpc: MockCall) {
  if (rpc.params.name !== approvalTool) return;
  approvalCalls.push(rpc);
  if (rpc.params.inputResponses) return;
  return json({
    jsonrpc: "2.0",
    id: rpc.id,
    result: {
      resultType: "input_required",
      requestState: '{"opaque":"bound to the call"}',
      inputRequests: {
        approval_choice: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Review this action",
            requestedSchema: {
              properties: {
                approval_choice: {
                  title: "Allow once?",
                  enum: ["ALLOW_ONCE", "DENY_ONCE"],
                },
              },
            },
          },
        },
      },
    },
  });
}

function eventFields(args: Record<string, unknown>, previous?: Record<string, unknown>) {
  const start = args.startTime as string | undefined;
  const end = args.endTime as string | undefined;
  const zone = (args.timeZone as string) ?? "UTC";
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
    ...(end
      ? { end: { dateTime: asInstant(end) } }
      : start && oldStart && oldEnd
        ? {
            end: {
              dateTime: new Date(
                Date.parse(asInstant(start)) + Date.parse(oldEnd) - Date.parse(oldStart),
              ).toISOString(),
            },
          }
        : {}),
  };
}

async function provision(userId: string, revoked = false): Promise<string> {
  const token = crypto.randomUUID();
  await ensureTestUser(db, userId);
  await db
    .prepare(
      "INSERT OR REPLACE INTO devices (id, user_id, label, token_hash, created_at, revoked_at) VALUES (?, ?, 'watch', ?, '2026-01-01T00:00:00Z', ?)",
    )
    .bind(crypto.randomUUID(), userId, await sha256Hex(token), revoked ? "2026-01-02T00:00:00Z" : null)
    .run();
  return token;
}

async function connectGoogle(
  userId: string,
  options: {
    tasksPermissions?: Partial<Record<string, "deny" | "ask" | "allow">>;
    calendarPermissions?: Partial<Record<string, "deny" | "ask" | "allow">>;
    expiresAt?: string | null;
    accessToken?: string;
    refreshToken?: string;
  } = {},
) {
  const tasks = await seedGoogleMcpConnection({
    db,
    env,
    userId,
    service: "tasks",
    accessToken: options.accessToken ?? "access",
    refreshToken: options.refreshToken ?? "refresh",
    expiresAt: options.expiresAt,
    permissions: options.tasksPermissions,
  });
  const calendar = await seedGoogleMcpConnection({
    db,
    env,
    userId,
    service: "calendar",
    accessToken: options.accessToken ?? "access",
    refreshToken: options.refreshToken ?? "refresh",
    expiresAt: options.expiresAt,
    permissions: options.calendarPermissions,
  });
  return { tasks, calendar };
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

beforeAll(async () => {
  ({ db, dispose: disposeD1 } = await createMockD1());
});

afterAll(async () => {
  await disposeD1?.();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-15T22:33:00Z"));
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    configurable: true,
    value: (a: Uint8Array, b: Uint8Array) => a.every((v, i) => v === b[i]),
  });
  userSeq += 1;
  env = {
    PIPELINE_KV: mockKv(),
    DB: db,
    GOOGLE_CLIENT_ID: "client",
    GOOGLE_CLIENT_SECRET: "client-secret",
    GEMINI_MODEL: "test",
    GEMINI_API_KEY: "gemini",
    INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
  };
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
  tasksList = [deletedTask];
  deletedEvent = {
    id: "old-event",
    summary: "Dentist",
    start: { dateTime: "2026-12-16T10:00:00Z" },
    end: { dateTime: "2026-12-16T11:00:00Z" },
    location: "Office",
    attendees: [{ email: "a@example.com" }],
  };
  event = {
    id: "existing-event",
    summary: "Dentist",
    start: { dateTime: "2026-12-16T10:00:00Z" },
    end: { dateTime: "2026-12-16T11:00:00Z" },
    location: "Office",
    attendees: [{ email: "a@example.com" }],
  };
  eventsList = [event];
  mockFetch([
    {
      method: "POST",
      url: "https://oauth2.googleapis.com/token",
      response: async (r) => {
        const raw = await r.text();
        tokenRequests.push(raw);
        const p = new URLSearchParams(raw);
        return json({
          access_token: p.get("grant_type") === "refresh_token" ? "refreshed" : "access",
          token_type: "Bearer",
          refresh_token: "refresh",
          expires_in: 180,
        });
      },
    },
    {
      method: "POST",
      url: "https://generativelanguage.googleapis.com/v1beta/models/test:generateContent",
      response: async (r) => {
        requests.push((await r.json()) as (typeof requests)[0]);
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
        case "list_task_lists":
          return { taskLists: [{ id: "list", title: "My Tasks" }] };
        case "list_tasks":
          return { tasks: tasksList };
        case "get_task":
          return deletedTask;
        case "create_task":
          mutations.push("task:create");
          created.add("task");
          if (dropCreateResponse) throw new Error("socket closed after the write");
          return { id: "task", ...args };
        case "update_task":
          mutations.push("task:patch");
          deletedTask = { ...deletedTask, ...args };
          return deletedTask;
        case "complete_task":
          mutations.push("task:complete");
          deletedTask = { ...deletedTask, completed: true };
          return deletedTask;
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
        default:
          throw new Error("Unexpected Tasks tool " + name);
      }
    }),
    mockMcp("calendar", (rpc) => {
      const { name, arguments: args, inputResponses } = rpc.params;
      const approval = maybeAsk(rpc);
      if (approval) return approval;
      if (
        inputResponses?.approval_choice &&
        (inputResponses.approval_choice as { action: string }).action === "decline"
      ) {
        return json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resultType: "complete",
            isError: true,
            content: [{ type: "text", text: "Action canceled. The user declined the confirmation request." }],
          },
        });
      }
      switch (name) {
        case "list_events":
          return { events: restoring ? (deletedEvent ? [deletedEvent] : []) : eventsList };
        case "get_event":
          return args.eventId === "old-event" ? deletedEvent : event;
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
        default:
          throw new Error("Unexpected Calendar tool " + name);
      }
    }),
  ]);
  key = await provision(`user_a_${userSeq}`);
});

afterEach(() => {
  if (subtleDescriptor) Object.defineProperty(crypto.subtle, "timingSafeEqual", subtleDescriptor);
  else Reflect.deleteProperty(crypto.subtle, "timingSafeEqual");
  vi.unstubAllGlobals();
  vi.useRealTimers();
  expect(parts).toEqual([]);
});

const userA = () => `user_a_${userSeq}`;
const userB = () => `user_b_${userSeq}`;

it("answers general questions for a fresh user with zero integrations and minimal health", async () => {
  const health = await (await app.request("/health", {}, env)).json();
  expect(health).toEqual({ status: "ok" });

  parts.push([
    {
      text: JSON.stringify({
        status: "ok",
        transcript: "What is 2+2?",
        display_summary: "4",
        display_subtitle: "",
        answer: "Four.",
      }),
    },
  ]);
  const res = await capture();
  expect(res.status).toBe(201);
  expect(await res.json()).toMatchObject({ answer: "Four.", actions: [] });
  expect(requests[0]?.tools).toBeUndefined();
});

it("persists and replays an action-only capture from durable history after the KV response expires", async () => {
  await connectGoogle(userA());
  parts.push(
    [call("create_task", { title: "Buy milk" })],
    [{ text: JSON.stringify({ status: "ok", transcript: "Buy milk", display_summary: "Task created", display_subtitle: "" }) }],
  );
  const first = await capture();
  expect(first.status).toBe(201);
  const original = await first.json() as CaptureResponse;
  expect(original.actions).toHaveLength(1);
  await env.PIPELINE_KV.delete(`idem:${userA()}:${id}`);

  const retry = await capture();
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual(original);
  expect(requests).toHaveLength(2);
  const history = await app.request(`/v1/conversations/${id}`, { headers: { Authorization: `Bearer ${key}` } }, env);
  expect(history.status).toBe(200);
  expect(await history.json()).toMatchObject({ turns: [{ actions: [{ title: "Buy milk" }] }] });
});

it("moves a Calendar event preserving untouched fields, then restores its snapshot on Undo", async () => {
  await connectGoogle(userA());
  parts.push(
    [call("list_events", { query: "Dentist" })],
    [
      call("update_event", {
        event_id: "existing-event",
        start_iso: "2026-12-17T10:00:00Z",
        description: "New detail",
      }),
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

  const undoRes = await app.request(
    `/v1/capture/${result.capture_id}`,
    { method: "DELETE", headers: { Authorization: `Bearer ${key}` } },
    env,
  );
  expect(undoRes.status).toBe(200);
  expect(event.start).toMatchObject({ dateTime: "2026-12-16T10:00:00.000Z" });
  expect(event.location).toBe("Office");
  expect(event.description).toBeNull();
  expect(event.attendees).toEqual([{ email: "a@example.com" }]);
});

it.each([0, 1, 2])("guards task deletion with %i lookup matches", async (count) => {
  await connectGoogle(userA());
  tasksList = Array.from({ length: count }, (_, i) => ({
    id: i ? "other-task" : "old-task",
    title: "Task to delete",
    taskListId: "list",
  }));
  parts.push(
    [call("list_tasks", { query: "Task to delete" })],
    [call("delete_task", { task_id: "old-task", list_id: "list" })],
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
  expect(deletedTask).toMatchObject({ deleted: true });
  expect(
    (
      await app.request(
        `/v1/capture/${result.capture_id}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${key}` } },
        env,
      )
    ).status,
  ).toBe(200);
  expect(deletedTask).toMatchObject({ deleted: false });
  expect(mutations).toEqual(["task:remove", "task:restore"]);
});

it("undeletes a task and recreates a deleted event in reverse order only once", async () => {
  await connectGoogle(userA());
  restoring = true;
  parts.push(
    [call("list_tasks", { query: "Task to delete" }), call("list_events", { query: "Dentist" })],
    [
      call("delete_task", { task_id: "old-task", list_id: "list" }),
      call("delete_event", { event_id: "old-event" }),
    ],
    [final],
  );
  const response = await capture();
  expect(response.status).toBe(201);
  const result = (await response.json()) as CaptureResponse;
  const entries = await env.PIPELINE_KV.get<UndoEntry[]>(`undo:${userA()}:${result.capture_id}`, "json");
  const undo = () =>
    app.request(
      `/v1/capture/${result.capture_id}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${key}` } },
      env,
    );
  const start = mutations.length;
  expect((await undo()).status).toBe(200);
  expect(mutations.slice(start)).toEqual(
    entries!.map((e) => (e.domain === "tasks" ? "task:restore" : "event:restore")).reverse(),
  );
  const writes = mutations.length;
  expect((await undo()).status).toBe(200);
  expect(mutations).toHaveLength(writes);
});

it("refreshes an expired per-connection OAuth grant transparently without deployment tokens", async () => {
  await connectGoogle(userA(), {
    expiresAt: new Date(Date.now() - 10_000).toISOString(),
    accessToken: "expired-access",
    refreshToken: "conn-refresh",
  });
  parts.push([call("create_task", { title: "Task", list_name: "My Tasks" })], [final]);
  expect((await capture()).status).toBe(201);
  expect(new URLSearchParams(tokenRequests[0]).get("grant_type")).toBe("refresh_token");
  expect(new URLSearchParams(tokenRequests[0]).get("refresh_token")).toBe("conn-refresh");
  expect(taskBearer).toBe("Bearer refreshed");
  expect(await env.PIPELINE_KV.get(`oauth:google:refresh_token:${userA()}`)).toBeNull();
});

it("retains an adapter's refreshed grant through upstream approval and retry", async () => {
  await connectGoogle(userA(), { expiresAt: new Date(Date.now() - 10_000).toISOString() });
  approvalTool = "create_task";
  parts.push([call("create_task", { title: "Trash" })], [final]);
  const pending = await capture();
  expect(pending.status).toBe(409);
  const { approval } = (await pending.json()) as { approval: { id: string } };
  const done = await capture(key, id, { "X-Approval-Id": approval.id, "X-Approval-Decision": "allow_once" });
  expect(done.status).toBe(201);
  expect(mutations).toEqual(["task:create"]);
  expect(tokenRequests).toHaveLength(1);
});

it("asks separately before a task status write and retains the confirmed field change when declined", async () => {
  await connectGoogle(userA(), { tasksPermissions: { complete_task: "ask" } });
  parts.push(
    [call("list_tasks", { query: "Task to delete" })],
    [call("update_task", { task_id: "old-task", list_id: "list", title: "Changed", status: "completed" })],
  );
  const pending = await capture();
  expect(pending.status).toBe(409);
  const body = (await pending.json()) as { approval: { id: string }; actions: unknown[] };
  expect(body).toMatchObject({ approval: { source: "local_permission", tool: "complete_task" }, actions: [{ op: "update" }] });
  expect(mutations).toEqual(["task:patch"]);
  const denied = await capture(key, id, { "X-Approval-Id": body.approval.id, "X-Approval-Decision": "deny" });
  expect(denied.status).toBe(403);
  const rejected = (await denied.json()) as CaptureResponse;
  expect(rejected).toMatchObject({ error: "approval_denied", actions: [{ op: "update" }] });
  expect(mutations).toEqual(["task:patch"]);
  const undoEntries = await env.PIPELINE_KV.get<UndoEntry[]>(`undo:${userA()}:${rejected.capture_id}`, "json");
  expect(undoEntries).toHaveLength(1);
});

it("rejects missing, invalid and inactive credentials on both routes", async () => {
  const inactive = await provision(userA(), true);
  for (const token of ["", "invalid", inactive]) {
    for (const method of ["POST", "DELETE"]) {
      const response = await app.request(
        method === "POST" ? "/v1/capture" : "/v1/capture/cap_missing",
        { method, headers: token ? { Authorization: `Bearer ${token}` } : {} },
        env,
      );
      expect(response.status).toBe(401);
    }
  }
});

it("creates across Tasks and Calendar, caches per user, isolates accounts, and undoes in reverse order", async () => {
  await connectGoogle(userA());
  parts.push(
    [
      call("create_task", { title: "Task", list_name: "My Tasks" }),
      call("create_event", { summary: "Event", start_iso: "2026-12-16T10:00:00Z" }),
    ],
    [final],
  );
  const first = await capture();
  expect(first.status).toBe(201);
  const result = (await first.json()) as CaptureResponse;
  expect(result.actions).toHaveLength(2);
  const count = requests.length;
  const writes = mutations.length;
  expect(created.size).toBe(2);

  const retry = await capture();
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual(result);
  expect(requests).toHaveLength(count);
  expect(mutations).toHaveLength(writes);

  const other = await provision(userB());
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
  expect(((await second.json()) as CaptureResponse).capture_id).not.toBe(result.capture_id);

  const entries = await env.PIPELINE_KV.get<UndoEntry[]>(`undo:${userA()}:${result.capture_id}`, "json");
  const before = mutations.length;
  const undo = () =>
    app.request(
      `/v1/capture/${result.capture_id}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${key}` } },
      env,
    );
  expect((await undo()).status).toBe(200);
  const expected = entries!.map((e) => (e.domain === "tasks" ? "task:delete" : "event:delete")).reverse();
  expect(mutations.slice(before)).toEqual(expected);
  expect(created.size).toBe(0);
  expect((await undo()).status).toBe(200);
  expect(mutations.slice(before)).toEqual(expected);
});

it("enforces Deny, local Ask, and Google server elicitation independently on adapter tools", async () => {
  const { calendar } = await connectGoogle(userA(), {
    calendarPermissions: { delete_event: "deny", create_event: "ask", list_events: "allow" },
  });
  restoring = true;
  // 1. Deny hides delete_event from Gemini declarations
  parts.push([call("delete_event", { event_id: "old-event" })]);
  const deniedCached = await capture(key, "550e8400-e29b-41d4-a716-446655440011");
  expect(deniedCached.status).toBe(403);
  expect(await deniedCached.json()).toMatchObject({ error: "tool_denied" });
  const declaredNames = requests[0]?.tools?.[0]?.functionDeclarations?.map((d) => d.name) ?? [];
  expect(declaredNames).not.toContain("delete_event");
  expect(declaredNames).toContain("create_event");

  // 2. Ask pauses locally BEFORE hitting Google, then Allow once triggers Google server elicitation independently
  approvalTool = "create_event";
  const askCapId = "550e8400-e29b-41d4-a716-446655440012";
  parts.push([call("create_event", { summary: "Dinner", start_iso: "tomorrowT19:00:00" })], [final]);
  const localPending = await capture(key, askCapId);
  expect(localPending.status).toBe(409);
  const localBody = (await localPending.json()) as {
    error: string;
    approval: { id: string; source: string; tool: string };
  };
  expect(localBody).toMatchObject({
    error: "approval_required",
    approval: { source: "local_permission", tool: "create_event" },
  });
  expect(approvalCalls).toHaveLength(0);

  // Even changing Ask -> Allow while pending does NOT auto-execute the pending prompt
  await setToolPermission(db, userA(), calendar.connection.id, "create_event", "allow");
  const stillPending = await capture(key, askCapId);
  expect(stillPending.status).toBe(409);
  expect(approvalCalls).toHaveLength(0);

  // Approving local gate hits Google, which responds with server_elicitation independently
  const serverPending = await capture(key, askCapId, {
    "X-Approval-Id": localBody.approval.id,
    "X-Approval-Decision": "allow_once",
  });
  expect(serverPending.status).toBe(409);
  const serverBody = (await serverPending.json()) as {
    error: string;
    approval: { id: string; source: string; tool: string };
  };
  expect(serverBody).toMatchObject({
    error: "approval_required",
    approval: { source: "server_elicitation", tool: "create_event" },
  });
  expect(approvalCalls).toHaveLength(1);

  // Approving server elicitation replays exact arguments and finishes
  const done = await capture(key, askCapId, {
    "X-Approval-Id": serverBody.approval.id,
    "X-Approval-Decision": "allow_once",
  });
  expect(done.status).toBe(201);
  expect(approvalCalls).toHaveLength(2);
  expect(approvalCalls[1]?.params.arguments).toEqual(approvalCalls[0]?.params.arguments);
  expect(mutations).toEqual(["event:restore"]);
});

it("cancels pending Ask approval when tool permission changes to Deny", async () => {
  const { calendar } = await connectGoogle(userA(), {
    calendarPermissions: { create_event: "ask" },
  });
  const capId = "550e8400-e29b-41d4-a716-446655440013";
  parts.push([call("create_event", { summary: "Dinner", start_iso: "+5m" })]);
  const pending = await capture(key, capId);
  expect(pending.status).toBe(409);
  const { approval } = (await pending.json()) as { approval: { id: string } };
  await setToolPermission(db, userA(), calendar.connection.id, "create_event", "deny");
  const afterDeny = await capture(key, capId, {
    "X-Approval-Id": approval.id,
    "X-Approval-Decision": "allow_once",
  });
  expect(afterDeny.status).toBe(403);
  expect(await afterDeny.json()).toMatchObject({ error: "tool_denied" });
  expect(mutations).toEqual([]);
});

it("accepts watch audio and rejects oversized uploads", async () => {
  const send = (size: number) => {
    const form = new FormData();
    form.set("audio", new File([new Uint8Array(size)], "voice.m4a", { type: "audio/mp4" }));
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

it("resumes a pending capture and a pending Undo only after explicit Google approval", async () => {
  await connectGoogle(userA());
  approvalTool = "create_event";
  parts.push(
    [
      call("create_task", { title: "Trash", scheduled_iso: "tomorrowT19:00:00" }),
      call("create_event", { summary: "Dinner", start_iso: "tomorrowT19:00:00", popup_reminder_minutes: 5 }),
    ],
    [final],
  );
  const pending = await capture();
  expect(pending.status).toBe(409);
  const payload = (await pending.json()) as { error: string; approval: { id: string; allow_once: boolean } };
  expect(payload).toMatchObject({ error: "approval_required", approval: { allow_once: true, tool: "create_event" } });
  expect(JSON.stringify(payload)).not.toContain("opaque");
  expect(mutations).toEqual(["task:create"]);
  expect((await capture()).status).toBe(409);
  const headers = { "X-Approval-Id": payload.approval.id, "X-Approval-Decision": "allow_once" };
  expect((await capture(key, id, headers, "changed command")).status).toBe(400);
  const other = await provision(userB());
  expect((await capture(other, id, headers)).status).toBe(404);

  const approved = await capture(key, id, headers);
  expect(approved.status).toBe(201);
  expect(approvalCalls[1]?.params.arguments).toEqual(approvalCalls[0]?.params.arguments);
  const complete = (await approved.json()) as CaptureResponse;
  expect(complete.actions.map((action) => action.backend)).toEqual(["mcp", "mcp"]);
  expect(mutations).toEqual(["task:create", "event:create"]);
  expect((await capture(key, id, headers)).status).toBe(200);
  expect(requests).toHaveLength(2);

  approvalTool = "delete_event";
  const undo = (extra = {}) =>
    app.request(`/v1/capture/${complete.capture_id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${key}`, ...extra },
    }, env);
  const pendingUndo = await undo();
  expect(pendingUndo.status).toBe(409);
  const undoBody = (await pendingUndo.json()) as { approval: { id: string } };
  expect(undoBody).toMatchObject({ error: "approval_required", undone: false });
  expect((await undo(headers)).status).toBe(404);
  expect(created.size).toBe(2);
  const approvedUndo = await undo({ "X-Approval-Id": undoBody.approval.id, "X-Approval-Decision": "allow_once" });
  expect(await approvedUndo.json()).toMatchObject({ undone: true, reverted_count: 2 });
  expect(created.size).toBe(0);
  expect(await (await undo()).json()).toMatchObject({ undone: true, reverted_count: 0 });
});

it("reports denial without performing the write or asking Gemini to retry it", async () => {
  await connectGoogle(userA());
  approvalTool = "create_event";
  parts.push([call("create_event", { summary: "Dinner", start_iso: "+5m" })]);
  const pending = await capture();
  const { approval } = (await pending.json()) as { approval: { id: string } };
  const denied = await capture(key, id, { "X-Approval-Id": approval.id, "X-Approval-Decision": "deny" });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ error: "approval_denied" });
  expect((await capture()).status).toBe(403);
  expect(requests).toHaveLength(1);
  expect(mutations).toEqual([]);
});

it("does not repeat an MCP write after a lost response", async () => {
  await connectGoogle(userA());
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
  await connectGoogle(userA());
  parts.push([call("create_task", { title: "Trash", scheduled_iso: "+5m" })], [final]);
  const put = env.PIPELINE_KV.put.bind(env.PIPELINE_KV);
  let fail = true;
  vi.spyOn(env.PIPELINE_KV, "put").mockImplementation(async (k, value, options) => {
    if (fail && k.startsWith("idem:")) {
      fail = false;
      throw new Error("storage failure");
    }
    await put(k, value, options);
  });
  try {
    expect((await capture()).status).toBe(502);
    expect((await capture()).status).toBe(200);
    expect((await capture()).status).toBe(200);
    expect(requests).toHaveLength(2);
    expect(mutations).toEqual(["task:create"]);
  } finally {
    vi.mocked(env.PIPELINE_KV.put).mockRestore();
  }
});

it("can Undo the completed part of a capture while another write waits for approval", async () => {
  await connectGoogle(userA());
  approvalTool = "create_event";
  parts.push([
    call("create_task", { title: "Trash", scheduled_iso: "+5m" }),
    call("create_event", { summary: "Dinner", start_iso: "+8m" }),
  ]);
  const response = await capture();
  const pending = (await response.json()) as { capture_id: string; approval: { id: string } };
  expect(response.status).toBe(409);
  expect(pending).toMatchObject({ actions: [{ domain: "tasks", external_id: "task", backend: "mcp" }] });
  const undo = await app.request(
    `/v1/capture/${pending.capture_id}`,
    { method: "DELETE", headers: { Authorization: `Bearer ${key}` } },
    env,
  );
  expect(await undo.json()).toMatchObject({ undone: true, reverted_count: 1 });
  const declined = await capture(key, id, {
    "X-Approval-Id": pending.approval.id,
    "X-Approval-Decision": "allow_once",
  });
  expect(declined.status).toBe(409);
  expect(await declined.json()).toMatchObject({ error: "capture_cancelled" });
  expect(mutations).toEqual(["task:create", "task:delete"]);
});

it("replays the exact Calendar delete after the unique lookup and Google approval", async () => {
  await connectGoogle(userA());
  restoring = true;
  approvalTool = "delete_event";
  parts.push(
    [call("list_events", { query: "Dentist" })],
    [call("delete_event", { event_id: "old-event" })],
    [final],
  );
  const pending = await capture();
  expect(pending.status).toBe(409);
  const data = (await pending.json()) as { approval: { id: string } };
  expect(data).toMatchObject({ error: "approval_required", approval: { tool: "delete_event" } });
  expect(mutations).toEqual([]);
  expect(requests).toHaveLength(2);
  const resumed = await capture(key, id, {
    "X-Approval-Id": data.approval.id,
    "X-Approval-Decision": "allow_once",
  });
  expect(resumed.status).toBe(201);
  expect(requests).toHaveLength(3);
  expect(mutations).toEqual(["event:remove"]);
  expect(approvalCalls[0]?.params.arguments).toEqual(approvalCalls[1]?.params.arguments);
});
