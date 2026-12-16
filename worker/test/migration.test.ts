import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/auth";
import { app } from "../src/index";
import { migrateOwnerAccount } from "../src/migration";
import type { ApiKeyRecord, IssueApiKeyResponse } from "../src/types/auth";
import type { CaptureResponse, UndoResponse } from "../src/types/capture";
import type { Env } from "../src/types/env";
import type { OwnerMigrationResponse } from "../src/types/migration";
import type { DeviceRow, PairingPollResponse, PairingStartResponse } from "../src/types/pairing";
import type { SetupUserRow } from "../src/types/setup";
import type { UndoEntry } from "../src/types/sinks";
import { createMockD1 } from "./helpers/mockD1";
import { mockFetch } from "./helpers/mockFetch";
import { mockKv } from "./helpers/mockKv";
import { createMockOidcSigner } from "./helpers/mockOidc";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";
const KEEP_NOTES_URL = "https://keep.example.test/notes";
const KEEP_TRASH_URL = "https://keep.example.test/notes/note_1/trash";
const KEEP_OLD_UNTRASH_URL = "https://keep.example.test/notes/note_old/trash";
const TASKS_SCOPE = "https://www.googleapis.com/auth/tasks";
const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events";
const BOTH_SCOPES = `openid email ${TASKS_SCOPE} ${CALENDAR_SCOPE}`;

const originalTimingSafeEqual = Object.getOwnPropertyDescriptor(
  crypto.subtle,
  "timingSafeEqual",
);

class CookieJar {
  private cookies = new Map<string, string>();

  updateFrom(response: Response): void {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const rawCookies = headers.getSetCookie ? headers.getSetCookie() : [];
    for (const entry of rawCookies) {
      const [pair] = entry.split(";");
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (entry.includes("Max-Age=0") || !value) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

function extractCsrfToken(html: string, actionPath: string): string {
  const escapedAction = actionPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `action="${escapedAction}"[^>]*>[\\s\\S]*?name="csrf_token"\\s+value="([^"]+)"`,
  );
  const match = pattern.exec(html);
  if (!match?.[1]) {
    throw new Error(`Could not find CSRF token for ${actionPath}`);
  }
  return match[1];
}

describe("WKR-016 owner migration, legacy retirement, and Wave 9 rollout verification", () => {
  let kv: KVNamespace;
  let db: D1Database;
  let disposeD1: () => Promise<void>;
  let env: Env;
  let signer: Awaited<ReturnType<typeof createMockOidcSigner>>;

  beforeAll(async () => {
    signer = await createMockOidcSigner("kid-wkr016");
  });

  beforeEach(async () => {
    Object.defineProperty(crypto.subtle, "timingSafeEqual", {
      configurable: true,
      value: (a: Uint8Array, b: Uint8Array) =>
        a.length === b.length && a.every((v, i) => v === b[i]),
    });

    kv = mockKv();
    const d1 = await createMockD1();
    db = d1.db;
    disposeD1 = d1.dispose;

    env = {
      PIPELINE_KV: kv,
      DB: db,
      GEMINI_MODEL: "gemini-3.5-flash-lite",
      DEFAULT_TASKS_LIST: "My Tasks",
      DEFAULT_CALENDAR_ID: "primary",
      KEEP_BRIDGE_URL: "https://keep.example.test",
      GOOGLE_REDIRECT_URI: "https://example.test/auth/callback",
      GOOGLE_SIGNIN_REDIRECT_URI: "https://example.test/setup/callback",
      GOOGLE_CONNECT_REDIRECT_URI: "https://example.test/setup/google/callback",
      ENROLLMENT_MODE: "restricted",
      ALLOWED_GOOGLE_SUBS: "sub-owner",
      RETIRE_LEGACY_AUTH: "false",
      AUTH_SETUP_SECRET: "admin-secret",
      GEMINI_API_KEY: "gemini-key",
      GOOGLE_CLIENT_ID: "google-client-id",
      GOOGLE_CLIENT_SECRET: "google-client-secret",
      KEEP_BRIDGE_TOKEN: "keep-token",
    };
  });

  afterEach(async () => {
    if (originalTimingSafeEqual) {
      Object.defineProperty(crypto.subtle, "timingSafeEqual", originalTimingSafeEqual);
    } else {
      Reflect.deleteProperty(crypto.subtle, "timingSafeEqual");
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await disposeD1();
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  async function req(
    path: string,
    init: RequestInit = {},
    jar?: CookieJar,
    overrideEnv: Env = env,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (jar && jar.header()) {
      headers.set("Cookie", jar.header());
    }
    const res = await app.request(`https://example.test${path}`, { ...init, headers }, overrideEnv);
    jar?.updateFrom(res);
    return res;
  }

  async function signInUser(input: {
    sub: string;
    email: string;
    jar?: CookieJar;
  }): Promise<{ jar: CookieJar; status: number; res: Response }> {
    const jar = input.jar ?? new CookieJar();
    const start = await req("/setup/signin", {}, jar);
    expect(start.status).toBe(302);
    const authUrl = new URL(start.headers.get("Location")!);
    const state = authUrl.searchParams.get("state")!;
    const nonce = authUrl.searchParams.get("nonce")!;

    const idToken = await signer.signIdToken({
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: input.sub,
      email: input.email,
      email_verified: true,
      nonce,
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    mockFetch([
      {
        method: "POST",
        url: TOKEN_URL,
        response: Response.json({
          access_token: "oidc-access",
          expires_in: 3600,
          id_token: idToken,
        }),
      },
      {
        method: "GET",
        url: JWKS_URL,
        response: () => signer.jwksResponse(),
      },
    ]);

    const res = await req(
      `/setup/callback?code=signin-code&state=${encodeURIComponent(state)}`,
      {},
      jar,
    );
    return { jar, status: res.status, res };
  }

  async function connectGoogleForUser(input: {
    jar: CookieJar;
    sub: string;
    email: string;
    refreshToken: string;
    accessToken: string;
  }): Promise<Response> {
    const html = await (await req("/setup", {}, input.jar)).text();
    const csrf = extractCsrfToken(html, "/setup/google/connect");
    const connectStart = await req(
      "/setup/google/connect",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf_token: csrf }).toString(),
      },
      input.jar,
    );
    expect(connectStart.status).toBe(302);
    const authUrl = new URL(connectStart.headers.get("Location")!);
    const state = authUrl.searchParams.get("state")!;
    const nonce = authUrl.searchParams.get("nonce")!;

    const idToken = await signer.signIdToken({
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: input.sub,
      email: input.email,
      email_verified: true,
      nonce,
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    mockFetch([
      {
        method: "POST",
        url: TOKEN_URL,
        response: Response.json({
          access_token: input.accessToken,
          expires_in: 3600,
          refresh_token: input.refreshToken,
          scope: BOTH_SCOPES,
          id_token: idToken,
        }),
      },
      {
        method: "GET",
        url: JWKS_URL,
        response: () => signer.jwksResponse(),
      },
    ]);

    return req(
      `/setup/google/callback?code=connect-code&state=${encodeURIComponent(state)}`,
      {},
      input.jar,
    );
  }

  async function startPairing(label: string, ip = "198.51.100.1"): Promise<PairingStartResponse> {
    const res = await req("/pairing/start", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": ip,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as PairingStartResponse;
  }

  async function linkFromBrowser(jar: CookieJar, code: string, label?: string): Promise<Response> {
    const html = await (await req("/setup", {}, jar)).text();
    const csrf = extractCsrfToken(html, "/setup/devices/link");
    const params = new URLSearchParams({ csrf_token: csrf, code });
    if (label !== undefined) params.set("label", label);
    return req(
      "/setup/devices/link",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      },
      jar,
    );
  }

  async function pollPairing(attemptId: string, pollSecret: string): Promise<Response> {
    return req("/pairing/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attempt_id: attemptId, poll_secret: pollSecret }),
    });
  }

  async function linkWatchEndToEnd(jar: CookieJar, label: string, ip = "198.51.100.2") {
    const started = await startPairing(label, ip);
    const linkRes = await linkFromBrowser(jar, started.user_code);
    expect(linkRes.status).toBe(302);
    expect(linkRes.headers.get("Location")).toBe("/setup?status=linked");
    const pollRes = await pollPairing(started.attempt_id, started.poll_secret);
    expect(pollRes.status).toBe(200);
    return (await pollRes.json()) as Extract<PairingPollResponse, { status: "linked" }>;
  }

  async function seedLegacyOwnerState(): Promise<{
    activeToken: string;
    revokedToken: string;
    otherUserToken: string;
    cachedCaptureId: string;
  }> {
    const activeToken = "wk_legacy_active_owner_token";
    const revokedToken = "wk_legacy_revoked_owner_token";
    const otherUserToken = "wk_legacy_other_user_token";
    const cachedCaptureId = "550e8400-e29b-41d4-a716-446655440999";

    const activeRecord: ApiKeyRecord = {
      userId: "owner_legacy",
      label: "Owner Legacy Watch",
      active: true,
      createdAt: "2026-12-01T10:00:00Z",
    };
    const revokedRecord: ApiKeyRecord = {
      userId: "owner_legacy",
      label: "Old Revoked Watch",
      active: false,
      createdAt: "2026-11-15T09:00:00Z",
    };
    const otherRecord: ApiKeyRecord = {
      userId: "other_legacy",
      label: "Other User Watch",
      active: true,
      createdAt: "2026-12-02T10:00:00Z",
    };

    await kv.put(`apikey:${await sha256Hex(activeToken)}`, JSON.stringify(activeRecord));
    await kv.put(`apikey:${await sha256Hex(revokedToken)}`, JSON.stringify(revokedRecord));
    await kv.put(`apikey:${await sha256Hex(otherUserToken)}`, JSON.stringify(otherRecord));
    await kv.put("oauth:google:refresh_token:owner_legacy", "legacy-refresh-token");
    await kv.put("oauth:google:access_token:owner_legacy", "legacy-access-token");
    await kv.put("cache:gtasks:mcp:lists:owner_legacy", JSON.stringify([{ id: "l1", title: "My Tasks" }]));

    const cachedCapture: CaptureResponse = {
      capture_id: "cap_cached_legacy",
      client_capture_id: cachedCaptureId,
      transcript: "Cached legacy note",
      actions: [
        {
          domain: "keep",
          op: "create",
          title: "Legacy Cached Note",
          external_id: "note_cached",
          detail: "Keep",
        },
      ],
      display_summary: "Saved: Legacy Cached Note",
      display_subtitle: "Keep",
    };
    await kv.put(`idem:owner_legacy:${cachedCaptureId}`, JSON.stringify(cachedCapture));

    const oldUndoEntries: UndoEntry[] = [
      {
        domain: "keep",
        op: "create",
        external_id: "note_old",
        container_id: "",
        before_snapshot: null,
        undone: false,
      },
    ];
    await kv.put("undo:owner_legacy:cap_old", JSON.stringify(oldUndoEntries));

    return { activeToken, revokedToken, otherUserToken, cachedCaptureId };
  }

  function mockKeepCaptureAndUndo(expectedUserId: string, noteId = "note_1", trashUrl = KEEP_TRASH_URL) {
    let geminiCalls = 0;
    return mockFetch([
      {
        method: "POST",
        url: GEMINI_URL,
        response: () => {
          geminiCalls += 1;
          if (geminiCalls === 1) {
            return Response.json({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      {
                        functionCall: {
                          name: "create_note",
                          args: { title: "Groceries", body: "Milk" },
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }
          return Response.json({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      text: JSON.stringify({
                        status: "ok",
                        transcript: "Add groceries note",
                        display_summary: "Saved: Groceries",
                        display_subtitle: "Keep",
                      }),
                    },
                  ],
                },
              },
            ],
          });
        },
      },
      {
        method: "POST",
        url: KEEP_NOTES_URL,
        response: (request) => {
          expect(request.headers.get("X-User-Id")).toBe(expectedUserId);
          return Response.json({ id: noteId, title: "Groceries", body: "Milk" });
        },
      },
      {
        method: "POST",
        url: trashUrl,
        response: (request) => {
          expect(request.headers.get("X-User-Id")).toBe(expectedUserId);
          return Response.json({ ok: true });
        },
      },
    ]);
  }

  it("migrates owner userId, preserves KV records, imports active/revoked keys, and requires Google reconnect", async () => {
    const legacy = await seedLegacyOwnerState();

    // Admin auth & input validation checks
    expect(
      (
        await req("/admin/migrate-owner", {
          method: "POST",
          headers: { "X-Admin-Secret": "wrong", "Content-Type": "application/json" },
          body: JSON.stringify({ user_id: "owner_legacy", google_sub: "sub-owner" }),
        })
      ).status,
    ).toBe(401);

    expect(
      (
        await req("/admin/migrate-owner", {
          method: "POST",
          headers: { "X-Admin-Secret": "admin-secret", "Content-Type": "application/json" },
          body: JSON.stringify({ user_id: "", google_sub: "sub-owner" }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await req(
          "/admin/migrate-owner",
          {
            method: "POST",
            headers: { "X-Admin-Secret": "admin-secret", "Content-Type": "application/json" },
            body: JSON.stringify({ user_id: "owner_legacy", google_sub: "sub-owner" }),
          },
          undefined,
          { ...env, DB: undefined },
        )
      ).status,
    ).toBe(503);

    // Perform owner migration
    const migRes = await req("/admin/migrate-owner", {
      method: "POST",
      headers: { "X-Admin-Secret": "admin-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        user_id: "owner_legacy",
        google_sub: "sub-owner",
        email: "owner@example.com",
      }),
    });
    expect(migRes.status).toBe(200);
    const migBody = (await migRes.json()) as OwnerMigrationResponse;
    expect(migBody).toEqual({
      migrated: true,
      user_id: "owner_legacy",
      google_sub: "sub-owner",
      google_reconnect_required: true,
      imported_devices: 2,
      skipped_existing_devices: 0,
      preserved_revoked_devices: 1,
    });

    // D1 user preserves owner_legacy and leaves google_connected_at NULL
    const userRow = (await db
      .prepare("SELECT * FROM users WHERE user_id = ?")
      .bind("owner_legacy")
      .first<SetupUserRow>())!;
    expect(userRow.google_sub).toBe("sub-owner");
    expect(userRow.email).toBe("owner@example.com");
    expect(userRow.google_connected_at).toBeNull();
    expect(userRow.google_scopes).toBeNull();

    // Only owner_legacy keys were imported into D1 devices
    const devices = (
      await db.prepare("SELECT * FROM devices ORDER BY created_at DESC").all<DeviceRow>()
    ).results;
    expect(devices).toHaveLength(2);
    expect(devices.find((d) => d.label === "Owner Legacy Watch")?.revoked_at).toBeNull();
    expect(devices.find((d) => d.label === "Old Revoked Watch")?.revoked_at).not.toBeNull();

    // Existing KV records are untouched
    expect(await kv.get("oauth:google:refresh_token:owner_legacy")).toBe("legacy-refresh-token");
    expect(await kv.get("oauth:google:access_token:owner_legacy")).toBe("legacy-access-token");
    expect(await kv.get("cache:gtasks:mcp:lists:owner_legacy")).not.toBeNull();

    // Migrated active key still hits pre-seeded idempotency cache and pre-migration Undo snapshot
    const cachedCaptureRes = await req("/v1/capture", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${legacy.activeToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": legacy.cachedCaptureId,
      },
      body: JSON.stringify({
        transcript: "Cached legacy note",
        recorded_at: "2026-12-16T10:00:00-05:00",
        timezone: "America/New_York",
        client_capture_id: legacy.cachedCaptureId,
      }),
    });
    expect(cachedCaptureRes.status).toBe(200);
    expect(((await cachedCaptureRes.json()) as CaptureResponse).capture_id).toBe(
      "cap_cached_legacy",
    );

    const undoFetch = mockFetch([
      {
        method: "POST",
        url: KEEP_OLD_UNTRASH_URL,
        response: (request) => {
          expect(request.headers.get("X-User-Id")).toBe("owner_legacy");
          return Response.json({ ok: true });
        },
      },
    ]);
    const oldUndoRes = await req("/v1/capture/cap_old", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${legacy.activeToken}` },
    });
    expect(oldUndoRes.status).toBe(200);
    expect((await oldUndoRes.json()) as UndoResponse).toEqual({
      capture_id: "cap_old",
      undone: true,
      reverted_count: 1,
    });
    undoFetch.assertCalls(1);

    // Migrated revoked key is rejected immediately with 401
    expect(
      (
        await req("/v1/capture/cap_old", {
          method: "DELETE",
          headers: { Authorization: `Bearer ${legacy.revokedToken}` },
        })
      ).status,
    ).toBe(401);

    // Owner signs in on /setup -> resolves to owner_legacy and shows Reconnect needed (NOT Connected)
    const ownerSignIn = await signInUser({ sub: "sub-owner", email: "owner@example.com" });
    expect(ownerSignIn.status).toBe(302);
    const beforeConnectHtml = await (await req("/setup", {}, ownerSignIn.jar)).text();
    expect(beforeConnectHtml).toContain("Reconnect needed");
    expect(beforeConnectHtml).toContain("Reconnect Google");
    expect(beforeConnectHtml).not.toContain(">Connected<");
    expect(beforeConnectHtml).toContain("Owner Legacy Watch");

    // Owner completes Google consent -> replaces KV tokens under owner_legacy & marks Connected
    const connectRes = await connectGoogleForUser({
      jar: ownerSignIn.jar,
      sub: "sub-owner",
      email: "owner@example.com",
      refreshToken: "verified-owner-refresh",
      accessToken: "verified-owner-access",
    });
    expect(connectRes.status).toBe(302);
    expect(connectRes.headers.get("Location")).toBe("/setup?status=connected");

    expect(await kv.get("oauth:google:refresh_token:owner_legacy")).toBe("verified-owner-refresh");
    expect(await kv.get("oauth:google:access_token:owner_legacy")).toBe("verified-owner-access");

    const afterConnectHtml = await (await req("/setup", {}, ownerSignIn.jar)).text();
    expect(afterConnectHtml).toContain(">Connected<");
    expect(afterConnectHtml).toContain("Reconnect Google");

    // Migrated active key continues working for new captures after reconnect
    const captureFetch = mockKeepCaptureAndUndo("owner_legacy");
    const newCaptureId = "550e8400-e29b-41d4-a716-446655440101";
    const captureRes = await req("/v1/capture", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${legacy.activeToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": newCaptureId,
      },
      body: JSON.stringify({
        transcript: "Add groceries note",
        recorded_at: "2026-12-16T11:00:00-05:00",
        timezone: "America/New_York",
        client_capture_id: newCaptureId,
      }),
    });
    expect(captureRes.status).toBe(201);
    captureFetch.assertCalls(2);
  });

  it("handles KV cursor pagination, repeatability, D1 revocation preservation, and conflict rejection", async () => {
    const legacy = await seedLegacyOwnerState();

    // Wrap kv.list with forced page size 1 to exercise cursor pagination loop
    const paginatedKv: KVNamespace = {
      get: kv.get.bind(kv),
      put: kv.put.bind(kv),
      delete: kv.delete.bind(kv),
      list: (options?: KVNamespaceListOptions) => kv.list({ ...options, limit: 1 }),
    } as unknown as KVNamespace;

    const firstRun = await migrateOwnerAccount(
      { ...env, PIPELINE_KV: paginatedKv },
      { user_id: "owner_legacy", google_sub: "sub-owner", email: "owner@example.com" },
    );
    expect(firstRun.ok).toBe(true);
    if (firstRun.ok) {
      expect(firstRun.body.imported_devices).toBe(2);
      expect(firstRun.body.preserved_revoked_devices).toBe(1);
    }

    // Sign in, reconnect Google, revoke the active migrated watch, and link a new watch
    const owner = await signInUser({ sub: "sub-owner", email: "owner@example.com" });
    expect(
      (
        await connectGoogleForUser({
          jar: owner.jar,
          sub: "sub-owner",
          email: "owner@example.com",
          refreshToken: "owner-refresh",
          accessToken: "owner-access",
        })
      ).status,
    ).toBe(302);

    const activeDeviceId = `dev_mig_${(await sha256Hex(legacy.activeToken)).slice(0, 16)}`;
    const setupHtml = await (await req("/setup", {}, owner.jar)).text();
    const removeCsrf = extractCsrfToken(
      setupHtml,
      `/setup/devices/${encodeURIComponent(activeDeviceId)}/remove`,
    );
    const removeRes = await req(
      `/setup/devices/${encodeURIComponent(activeDeviceId)}/remove`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf_token: removeCsrf }).toString(),
      },
      owner.jar,
    );
    expect(removeRes.status).toBe(302);

    const pairedWatch = await linkWatchEndToEnd(owner.jar, "New Paired Watch");

    // Re-run migration: idempotent, preserves both revocations, keeps pairedWatch active
    const secondRunRes = await req("/admin/migrate-owner", {
      method: "POST",
      headers: { "X-Admin-Secret": "admin-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        user_id: "owner_legacy",
        google_sub: "sub-owner",
        email: "owner-updated@example.com",
      }),
    });
    expect(secondRunRes.status).toBe(200);
    expect(await secondRunRes.json()).toEqual({
      migrated: true,
      user_id: "owner_legacy",
      google_sub: "sub-owner",
      google_reconnect_required: false,
      imported_devices: 0,
      skipped_existing_devices: 2,
      preserved_revoked_devices: 2,
    });

    // Revoked migrated key stays 401; paired watch stays active
    expect(
      (
        await req("/v1/capture", {
          method: "POST",
          headers: { Authorization: `Bearer ${legacy.activeToken}` },
        })
      ).status,
    ).toBe(401);
    const pairedCaptureRes = await req("/v1/capture", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pairedWatch.device_token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440202",
      },
      body: JSON.stringify({
        transcript: "   ",
        recorded_at: "2026-12-16T11:00:00-05:00",
        timezone: "America/New_York",
        client_capture_id: "550e8400-e29b-41d4-a716-446655440202",
      }),
    });
    expect(pairedCaptureRes.status).toBe(400);

    // Conflict 1: existing user_id mapped to different google_sub -> 409, zero mutations
    const conflictSub = await req("/admin/migrate-owner", {
      method: "POST",
      headers: { "X-Admin-Secret": "admin-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: "owner_legacy", google_sub: "sub-attacker" }),
    });
    expect(conflictSub.status).toBe(409);

    // Conflict 2: existing google_sub mapped to different user_id -> 409, zero mutations
    const conflictUser = await req("/admin/migrate-owner", {
      method: "POST",
      headers: { "X-Admin-Secret": "admin-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: "usr_different", google_sub: "sub-owner" }),
    });
    expect(conflictUser.status).toBe(409);

    // Conflict 3: KV token_hash already belongs to another D1 user -> 409, zero mutations on users or devices
    await kv.put(
      `apikey:${await sha256Hex(pairedWatch.device_token)}`,
      JSON.stringify({
        userId: "brand_new_user",
        label: "Conflicting Key",
        active: true,
        createdAt: "2026-12-16T12:00:00Z",
      }),
    );
    const conflictDevice = await req("/admin/migrate-owner", {
      method: "POST",
      headers: { "X-Admin-Secret": "admin-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: "brand_new_user", google_sub: "sub-brand-new" }),
    });
    expect(conflictDevice.status).toBe(409);
    expect(
      await db.prepare("SELECT * FROM users WHERE user_id = ?").bind("brand_new_user").first(),
    ).toBeNull();
  });

  it("preserves manual Postman endpoints during migration and retires them when RETIRE_LEGACY_AUTH=true", async () => {
    const legacy = await seedLegacyOwnerState();

    // Migrate only owner_legacy (other_legacy remains KV-only unmigrated)
    const migRes = await req("/admin/migrate-owner", {
      method: "POST",
      headers: { "X-Admin-Secret": "admin-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: "owner_legacy", google_sub: "sub-owner" }),
    });
    expect(migRes.status).toBe(200);

    // Phase 1: RETIRE_LEGACY_AUTH="false" -> manual Postman endpoints & unmigrated KV key still work
    const manualKeyRes = await req("/admin/keys", {
      method: "POST",
      headers: { "X-Admin-Secret": "admin-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: "postman_user", label: "Postman" }),
    });
    expect(manualKeyRes.status).toBe(201);
    const { api_key: postmanKey } = (await manualKeyRes.json()) as IssueApiKeyResponse;

    const loginRes = await req("/auth/login?user_id=postman_user", {
      headers: { "X-Admin-Secret": "admin-secret", Accept: "application/json" },
    });
    expect(loginRes.status).toBe(200);
    const { authorization_url } = (await loginRes.json()) as { authorization_url: string };
    const legacyState = new URL(authorization_url).searchParams.get("state")!;
    mockFetch([
      {
        method: "POST",
        url: TOKEN_URL,
        response: Response.json({
          access_token: "pm-access",
          refresh_token: "pm-refresh",
          expires_in: 3600,
          scope: `${TASKS_SCOPE} ${CALENDAR_SCOPE}`,
        }),
      },
    ]);
    expect(
      (await req(`/auth/callback?code=pm-code&state=${encodeURIComponent(legacyState)}`)).status,
    ).toBe(200);

    expect(
      (
        await req("/v1/capture", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${legacy.otherUserToken}`,
            "Content-Type": "application/json",
            "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440301",
          },
          body: JSON.stringify({
            transcript: "   ",
            recorded_at: "2026-12-16T11:00:00-05:00",
            timezone: "America/New_York",
            client_capture_id: "550e8400-e29b-41d4-a716-446655440301",
          }),
        })
      ).status,
    ).toBe(400);

    // Phase 2: RETIRE_LEGACY_AUTH="true" -> legacy endpoints return 410 and KV-only keys fail with 401
    const retiredEnv: Env = { ...env, RETIRE_LEGACY_AUTH: "true" };

    const retiredKeysRes = await req(
      "/admin/keys",
      {
        method: "POST",
        headers: { "X-Admin-Secret": "admin-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ user_id: "postman_user" }),
      },
      undefined,
      retiredEnv,
    );
    expect(retiredKeysRes.status).toBe(410);
    expect(await retiredKeysRes.json()).toEqual({
      error: "legacy_auth_retired",
      display_summary: "Use /setup to link watches",
    });

    expect(
      (
        await req(
          "/auth/login?user_id=postman_user",
          { headers: { "X-Admin-Secret": "admin-secret", Accept: "application/json" } },
          undefined,
          retiredEnv,
        )
      ).status,
    ).toBe(410);
    expect(
      (await req("/auth/login?secret=admin-secret", {}, undefined, retiredEnv)).status,
    ).toBe(410);
    expect(
      (await req("/auth/callback?code=c&state=s", {}, undefined, retiredEnv)).status,
    ).toBe(410);

    // Unmigrated KV-only keys fail with 401
    expect(
      (
        await req(
          "/v1/capture",
          {
            method: "POST",
            headers: { Authorization: `Bearer ${postmanKey}` },
          },
          undefined,
          retiredEnv,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await req(
          "/v1/capture",
          {
            method: "POST",
            headers: { Authorization: `Bearer ${legacy.otherUserToken}` },
          },
          undefined,
          retiredEnv,
        )
      ).status,
    ).toBe(401);

    // Migrated D1 device continues working normally
    const migratedWorking = await req(
      "/v1/capture",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${legacy.activeToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440302",
        },
        body: JSON.stringify({
          transcript: "   ",
          recorded_at: "2026-12-16T11:00:00-05:00",
          timezone: "America/New_York",
          client_capture_id: "550e8400-e29b-41d4-a716-446655440302",
        }),
      },
      undefined,
      retiredEnv,
    );
    expect(migratedWorking.status).toBe(400);
  });

  it("verifies Wave 9 rollout across restricted/open modes, two accounts, multi-device pairing retries, revocation, relinking, and queued-capture isolation", async () => {
    // 1. Restricted mode rejects stranger (403) and admits owner
    const strangerAttempt = await signInUser({ sub: "sub-alice", email: "alice@example.com" });
    expect(strangerAttempt.status).toBe(403);
    expect(await db.prepare("SELECT COUNT(*) as cnt FROM users").first()).toEqual({ cnt: 0 });

    const owner = await signInUser({ sub: "sub-owner", email: "owner@example.com" });
    expect(owner.status).toBe(302);
    expect(
      (
        await connectGoogleForUser({
          jar: owner.jar,
          sub: "sub-owner",
          email: "owner@example.com",
          refreshToken: "owner-refresh",
          accessToken: "owner-access",
        })
      ).status,
    ).toBe(302);

    // 2. Open test mode admits second isolated account (Alice)
    env.ENROLLMENT_MODE = "open";
    const alice = await signInUser({ sub: "sub-alice", email: "alice@example.com" });
    expect(alice.status).toBe(302);
    expect(
      (
        await connectGoogleForUser({
          jar: alice.jar,
          sub: "sub-alice",
          email: "alice@example.com",
          refreshToken: "alice-refresh",
          accessToken: "alice-access",
        })
      ).status,
    ).toBe(302);

    // 3. Pairing expiry + retry with a fresh code
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-16T15:00:00Z"));
    const expiredAttempt = await startPairing("Watch 1", "198.51.100.50");
    vi.advanceTimersByTime(601_000);
    expect((await linkFromBrowser(owner.jar, expiredAttempt.user_code)).status).toBe(400);
    expect((await pollPairing(expiredAttempt.attempt_id, expiredAttempt.poll_secret)).status).toBe(
      410,
    );
    vi.useRealTimers();

    // Retry with fresh attempt + test concurrent browser approval & concurrent/retried polls
    const watch1Start = await startPairing("Owner Watch 1", "198.51.100.51");
    const ownerHtml = await (await req("/setup", {}, owner.jar)).text();
    const ownerLinkCsrf = extractCsrfToken(ownerHtml, "/setup/devices/link");
    const [approveA, approveB] = await Promise.all([
      req(
        "/setup/devices/link",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            csrf_token: ownerLinkCsrf,
            code: watch1Start.user_code,
          }).toString(),
        },
        owner.jar,
      ),
      req(
        "/setup/devices/link",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            csrf_token: ownerLinkCsrf,
            code: watch1Start.user_code,
          }).toString(),
        },
        owner.jar,
      ),
    ]);
    expect([approveA.status, approveB.status].sort()).toEqual([302, 409]);

    const [pollA, pollB] = await Promise.all([
      pollPairing(watch1Start.attempt_id, watch1Start.poll_secret),
      pollPairing(watch1Start.attempt_id, watch1Start.poll_secret),
    ]);
    const pollRetry = await pollPairing(watch1Start.attempt_id, watch1Start.poll_secret);
    expect([pollA.status, pollB.status, pollRetry.status]).toEqual([200, 200, 200]);
    const watch1A = (await pollA.json()) as Extract<PairingPollResponse, { status: "linked" }>;
    const watch1B = (await pollB.json()) as Extract<PairingPollResponse, { status: "linked" }>;
    const watch1Retry = (await pollRetry.json()) as Extract<PairingPollResponse, { status: "linked" }>;
    expect(watch1A.device_id).toBe(watch1B.device_id);
    expect(watch1A.device_token).toBe(watch1B.device_token);
    expect(watch1A.device_token).toBe(watch1Retry.device_token);

    // Owner links Watch 2; Alice links Alice Watch
    const ownerWatch2 = await linkWatchEndToEnd(owner.jar, "Owner Watch 2", "198.51.100.52");
    const aliceWatch = await linkWatchEndToEnd(alice.jar, "Alice Watch", "198.51.100.53");

    // 4. Revoke Owner Watch 1 without breaking Owner Watch 2
    const ownerDevicesHtml = await (await req("/setup", {}, owner.jar)).text();
    const removeWatch1Csrf = extractCsrfToken(
      ownerDevicesHtml,
      `/setup/devices/${encodeURIComponent(watch1A.device_id)}/remove`,
    );
    const removeWatch1Res = await req(
      `/setup/devices/${encodeURIComponent(watch1A.device_id)}/remove`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf_token: removeWatch1Csrf }).toString(),
      },
      owner.jar,
    );
    expect(removeWatch1Res.status).toBe(302);

    // Watch 1 gets 401; Watch 2 still captures & undoes
    const queuedClientId = "550e8400-e29b-41d4-a716-446655440401";
    const pausedRes = await req("/v1/capture", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${watch1A.device_token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": queuedClientId,
      },
      body: JSON.stringify({
        transcript: "Add groceries note",
        recorded_at: "2026-12-16T08:00:00-05:00",
        timezone: "America/New_York",
        client_capture_id: queuedClientId,
      }),
    });
    expect(pausedRes.status).toBe(401);

    const watch2Fetch = mockKeepCaptureAndUndo(watch1A.user_id, "note_w2", "https://keep.example.test/notes/note_w2/trash");
    const watch2CapRes = await req("/v1/capture", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerWatch2.device_token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440402",
      },
      body: JSON.stringify({
        transcript: "Add groceries note",
        recorded_at: "2026-12-16T09:00:00-05:00",
        timezone: "America/New_York",
        client_capture_id: "550e8400-e29b-41d4-a716-446655440402",
      }),
    });
    expect(watch2CapRes.status).toBe(201);
    const watch2Cap = (await watch2CapRes.json()) as CaptureResponse;
    watch2Fetch.assertCalls(2);

    // 5. Relink Watch 1 with a new device credential and resume queued capture for owner
    const watch1Relinked = await linkWatchEndToEnd(
      owner.jar,
      "Owner Watch 1 Relinked",
      "198.51.100.54",
    );
    expect(watch1Relinked.device_token).not.toBe(watch1A.device_token);
    expect(watch1Relinked.user_id).toBe(watch1A.user_id);

    const relinkFetch = mockKeepCaptureAndUndo(
      watch1A.user_id,
      "note_queued",
      "https://keep.example.test/notes/note_queued/trash",
    );
    const resumedRes = await req("/v1/capture", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${watch1Relinked.device_token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": queuedClientId,
      },
      body: JSON.stringify({
        transcript: "Add groceries note",
        recorded_at: "2026-12-16T08:00:00-05:00",
        timezone: "America/New_York",
        client_capture_id: queuedClientId,
      }),
    });
    expect(resumedRes.status).toBe(201);
    relinkFetch.assertCalls(2);

    // 6. Cross-account isolation: Alice cannot remove Owner's device, cannot undo Owner's capture,
    // and using the same client_capture_id creates an isolated capture under Alice's userId
    const aliceHtml = await (await req("/setup", {}, alice.jar)).text();
    const aliceRemoveCsrf = extractCsrfToken(
      aliceHtml,
      `/setup/devices/${encodeURIComponent(aliceWatch.device_id)}/remove`,
    );
    const crossRemoveRes = await req(
      `/setup/devices/${encodeURIComponent(ownerWatch2.device_id)}/remove`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf_token: aliceRemoveCsrf }).toString(),
      },
      alice.jar,
    );
    expect(crossRemoveRes.status).toBe(404);

    const crossUndoRes = await req(`/v1/capture/${watch2Cap.capture_id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${aliceWatch.device_token}` },
    });
    expect(crossUndoRes.status).toBe(404);

    const aliceCaptureFetch = mockKeepCaptureAndUndo(
      aliceWatch.user_id,
      "note_alice",
      "https://keep.example.test/notes/note_alice/trash",
    );
    const aliceSameClientIdRes = await req("/v1/capture", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceWatch.device_token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": queuedClientId,
      },
      body: JSON.stringify({
        transcript: "Add groceries note",
        recorded_at: "2026-12-16T08:00:00-05:00",
        timezone: "America/New_York",
        client_capture_id: queuedClientId,
      }),
    });
    expect(aliceSameClientIdRes.status).toBe(201);
    const aliceCap = (await aliceSameClientIdRes.json()) as CaptureResponse;
    const aliceUndoRes = await req(`/v1/capture/${aliceCap.capture_id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${aliceWatch.device_token}` },
    });
    expect(aliceUndoRes.status).toBe(200);
    aliceCaptureFetch.assertCalls(3);
  });
});
