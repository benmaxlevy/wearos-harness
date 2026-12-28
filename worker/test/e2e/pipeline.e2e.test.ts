import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { app } from "../../src/index";
import { sha256Hex } from "../../src/auth";
import { listEnabledCatalogToolsForUser, setToolPermission } from "../../src/integrations/registry";
import { buildDynamicToolCatalog } from "../../src/integrations/schema";
import type { Env } from "../../src/types/env";
import type { CaptureResponse } from "../../src/types/capture";
import { createMockD1 } from "../helpers/mockD1";
import { ensureTestUser, seedGoogleMcpConnection, TEST_INTEGRATION_KEY } from "../helpers/mockGoogleConnections";
import { mockMcp, type MockCall } from "../helpers/mockMcp";
import { mockFetch } from "../helpers/mockFetch";

const id = "550e8400-e29b-41d4-a716-446655440000";
const subtleDescriptor = Object.getOwnPropertyDescriptor(crypto.subtle, "timingSafeEqual");
const json = (value: unknown) => Response.json(value);
const call = (name: string, args: Record<string, unknown>) => ({ functionCall: { name, args } });
const reply = (...parts: unknown[]) => {
  const usageMetadata = tokenUsages.shift();
  return json({
    candidates: [{ content: { role: "model", parts } }],
    ...(usageMetadata === undefined ? {} : { usageMetadata }),
  });
};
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
let tokenUsages: Array<Record<string, unknown> | undefined>;
let requests: Array<{ tools?: Array<{ functionDeclarations?: Array<{ name: string }> }>; contents?: unknown[] }>;
let mutations: string[];
let tokenRequests: string[];
let taskBearer: string | null;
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
  const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, userId));
  const fn = (toolName: string) => {
    const match = [...catalog.byFunctionName.values()].find((b) => b.toolName === toolName);
    if (!match) throw new Error(`Missing tool ${toolName}`);
    return match.functionName;
  };
  return { tasks, calendar, fn };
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
    DB: db,
    GOOGLE_CLIENT_ID: "client",
    GOOGLE_CLIENT_SECRET: "client-secret",
    GEMINI_MODEL: "test",
    GEMINI_API_KEY: "gemini",
    INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
  };
  parts = [];
  tokenUsages = [];
  requests = [];
  mutations = [];
  tokenRequests = [];
  taskBearer = null;
  approvalTool = undefined;
  approvalCalls = [];
  dropCreateResponse = false;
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
        const request = (await r.json()) as { tools?: Array<{ functionDeclarations?: Array<{ name: string }> }>; contents?: unknown[] };
        requests.push(request);
        const next = parts[0] ?? [final];
        const declarations = request.tools?.flatMap((tool) => tool.functionDeclarations ?? []) ?? [];
        const pendingCalls = parts.flat().flatMap((part) => {
          const fn = (part as { functionCall?: { name?: string } }).functionCall;
          return fn?.name ? [fn.name] : [];
        }).filter((name) => name !== "load_tools" && !declarations.some((declaration) => declaration.name === name));
        if (declarations.some((declaration) => declaration.name === "load_tools") && pendingCalls.length) {
          return reply({ functionCall: { name: "load_tools", args: { tool_names: [...new Set(pendingCalls)] } } });
        }
        parts.shift();
        return reply(...next);
      },
    },
    mockMcp("tasks", (rpc, r) => {
      taskBearer = r.headers.get("Authorization");
      const challenge = maybeAsk(rpc);
      if (challenge) return challenge;
      const { name, arguments: args } = rpc.params;
      switch (name) {
        case "list_task_lists":
          return { taskLists: [{ id: "list", title: "My Tasks" }] };
        case "list_tasks":
          return { tasks: [] };
        case "create_task":
          mutations.push("task:create");
          if (dropCreateResponse) throw new Error("network lost");
          return { id: "task", title: args.title, taskListId: "list" };
        case "delete_task":
          mutations.push("task:delete");
          return { id: args.taskId, deleted: true };
        default:
          throw new Error("Unexpected Tasks tool " + name);
      }
    }),
    mockMcp("calendar", (rpc) => {
      const challenge = maybeAsk(rpc);
      if (challenge) return challenge;
      const { name, arguments: args } = rpc.params;
      switch (name) {
        case "list_events":
          return { events: [] };
        case "create_event":
          mutations.push("event:create");
          return { id: "event", summary: args.summary };
        case "delete_event":
          mutations.push("event:delete");
          return { id: args.eventId, status: "cancelled" };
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
  expect(requests[0]?.tools?.[0]?.functionDeclarations?.map(d => d.name)).toEqual(["note_add", "note_search", "note_edit", "note_delete", "remember", "recall", "forget"]);
});

it("shares delayed watch memories with the dashboard, recalls edits, and deletes durably", async () => {
  vi.setSystemTime(new Date("2026-12-20T12:00:00Z"));
  const token = crypto.randomUUID();
  await db.prepare("INSERT INTO sessions(id,token_hash,user_id,csrf_token,expires_at,created_at) VALUES(?,?,?,?,?,?)")
    .bind(crypto.randomUUID(),await sha256Hex(token),userA(),"csrf", "2027-01-01T00:00:00Z", "2026-12-15T00:00:00Z").run();
  const cookie = {Cookie:`setup_session=${token}`};
  parts.push([call("note_add",{title:"Bob allergy",content:"Bob cannot eat peanuts",tags:["family"]})], [final]);
  const save = await capture(key,id,{},"Remember Bob cannot eat peanuts");
  expect(save.status).toBe(201);
  const saved = await save.json() as CaptureResponse;
  expect(saved).toMatchObject({outcome:"completed",confirmed_action_count:1,actions:[{domain:"memory",op:"create"}]});
  const memoryId = saved.actions[0]!.external_id;
  const row = await db.prepare("SELECT recorded_at,source_capture_id FROM memories WHERE user_id=? AND memory_id=?").bind(userA(),memoryId).first<{recorded_at:string;source_capture_id:string}>();
  expect(row).toMatchObject({recorded_at:"2026-12-15T22:33:00.000Z",source_capture_id:id});
  expect(await (await capture(key,id,{},"Remember Bob cannot eat peanuts")).json()).toEqual(saved);
  const history = await app.request(`/v1/conversations/${id}`,{headers:{Authorization:`Bearer ${key}`}},env);
  expect(await history.json()).toMatchObject({turns:[{actions:[{domain:"memory",op:"create"}]}]});
  const detail = await app.request(`/setup/notes/${memoryId}`,{headers:cookie},env);
  const html = await detail.text();
  expect(html).toContain("Bob cannot eat peanuts");
  expect(html).toContain(`/setup/history/${id}`);
  const dashboardEdit = await app.request(`/setup/notes/${memoryId}`, {method:"POST",headers:{...cookie,"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({csrf_token:"csrf",version:"1",title:"Bob allergy",content:"Bob cannot eat peanuts or walnuts",tags:"family",request_id:crypto.randomUUID()}).toString()},env);
  expect(dashboardEdit.status).toBe(303);
  const recallId = "550e8400-e29b-41d4-a716-446655440012";
  parts.push([call("note_search",{query:"Bob"})],[{text:JSON.stringify({status:"ok",transcript:"What should I cook for Bob?",display_summary:"Dinner idea",display_subtitle:"",answer:"Avoid peanuts and walnuts."})}]);
  const recall = await capture(key,recallId,{},"What should I cook for Bob?");
  expect((await recall.json() as CaptureResponse).answer).toBe("Avoid peanuts and walnuts.");
  expect(JSON.stringify(requests.at(-1)?.contents)).toContain("Bob cannot eat peanuts or walnuts");
  const editId = "550e8400-e29b-41d4-a716-446655440013";
  parts.push([call("note_edit",{memory_id:memoryId,version:2,content:"Bob cannot eat peanuts"})],[final]);
  expect((await (await capture(key,editId,{},"Correct Bob's allergy")).json() as CaptureResponse).actions[0]?.op).toBe("update");
  const deleteId = "550e8400-e29b-41d4-a716-446655440014";
  parts.push([call("note_delete",{memory_id:memoryId,version:3})],[final]);
  expect((await (await capture(key,deleteId,{},"Forget Bob's allergy")).json() as CaptureResponse).actions[0]?.op).toBe("delete");
  expect((await app.request(`/setup/notes/${memoryId}`,{headers:cookie},env)).status).toBe(404);
});

it("persists and replays a dynamic MCP action capture from D1 history", async () => {
  const { fn } = await connectGoogle(userA());
  parts.push(
    [call(fn("create_task"), { title: "Buy milk" })],
    [{ text: JSON.stringify({ status: "ok", transcript: "Buy milk", display_summary: "Task created", display_subtitle: "" }) }],
  );
  const first = await capture();
  expect(first.status).toBe(201);
  const original = (await first.json()) as CaptureResponse;
  expect(original.actions).toEqual([]);
  expect(original.mcp_actions).toHaveLength(1);
  expect(original.undo_available).toBe("unavailable");

  const retry = await capture();
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual(original);
  expect(requests).toHaveLength(3);
  const history = await app.request(`/v1/conversations/${id}`, { headers: { Authorization: `Bearer ${key}` } }, env);
  expect(history.status).toBe(200);
  expect(await history.json()).toMatchObject({ turns: [{ actions: [], mcp_actions: [{ toolName: "create_task" }] }] });
});

it("refreshes an expired per-connection OAuth grant transparently without deployment tokens", async () => {
  const { fn } = await connectGoogle(userA(), {
    expiresAt: new Date(Date.now() - 10_000).toISOString(),
    accessToken: "expired-access",
    refreshToken: "conn-refresh",
  });
  parts.push([call(fn("create_task"), { title: "Task" })], [final]);
  expect((await capture()).status).toBe(201);
  expect(new URLSearchParams(tokenRequests[0]).get("grant_type")).toBe("refresh_token");
  expect(new URLSearchParams(tokenRequests[0]).get("refresh_token")).toBe("conn-refresh");
  expect(taskBearer).toBe("Bearer refreshed");
});

it("rejects missing, invalid and inactive credentials on /v1/capture and removes DELETE /v1/capture/:id", async () => {
  const inactive = await provision(userA(), true);
  for (const token of ["", "invalid", inactive]) {
    const response = await app.request(
      "/v1/capture",
      { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {} },
      env,
    );
    expect(response.status).toBe(401);
  }
  expect(
    (await app.request("/v1/capture/cap_missing", { method: "DELETE", headers: { Authorization: `Bearer ${key}` } }, env)).status,
  ).toBe(404);
});

it("creates across Tasks and Calendar dynamically, caches per user, and isolates accounts", async () => {
  const { fn } = await connectGoogle(userA());
  parts.push(
    [
      call(fn("create_task"), { title: "Task" }),
      call(fn("create_event"), { summary: "Event", startTime: "2026-12-16T10:00:00Z" }),
    ],
    [final],
  );
  const first = await capture();
  expect(first.status).toBe(201);
  const result = (await first.json()) as CaptureResponse;
  expect(result.actions).toEqual([]);
  expect(result.mcp_actions).toHaveLength(2);
  expect(result.confirmed_action_count).toBe(2);
  const count = requests.length;
  const writes = mutations.length;

  const retry = await capture();
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual(result);
  expect(requests).toHaveLength(count);
  expect(mutations).toHaveLength(writes);

  const other = await provision(userB());
  parts.push([final]);
  const second = await capture(other);
  expect(second.status).toBe(201);
  expect(((await second.json()) as CaptureResponse).capture_id).not.toBe(result.capture_id);
});

it("enforces Deny, local Ask, and Google server elicitation independently on dynamic MCP tools", async () => {
  const { calendar, fn } = await connectGoogle(userA(), {
    calendarPermissions: { delete_event: "deny", create_event: "ask", list_events: "allow" },
  });
  const createEventFn = fn("create_event");
  // 1. Deny hides delete_event from Gemini declarations
  const declaredRes = await capture(key, "550e8400-e29b-41d4-a716-446655440011");
  expect(declaredRes.status).toBe(201);
  const declaredNames = requests[0]?.tools?.[0]?.functionDeclarations?.map((d) => d.name) ?? [];
  expect(declaredNames.filter(name => !name.startsWith("note_") && !["remember", "recall", "forget"].includes(name))).toEqual(["load_tools"]);
  expect(JSON.stringify(requests[0])).toContain(createEventFn);
  expect(JSON.stringify(requests[0])).not.toContain("delete_event");

  // 2. Ask pauses locally BEFORE hitting Google, then Allow once triggers Google server elicitation independently
  approvalTool = "create_event";
  const askCapId = "550e8400-e29b-41d4-a716-446655440012";
  parts.push([call(createEventFn, { summary: "Dinner" })], [final]);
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
  const calTools = (await listEnabledCatalogToolsForUser(db, env, userA())).find(
    (t) => t.connectionId === calendar.connection.id && t.toolName === "create_event",
  )!;
  await setToolPermission(db, env, userA(), calendar.connection.id, calTools.toolId, "allow");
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
  expect(mutations).toEqual(["event:create"]);
});

it("cancels pending Ask approval when tool permission changes to Deny", async () => {
  const { calendar, fn } = await connectGoogle(userA(), {
    calendarPermissions: { create_event: "ask" },
  });
  const capId = "550e8400-e29b-41d4-a716-446655440013";
  parts.push([call(fn("create_event"), { summary: "Dinner" })]);
  const pending = await capture(key, capId);
  expect(pending.status).toBe(409);
  const { approval } = (await pending.json()) as { approval: { id: string } };
  const calToolsDeny = (await listEnabledCatalogToolsForUser(db, env, userA())).find(
    (t) => t.connectionId === calendar.connection.id && t.toolName === "create_event",
  )!;
  await setToolPermission(db, env, userA(), calendar.connection.id, calToolsDeny.toolId, "deny");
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

it("resumes a pending capture only after explicit approval and rejects foreign approval IDs", async () => {
  const { fn } = await connectGoogle(userA());
  approvalTool = "create_event";
  parts.push(
    [
      call(fn("create_task"), { title: "Trash" }),
      call(fn("create_event"), { summary: "Dinner" }),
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
  expect(complete.mcp_actions).toHaveLength(2);
  expect(mutations).toEqual(["task:create", "event:create"]);
  expect((await capture(key, id, headers)).status).toBe(200);
  expect(requests).toHaveLength(3);
});

it("reports denial without performing the write or asking Gemini to retry it", async () => {
  const { fn } = await connectGoogle(userA());
  approvalTool = "create_event";
  parts.push([call(fn("create_event"), { summary: "Dinner" })]);
  const pending = await capture();
  const { approval } = (await pending.json()) as { approval: { id: string } };
  const denied = await capture(key, id, { "X-Approval-Id": approval.id, "X-Approval-Decision": "deny" });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ error: "approval_denied" });
  expect((await capture()).status).toBe(403);
  expect(requests).toHaveLength(2);
  expect(mutations).toEqual([]);

  // After capture_state expires/is deleted, durable mcp_invocation_approvals still
  // lets the consumed/denied approval ID pass validation and return 403 approval_denied.
  await db.prepare("DELETE FROM capture_state WHERE user_id = ? AND client_capture_id = ?").bind(userA(), id).run();
  parts.push([call(fn("create_event"), { summary: "Dinner" })]);
  const afterExpiry = await capture(key, id, { "X-Approval-Id": approval.id, "X-Approval-Decision": "allow_once" });
  expect(afterExpiry.status).toBe(403);
  expect(await afterExpiry.json()).toMatchObject({ error: "approval_denied" });
  expect(mutations).toEqual([]);
});

it("does not repeat an MCP write after a lost response", async () => {
  const { fn } = await connectGoogle(userA());
  dropCreateResponse = true;
  parts.push([call(fn("create_task"), { title: "Trash" })]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await capture();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "write_outcome_unknown" });
  }
  expect(requests).toHaveLength(2);
  expect(mutations).toEqual(["task:create"]);
});

it("recovers capture result storage after a confirmed write without repeating it", async () => {
  const { fn } = await connectGoogle(userA());
  parts.push([call(fn("create_task"), { title: "Trash" })], [final]);
  const originalDb = env.DB;
  let fail = true;
  env.DB = new Proxy(originalDb, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          if (fail && sql.includes("INSERT OR IGNORE INTO conversation_turns")) {
            fail = false;
            throw new Error("storage failure");
          }
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    expect((await capture()).status).toBe(502);
    expect((await capture()).status).toBe(201);
    expect((await capture()).status).toBe(200);
    expect(requests).toHaveLength(3);
    expect(mutations).toEqual(["task:create"]);
  } finally {
    env.DB = originalDb;
  }
});

it("replays the exact Calendar delete after lookup and Google approval", async () => {
  const { fn } = await connectGoogle(userA());
  approvalTool = "delete_event";
  parts.push(
    [call(fn("list_events"), { query: "Dentist" })],
    [call(fn("delete_event"), { eventId: "old-event" })],
    [final],
  );
  const pending = await capture();
  expect(pending.status).toBe(409);
  const data = (await pending.json()) as { approval: { id: string } };
  expect(data).toMatchObject({ error: "approval_required", approval: { tool: "delete_event" } });
  expect(mutations).toEqual([]);
  expect(requests).toHaveLength(3);
  const resumed = await capture(key, id, {
    "X-Approval-Id": data.approval.id,
    "X-Approval-Decision": "allow_once",
  });
  expect(resumed.status).toBe(201);
  expect(requests).toHaveLength(4);
  expect(mutations).toEqual(["event:delete"]);
  expect(approvalCalls[0]?.params.arguments).toEqual(approvalCalls[1]?.params.arguments);
});


it("tracks input and output tokens across discovery and approval replay in existing capture and history records", async () => {
  const { fn } = await connectGoogle(userA(), {
    calendarPermissions: { create_event: "ask" },
  });
  tokenUsages.push(
    { promptTokenCount: 100, candidatesTokenCount: 15 },
    { promptTokenCount: 200, candidatesTokenCount: 0 },
    { promptTokenCount: 300, candidatesTokenCount: 40 },
  );
  parts.push([call(fn("create_event"), { summary: "Dinner" })], [final]);
  const usage = async (table: "capture_state" | "conversation_turns", userId = userA()) =>
    db
      .prepare(`SELECT prompt_tokens, output_tokens FROM ${table} WHERE user_id = ? AND client_capture_id = ?`)
      .bind(userId, id)
      .first<{ prompt_tokens: number | null; output_tokens: number | null }>();

  const pending = await capture();
  expect(pending.status).toBe(409);
  const { approval } = (await pending.json()) as { approval: { id: string } };
  expect(await usage("capture_state")).toEqual({ prompt_tokens: 300, output_tokens: 15 });
  expect((await capture()).status).toBe(409);
  expect(await usage("capture_state")).toEqual({ prompt_tokens: 300, output_tokens: 15 });

  const approved = await capture(key, id, {
    "X-Approval-Id": approval.id,
    "X-Approval-Decision": "allow_once",
  });
  expect(approved.status).toBe(201);
  expect(await usage("capture_state")).toEqual({ prompt_tokens: 600, output_tokens: 55 });
  expect(await usage("conversation_turns")).toEqual({ prompt_tokens: 600, output_tokens: 55 });
  expect(requests).toHaveLength(3);
  expect((await capture()).status).toBe(200);
  expect(await usage("conversation_turns")).toEqual({ prompt_tokens: 600, output_tokens: 55 });
  expect(requests).toHaveLength(3);

  const other = await provision(userB());
  tokenUsages.push({ promptTokenCount: 7, candidatesTokenCount: 0 });
  parts.push([{ text: JSON.stringify({ status: "ok", transcript: "Question", display_summary: "Answer", display_subtitle: "", answer: "An answer." }) }]);
  expect((await capture(other)).status).toBe(201);
  expect(await usage("conversation_turns", userB())).toEqual({ prompt_tokens: 7, output_tokens: 0 });
  expect(await usage("conversation_turns")).toEqual({ prompt_tokens: 600, output_tokens: 55 });
  await db.prepare("DELETE FROM capture_state WHERE user_id = ? AND client_capture_id = ?").bind(userA(), id).run();
  expect(await usage("capture_state")).toBeNull();
  expect(await usage("conversation_turns")).toEqual({ prompt_tokens: 600, output_tokens: 55 });
});

it("counts newly generated usage after a failed model response and ignores invalid or absent counts independently", async () => {
  const answer = { text: JSON.stringify({ status: "ok", transcript: "Question", display_summary: "Answer", display_subtitle: "", answer: "An answer." }) };
  tokenUsages.push({ promptTokenCount: 13, candidatesTokenCount: 4 });
  parts.push([{ text: "invalid JSON" }]);
  expect((await capture()).status).toBe(502);
  tokenUsages.push({ promptTokenCount: "invalid", candidatesTokenCount: 9 });
  parts.push([answer]);
  expect((await capture()).status).toBe(201);
  const usage = async (captureId: string) =>
    db
      .prepare("SELECT prompt_tokens, output_tokens FROM conversation_turns WHERE user_id = ? AND client_capture_id = ?")
      .bind(userA(), captureId)
      .first<{ prompt_tokens: number | null; output_tokens: number | null }>();
  expect(await usage(id)).toEqual({ prompt_tokens: 13, output_tokens: 13 });

  const freshId = "550e8400-e29b-41d4-a716-446655440020";
  parts.push([answer]);
  expect((await capture(key, freshId)).status).toBe(201);
  expect(await usage(freshId)).toEqual({ prompt_tokens: null, output_tokens: null });
});

it("enforces lease and stop guards in addCaptureTokenUsage and preserves NULL vs 0 semantics", async () => {
  const { claimCaptureState, addCaptureTokenUsage } = await import("../../src/db");
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const cid = "550e8400-e29b-41d4-a716-446655440021";
  await claimCaptureState(db, {
    userId: userA(),
    clientCaptureId: cid,
    captureId: "cap-guard",
    fingerprint: "fp-guard",
    leaseToken: "lease-a",
    leaseUntil: expiresAt,
    nowIso,
    expiresAt,
  });
  const read = () =>
    db
      .prepare("SELECT prompt_tokens, output_tokens FROM capture_state WHERE user_id = ? AND client_capture_id = ?")
      .bind(userA(), cid)
      .first<{ prompt_tokens: number | null; output_tokens: number | null }>();

  // Stale lease is rejected.
  await addCaptureTokenUsage(db, userA(), cid, { promptTokenCount: 50, candidatesTokenCount: 10 }, { leaseToken: "wrong", requireNotStopped: true });
  expect(await read()).toEqual({ prompt_tokens: null, output_tokens: null });

  // Active lease adds valid prompt only; output remains NULL.
  await addCaptureTokenUsage(db, userA(), cid, { promptTokenCount: 12, candidatesTokenCount: -1 }, { leaseToken: "lease-a", requireNotStopped: true });
  expect(await read()).toEqual({ prompt_tokens: 12, output_tokens: null });

  // Explicit zero sets NULL output_tokens to 0 without changing prompt_tokens.
  await addCaptureTokenUsage(db, userA(), cid, { candidatesTokenCount: 0 }, { leaseToken: "lease-a", requireNotStopped: true });
  expect(await read()).toEqual({ prompt_tokens: 12, output_tokens: 0 });

  // Stopped capture rejects further guarded writes with or without a leaseToken.
  await db
    .prepare("UPDATE capture_state SET stop_requested_at = ? WHERE user_id = ? AND client_capture_id = ?")
    .bind(nowIso, userA(), cid)
    .run();
  await addCaptureTokenUsage(db, userA(), cid, { promptTokenCount: 99, candidatesTokenCount: 99 }, { leaseToken: "lease-a", requireNotStopped: true });
  await addCaptureTokenUsage(db, userA(), cid, { promptTokenCount: 99, candidatesTokenCount: 99 }, { requireNotStopped: true });
  expect(await read()).toEqual({ prompt_tokens: 12, output_tokens: 0 });
});
