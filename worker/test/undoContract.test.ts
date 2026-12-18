import { expect, it } from "vitest";
import { executeUndo } from "../src/undo";
import type { Env } from "../src/types/env";
import { mockKv } from "./helpers/mockKv";

function envWithKv(): Env {
  return { PIPELINE_KV: mockKv(), GEMINI_MODEL: "test", GEMINI_API_KEY: "key" } as Env;
}

it("reports an irreversible-only capture without claiming it was undone", async () => {
  const env = envWithKv();
  await env.PIPELINE_KV.put("undo:alice:irreversible", "[]");
  await env.PIPELINE_KV.put("undo-meta:alice:irreversible", JSON.stringify({ irreversible_count: 2 }));

  await expect(executeUndo(env, "alice", "irreversible")).resolves.toMatchObject({
    capture_id: "irreversible",
    undone: false,
    reverted_count: 0,
    undo_available: "unavailable",
    partial: false,
    irreversible_count: 2,
  });
});

it("reports a mixed capture as partial after reversible entries are already undone", async () => {
  const env = envWithKv();
  await env.PIPELINE_KV.put("undo:alice:mixed", JSON.stringify([
    { domain: "tasks", backend: "mcp", connection_id: "conn", grant_id: "grant", op: "create", container_id: "list", external_id: "task", before_snapshot: null, undone: true },
  ]));
  await env.PIPELINE_KV.put("undo-meta:alice:mixed", JSON.stringify({ irreversible_count: 1 }));

  await expect(executeUndo(env, "alice", "mixed")).resolves.toMatchObject({
    undone: false,
    reverted_count: 0,
    undo_available: "unavailable",
    partial: true,
    irreversible_count: 1,
  });
});

it("returns an unavailable, zero-count result for a fully undone reversible capture", async () => {
  const env = envWithKv();
  await env.PIPELINE_KV.put("undo:alice:done", JSON.stringify([
    { domain: "tasks", backend: "mcp", connection_id: "conn", grant_id: "grant", op: "create", container_id: "list", external_id: "task", before_snapshot: null, undone: true },
  ]));
  await env.PIPELINE_KV.put("undo-meta:alice:done", JSON.stringify({ irreversible_count: 0 }));

  await expect(executeUndo(env, "alice", "done")).resolves.toMatchObject({
    undone: true,
    reverted_count: 0,
    undo_available: "unavailable",
    irreversible_count: 0,
  });
});
