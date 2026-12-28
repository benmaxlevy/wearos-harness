import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/auth";
import { app } from "../src/index";
import type { Env } from "../src/types/env";
import type { HistoryTurn } from "../src/types/history";
import type { SetupUserRow } from "../src/types/setup";
import { renderHistoryDetailHtml } from "../src/ui/historyView";
import { createMockD1, resetMockD1 } from "./helpers/mockD1";
import { mockFetch } from "./helpers/mockFetch";
import { createMockOidcSigner } from "./helpers/mockOidc";
import { installTimingSafeEqualShim } from "./helpers/timingSafeEqual";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";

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

  get(name: string): string | undefined {
    const raw = this.cookies.get(name);
    return raw ? decodeURIComponent(raw) : undefined;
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

describe("WKR-014 setup page and Google OIDC sign-in (with legacy consent removed)", () => {
  let db: D1Database;
  let disposeD1: () => Promise<void>;
  let env: Env;
  let signer: Awaited<ReturnType<typeof createMockOidcSigner>>;
  let restoreTimingSafeEqual: (() => void) | undefined;

  beforeAll(async () => {
    signer = await createMockOidcSigner("kid-primary");
    const d1 = await createMockD1();
    db = d1.db;
    disposeD1 = d1.dispose;
  });

  beforeEach(async () => {
    restoreTimingSafeEqual = installTimingSafeEqualShim();

    await resetMockD1(db);

    env = {
      DB: db,
      GEMINI_MODEL: "gemini-3.5-flash-lite",
      GOOGLE_SIGNIN_REDIRECT_URI: "https://example.test/setup/callback",
      ENROLLMENT_MODE: "restricted",
      ALLOWED_GOOGLE_SUBS: "sub-owner",
      GEMINI_API_KEY: "gemini-key",
      GOOGLE_CLIENT_ID: "google-client-id",
      GOOGLE_CLIENT_SECRET: "google-client-secret",
    };
  });

  afterEach(async () => {
    restoreTimingSafeEqual?.();
    restoreTimingSafeEqual = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await disposeD1?.();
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

  async function signInUser(input: {
    sub: string;
    email: string | null;
    jar?: CookieJar;
  }): Promise<{ jar: CookieJar; status: number; res: Response }> {
    const jar = input.jar ?? new CookieJar();
    const start = await req("/setup/signin", {}, jar);
    expect(start.status).toBe(302);
    const authUrl = new URL(start.headers.get("Location")!);
    const state = authUrl.searchParams.get("state")!;
    const nonce = authUrl.searchParams.get("nonce")!;
    expect(authUrl.searchParams.get("scope")).toBe("openid email");
    expect(authUrl.searchParams.get("redirect_uri")).toBe(env.GOOGLE_SIGNIN_REDIRECT_URI);

    const idToken = await signer.signIdToken({
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: input.sub,
      email: input.email ?? undefined,
      email_verified: true,
      nonce,
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    mockFetch([
      {
        method: "POST",
        url: TOKEN_URL,
        response: async (request) => {
          const params = new URLSearchParams(await request.text());
          expect(params.get("redirect_uri")).toBe(env.GOOGLE_SIGNIN_REDIRECT_URI);
          expect(params.get("code")).toBe("signin-code");
          return Response.json({
            access_token: "oidc-access",
            expires_in: 3600,
            id_token: idToken,
          });
        },
      },
      {
        method: "GET",
        url: JWKS_URL,
        response: () => signer.jwksResponse(),
      },
    ]);

    const res = await req(`/setup/callback?code=signin-code&state=${encodeURIComponent(state)}`, {}, jar);
    return { jar, status: res.status, res };
  }

  it("renders signed-out /setup page, removes legacy Google consent routes, and enforces D1 constraints", async () => {
    const res = await req("/setup");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("Sign in with Google");
    expect(html).toContain('href="/setup/signin"');
    expect(html).not.toContain("/setup/google/connect");
    expect(html).not.toContain("/setup/logout");
    expect((await req("/setup/google/connect", { method: "POST" })).status).toBe(404);
    expect((await req("/setup/google/callback?code=c&state=s")).status).toBe(404);

    // Verify D1 schema constraints
    await expect(
      db
        .prepare(
          `INSERT INTO oauth_transactions (id, state_hash, kind, nonce_hash, expires_at, created_at)
           VALUES ('bad', 'sh', 'invalid_kind', 'nh', '2099-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        )
        .run(),
    ).rejects.toThrow();
  });

  it("admits allowlisted owner, sets secure cookies, and resolves repeat sign-ins to the same userId", async () => {
    const first = await signInUser({ sub: "sub-owner", email: "owner@example.com" });
    expect(first.status).toBe(302);
    expect(first.res.headers.get("Location")).toBe("/setup");

    const setCookies = (
      first.res.headers as Headers & { getSetCookie: () => string[] }
    ).getSetCookie();
    const sessionSetCookie = setCookies.find((c) => c.startsWith("setup_session="));
    expect(sessionSetCookie).toContain("HttpOnly");
    expect(sessionSetCookie).toContain("SameSite=Lax");
    expect(sessionSetCookie).toContain("Secure");
    expect(sessionSetCookie).toContain("Path=/setup");

    const userRow1 = await db
      .prepare("SELECT * FROM users WHERE google_sub = ?")
      .bind("sub-owner")
      .first<SetupUserRow>();
    expect(userRow1).not.toBeNull();
    expect(userRow1!.user_id).toMatch(/^usr_/);
    expect(userRow1!.email).toBe("owner@example.com");

    // Raw session token must not be stored in D1
    const rawCookie = first.jar.get("setup_session")!;
    const storedSession = await db
      .prepare("SELECT * FROM sessions WHERE user_id = ?")
      .bind(userRow1!.user_id)
      .first<{ token_hash: string }>();
    expect(storedSession!.token_hash).toBe(await sha256Hex(rawCookie));
    expect(storedSession!.token_hash).not.toBe(rawCookie);

    const setupHtml = await (await req("/setup", {}, first.jar)).text();
    expect(setupHtml).toContain("owner@example.com");
    expect(setupHtml).toContain("Integrations");
    expect(setupHtml).toContain("None configured");
    expect(setupHtml).toContain('href="/setup/integrations"');
    expect(setupHtml).toContain('href="/setup/integrations/new"');

    // Sign out
    const logoutCsrf = extractCsrfToken(setupHtml, "/setup/logout");
    const logoutRes = await req(
      "/setup/logout",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf_token: logoutCsrf }).toString(),
      },
      first.jar,
    );
    expect(logoutRes.status).toBe(302);
    expect(first.jar.get("setup_session")).toBeUndefined();

    // Repeat sign-in even with updated display email resolves to the exact same user_id
    const second = await signInUser({ sub: "sub-owner", email: "owner-new@example.com" });
    expect(second.status).toBe(302);
    const userRow2 = await db
      .prepare("SELECT * FROM users WHERE google_sub = ?")
      .bind("sub-owner")
      .first<SetupUserRow>();
    expect(userRow2!.user_id).toBe(userRow1!.user_id);
    expect(userRow2!.email).toBe("owner-new@example.com");
  });

  it("rejects non-allowlisted Google subjects in restricted mode (default and explicit)", async () => {
    // Explicit restricted
    const rejected1 = await signInUser({ sub: "sub-stranger", email: "stranger@example.com" });
    expect(rejected1.status).toBe(403);
    expect(rejected1.jar.get("setup_session")).toBeUndefined();
    expect(
      await db.prepare("SELECT COUNT(*) as cnt FROM users").first<{ cnt: number }>(),
    ).toEqual({ cnt: 0 });

    // Unset ENROLLMENT_MODE defaults to restricted
    delete env.ENROLLMENT_MODE;
    env.ALLOWED_GOOGLE_SUBS = "sub-alpha, sub-owner ";
    const rejected2 = await signInUser({ sub: "sub-beta", email: "beta@example.com" });
    expect(rejected2.status).toBe(403);

    const admitted = await signInUser({ sub: "sub-alpha", email: "alpha@example.com" });
    expect(admitted.status).toBe(302);
  });

  it("supports open enrollment with two independent fixture accounts and isolated connection status", async () => {
    env.ENROLLMENT_MODE = "open";
    env.ALLOWED_GOOGLE_SUBS = "";

    const alice = await signInUser({ sub: "sub-alice", email: "alice@example.com" });
    const bob = await signInUser({ sub: "sub-bob", email: "bob@example.com" });
    expect(alice.status).toBe(302);
    expect(bob.status).toBe(302);

    const aliceUser = await db
      .prepare("SELECT * FROM users WHERE google_sub = ?")
      .bind("sub-alice")
      .first<SetupUserRow>();
    const bobUser = await db
      .prepare("SELECT * FROM users WHERE google_sub = ?")
      .bind("sub-bob")
      .first<SetupUserRow>();
    expect(aliceUser!.user_id).not.toBe(bobUser!.user_id);

    // Alice sees her own account and the Integrations summary card
    const aliceHtml = await (await req("/setup", {}, alice.jar)).text();
    expect(aliceHtml).toContain("alice@example.com");
    expect(aliceHtml).not.toContain("bob@example.com");
    expect(aliceHtml).toContain("Manage integrations");
    expect(aliceHtml).not.toContain("/setup/google/connect");

    // Bob sees only his own account and Integrations summary card
    const bobHtml = await (await req("/setup", {}, bob.jar)).text();
    expect(bobHtml).toContain("bob@example.com");
    expect(bobHtml).not.toContain("alice@example.com");
    expect(bobHtml).toContain("Manage integrations");

    const health = await (await req("/health")).json();
    expect(health).toEqual({
      status: "ok",
    });
  });

  it("blocks login CSRF, state replay, expired transactions, and invalid OIDC tokens", async () => {
    // 1. Login CSRF: callback without setup_oauth_tx cookie
    const jar = new CookieJar();
    const start = await req("/setup/signin", {}, jar);
    const authUrl = new URL(start.headers.get("Location")!);
    const state = authUrl.searchParams.get("state")!;
    const nonce = authUrl.searchParams.get("nonce")!;

    const fetchGuard = mockFetch([]);
    const noCookieCallback = await req(
      `/setup/callback?code=c&state=${encodeURIComponent(state)}`,
    );
    expect(noCookieCallback.status).toBe(400);
    fetchGuard.assertCalls(0);

    // 2. Tampered ID token signature
    const badToken = await signer.signIdToken({
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: "sub-owner",
      nonce,
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const tampered = `${badToken.slice(0, -4)}AAAA`;
    mockFetch([
      {
        method: "POST",
        url: TOKEN_URL,
        response: Response.json({ access_token: "a", expires_in: 3600, id_token: tampered }),
      },
      { method: "GET", url: JWKS_URL, response: () => signer.jwksResponse() },
    ]);
    const badSigRes = await req(
      `/setup/callback?code=c&state=${encodeURIComponent(state)}`,
      {},
      jar,
    );
    expect(badSigRes.status).toBe(400);

    // 3. Replay of already-consumed state is rejected without calling Google
    const replayGuard = mockFetch([]);
    const replayRes = await req(
      `/setup/callback?code=c&state=${encodeURIComponent(state)}`,
      {},
      jar,
    );
    expect(replayRes.status).toBe(400);
    replayGuard.assertCalls(0);

    // 4. Expired transaction (> 10 minutes) is rejected without calling Google
    vi.useFakeTimers({ toFake: ["Date"] });
    const jar2 = new CookieJar();
    const start2 = await req("/setup/signin", {}, jar2);
    const state2 = new URL(start2.headers.get("Location")!).searchParams.get("state")!;
    vi.advanceTimersByTime(601_000);
    const expiredGuard = mockFetch([]);
    const expiredRes = await req(
      `/setup/callback?code=c&state=${encodeURIComponent(state2)}`,
      {},
      jar2,
    );
    expect(expiredRes.status).toBe(400);
    expiredGuard.assertCalls(0);

    // 5. Wrong audience / wrong nonce
    vi.useRealTimers();
    const jar3 = new CookieJar();
    const start3 = await req("/setup/signin", {}, jar3);
    const state3 = new URL(start3.headers.get("Location")!).searchParams.get("state")!;
    const wrongAudToken = await signer.signIdToken({
      iss: "https://accounts.google.com",
      aud: "other-client-id",
      sub: "sub-owner",
      nonce: "wrong-nonce",
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    mockFetch([
      {
        method: "POST",
        url: TOKEN_URL,
        response: Response.json({ access_token: "a", expires_in: 3600, id_token: wrongAudToken }),
      },
      { method: "GET", url: JWKS_URL, response: () => signer.jwksResponse() },
    ]);
    const wrongAudRes = await req(
      `/setup/callback?code=c&state=${encodeURIComponent(state3)}`,
      {},
      jar3,
    );
    expect(wrongAudRes.status).toBe(400);
  });

  it("enforces logout auth/CSRF and keeps legacy consent routes removed", async () => {
    env.ENROLLMENT_MODE = "open";
    const alice = await signInUser({ sub: "sub-alice", email: "alice@example.com" });
    expect((await req("/setup/logout", { method: "POST" })).status).toBe(401);
    expect(
      (
        await req(
          "/setup/logout",
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ csrf_token: "wrong-csrf" }).toString(),
          },
          alice.jar,
        )
      ).status,
    ).toBe(403);
    expect((await req("/setup/google/connect", { method: "POST" }, alice.jar)).status).toBe(404);
    expect((await req("/setup/google/callback?code=c&state=s", {}, alice.jar)).status).toBe(404);
  });

  it("refreshes cached JWKS on key rotation and returns 503 if DB is unconfigured", async () => {
    const firstSigner = await createMockOidcSigner("kid-old");
    const firstJar = new CookieJar();
    const firstStart = await req("/setup/signin", {}, firstJar);
    const firstAuthUrl = new URL(firstStart.headers.get("Location")!);
    const firstState = firstAuthUrl.searchParams.get("state")!;
    const firstNonce = firstAuthUrl.searchParams.get("nonce")!;
    const firstToken = await firstSigner.signIdToken({
      iss: "accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: "sub-owner",
      email: "owner@example.com",
      nonce: firstNonce,
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const firstFetch = mockFetch([
      {
        method: "POST",
        url: TOKEN_URL,
        response: Response.json({
          access_token: "oidc-access-1",
          expires_in: 3600,
          id_token: firstToken,
        }),
      },
      { method: "GET", url: JWKS_URL, response: () => firstSigner.jwksResponse() },
    ]);
    expect((await req(`/setup/callback?code=c1&state=${encodeURIComponent(firstState)}`, {}, firstJar)).status).toBe(302);
    firstFetch.assertCalls(2);

    const rotatedSigner = await createMockOidcSigner("kid-rotated");
    const jar = new CookieJar();
    const start = await req("/setup/signin", {}, jar);
    const authUrl = new URL(start.headers.get("Location")!);
    const state = authUrl.searchParams.get("state")!;
    const nonce = authUrl.searchParams.get("nonce")!;
    const rotatedToken = await rotatedSigner.signIdToken({
      iss: "accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: "sub-owner",
      email: "owner@example.com",
      nonce,
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const fetch = mockFetch([
      {
        method: "POST",
        url: TOKEN_URL,
        response: Response.json({
          access_token: "oidc-access",
          expires_in: 3600,
          id_token: rotatedToken,
        }),
      },
      { method: "GET", url: JWKS_URL, response: () => rotatedSigner.jwksResponse() },
    ]);

    const res = await req(`/setup/callback?code=c&state=${encodeURIComponent(state)}`, {}, jar);
    expect(res.status).toBe(302);
    fetch.assertCalls(2);

    // Missing DB returns 503 cleanly on /setup
    const noDbEnv = { ...env, DB: undefined as unknown as D1Database };
    const noDbRes = await app.request("https://example.test/setup", {}, noDbEnv);
    expect(noDbRes.status).toBe(503);
  });

  it("escapes user HTML and keeps watch device credentials valid without deployment Google grant", async () => {
    const owner = await signInUser({
      sub: "sub-owner",
      email: '<script>alert("xss")</script>@example.com',
    });
    expect(owner.status).toBe(302);

    const html = await (await req("/setup", {}, owner.jar)).text();
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;@example.com");

    const user = (await db
      .prepare("SELECT * FROM users WHERE google_sub = ?")
      .bind("sub-owner")
      .first<SetupUserRow>())!;

    const deviceToken = crypto.randomUUID();
    await db.prepare("INSERT INTO devices (id, user_id, label, token_hash, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), user.user_id, "Galaxy Watch Ultra", await sha256Hex(deviceToken), new Date().toISOString()).run();

    const setupHtml = await (await req("/setup", {}, owner.jar)).text();
    expect(setupHtml).toContain("Integrations");
    expect(setupHtml).not.toContain("/setup/google/connect");

    // Existing watch credential remains active and resolves to the same userId
    const captureRes = await req("/v1/capture", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440000",
      },
      body: JSON.stringify({
        transcript: "   ",
        recorded_at: "2026-12-16T10:00:00-05:00",
        timezone: "America/New_York",
        client_capture_id: "550e8400-e29b-41d4-a716-446655440000",
      }),
    });
    // Reaches /v1/capture validation (400 empty_transcript), NOT 401 unauthorized
    expect(captureRes.status).toBe(400);
    const body = (await captureRes.json()) as { error: string };
    expect(body.error).toBe("empty_transcript");
  });

  it("canonicalizes loopback host mismatches (127.0.0.1 -> localhost) and explains missing cookies", async () => {
    const localEnv: Env = {
      ...env,
      GOOGLE_SIGNIN_REDIRECT_URI: "http://localhost:8787/setup/callback",
    };

    const setupLoopback = await app.request("http://127.0.0.1:8787/setup", {}, localEnv);
    expect(setupLoopback.status).toBe(302);
    expect(setupLoopback.headers.get("Location")).toBe("http://localhost:8787/setup");

    const signinLoopback = await app.request("http://127.0.0.1:8787/setup/signin", {}, localEnv);
    expect(signinLoopback.status).toBe(302);
    expect(signinLoopback.headers.get("Location")).toBe("http://localhost:8787/setup/signin");

    const missingCookie = await app.request(
      "http://localhost:8787/setup/callback?code=c&state=s",
      {},
      localEnv,
    );
    expect(missingCookie.status).toBe(400);
    expect(await missingCookie.text()).toContain("Missing browser sign-in cookie (setup_oauth_tx)");
  });

  it("serves account-scoped paginated web history with escaped text and CSRF deletion", async () => {
    const { saveHistoryTurn } = await import("../src/history");

    // Unauthenticated web requests redirect on GET and fail 401 on POST
    expect((await req("/setup/history")).status).toBe(302);
    expect((await req("/setup/history/c1")).status).toBe(302);
    expect((await req("/setup/history/c1/delete", { method: "POST" })).status).toBe(401);

    const owner = await signInUser({ sub: "sub-owner", email: "owner@example.com" });
    expect(owner.status).toBe(302);

    env.ENROLLMENT_MODE = "open";
    const other = await signInUser({ sub: "sub-other", email: "other@example.com" });
    expect(other.status).toBe(302);

    const ownerRow = await db
      .prepare("SELECT user_id FROM users WHERE google_sub = ?")
      .bind("sub-owner")
      .first<{ user_id: string }>();
    const otherRow = await db
      .prepare("SELECT user_id FROM users WHERE google_sub = ?")
      .bind("sub-other")
      .first<{ user_id: string }>();
    expect(ownerRow?.user_id).toBeTruthy();
    expect(otherRow?.user_id).toBeTruthy();

    const setupHtml = await (await req("/setup", {}, owner.jar)).text();
    expect(setupHtml).toContain('href="/setup/history"');

    // Empty history state
    const emptyRes = await req("/setup/history", {}, owner.jar);
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.text()).toContain("No conversations yet");

    // Seed 21 conversations for owner (newest first pagination) and 1 private thread for other
    for (let i = 1; i <= 21; i++) {
      const id = `conv-${String(i).padStart(2, "0")}`;
      await saveHistoryTurn(db, {
        userId: ownerRow!.user_id,
        clientCaptureId: id,
        question: i === 21 ? "<script>alert(1)</script> Weather?" : `Question ${i}`,
        answer: i === 21 ? "Sunny <b>today</b>" : `Answer ${i}`,
        createdAt: `2026-12-${String(i).padStart(2, "0")}T12:00:00.000Z`,
        actions: i === 21 ? [{ domain: "tasks", op: "create", title: "Buy milk", external_id: "t1", detail: "Added <Buy milk>" }] : [],
      });
    }
    await saveHistoryTurn(db, {
      userId: ownerRow!.user_id,
      clientCaptureId: "conv-21-followup",
      previousClientCaptureId: "conv-21",
      question: "And tomorrow?",
      answer: "Rainy",
      createdAt: "2026-12-22T12:00:00.000Z",
      actions: [],
    });
    await saveHistoryTurn(db, {
      userId: otherRow!.user_id,
      clientCaptureId: "other-secret",
      question: "Other secret question",
      answer: "Other secret answer",
      createdAt: "2026-12-23T12:00:00.000Z",
      actions: [],
    });

    const page1 = await req("/setup/history", {}, owner.jar);
    expect(page1.status).toBe(200);
    const page1Html = await page1.text();
    expect(page1Html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; Weather?");
    expect(page1Html).not.toContain("<script>alert(1)</script>");
    expect(page1Html).not.toContain("Other secret question");
    expect(page1Html).not.toContain('href="/setup/history/conv-01"');
    const cursorMatch = /href="\/setup\/history\?cursor=([^"]+)"/.exec(page1Html);
    expect(cursorMatch?.[1]).toBeTruthy();

    const page2 = await req(`/setup/history?cursor=${cursorMatch![1]}`, {}, owner.jar);
    expect(page2.status).toBe(200);
    const page2Html = await page2.text();
    expect(page2Html).toContain('href="/setup/history/conv-01"');
    expect(page2Html).toContain("← First page");
    expect(page2Html).not.toContain("Older conversations");

    expect((await req("/setup/history?cursor=bad", {}, owner.jar)).status).toBe(400);

    // Detail view renders escaped turns and actions
    const detail = await req("/setup/history/conv-21", {}, owner.jar);
    expect(detail.status).toBe(200);
    const detailHtml = await detail.text();
    expect(detailHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt; Weather?");
    expect(detailHtml).toContain("Sunny &lt;b&gt;today&lt;/b&gt;");
    expect(detailHtml).toContain("Added &lt;Buy milk&gt;");
    expect(detailHtml).toContain("And tomorrow?");
    expect(detailHtml).toContain("Rainy");

    // Account isolation on detail and delete
    expect((await req("/setup/history/other-secret", {}, owner.jar)).status).toBe(404);
    expect((await req("/setup/history/other-secret/delete", {}, owner.jar)).status).toBe(404);

    // Delete confirmation page + CSRF check + actual delete reflected on web & watch API
    const confirm = await req("/setup/history/conv-21/delete", {}, owner.jar);
    expect(confirm.status).toBe(200);
    const confirmHtml = await confirm.text();
    const csrf = extractCsrfToken(confirmHtml, "/setup/history/conv-21/delete");

    const badCsrf = await req(
      "/setup/history/conv-21/delete",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf_token: "wrong" }).toString(),
      },
      owner.jar,
    );
    expect(badCsrf.status).toBe(403);

    // Cross-account delete attempt with other user's CSRF fails with 404
    const otherSetup = await (await req("/setup", {}, other.jar)).text();
    const otherCsrf = extractCsrfToken(otherSetup, "/setup/logout");
    const crossDelete = await req(
      "/setup/history/conv-21/delete",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf_token: otherCsrf }).toString(),
      },
      other.jar,
    );
    expect(crossDelete.status).toBe(404);

    const deleted = await req(
      "/setup/history/conv-21/delete",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf_token: csrf }).toString(),
      },
      owner.jar,
    );
    expect(deleted.status).toBe(303);
    expect(deleted.headers.get("Location")).toBe("/setup/history");
    expect((await req("/setup/history/conv-21", {}, owner.jar)).status).toBe(404);

    // Reflected on watch API too
    await db
      .prepare("INSERT INTO devices (id, user_id, label, token_hash, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("dev-h1", ownerRow!.user_id, "Watch", await sha256Hex("watch-token-h1"), "2026-12-23T00:00:00.000Z")
      .run();
    const watchGet = await app.request(
      "https://example.test/v1/conversations/conv-21",
      { headers: { Authorization: "Bearer watch-token-h1" } },
      env,
    );
    expect(watchGet.status).toBe(404);
  });

  it("renders persistent top navbar active states, collapsible removed watches, and styled error pages", async () => {
    const owner = await signInUser({ sub: "sub-owner", email: "owner@example.com" });
    expect(owner.status).toBe(302);

    const user = (await db
      .prepare("SELECT user_id FROM users WHERE google_sub = ?")
      .bind("sub-owner")
      .first<{ user_id: string }>())!;

    await db
      .prepare(
        "INSERT INTO devices (id, user_id, label, token_hash, created_at, linked_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        "dev-active",
        user.user_id,
        "Active Watch",
        await sha256Hex("tok-active"),
        "2026-12-16T10:00:00.000Z",
        "2026-12-16T10:01:00.000Z",
        null,
      )
      .run();

    await db
      .prepare(
        "INSERT INTO devices (id, user_id, label, token_hash, created_at, linked_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        "dev-removed",
        user.user_id,
        "Old Watch",
        await sha256Hex("tok-removed"),
        "2026-12-10T10:00:00.000Z",
        "2026-12-10T10:01:00.000Z",
        "2026-12-12T10:00:00.000Z",
      )
      .run();

    const setupRes = await req("/setup", {}, owner.jar);
    expect(setupRes.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const setupHtml = await setupRes.text();
    expect(setupHtml).toContain('<header class="topbar">');
    expect(setupHtml).toContain('rel="icon" type="image/svg+xml"');
    expect(setupHtml).toContain('href="/setup" class="nav-link is-active" aria-current="page">Setup</a>');
    expect(setupHtml).toContain('href="/setup/history" class="nav-link">History</a>');
    expect(setupHtml).toContain('href="/setup/integrations" class="nav-link">Integrations</a>');
    expect(setupHtml).toContain('owner@example.com');
    expect(setupHtml).not.toContain("sub-...wner");
    expect(setupHtml).toContain("1 active");
    expect(setupHtml).toContain("Active Watch");
    expect(setupHtml).toContain("Confirm remove");
    expect(setupHtml).toContain("<summary>Removed watches (1)</summary>");
    expect(setupHtml).toContain("Old Watch");

    const historyHtml = await (await req("/setup/history", {}, owner.jar)).text();
    expect(historyHtml).toContain('<header class="topbar">');
    expect(historyHtml).toContain('href="/setup" class="nav-link">Setup</a>');
    expect(historyHtml).toContain('href="/setup/history" class="nav-link is-active" aria-current="page">History</a>');
    expect(historyHtml).toContain('href="/setup/integrations" class="nav-link">Integrations</a>');

    const errorRes = await req("/setup/history/missing-id", {}, owner.jar);
    expect(errorRes.status).toBe(404);
    const errorHtml = await errorRes.text();
    expect(errorHtml).toContain('<header class="topbar">');
    expect(errorHtml).toContain("Conversation not found.");
    expect(errorHtml).toContain('href="/setup" class="btn btn-primary">Return to setup</a>');

    const rootRes = await req("/");
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get("Location")).toBe("/setup");

    const html404 = await req("/nonexistent", { headers: { Accept: "text/html" } }, owner.jar);
    expect(html404.status).toBe(404);
    const html404Text = await html404.text();
    expect(html404Text).toContain('<header class="topbar">');
    expect(html404Text).toContain("Page not found");

    const api404 = await req("/pairing/nonexistent");
    expect(api404.status).toBe(404);
    expect(await api404.json()).toEqual({ error: "not_found", display_summary: "Not found" });
  });
});

describe("WKR-095 history detail source count pill", () => {
  const nav = { signedIn: true, userLabel: "owner@example.com", csrfToken: "csrf", activeTab: "history" as const };
  const baseTurn = (overrides: Partial<HistoryTurn> & Record<string, unknown> = {}): HistoryTurn =>
    ({
      client_capture_id: "turn-1",
      question: "Latest <b>news</b>?",
      answer: "Here is the <script>summary</script>.",
      created_at: "2026-12-28T04:00:00.000Z",
      actions: [],
      input_tokens: 120,
      output_tokens: 45,
      ...overrides,
    }) as HistoryTurn;

  it("renders singular and plural source count pills after the answer and before action and MCP summaries while preserving escaping and token charts", () => {
    const singularHtml = renderHistoryDetailHtml({
      nav,
      conversationId: "conv-src-1",
      title: "One source",
      turns: [baseTurn({ source_count: 1 })],
    });
    expect(singularHtml).toContain('<p class="outcome-pill">🌐 1 source</p>');
    expect(singularHtml).not.toContain("1 sources");

    const pluralHtml = renderHistoryDetailHtml({
      nav,
      conversationId: "conv-src-many",
      title: "Many sources",
      turns: [
        baseTurn({
          source_count: 4,
          actions: [
            {
              domain: "tasks",
              op: "create",
              title: "Read <article>",
              external_id: "t1",
              detail: "Saved <link>",
            },
          ],
          mcp_actions: [
            {
              invocationId: "inv_1",
              connectionId: "conn_1",
              connectionName: "Docs <MCP>",
              toolName: "search_docs",
              isReadOnly: true,
              isError: false,
              summary: "Found <items>",
              truncated: false,
              undoAvailable: false,
            },
          ],
        }),
      ],
    });

    const pill = '<p class="outcome-pill">🌐 4 sources</p>';
    expect(pluralHtml).toContain(pill);

    const answerIdx = pluralHtml.indexOf("Here is the &lt;script&gt;summary&lt;/script&gt;.");
    const pillIdx = pluralHtml.indexOf(pill);
    const actionsIdx = pluralHtml.indexOf("<h2>Actions</h2>");
    const mcpIdx = pluralHtml.indexOf("<h2>Integrations</h2>");
    expect(answerIdx).toBeGreaterThan(-1);
    expect(pillIdx).toBeGreaterThan(answerIdx);
    expect(actionsIdx).toBeGreaterThan(pillIdx);
    expect(mcpIdx).toBeGreaterThan(actionsIdx);

    // Existing escaping, actions, MCP summaries, and token badges/chart tab stay intact
    expect(pluralHtml).toContain("Latest &lt;b&gt;news&lt;/b&gt;?");
    expect(pluralHtml).not.toContain("<script>summary</script>");
    expect(pluralHtml).toContain("Saved &lt;link&gt;");
    expect(pluralHtml).toContain("Docs &lt;MCP&gt; · Read");
    expect(pluralHtml).toContain("Found &lt;items&gt;");
    expect(pluralHtml).toContain("In 120");
    expect(pluralHtml).toContain("Out 45");

    const maxBoundaryHtml = renderHistoryDetailHtml({
      nav,
      conversationId: "conv-src-50",
      title: "Max sources",
      turns: [baseTurn({ source_count: 50 })],
    });
    expect(maxBoundaryHtml).toContain('<p class="outcome-pill">🌐 50 sources</p>');

    const tokensTabHtml = renderHistoryDetailHtml({
      nav,
      conversationId: "conv-src-tokens",
      title: "Tokens tab",
      activeTab: "tokens",
      turns: [baseTurn({ source_count: 3 })],
    });
    expect(tokensTabHtml).toContain('id="history-turn-token-chart"');
    expect(tokensTabHtml).toContain("In 120");
    expect(tokensTabHtml).toContain("Out 45");
    expect(tokensTabHtml).not.toContain("🌐");
  });

  it("omits source count pill for missing, null, blank, or whitespace-only answers", () => {
    const cases: Array<Record<string, unknown>> = [
      { answer: null, source_count: 3 },
      { answer: undefined, source_count: 3 },
      { answer: "", source_count: 3 },
      { answer: "   \t\n  ", source_count: 3 },
    ];
    for (const overrides of cases) {
      const html = renderHistoryDetailHtml({
        nav,
        conversationId: "conv-omit-answer",
        title: "No answer",
        turns: [baseTurn(overrides)],
      });
      expect(html).not.toContain("🌐");
      expect(html).not.toMatch(/\d+\s+sources?/);
    }
  });

  it("omits source count pill for absent, non-positive, fractional, non-finite, unsafe, or >50 counts", () => {
    const invalidCounts: unknown[] = [
      undefined,
      null,
      true,
      false,
      0,
      -0,
      -1,
      -5,
      2.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      51,
      "3",
    ];
    for (const source_count of invalidCounts) {
      const html = renderHistoryDetailHtml({
        nav,
        conversationId: "conv-omit-count",
        title: "Invalid count",
        turns: [baseTurn({ source_count: source_count as number | undefined })],
      });
      expect(html).not.toContain("🌐");
      expect(html).not.toMatch(/\d+\s+sources?/);
    }
  });
});
