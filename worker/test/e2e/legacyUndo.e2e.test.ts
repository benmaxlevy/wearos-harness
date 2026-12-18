import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { app } from "../../src/index";
import { sha256Hex } from "../../src/auth";
import { saveHistoryTurn } from "../../src/history";
import {
  deleteConnection,
  revokeConnectionGrant,
  saveConnectionSecrets,
  setConnectionEnabled,
} from "../../src/integrations/registry";
import type { Env } from "../../src/types/env";
import type { UndoEntry } from "../../src/types/sinks";
import { createMockD1 } from "../helpers/mockD1";
import { ensureTestUser, seedGoogleMcpConnection, TEST_INTEGRATION_KEY } from "../helpers/mockGoogleConnections";
import { mockFetch } from "../helpers/mockFetch";
import { mockKv } from "../helpers/mockKv";

let db: D1Database;
let dispose: () => Promise<void>;

beforeAll(async () => {
  ({ db, dispose } = await createMockD1());
});

afterAll(async () => {
  await dispose?.();
});

afterEach(() => vi.unstubAllGlobals());

async function setupUser(userId: string, watchToken: string) {
  await ensureTestUser(db, userId);
  await db
    .prepare(
      "INSERT OR REPLACE INTO devices (id, user_id, label, token_hash, created_at) VALUES (?, ?, 'watch', ?, '2026-01-01T00:00:00Z')",
    )
    .bind(`dev_${userId}`, userId, await sha256Hex(watchToken))
    .run();
  return {
    PIPELINE_KV: mockKv(),
    DB: db,
    GEMINI_MODEL: "test",
    GEMINI_API_KEY: "key",
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "csecret",
    INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
  } as Env;
}

it("fails explicitly on legacy REST and Keep Undo records with zero outbound HTTP calls", async () => {
  const env = await setupUser("legacy_user", "watch-legacy");
  await env.PIPELINE_KV.put("oauth:google:access_token:legacy_user", "old-token");
  const fetchGuard = mockFetch([]);

  const legacyRest: UndoEntry[] = [
    { domain: "tasks", op: "create", container_id: "legacy-list", external_id: "legacy-task", before_snapshot: null, undone: false },
  ];
  await env.PIPELINE_KV.put("undo:legacy_user:cap_rest", JSON.stringify(legacyRest));
  const restRes = await app.request("/v1/capture/cap_rest", {
    method: "DELETE",
    headers: { Authorization: "Bearer watch-legacy" },
  }, env);
  expect(restRes.status).toBe(410);
  expect(await restRes.json()).toMatchObject({ error: "legacy_integration_removed" });

  const legacyKeep: UndoEntry[] = [
    { domain: "keep", op: "create", container_id: "", external_id: "note-1", before_snapshot: null, undone: false },
  ];
  await env.PIPELINE_KV.put("undo:legacy_user:cap_keep", JSON.stringify(legacyKeep));
  const keepRes = await app.request("/v1/capture/cap_keep", {
    method: "DELETE",
    headers: { Authorization: "Bearer watch-legacy" },
  }, env);
  expect(keepRes.status).toBe(410);
  expect(await keepRes.json()).toMatchObject({ error: "legacy_integration_removed" });

  const mcpNoConn: UndoEntry[] = [
    { domain: "tasks", backend: "mcp", op: "create", container_id: "~default", external_id: "t1", before_snapshot: null, undone: false },
  ];
  await env.PIPELINE_KV.put("undo:legacy_user:cap_noconn", JSON.stringify(mcpNoConn));
  const noConnRes = await app.request("/v1/capture/cap_noconn", {
    method: "DELETE",
    headers: { Authorization: "Bearer watch-legacy" },
  }, env);
  expect(noConnRes.status).toBe(409);
  expect(await noConnRes.json()).toMatchObject({ error: "undo_unavailable" });

  fetchGuard.assertCalls(0);
});

it("refuses Undo when the original connection is deleted, disabled, disconnected, or changed grant", async () => {
  const env = await setupUser("undo_user", "watch-undo");
  const fetchGuard = mockFetch([]);

  const seeded = await seedGoogleMcpConnection({ db, env, userId: "undo_user", service: "tasks" });
  const entry: UndoEntry[] = [
    {
      domain: "tasks",
      backend: "mcp",
      connection_id: seeded.connection.id,
      grant_id: seeded.grantId,
      op: "create",
      container_id: "~default",
      external_id: "t-1",
      before_snapshot: null,
      undone: false,
    },
  ];
  await env.PIPELINE_KV.put("undo:undo_user:cap_conn", JSON.stringify(entry));
  const del = () => app.request("/v1/capture/cap_conn", {
    method: "DELETE",
    headers: { Authorization: "Bearer watch-undo" },
  }, env);

  // Disabled connection -> 403 connection_disabled
  await setConnectionEnabled(db, "undo_user", seeded.connection.id, false);
  const disabledRes = await del();
  expect(disabledRes.status).toBe(403);
  expect(await disabledRes.json()).toMatchObject({ error: "connection_disabled" });
  await setConnectionEnabled(db, "undo_user", seeded.connection.id, true);

  // Changed grant (reconnected/replaced account) -> 409 undo_unavailable
  await saveConnectionSecrets(db, env, "undo_user", seeded.connection.id, {
    kind: "oauth",
    issuer: "https://accounts.google.com",
    accessToken: "different-account-token",
    refreshToken: "different-refresh",
    clientId: "cid",
    clientSecret: "csecret",
    clientMode: "manual",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
  });
  const changedRes = await del();
  expect(changedRes.status).toBe(409);
  expect(await changedRes.json()).toMatchObject({ error: "undo_unavailable" });

  // Disconnected (revoked grant) -> 403 connection_authorization_required
  await revokeConnectionGrant(db, "undo_user", seeded.connection.id);
  const disconnectedRes = await del();
  expect(disconnectedRes.status).toBe(403);
  expect(await disconnectedRes.json()).toMatchObject({ error: "connection_authorization_required" });

  // Deleted connection (even when another Tasks connection exists!) -> 409 undo_unavailable
  await deleteConnection(db, "undo_user", seeded.connection.id);
  await seedGoogleMcpConnection({ db, env, userId: "undo_user", service: "tasks", name: "Replacement Tasks" });
  const deletedRes = await del();
  expect(deletedRes.status).toBe(409);
  expect(await deletedRes.json()).toMatchObject({ error: "undo_unavailable" });

  fetchGuard.assertCalls(0);
});

it("keeps historical Keep actions readable in watch API and web history without executing Keep", async () => {
  const env = await setupUser("history_keep", "watch-hist");
  const fetchGuard = mockFetch([]);
  const nowIso = "2026-12-01T12:00:00.000Z";
  await saveHistoryTurn(db, {
    userId: "history_keep",
    clientCaptureId: "cap-keep-old",
    question: "Add eggs to shopping list",
    answer: "Added eggs to your shopping note.",
    createdAt: nowIso,
    actions: [
      { domain: "keep", op: "update", title: "Shopping", external_id: "note-old", detail: "Keep" },
    ],
  });

  const apiRes = await app.request("/v1/conversations/cap-keep-old", {
    headers: { Authorization: "Bearer watch-hist" },
  }, env);
  expect(apiRes.status).toBe(200);
  const apiBody = (await apiRes.json()) as { turns: Array<{ actions: Array<{ domain: string; title: string }> }> };
  expect(apiBody.turns[0]?.actions[0]).toMatchObject({ domain: "keep", title: "Shopping" });

  // Create a browser session and verify /setup/history/:id renders historical Keep row cleanly
  const sessionToken = "sess-hist-keep";
  await db
    .prepare("INSERT INTO sessions (id, token_hash, user_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind("s_hk", await sha256Hex(sessionToken), "history_keep", "csrf", "2099-01-01T00:00:00Z", nowIso)
    .run();
  const webRes = await app.request("https://example.test/setup/history/cap-keep-old", {
    headers: { Cookie: `setup_session=${sessionToken}` },
  }, env);
  expect(webRes.status).toBe(200);
  const html = await webRes.text();
  expect(html).toContain("keep · update");
  expect(html).toContain("Keep");

  fetchGuard.assertCalls(0);
});
