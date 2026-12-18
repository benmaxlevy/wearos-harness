import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types/env";
import { mockKv } from "./helpers/mockKv";
import { runCaptureAgent } from "../src/agent";
import * as tasks from "../src/sinks/googleTasks";
import * as keep from "../src/sinks/googleKeep";
vi.mock("../src/auth", () => ({
  getGoogleAccessToken: vi.fn().mockResolvedValue("token"),
}));
vi.mock("../src/sinks/googleTasks", () => ({
  listTasks: vi.fn(),
  createTask: vi.fn(),
  updateTask: vi.fn(),
  deleteTask: vi.fn(),
  revertTaskEntry: vi.fn(),
}));
vi.mock("../src/sinks/googleKeep", () => ({
  searchNotes: vi.fn(),
  createNote: vi.fn(),
  updateNote: vi.fn(),
  deleteNote: vi.fn(),
  revertNoteEntry: vi.fn(),
}));
const env = {
  PIPELINE_KV: mockKv(),
  GEMINI_MODEL: "test",
  GEMINI_API_KEY: "key",
  DEFAULT_CALENDAR_ID: "primary",
} as unknown as Env;
const input = {
  kind: "text",
  transcript: "remember this",
  recordedAt: "2025-01-01T00:00:00Z",
  timezone: "UTC",
} as const;
const call = (name: string, args: Record<string, unknown>) => ({
  functionCall: { name, args },
});
const reply = (...parts: unknown[]) =>
  new Response(
    JSON.stringify({ candidates: [{ content: { role: "model", parts } }] }),
    { status: 200 },
  );
const mutation = {
  action: {
    domain: "tasks",
    op: "create",
    title: "one",
    external_id: "1",
    detail: "",
  },
  undoEntry: {
    domain: "tasks",
    op: "create",
    external_id: "1",
    container_id: "l",
    undone: false,
    before_snapshot: null,
  },
} as const;
beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => vi.unstubAllGlobals());
describe("capture agent", () => {
  it("creates in one call", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        reply(call("create_task", { title: "one", list_name: "x" })),
      ).mockResolvedValueOnce(reply({ text: JSON.stringify({ status: "ok", transcript: "one", display_summary: "Created", display_subtitle: "", answer: "Done" }) }));
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(tasks.createTask).mockResolvedValue(mutation);
    const result = await runCaptureAgent(env, "u", input);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.actions).toEqual([mutation.action]);
    expect(result.undoEntries).toEqual([mutation.undoEntry]);
    expect(result.answer).toBe("Done");
  });
  it("answers general questions without Google tools", async () => {
    const answer = "A long answer. ".repeat(20);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply({ text: JSON.stringify({ status: "ok", transcript: "why?", display_summary: "Answer", display_subtitle: "", answer }) })));
    const result = await runCaptureAgent(env, "u", input);
    expect(result.answer).toBe(answer);
    expect(result.actions).toEqual([]);
    expect(result.undoEntries).toEqual([]);
    expect(tasks.listTasks).not.toHaveBeenCalled();
  });
  it("answers an empty personal lookup", async () => {
    vi.mocked(tasks.listTasks).mockResolvedValue([]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(reply(call("list_tasks", {}))).mockResolvedValueOnce(reply({ text: JSON.stringify({ status: "ok", transcript: "tasks?", display_summary: "No tasks", display_subtitle: "", answer: "You have no tasks." }) })));
    const result = await runCaptureAgent(env, "u", input);
    expect(result.answer).toBe("You have no tasks.");
    expect(result.actions).toEqual([]);
    expect(tasks.listTasks).toHaveBeenCalledOnce();
  });
  it("looks up before updating", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(reply(call("list_tasks", {})))
        .mockResolvedValueOnce(
          reply(call("update_task", { task_id: "1", list_id: "l" })),
        )
        .mockResolvedValueOnce(
          reply({
            text: JSON.stringify({
              status: "ok",
              transcript: "x",
              display_summary: "done",
              display_subtitle: "",
            }),
          }),
        ),
    );
    vi.mocked(tasks.listTasks).mockResolvedValue([
      { id: "1", list_id: "l", title: "one" },
    ]);
    vi.mocked(tasks.updateTask).mockResolvedValue(mutation);
    expect((await runCaptureAgent(env, "u", input)).status).toBe("ok");
    expect(tasks.updateTask).toHaveBeenCalledOnce();
  });
  it("blocks ambiguous matches before any writes", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(reply(call("list_tasks", {})))
        .mockResolvedValueOnce(
          reply(
            call("update_task", { task_id: "1", list_id: "l" }),
            call("create_task", { title: "one", list_name: "x" }),
          ),
        ),
    );
    vi.mocked(tasks.listTasks).mockResolvedValue([
      { id: "1", list_id: "l", title: "one" },
      { id: "2", list_id: "l", title: "two" },
    ]);
    expect((await runCaptureAgent(env, "u", input)).status).toBe(
      "ambiguous_target",
    );
    expect(tasks.updateTask).not.toHaveBeenCalled();
    expect(tasks.createTask).not.toHaveBeenCalled();
  });
  it("rejects missing evidence and empty text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(reply(call("delete_note", { note_id: "1" }))),
    );
    expect((await runCaptureAgent(env, "u", input)).status).toBe(
      "target_not_found",
    );
    expect(
      (await runCaptureAgent(env, "u", { ...input, transcript: " " })).status,
    ).toBe("empty_transcript");
  });
  it("uses up to three Gemini turns", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(
          reply(call("list_tasks", {}), call("search_notes", { query: "x" })),
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(tasks.listTasks).mockResolvedValue([]);
    vi.mocked(keep.searchNotes).mockResolvedValue([]);
    await expect(runCaptureAgent(env, "u", input)).rejects.toThrow();
    expect(keep.searchNotes).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it("compensates prior writes when a later Gemini call fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          reply(
            call("create_task", { title: "one", list_name: "x" }),
            call("list_tasks", {}),
          ),
        )
        .mockResolvedValueOnce(new Response("failure", { status: 500 })),
    );
    vi.mocked(tasks.createTask).mockResolvedValue(mutation);
    vi.mocked(tasks.listTasks).mockResolvedValue([]);
    await expect(runCaptureAgent(env, "u", input)).rejects.toThrow();
    expect(tasks.revertTaskEntry).toHaveBeenCalledWith(
      env,
      "u",
      mutation.undoEntry,
    );
  });
  it("preserves tool IDs and candidate parts and normalizes audio", async () => {
    const first = {
      functionCall: { name: "list_tasks", args: {}, id: "tool-1" },
      thoughtSignature: "signature",
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(first))
      .mockResolvedValueOnce(
        reply({
          text: JSON.stringify({
            status: "ok",
            transcript: "audio",
            display_summary: "done",
            display_subtitle: "",
          }),
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(tasks.listTasks).mockResolvedValue([]);
    await runCaptureAgent(env, "u", {
      kind: "audio",
      buffer: new Uint8Array([1, 2]).buffer,
      mimeType: "audio/mp4",
      recordedAt: input.recordedAt,
      timezone: input.timezone,
    });
    const initial = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(initial.contents[0].parts[0].inlineData).toEqual({
      mimeType: "audio/m4a",
      data: "AQI=",
    });
    const next = JSON.parse(fetchMock.mock.calls[1]![1].body);
    expect(next.contents[1].parts[0]).toEqual(first);
    expect(next.contents[2].parts[0].functionResponse.id).toBe("tool-1");
    expect(next.contents[2].role).toBe("user");
  });
  it("deletes only after a lookup", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(reply(call("list_tasks", {})))
        .mockResolvedValueOnce(
          reply(call("delete_task", { task_id: "1", list_id: "l" }), {
            text: JSON.stringify({
              status: "ok",
              transcript: "x",
              display_summary: "done",
              display_subtitle: "",
            }),
          }),
        ),
    );
    vi.mocked(tasks.listTasks).mockResolvedValue([
      { id: "1", list_id: "l", title: "one" },
    ]);
    vi.mocked(tasks.deleteTask).mockResolvedValue(mutation);
    expect((await runCaptureAgent(env, "u", input)).status).toBe("ok");
    expect(tasks.deleteTask).toHaveBeenCalledOnce();
  });
  it("rejects malformed Gemini responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ candidates: [{ content: { parts: {} } }] }),
          ),
        ),
    );
    await expect(runCaptureAgent(env, "u", input)).rejects.toMatchObject({
      service: "gemini",
      status: 502,
    });
  });

});
