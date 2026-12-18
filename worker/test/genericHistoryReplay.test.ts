import { afterAll, beforeAll, expect, it } from "vitest";
import { app } from "../src/index";
import { sha256Hex } from "../src/auth";
import { saveHistoryTurn } from "../src/history";
import type { Env } from "../src/types/env";
import { createMockD1 } from "./helpers/mockD1";
import { ensureTestUser } from "./helpers/mockGoogleConnections";
import { mockKv } from "./helpers/mockKv";

let db: D1Database;
let dispose: () => Promise<void>;

beforeAll(async () => { ({ db, dispose } = await createMockD1()); });
afterAll(async () => { await dispose?.(); });

it("replays an action-only generic MCP result from durable history after the KV response is gone", async () => {
  const userId = "generic_history_user";
  const token = "generic_history_watch";
  const captureId = "550e8400-e29b-41d4-a716-446655440099";
  const recordedAt = "2026-12-15T17:33:00-05:00";
  const timezone = "America/New_York";
  const transcript = "Run the remote action";
  await ensureTestUser(db, userId);
  await db.prepare("INSERT INTO devices (id,user_id,label,token_hash,created_at) VALUES(?,?,'watch',?,'2026-01-01T00:00:00Z')")
    .bind("generic-history-device", userId, await sha256Hex(token)).run();
  const fingerprint = await sha256Hex(JSON.stringify([recordedAt, timezone, "text", transcript, ""]));
  const response = {
    capture_id: "cap_generic_history", client_capture_id: captureId,
    transcript, actions: [],
    mcp_actions: [{ invocationId: "inv-1", connectionId: "conn-1", connectionName: "Remote", toolName: "write_record", isReadOnly: false, isError: false, summary: "Write confirmed", truncated: false, undoAvailable: false }],
    undo_available: "unavailable", display_summary: "Write confirmed", display_subtitle: "",
  };
  await saveHistoryTurn(db, {
    userId, clientCaptureId: captureId, question: transcript, createdAt: "2026-12-15T22:33:00Z",
    actions: [], fingerprint, responseJson: JSON.stringify(response),
  });
  const env = { PIPELINE_KV: mockKv(), DB: db } as Env;
  const retry = await app.request("/v1/capture", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": captureId },
    body: JSON.stringify({ transcript, recorded_at: recordedAt, timezone, client_capture_id: captureId }),
  }, env);
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual(response);
  expect(await env.PIPELINE_KV.get(`idem:${userId}:${captureId}`)).toBeNull();
});
