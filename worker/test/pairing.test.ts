import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/auth";
import { app } from "../src/index";
import { createPairingAttempt } from "../src/db";
import { normalizePairingCode } from "../src/pairing";
import type { CaptureResponse } from "../src/types/capture";
import { listEnabledCatalogToolsForUser } from "../src/integrations/registry";
import { buildDynamicToolCatalog } from "../src/integrations/schema";
import type { Env } from "../src/types/env";
import type {
  DeviceRow,
  PairingAttemptRow,
  PairingErrorResponse,
  PairingPollResponse,
  PairingStartResponse,
} from "../src/types/pairing";
import type { SetupUserRow } from "../src/types/setup";
import { createMockD1, resetMockD1 } from "./helpers/mockD1";
import { seedGoogleMcpConnection, TEST_INTEGRATION_KEY } from "./helpers/mockGoogleConnections";
import { mockFetch } from "./helpers/mockFetch";
import { mockMcp } from "./helpers/mockMcp";
import { createMockOidcSigner } from "./helpers/mockOidc";
import { installTimingSafeEqualShim } from "./helpers/timingSafeEqual";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";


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

function extractRemovePaths(html: string): string[] {
  const matches = html.matchAll(/action="(\/setup\/devices\/[^"]+\/remove)"/g);
  return Array.from(matches, (m) => m[1]!);
}

function failPairingInsert(db: D1Database, error: Error, failOnRun = 1): { db: D1Database; runCount: () => number } {
  const prepare = db.prepare.bind(db);
  let runCount = 0;
  const failedDb = new Proxy(db, {
    get(target, key, receiver) {
      if (key !== "prepare") return Reflect.get(target, key, receiver);
      return (query: string) => {
        const statement = prepare(query);
        if (!query.includes("INSERT INTO pairing_attempts")) return statement;
        return new Proxy(statement, {
          get(stmt, property, stmtReceiver) {
            if (property !== "bind") return Reflect.get(stmt, property, stmtReceiver);
            return (...values: unknown[]) => {
              const bound = stmt.bind(...values as Parameters<typeof stmt.bind>);
              return new Proxy(bound, {
                get(boundStmt, method, boundReceiver) {
                  if (method !== "run") return Reflect.get(boundStmt, method, boundReceiver);
                  return async (...args: unknown[]) => {
                    runCount += 1;
                    if (runCount === failOnRun) throw error;
                    return boundStmt.run(...args as Parameters<typeof boundStmt.run>);
                  };
                },
              });
            };
          },
        });
      };
    },
  });
  return { db: failedDb, runCount: () => runCount };
}

describe("WKR-015 watch pairing and device management", () => {
  let db: D1Database;
  let disposeD1: (() => Promise<void>) | undefined;
  let restoreTimingSafeEqual: (() => void) | undefined;
  let env: Env;
  let signer: Awaited<ReturnType<typeof createMockOidcSigner>>;

  beforeAll(async () => {
    restoreTimingSafeEqual = installTimingSafeEqualShim();
    try {
      signer = await createMockOidcSigner("kid-pairing");
      const d1 = await createMockD1();
      db = d1.db;
      disposeD1 = d1.dispose;
    } catch (error) {
      restoreTimingSafeEqual();
      restoreTimingSafeEqual = undefined;
      throw error;
    }
  });

  beforeEach(async () => {
    await resetMockD1(db);

    env = {
      DB: db,
      GEMINI_MODEL: "gemini-3.5-flash-lite",
      GOOGLE_SIGNIN_REDIRECT_URI: "https://example.test/setup/callback",
      ENROLLMENT_MODE: "open",
      ALLOWED_GOOGLE_SUBS: "",
      GEMINI_API_KEY: "gemini-key",
      GOOGLE_CLIENT_ID: "google-client-id",
      GOOGLE_CLIENT_SECRET: "google-client-secret",
      INTEGRATION_ENCRYPTION_KEY: TEST_INTEGRATION_KEY,
    };
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    try { await disposeD1?.(); } finally { restoreTimingSafeEqual?.(); }
  });

  async function req(
    path: string,
    init: RequestInit = {},
    jar?: CookieJar,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (jar && jar.header()) {
      headers.set("Cookie", jar.header());
    }
    const res = await app.request(`https://example.test${path}`, { ...init, headers }, env);
    jar?.updateFrom(res);
    return res;
  }

  it("retries a generated code_hash collision but propagates other D1 insert errors", async () => {
    let uuidIndex = 0;
    vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      uuidIndex += 1;
      return `00000000-0000-4000-8000-${String(uuidIndex).padStart(12, "0")}`;
    });
    const baseDb = env.DB!;
    const collision = failPairingInsert(baseDb, new Error("UNIQUE constraint failed: pairing_attempts.code_hash"));
    env.DB = collision.db;
    const success = await req("/pairing/start", { method: "POST", body: JSON.stringify({ device_label: "Retry" }) });
    expect(success.status).toBe(201);
    expect(collision.runCount()).toBe(2);

    const unavailable = failPairingInsert(baseDb, new Error("database unavailable"));
    env.DB = unavailable.db;
    const failed = await req("/pairing/start", { method: "POST", body: JSON.stringify({ device_label: "Fail" }) });
    expect(failed.status).toBe(502);
    expect(unavailable.runCount()).toBe(1);
    env.DB = baseDb;
    vi.spyOn(crypto, "randomUUID").mockRestore();
  });

  it("reports the actual D1 code_hash uniqueness error used by pairing retry detection", async () => {
    const attempt = {
      id: "pairing-collision-first",
      code_hash: "same-code-hash",
      poll_secret_hash: "poll-secret-hash",
      device_label: "Collision test",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      created_at: new Date().toISOString(),
    };
    await createPairingAttempt(db, attempt);
    let message = "";
    try {
      await createPairingAttempt(db, { ...attempt, id: "pairing-collision-second" });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("UNIQUE constraint failed: pairing_attempts.code_hash");
  });

  async function signInUser(sub: string, email: string): Promise<{
    jar: CookieJar;
    userId: string;
    csrfToken: string;
  }> {
    const jar = new CookieJar();
    const start = await req("/setup/signin", {}, jar);
    const authUrl = new URL(start.headers.get("Location")!);
    const state = authUrl.searchParams.get("state")!;
    const nonce = authUrl.searchParams.get("nonce")!;

    const idToken = await signer.signIdToken({
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub,
      email,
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

    const callback = await req(
      `/setup/callback?code=signin-code&state=${encodeURIComponent(state)}`,
      {},
      jar,
    );
    expect(callback.status).toBe(302);

    const user = (await db
      .prepare("SELECT * FROM users WHERE google_sub = ?")
      .bind(sub)
      .first<SetupUserRow>())!;
    const setupHtml = await (await req("/setup", {}, jar)).text();
    const csrfToken = extractCsrfToken(setupHtml, "/setup/devices/link");
    return { jar, userId: user.user_id, csrfToken };
  }

  async function startPairing(
    label?: string,
    ip = "198.51.100.10",
  ): Promise<PairingStartResponse> {
    const res = await req("/pairing/start", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": ip,
        ...(label !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(label !== undefined ? { body: JSON.stringify({ label }) } : {}),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as PairingStartResponse;
  }

  async function linkFromBrowser(input: {
    jar: CookieJar;
    csrfToken: string;
    code: string;
    label?: string;
  }): Promise<Response> {
    const params = new URLSearchParams({
      csrf_token: input.csrfToken,
      code: input.code,
    });
    if (input.label !== undefined) {
      params.set("label", input.label);
    }
    return req(
      "/setup/devices/link",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      },
      input.jar,
    );
  }

  async function pollPairing(attemptId: string, pollSecret: string): Promise<Response> {
    return req("/pairing/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attempt_id: attemptId, poll_secret: pollSecret }),
    });
  }

  async function linkWatchEndToEnd(input: {
    jar: CookieJar;
    csrfToken: string;
    startLabel?: string;
    overrideLabel?: string;
    ip?: string;
  }): Promise<{
    deviceId: string;
    deviceToken: string;
    userId: string;
    label: string;
    attemptId: string;
    pollSecret: string;
  }> {
    const start = await startPairing(input.startLabel, input.ip);
    const linkRes = await linkFromBrowser({
      jar: input.jar,
      csrfToken: input.csrfToken,
      code: start.user_code,
      label: input.overrideLabel,
    });
    expect(linkRes.status).toBe(302);
    expect(linkRes.headers.get("Location")).toBe("/setup?status=linked");

    const pollRes = await pollPairing(start.attempt_id, start.poll_secret);
    expect(pollRes.status).toBe(200);
    const linked = (await pollRes.json()) as Extract<PairingPollResponse, { status: "linked" }>;
    expect(linked.status).toBe("linked");
    expect(linked.device_token).toMatch(/^wk_/);
    return {
      deviceId: linked.device_id,
      deviceToken: linked.device_token,
      userId: linked.user_id,
      label: linked.label,
      attemptId: start.attempt_id,
      pollSecret: start.poll_secret,
    };
  }

  async function mockTaskCapture(expectedUserId: string) {
    await seedGoogleMcpConnection({
      db,
      env,
      userId: expectedUserId,
      service: "tasks",
      accessToken: `tasks-tok-${expectedUserId}`,
    });
    const catalog = await buildDynamicToolCatalog(await listEnabledCatalogToolsForUser(db, env, expectedUserId));
    const createFn = [...catalog.byFunctionName.values()].find((b) => b.toolName === "create_task")!.functionName;
    let geminiCalls = 0;
    return mockFetch([
      {
        method: "POST",
        url: GEMINI_URL,
        response: () => {
          geminiCalls += 1;
          if (geminiCalls === 1) {
            return Response.json({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "load_tools", args: { tool_names: [createFn] } } }] } }] });
          }
          if (geminiCalls === 2) {
            return Response.json({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [
                      {
                        functionCall: {
                          name: createFn,
                          args: { title: "Packing List", notes: "Charger" },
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
                        transcript: "Add packing list task",
                        display_summary: "Saved: Packing List",
                        display_subtitle: "Tasks",
                      }),
                    },
                  ],
                },
              },
            ],
          });
        },
      },
      mockMcp("tasks", (rpc, request) => {
        expect(request.headers.get("Authorization")).toBe(`Bearer tasks-tok-${expectedUserId}`);
        if (rpc.params.name === "create_task") {
          return { id: "task_123", title: "Packing List", taskListId: "~default" };
        }
        throw new Error(`Unexpected tasks tool: ${rpc.params.name}`);
      }),
    ]);
  }

  it("links a watch end-to-end, stores only hashes/ciphertext in D1, and authenticates /v1/capture and Undo", async () => {
    const alice = await signInUser("sub-alice", "alice@example.com");

    const beforeHtml = await (await req("/setup", {}, alice.jar)).text();
    expect(beforeHtml).toContain("Link watch");
    expect(beforeHtml).toContain("No watches linked yet.");

    const started = await startPairing("Galaxy Watch Ultra");
    expect(started.setup_url).toBe("https://example.test/setup");
    expect(started.user_code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/);
    expect(started.expires_in).toBe(600);
    expect(started.interval_seconds).toBe(3);

    // Poll before browser approval -> 202 pending
    const pendingRes = await pollPairing(started.attempt_id, started.poll_secret);
    expect(pendingRes.status).toBe(202);
    expect(await pendingRes.json()).toEqual({
      status: "pending",
      expires_at: started.expires_at,
    });

    // Browser enters lowercase, spaced code without hyphen -> normalized & approved
    const messyCode = ` ${started.user_code.toLowerCase().replace("-", " ")} `;
    const linkRes = await linkFromBrowser({
      jar: alice.jar,
      csrfToken: alice.csrfToken,
      code: messyCode,
    });
    expect(linkRes.status).toBe(302);
    expect(linkRes.headers.get("Location")).toBe("/setup?status=linked");

    // Setup page shows linked notice and pending device before watch polls
    const pendingListHtml = await (
      await req(linkRes.headers.get("Location")!, {}, alice.jar)
    ).text();
    expect(pendingListHtml).toContain("Watch linked.");
    expect(pendingListHtml).toContain("Galaxy Watch Ultra");
    expect(pendingListHtml).toContain("Pending watch");

    // Watch polls -> receives linked device credential
    const pollRes = await pollPairing(started.attempt_id, started.poll_secret);
    expect(pollRes.status).toBe(200);
    const linked = (await pollRes.json()) as Extract<PairingPollResponse, { status: "linked" }>;
    expect(linked).toMatchObject({
      status: "linked",
      user_id: alice.userId,
      label: "Galaxy Watch Ultra",
    });
    expect(linked.device_id).toMatch(/^dev_/);
    expect(linked.device_token).toMatch(/^wk_/);

    // Verify D1 never stores plaintext user_code, poll_secret, or device_token
    const attemptRow = (await db
      .prepare("SELECT * FROM pairing_attempts WHERE id = ?")
      .bind(started.attempt_id)
      .first<PairingAttemptRow>())!;
    expect(attemptRow.status).toBe("completed");
    expect(attemptRow.code_hash).toBe(await sha256Hex(normalizePairingCode(started.user_code)));
    expect(attemptRow.poll_secret_hash).toBe(await sha256Hex(started.poll_secret));
    expect(attemptRow.encrypted_delivery).not.toBeNull();
    expect(attemptRow.encrypted_delivery).not.toContain(linked.device_token);
    expect(attemptRow.encrypted_delivery).not.toContain(started.poll_secret);

    const deviceRow = (await db
      .prepare("SELECT * FROM devices WHERE id = ?")
      .bind(linked.device_id)
      .first<DeviceRow>())!;
    expect(deviceRow.token_hash).toBe(await sha256Hex(linked.device_token));
    expect(deviceRow.token_hash).not.toBe(linked.device_token);
    expect(deviceRow.linked_at).not.toBeNull();
    expect(deviceRow.revoked_at).toBeNull();

    // Setup page now reflects Linked status
    const linkedListHtml = await (await req("/setup", {}, alice.jar)).text();
    expect(linkedListHtml).toContain("Linked");
    expect(extractRemovePaths(linkedListHtml)).toEqual([
      `/setup/devices/${encodeURIComponent(linked.device_id)}/remove`,
    ]);

    // Watch uses device_token for /v1/capture; legacy DELETE /v1/capture/:id is removed (404)
    await mockTaskCapture(alice.userId);
    const captureIdClient = "550e8400-e29b-41d4-a716-446655440010";
    const captureRes = await req("/v1/capture", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${linked.device_token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": captureIdClient,
      },
      body: JSON.stringify({
        transcript: "Add packing list task",
        recorded_at: "2026-12-16T10:00:00-05:00",
        timezone: "America/New_York",
        client_capture_id: captureIdClient,
      }),
    });
    expect(captureRes.status).toBe(201);
    const captureBody = (await captureRes.json()) as CaptureResponse;
    expect(captureBody.display_summary).toBe("Saved: Packing List");
    expect(captureBody.mcp_actions).toHaveLength(1);

    const undoRes = await req(`/v1/capture/${captureBody.capture_id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${linked.device_token}` },
    });
    expect(undoRes.status).toBe(404);
  });

  it("rejects expired codes and invalid polling secrets without issuing a credential", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const alice = await signInUser("sub-alice", "alice@example.com");

    // 1. Expired pending attempt cannot be approved or polled
    const expiredAttempt = await startPairing("Expired Watch");
    vi.advanceTimersByTime(601_000);

    const expiredLink = await linkFromBrowser({
      jar: alice.jar,
      csrfToken: alice.csrfToken,
      code: expiredAttempt.user_code,
    });
    expect(expiredLink.status).toBe(400);
    expect(await expiredLink.text()).toContain("Invalid or expired pairing code.");

    const expiredPoll = await pollPairing(expiredAttempt.attempt_id, expiredAttempt.poll_secret);
    expect(expiredPoll.status).toBe(410);
    expect((await expiredPoll.json()) as PairingErrorResponse).toMatchObject({
      status: "expired",
      error: "pairing_expired",
    });

    // 2. Approved attempt that expires before first poll cannot issue a credential
    const approvedThenExpired = await startPairing("Late Watch");
    const approvedLink = await linkFromBrowser({
      jar: alice.jar,
      csrfToken: alice.csrfToken,
      code: approvedThenExpired.user_code,
    });
    expect(approvedLink.status).toBe(302);
    vi.advanceTimersByTime(601_000);

    const latePoll = await pollPairing(
      approvedThenExpired.attempt_id,
      approvedThenExpired.poll_secret,
    );
    expect(latePoll.status).toBe(410);
    const lateDevice = (await db
      .prepare("SELECT * FROM devices WHERE user_id = ?")
      .bind(alice.userId)
      .first<DeviceRow>())!;
    expect(lateDevice.token_hash).toBeNull();

    // 3. Invalid poll_secret or unknown attempt_id cannot issue a credential
    const activeAttempt = await startPairing("Valid Watch");
    expect(
      (
        await linkFromBrowser({
          jar: alice.jar,
          csrfToken: alice.csrfToken,
          code: activeAttempt.user_code,
        })
      ).status,
    ).toBe(302);

    const badSecretPoll = await pollPairing(activeAttempt.attempt_id, "wrong-poll-secret");
    expect(badSecretPoll.status).toBe(401);
    const attemptAfterBadSecret = (await db
      .prepare("SELECT * FROM pairing_attempts WHERE id = ?")
      .bind(activeAttempt.attempt_id)
      .first<PairingAttemptRow>())!;
    expect(attemptAfterBadSecret.status).toBe("approved");
    expect(attemptAfterBadSecret.encrypted_delivery).toBeNull();

    const unknownAttemptPoll = await pollPairing("missing-attempt-id", activeAttempt.poll_secret);
    expect(unknownAttemptPoll.status).toBe(404);
  });

  it("rate-limits /pairing/start by IP and /setup/devices/link by user account", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const alice = await signInUser("sub-alice", "alice@example.com");
    const bob = await signInUser("sub-bob", "bob@example.com");

    // 10 starts from same IP succeed; 11th returns 429
    for (let i = 0; i < 10; i++) {
      await startPairing(`Watch ${i}`, "198.51.100.42");
    }
    const blockedStart = await req("/pairing/start", {
      method: "POST",
      headers: { "CF-Connecting-IP": "198.51.100.42" },
    });
    expect(blockedStart.status).toBe(429);
    expect((await blockedStart.json()) as PairingErrorResponse).toMatchObject({
      error: "rate_limited",
      display_summary: "Too many pairing attempts",
    });

    // Another IP is unaffected
    await startPairing("Other IP Watch", "203.0.113.7");

    // 10 approval attempts by Alice hit rate limit on 11th
    for (let i = 0; i < 10; i++) {
      const badLink = await linkFromBrowser({
        jar: alice.jar,
        csrfToken: alice.csrfToken,
        code: "AAAA-2222",
      });
      expect(badLink.status).toBe(400);
    }
    const blockedLink = await linkFromBrowser({
      jar: alice.jar,
      csrfToken: alice.csrfToken,
      code: "AAAA-2222",
    });
    expect(blockedLink.status).toBe(429);
    expect(await blockedLink.text()).toContain("Too many link attempts");

    // Bob is unaffected
    const bobAttempt = await startPairing("Bob Watch", "203.0.113.8");
    const bobLink = await linkFromBrowser({
      jar: bob.jar,
      csrfToken: bob.csrfToken,
      code: bobAttempt.user_code,
    });
    expect(bobLink.status).toBe(302);

    // After 10-minute window expires, both buckets reset
    vi.advanceTimersByTime(600_001);
    const recoveredStart = await startPairing("Recovered Watch", "198.51.100.42");
    const recoveredLink = await linkFromBrowser({
      jar: alice.jar,
      csrfToken: alice.csrfToken,
      code: recoveredStart.user_code,
    });
    expect(recoveredLink.status).toBe(302);
  });

  it("handles concurrent approvals and concurrent/retried polls atomically with one credential", async () => {
    const alice = await signInUser("sub-alice", "alice@example.com");
    const bob = await signInUser("sub-bob", "bob@example.com");

    const started = await startPairing("Concurrent Watch");

    // Concurrent approvals (same user + second user racing on the same code)
    const approvalResults = await Promise.all([
      linkFromBrowser({
        jar: alice.jar,
        csrfToken: alice.csrfToken,
        code: started.user_code,
        label: "Winner Watch",
      }),
      linkFromBrowser({
        jar: bob.jar,
        csrfToken: bob.csrfToken,
        code: started.user_code,
        label: "Loser Watch",
      }),
      linkFromBrowser({
        jar: alice.jar,
        csrfToken: alice.csrfToken,
        code: started.user_code,
        label: "Duplicate Watch",
      }),
    ]);

    const succeeded = approvalResults.filter((r) => r.status === 302);
    const failed = approvalResults.filter((r) => r.status === 409 || r.status === 400);
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(2);

    const allDevices = await db.prepare("SELECT * FROM devices").all<DeviceRow>();
    expect(allDevices.results).toHaveLength(1);
    const createdDevice = allDevices.results[0]!;

    // Concurrent polls on the approved attempt
    const pollResponses = await Promise.all([
      pollPairing(started.attempt_id, started.poll_secret),
      pollPairing(started.attempt_id, started.poll_secret),
      pollPairing(started.attempt_id, started.poll_secret),
    ]);
    for (const res of pollResponses) {
      expect(res.status).toBe(200);
    }

    const payloads = (await Promise.all(
      pollResponses.map((r) => r.json()),
    )) as Extract<PairingPollResponse, { status: "linked" }>[];
    expect(payloads[0]!.device_id).toBe(createdDevice.id);
    expect(payloads[1]).toEqual(payloads[0]);
    expect(payloads[2]).toEqual(payloads[0]);

    // Retried poll after completion returns the exact same credential
    const retryRes = await pollPairing(started.attempt_id, started.poll_secret);
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toEqual(payloads[0]);

    const devicesAfter = await db.prepare("SELECT * FROM devices").all<DeviceRow>();
    expect(devicesAfter.results).toHaveLength(1);
    expect(devicesAfter.results[0]!.token_hash).toBe(
      await sha256Hex(payloads[0]!.device_token),
    );
  });

  it("links multiple watches for one user and revokes one immediately without affecting others", async () => {
    const alice = await signInUser("sub-alice", "alice@example.com");

    const watch1 = await linkWatchEndToEnd({
      jar: alice.jar,
      csrfToken: alice.csrfToken,
      startLabel: "Watch One",
    });
    const watch2 = await linkWatchEndToEnd({
      jar: alice.jar,
      csrfToken: alice.csrfToken,
      startLabel: "Watch Two",
    });

    const html = await (await req("/setup", {}, alice.jar)).text();
    expect(html).toContain("Watch One");
    expect(html).toContain("Watch Two");

    // Both watches authenticate before revocation
    const checkAuth = (token: string, captureUuid: string) =>
      req("/v1/capture", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Idempotency-Key": captureUuid,
        },
        body: JSON.stringify({
          transcript: "   ",
          recorded_at: "2026-12-16T10:00:00-05:00",
          timezone: "America/New_York",
          client_capture_id: captureUuid,
        }),
      });

    expect((await checkAuth(watch1.deviceToken, "550e8400-e29b-41d4-a716-446655440021")).status).toBe(400);
    expect((await checkAuth(watch2.deviceToken, "550e8400-e29b-41d4-a716-446655440022")).status).toBe(400);

    // Revoke watch 1
    const removeRes = await req(
      `/setup/devices/${encodeURIComponent(watch1.deviceId)}/remove`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf_token: alice.csrfToken }).toString(),
      },
      alice.jar,
    );
    expect(removeRes.status).toBe(302);
    expect(removeRes.headers.get("Location")).toBe("/setup?status=removed");

    // Watch 1 gets 401 immediately; polling its old attempt also returns 403 revoked
    expect((await checkAuth(watch1.deviceToken, "550e8400-e29b-41d4-a716-446655440023")).status).toBe(401);
    const revokedPoll = await pollPairing(watch1.attemptId, watch1.pollSecret);
    expect(revokedPoll.status).toBe(403);
    expect((await revokedPoll.json()) as PairingErrorResponse).toMatchObject({
      status: "revoked",
      error: "device_revoked",
    });

    // Revoked device stays rejected (401)
    expect((await checkAuth(watch1.deviceToken, "550e8400-e29b-41d4-a716-446655440024")).status).toBe(401);

    // Watch 2 keeps working for capture
    await mockTaskCapture(alice.userId);
    const capUuid = "550e8400-e29b-41d4-a716-446655440025";
    const capRes = await req("/v1/capture", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${watch2.deviceToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": capUuid,
      },
      body: JSON.stringify({
        transcript: "Add packing list task",
        recorded_at: "2026-12-16T10:00:00-05:00",
        timezone: "America/New_York",
        client_capture_id: capUuid,
      }),
    });
    expect(capRes.status).toBe(201);
  });

  it("isolates devices and capture Undo across accounts and enforces auth/CSRF/HTML escaping", async () => {
    const alice = await signInUser("sub-alice", "alice@example.com");
    const bob = await signInUser("sub-bob", "bob@example.com");

    // Unauthenticated and bad CSRF checks on setup device routes
    expect((await req("/setup/devices/link", { method: "POST" })).status).toBe(401);
    expect((await req("/setup/devices/dev_1/remove", { method: "POST" })).status).toBe(401);
    expect(
      (
        await linkFromBrowser({
          jar: alice.jar,
          csrfToken: "bad-csrf",
          code: "ABCD-2345",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          "/setup/devices/dev_1/remove",
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ csrf_token: "bad-csrf" }).toString(),
          },
          alice.jar,
        )
      ).status,
    ).toBe(403);

    const aliceWatch = await linkWatchEndToEnd({
      jar: alice.jar,
      csrfToken: alice.csrfToken,
      startLabel: '<script>alert("watch")</script>',
    });
    const bobWatch = await linkWatchEndToEnd({
      jar: bob.jar,
      csrfToken: bob.csrfToken,
      startLabel: "Bob Watch",
    });

    // HTML escaping of device label on Alice's setup page
    const aliceHtml = await (await req("/setup", {}, alice.jar)).text();
    expect(aliceHtml).not.toContain("<script>alert");
    expect(aliceHtml).toContain("&lt;script&gt;alert(&quot;watch&quot;)&lt;/script&gt;");
    expect(aliceHtml).not.toContain("Bob Watch");

    // Bob cannot view Alice's watch on /setup
    const bobHtml = await (await req("/setup", {}, bob.jar)).text();
    expect(bobHtml).toContain("Bob Watch");
    expect(bobHtml).not.toContain(aliceWatch.deviceId);
    expect(bobHtml).not.toContain("alert");

    // Bob cannot remove Alice's watch
    const crossRemove = await req(
      `/setup/devices/${encodeURIComponent(aliceWatch.deviceId)}/remove`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf_token: bob.csrfToken }).toString(),
      },
      bob.jar,
    );
    expect(crossRemove.status).toBe(404);

    // Alice creates a capture; Bob cannot access Alice's conversation history
    await mockTaskCapture(alice.userId);
    const capUuid = "550e8400-e29b-41d4-a716-446655440030";
    const captureRes = await req("/v1/capture", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceWatch.deviceToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": capUuid,
      },
      body: JSON.stringify({
        transcript: "Add packing list task",
        recorded_at: "2026-12-16T10:00:00-05:00",
        timezone: "America/New_York",
        client_capture_id: capUuid,
      }),
    });
    expect(captureRes.status).toBe(201);
    const captureBody = (await captureRes.json()) as CaptureResponse;

    const bobHistory = await req(`/v1/conversations/${captureBody.conversation_id}`, {
      headers: { Authorization: `Bearer ${bobWatch.deviceToken}` },
    });
    expect(bobHistory.status).toBe(404);

    const aliceHistory = await req(`/v1/conversations/${captureBody.conversation_id}`, {
      headers: { Authorization: `Bearer ${aliceWatch.deviceToken}` },
    });
    expect(aliceHistory.status).toBe(200);
  });

  it("supports custom label overrides, X-Forwarded-For fallback, invalid payload 400s, and 503 without DB", async () => {
    const alice = await signInUser("sub-alice", "alice@example.com");

    // X-Forwarded-For fallback and label override from /setup/devices/link
    const startRes = await req("/pairing/start", {
      method: "POST",
      headers: { "X-Forwarded-For": "203.0.113.55, 10.0.0.1" },
    });
    expect(startRes.status).toBe(201);
    const started = (await startRes.json()) as PairingStartResponse;

    const linkRes = await linkFromBrowser({
      jar: alice.jar,
      csrfToken: alice.csrfToken,
      code: started.user_code,
      label: "Custom Gym Watch",
    });
    expect(linkRes.status).toBe(302);

    const pollRes = await pollPairing(started.attempt_id, started.poll_secret);
    expect(pollRes.status).toBe(200);
    const linked = (await pollRes.json()) as Extract<PairingPollResponse, { status: "linked" }>;
    expect(linked.label).toBe("Custom Gym Watch");

    // Malformed /pairing/start and /pairing/poll payloads -> 400
    expect(
      (await req("/pairing/start", { method: "POST", body: "not-json" })).status,
    ).toBe(400);
    expect(
      (
        await req("/pairing/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ label: 123 }),
        })
      ).status,
    ).toBe(400);
    expect(
      (await req("/pairing/poll", { method: "POST", body: "not-json" })).status,
    ).toBe(400);
    expect(
      (
        await req("/pairing/poll", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ attempt_id: "", poll_secret: "" }),
        })
      ).status,
    ).toBe(400);

    // Missing DB returns 503 cleanly on pairing and device endpoints
    const noDbEnv = { ...env, DB: undefined as unknown as D1Database };
    expect(
      (await app.request("https://example.test/pairing/start", { method: "POST" }, noDbEnv)).status,
    ).toBe(503);
    expect(
      (await app.request("https://example.test/pairing/poll", { method: "POST" }, noDbEnv)).status,
    ).toBe(503);
    expect(
      (await app.request("https://example.test/setup/devices/link", { method: "POST" }, noDbEnv))
        .status,
    ).toBe(503);
    expect(
      (
        await app.request(
          "https://example.test/setup/devices/dev_1/remove",
          { method: "POST" },
          noDbEnv,
        )
      ).status,
    ).toBe(503);
  });
});
