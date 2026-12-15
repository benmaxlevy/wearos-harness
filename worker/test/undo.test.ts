import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { executeUndo } from "../src/undo";
import { app } from "../src/index";
import { sha256Hex } from "../src/auth";
import { mockKv } from "./helpers/mockKv";
import type { Env } from "../src/types/env";
import type { UndoEntry } from "../src/types/sinks";
import { revertTaskEntry } from "../src/sinks/googleTasks";
import { revertEventEntry } from "../src/sinks/googleCalendar";
import { revertNoteEntry } from "../src/sinks/googleKeep";
vi.mock("../src/sinks/googleTasks", () => ({ revertTaskEntry: vi.fn() }));
vi.mock("../src/sinks/googleCalendar", () => ({ revertEventEntry: vi.fn() }));
vi.mock("../src/sinks/googleKeep", () => ({ revertNoteEntry: vi.fn() }));
let env: Env;
const entries: UndoEntry[] = ["tasks", "calendar", "keep"].map((domain) => ({
  domain,
  op: "create",
  external_id: domain,
  container_id: "",
  before_snapshot: null,
  undone: false,
})) as UndoEntry[];
beforeEach(async () => {
  vi.clearAllMocks();
  env = { PIPELINE_KV: mockKv() } as Env;
  await env.PIPELINE_KV.put("undo:alice:cap", JSON.stringify(entries));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("reverts in reverse order, skips completed entries, and is idempotent", async () => {
  const order: string[] = [];
  vi.mocked(revertTaskEntry).mockImplementation(async () => {
    order.push("tasks");
  });
  vi.mocked(revertEventEntry).mockImplementation(async () => {
    order.push("calendar");
  });
  vi.mocked(revertNoteEntry).mockImplementation(async () => {
    order.push("keep");
  });
  const put = vi.spyOn(env.PIPELINE_KV, "put");
  expect(await executeUndo(env, "alice", "cap")).toEqual({
    capture_id: "cap",
    undone: true,
    reverted_count: 3,
  });
  expect(order).toEqual(["keep", "calendar", "tasks"]);
  expect(put).toHaveBeenCalledTimes(1);
  expect(put).toHaveBeenCalledWith("undo:alice:cap", expect.any(String), {
    expirationTtl: 86400,
  });
  expect(await executeUndo(env, "alice", "cap")).toEqual({
    capture_id: "cap",
    undone: true,
    reverted_count: 0,
  });
  expect(put).toHaveBeenCalledTimes(1);
});
it("persists successful reverts once after failure and skips them on retry", async () => {
  vi.mocked(revertEventEntry).mockRejectedValueOnce(new Error("upstream"));
  const put = vi.spyOn(env.PIPELINE_KV, "put");
  await expect(executeUndo(env, "alice", "cap")).rejects.toThrow("upstream");
  expect(put).toHaveBeenCalledTimes(1);
  expect(await executeUndo(env, "alice", "cap")).toEqual({
    capture_id: "cap",
    undone: true,
    reverted_count: 2,
  });
  expect(revertNoteEntry).toHaveBeenCalledTimes(1);
  expect(revertEventEntry).toHaveBeenCalledTimes(2);
});
it("isolates missing, expired, and other users' captures through the router", async () => {
  vi.useFakeTimers();
  await env.PIPELINE_KV.put(
    `apikey:${await sha256Hex("alice")}`,
    JSON.stringify({ userId: "alice", active: true }),
  );
  await env.PIPELINE_KV.put(
    `apikey:${await sha256Hex("bob")}`,
    JSON.stringify({ userId: "bob", active: true }),
  );
  await env.PIPELINE_KV.put("undo:alice:expired", "[]", { expirationTtl: 60 });
  vi.advanceTimersByTime(61000);
  const del = (id: string, token: string) =>
    app.request(
      `/v1/capture/${id}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${token}` } },
      env,
    );
  expect((await del("cap", "unknown")).status).toBe(401);
  expect((await del("cap", "bob")).status).toBe(404);
  expect((await del("missing", "alice")).status).toBe(404);
  expect((await del("expired", "alice")).status).toBe(404);
  expect((await del("cap", "alice")).status).toBe(200);
  expect((await del("cap", "alice")).status).toBe(200);
});
