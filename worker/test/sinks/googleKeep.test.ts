import { afterEach, describe, expect, it, vi } from "vitest";
import { createNote, deleteNote, revertNoteEntry, searchNotes, updateNote } from "../../src/sinks/googleKeep";
import type { Env } from "../../src/types/env";
import { mockFetch } from "../helpers/mockFetch";
import { mockKv } from "../helpers/mockKv";

const env = { PIPELINE_KV: mockKv(), KEEP_BRIDGE_URL: "https://keep.test", KEEP_BRIDGE_TOKEN: "secret" } as Env;
const note = { id: "a/b", title: "Old", body: "text", list_items: [{ text: "one", checked: true }] };
const json = (value: unknown) => Response.json(value);
function assertHeaders(mock: ReturnType<typeof mockFetch>) {
  for (const [input, init] of mock.fetchMock.mock.calls) {
    const headers = new Request(input, init).headers;
    expect(headers.get("Authorization")).toBe("Bearer secret");
    expect(headers.get("X-User-Id")).toBe("user");
  }
}
afterEach(() => vi.unstubAllGlobals());

describe("Keep bridge", () => {
  it("sends authentication and caps search results", async () => {
    const mock = mockFetch([{ method: "GET", url: "https://keep.test/notes/search?q=hello&labels=one&labels=two&include_archived=false", response: (request) => {
      expect(request.headers.get("Authorization")).toBe("Bearer secret");
      expect(request.headers.get("X-User-Id")).toBe("user");
      return json({ notes: Array.from({ length: 7 }, () => note) });
    } }]);
    expect(await searchNotes(env, "user", { query: "hello", labels: ["one", "two"], include_archived: false })).toHaveLength(5);
    mock.assertCalls(1);
    assertHeaders(mock);
  });
  it("creates and trashes a note on undo", async () => {
    const mock = mockFetch([
      { method: "POST", url: "https://keep.test/notes", response: async (request) => {
        expect(await request.json()).toEqual({ title: "Old", body: "text" });
        expect(request.headers.get("X-User-Id")).toBe("user");
        expect(request.headers.get("Authorization")).toBe("Bearer secret");
        return json(note);
      } },
      { method: "POST", url: "https://keep.test/notes/a%2Fb/trash", response: new Response(null, { status: 204 }) },
    ]);
    const created = await createNote(env, "user", { title: "Old", body: "text" });
    await revertNoteEntry(env, "user", created.undoEntry);
    mock.assertCalls(2);
    assertHeaders(mock);
  });
  it("snapshots and applies granular updates, then restores the full snapshot", async () => {
    let calls = 0;
    const mock = mockFetch([
      { method: "GET", url: "https://keep.test/notes/a%2Fb", response: json(note) },
      { method: "PATCH", url: "https://keep.test/notes/a%2Fb", response: async (request) => {
        expect(request.headers.get("Authorization")).toBe("Bearer secret");
        expect(request.headers.get("X-User-Id")).toBe("user");
        const body = await request.json();
        if (calls++ === 0) expect(body).toEqual({ append_text: "more", check_list_items: ["one"] });
        else expect(body).toEqual({ title: "Old", body: "text", list_items: note.list_items, labels: [] });
        return json(note);
      } },
    ]);
    const updated = await updateNote(env, "user", { note_id: "a/b", append_text: "more", check_list_items: ["one"] });
    expect(updated.undoEntry.before_snapshot).toEqual(note);
    await revertNoteEntry(env, "user", updated.undoEntry);
    expect(calls).toBe(2);
    assertHeaders(mock);
  });
  it("trashes and untrashes deleted notes", async () => {
    const mock = mockFetch([
      { method: "GET", url: "https://keep.test/notes/a%2Fb", response: json(note) },
      { method: "POST", url: "https://keep.test/notes/a%2Fb/trash", response: new Response(null, { status: 204 }) },
      { method: "POST", url: "https://keep.test/notes/a%2Fb/untrash", response: new Response(null, { status: 204 }) },
    ]);
    const deleted = await deleteNote(env, "user", { note_id: "a/b" });
    expect(deleted.undoEntry.before_snapshot).toEqual(note);
    await revertNoteEntry(env, "user", deleted.undoEntry);
    mock.assertCalls(3);
    assertHeaders(mock);
  });
  it("rejects malformed search envelopes as upstream errors", async () => {
    const mock = mockFetch([{ method: "GET", url: "https://keep.test/notes/search?q=x", response: json({ notes: {} }) }]);
    await expect(searchNotes(env, "user", { query: "x" })).rejects.toMatchObject({ name: "UpstreamError", service: "keep_bridge", status: 502 });
    assertHeaders(mock);
  });
  it("fails before fetch without configuration", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(searchNotes({ ...env, KEEP_BRIDGE_TOKEN: "" }, "user", { query: "x" })).rejects.toMatchObject({ name: "UpstreamError" });
    expect(fetch).not.toHaveBeenCalled();
  });
});
