import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types/env";
import { mockKv } from "./helpers/mockKv";
import { runCaptureAgent } from "../src/agent";
import { Journal } from "../src/mcp";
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
  it("uses Search only for explicit true and never reports ordinary answers as searched", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => reply({ text: JSON.stringify({ status: "ok", transcript: "q", display_summary: "Answer", display_subtitle: "", answer: "Hello" }) }));
    vi.stubGlobal("fetch", fetchMock);
    for (const flag of [undefined, "false", "TRUE", "true"]) {
      const result = await runCaptureAgent({ ...env, GEMINI_SEARCH_ENABLED: flag }, "u", input);
      expect(result.search_used).toBeUndefined();
      const body = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body));
      expect(body.tools.some((tool: Record<string, unknown>) => "googleSearch" in tool)).toBe(flag === "true");
    }
  });
  it("saves Undo before a grounded final answer and blocks unsafe replay", async () => {
    const kv = mockKv();
    const journal = new Journal(kv, "work:test");
    const grounded = { candidates: [{ content: { role: "model", parts: [ { toolCall: { id: "server" } }, { toolResponse: { id: "server", result: "private-source" } }, { text: JSON.stringify({ status: "ok", transcript: "q", display_summary: "Done", display_subtitle: "", answer: "It rained." }) } ] }, groundingMetadata: { webSearchQueries: ["query"], groundingChunks: [{ web: { uri: "https://one" } }, { web: { uri: "https://one" } }, { web: { uri: "https://two" } }], searchEntryPoint: { renderedContent: "<div>suggestions</div>" } } }] };
    const checkpoint = vi.fn().mockResolvedValue(undefined);
    const fetchMock = vi.fn().mockResolvedValueOnce(reply(call("create_task", { title: "one", list_name: "x" }))).mockImplementationOnce(async () => { expect(checkpoint).toHaveBeenCalledOnce(); return new Response(JSON.stringify(grounded)); });
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(tasks.createTask).mockResolvedValue(mutation);
    const result = await runCaptureAgent({ ...env, GEMINI_SEARCH_ENABLED: "true" }, "u", input, journal, checkpoint);
    expect(checkpoint).toHaveBeenCalledWith([mutation.undoEntry]);
    expect(result).toMatchObject({ answer: "It rained.", search_used: true, search_source_count: 2, search_suggestions_html: "<div>suggestions</div>", actions: [mutation.action] });
    const body = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(body.toolConfig.includeServerSideToolInvocations).toBe(true);
    expect(body.contents[1].parts[0].functionCall.name).toBe("create_task");
    const keys = await kv.list({ prefix: "work:test" });
    for (const key of keys.keys) {
      const value = String(await kv.get(key.name));
      expect(value).not.toContain("private-source");
      expect(value).not.toContain("suggestions");
      expect(value).not.toContain("https://one");
    }
    await expect(runCaptureAgent({ ...env, GEMINI_SEARCH_ENABLED: "true" }, "u", input, journal)).rejects.toMatchObject({ service: "search_replay_unavailable" });
    expect(tasks.createTask).toHaveBeenCalledOnce();
  });
  it("does not dispatch custom calls from an unjournaled grounded candidate", async () => {
    const journal = new Journal(mockKv(), "work:mixed");
    const response = { candidates: [{ content: { role: "model", parts: [call("create_task", { title: "one", list_name: "x" })] }, groundingMetadata: { webSearchQueries: ["q"], searchEntryPoint: { renderedContent: "<div>suggestion</div>" } } }] };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(response))));
    await expect(runCaptureAgent({ ...env, GEMINI_SEARCH_ENABLED: "true" }, "u", input, journal)).rejects.toMatchObject({ service: "search_mixed_unavailable" });
    await expect(runCaptureAgent({ ...env, GEMINI_SEARCH_ENABLED: "true" }, "u", input, journal)).rejects.toMatchObject({ service: "search_replay_unavailable" });
    expect(tasks.createTask).not.toHaveBeenCalled();
  });
  it("keeps confirmed actions and Undo when Search quota fails later", async () => {
    const journal = new Journal(mockKv(), "work:quota");
    const fetchMock = vi.fn().mockResolvedValueOnce(reply(call("create_task", { title: "one", list_name: "x" }))).mockResolvedValueOnce(new Response("quota", { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(tasks.createTask).mockResolvedValue(mutation);
    const result = await runCaptureAgent({ ...env, GEMINI_SEARCH_ENABLED: "true" }, "u", input, journal);
    expect(result.actions).toEqual([mutation.action]);
    expect(result.undoEntries).toEqual([mutation.undoEntry]);
    expect(result.search_used).toBeUndefined();
    expect(result.failure).toMatchObject({ status: 429 });
    expect(tasks.createTask).toHaveBeenCalledOnce();
  });
  it("fails closed when grounding lacks associated suggestions", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "{}" }] }, groundingMetadata: { webSearchQueries: ["q"] } }] }))));
    await expect(runCaptureAgent({ ...env, GEMINI_SEARCH_ENABLED: "true" }, "u", input)).rejects.toMatchObject({ service: "search_attribution_unavailable" });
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
  it("parses final JSON wrapped in markdown code fences", async () => {
    const payload = {
      status: "ok",
      transcript: "What is the capital of Canada?",
      display_summary: "Capital of Canada",
      display_subtitle: "Ottawa",
      answer: "The capital of Canada is Ottawa.",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        reply({ text: `\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`` }),
      ),
    );
    const result = await runCaptureAgent(env, "u", input);
    expect(result.status).toBe("ok");
    expect(result.answer).toBe("The capital of Canada is Ottawa.");
    expect(result.display_summary).toBe("Capital of Canada");
    expect(result.display_subtitle).toBe("Ottawa");
  });

});
