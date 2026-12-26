import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/auth";
import { deleteConversation, saveHistoryTurn } from "../src/history";
import { app } from "../src/index";
import type { Env } from "../src/types/env";
import type { UsageResponse } from "../src/types/history";
import {
  TOKEN_CHART_SCRIPT,
  TOKEN_CHART_SCRIPT_CSP_HASH,
} from "../src/ui/tokenChart";
import {
  buildUsageHref,
  USAGE_TZ_SCRIPT,
  USAGE_TZ_SCRIPT_CSP_HASH,
  validateUsageReturnTo,
} from "../src/ui/usageView";
import { createMockD1, resetMockD1 } from "./helpers/mockD1";
import { installTimingSafeEqualShim } from "./helpers/timingSafeEqual";

async function seedTurnWithTokens(
  db: D1Database,
  input: {
    userId: string;
    clientCaptureId: string;
    previousClientCaptureId?: string;
    question: string;
    answer?: string;
    createdAt: string;
    promptTokens?: number | null;
    outputTokens?: number | null;
  },
): Promise<void> {
  await saveHistoryTurn(db, {
    userId: input.userId,
    clientCaptureId: input.clientCaptureId,
    previousClientCaptureId: input.previousClientCaptureId,
    question: input.question,
    answer: input.answer ?? "Answer",
    createdAt: input.createdAt,
    actions: [],
  });
  await db
    .prepare(
      `UPDATE conversation_turns
       SET prompt_tokens = ?, output_tokens = ?
       WHERE user_id = ? AND client_capture_id = ?`,
    )
    .bind(
      input.promptTokens ?? null,
      input.outputTokens ?? null,
      input.userId,
      input.clientCaptureId,
    )
    .run();
}

function unescapeAttr(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

describe("WKR-077 usageView security helpers", () => {
  it("exports an exact SHA-256 CSP hash matching USAGE_TZ_SCRIPT and TOKEN_CHART_SCRIPT with valid JS", async () => {
    for (const [script, expectedHash] of [
      [TOKEN_CHART_SCRIPT, TOKEN_CHART_SCRIPT_CSP_HASH],
      [USAGE_TZ_SCRIPT, USAGE_TZ_SCRIPT_CSP_HASH],
    ] as const) {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(script));
      const b64 = btoa(String.fromCharCode(...new Uint8Array(digest)));
      expect(expectedHash).toBe(`'sha256-${b64}'`);
      expect(() => new Function(script)).not.toThrow();
    }

    // Auto time zone script guards against redirect loops
    expect(USAGE_TZ_SCRIPT).toContain("url.searchParams.has('time_zone')");
    expect(USAGE_TZ_SCRIPT).toContain("url.searchParams.get('tz_auto') === '1'");
    expect(USAGE_TZ_SCRIPT).toContain("url.searchParams.set('tz_auto', '1')");
    expect(USAGE_TZ_SCRIPT).toContain("window.location.replace");

    // Chart script syncs hidden series inputs and gates return_to nested series rewrite
    expect(TOKEN_CHART_SCRIPT).toContain("input[data-preserve-series-input]");
    expect(TOKEN_CHART_SCRIPT).toContain("link.hasAttribute('data-sync-return-to-series')");
    expect(TOKEN_CHART_SCRIPT).toContain("u.searchParams.has('return_to')");
    expect(TOKEN_CHART_SCRIPT).toContain("ru.pathname === '/setup/usage'");
  });

  it("validates return_to strictly against open redirects, trailing hash, and drops unknown params", () => {
    expect(validateUsageReturnTo(undefined)).toBeNull();
    expect(validateUsageReturnTo("")).toBeNull();
    expect(validateUsageReturnTo("https://evil.com")).toBeNull();
    expect(validateUsageReturnTo("//evil.com")).toBeNull();
    expect(validateUsageReturnTo("//evil.com/setup/usage")).toBeNull();
    expect(validateUsageReturnTo("/setup/usage\\@evil.com")).toBeNull();
    expect(validateUsageReturnTo("/setup/usage@evil.com")).toBeNull();
    expect(validateUsageReturnTo("/setup/usage/other")).toBeNull();
    expect(validateUsageReturnTo("/setup/history")).toBeNull();
    expect(validateUsageReturnTo("javascript:alert(1)")).toBeNull();
    expect(validateUsageReturnTo("/setup/usage?range=30\nX-Injected: 1")).toBeNull();
    expect(validateUsageReturnTo("/setup/usage?range=30#frag")).toBeNull();
    expect(validateUsageReturnTo("/setup/usage?range=30#")).toBeNull();
    expect(validateUsageReturnTo(`/setup/usage?start=${"a".repeat(1050)}`)).toBeNull();

    expect(validateUsageReturnTo("/setup/usage")).toBe("/setup/usage");
    expect(
      validateUsageReturnTo(
        "/setup/usage?range=30&time_zone=America%2FNew_York&group_by=week&series=input&bucket_start=2026-12-14",
      ),
    ).toBe(
      "/setup/usage?range=30&time_zone=America%2FNew_York&group_by=week&series=input&bucket_start=2026-12-14",
    );
    expect(
      validateUsageReturnTo(
        "/setup/usage?start=2026-12-01&end=2026-12-26&evil=javascript:alert(1)&bucket_start=2026-12-20",
      ),
    ).toBe("/setup/usage?start=2026-12-01&end=2026-12-26&bucket_start=2026-12-20");

    // buildUsageHref preserves tz_auto=1 even on UTC fallback
    expect(
      buildUsageHref({
        presetRange: 30,
        start: "2026-11-27",
        end: "2026-12-26",
        rangeDays: 30,
        timeZone: "UTC",
        explicitTimeZone: false,
        groupBy: "day",
        series: "all",
        tzAuto: true,
      }),
    ).toBe("/setup/usage?range=30&tz_auto=1");
  });
});

describe("WKR-077 /setup/usage dashboard", () => {
  let db: D1Database;
  let disposeD1: () => Promise<void>;
  let env: Env;
  let restoreTimingSafeEqual: (() => void) | undefined;

  const userA = "usr-usage-a";
  const userB = "usr-usage-b";
  const sessionA = "sess-usage-a";
  const sessionB = "sess-usage-b";
  const watchA = "watch-usage-a";
  const csrfA = "csrf-usage-a";

  beforeAll(async () => {
    const d1 = await createMockD1();
    db = d1.db;
    disposeD1 = d1.dispose;
  });

  beforeEach(async () => {
    restoreTimingSafeEqual = installTimingSafeEqualShim();
    await resetMockD1(db);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T15:00:00.000Z"));

    const nowIso = "2026-12-26T12:00:00.000Z";
    await db
      .prepare("INSERT INTO users (user_id, google_sub, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .bind(userA, "sub-usage-a", "alice@example.com", nowIso, nowIso)
      .run();
    await db
      .prepare("INSERT INTO users (user_id, google_sub, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .bind(userB, "sub-usage-b", "bob@example.com", nowIso, nowIso)
      .run();
    await db
      .prepare(
        "INSERT INTO sessions (id, token_hash, user_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind("sid-a", await sha256Hex(sessionA), userA, csrfA, "2027-01-01T00:00:00.000Z", nowIso)
      .run();
    await db
      .prepare(
        "INSERT INTO sessions (id, token_hash, user_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind("sid-b", await sha256Hex(sessionB), userB, "csrf-b", "2027-01-01T00:00:00.000Z", nowIso)
      .run();
    await db
      .prepare("INSERT INTO devices (id, user_id, label, token_hash, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("dev-a", userA, "Watch A", await sha256Hex(watchA), nowIso)
      .run();

    env = {
      DB: db,
      GEMINI_MODEL: "gemini-3.5-flash-lite",
      GEMINI_API_KEY: "test-key",
      GOOGLE_CLIENT_ID: "cid",
      GOOGLE_CLIENT_SECRET: "csec",
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreTimingSafeEqual?.();
    restoreTimingSafeEqual = undefined;
  });

  afterAll(async () => {
    await disposeD1?.();
  });

  async function webReq(path: string, session = sessionA): Promise<Response> {
    return app.request(
      `https://example.test${path}`,
      { headers: { Cookie: `setup_session=${session}` } },
      env,
    );
  }

  async function apiReq(path: string): Promise<Response> {
    return app.request(
      `https://example.test${path}`,
      { headers: { Authorization: `Bearer ${watchA}` } },
      env,
    );
  }

  it("adds Usage navigation link with active state and enforces session auth", async () => {
    const unauth = await app.request("https://example.test/setup/usage", {}, env);
    expect(unauth.status).toBe(302);
    expect(unauth.headers.get("Location")).toBe("/setup");

    const setupHtml = await (await webReq("/setup")).text();
    expect(setupHtml).toContain('href="/setup/usage" class="nav-link">Usage</a>');

    const historyHtml = await (await webReq("/setup/history")).text();
    expect(historyHtml).toContain('href="/setup/usage" class="nav-link">Usage</a>');

    const usageRes = await webReq("/setup/usage");
    expect(usageRes.status).toBe(200);
    const csp = usageRes.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain(TOKEN_CHART_SCRIPT_CSP_HASH);
    expect(csp).toContain(USAGE_TZ_SCRIPT_CSP_HASH);

    const usageHtml = await usageRes.text();
    expect(usageHtml).toContain('href="/setup/usage" class="nav-link is-active" aria-current="page">Usage</a>');
    expect(usageHtml).toContain('href="/setup/history" class="nav-link">History</a>');
    expect(usageHtml).toContain("Time zone: UTC");
    expect(usageHtml).toContain(USAGE_TZ_SCRIPT);
    expect(usageHtml).toContain('data-token-chart-root data-series="all"');
    expect(usageHtml).not.toContain("token-bar-tooltip");
    expect(usageHtml).not.toMatch(/\sonclick=/i);
    expect(usageHtml).not.toMatch(/\sonfocus=/i);
  });

  it("supports default 30d, preset 7/30/90 ranges, 90d weekly tip, and custom form inputs", async () => {
    const defRes = await webReq("/setup/usage");
    expect(defRes.status).toBe(200);
    const defHtml = await defRes.text();
    // 30 inclusive days ending 2026-12-26 -> 2026-11-27..2026-12-26
    expect(defHtml).toContain('name="start" value="2026-11-27"');
    expect(defHtml).toContain('name="end" value="2026-12-26"');
    expect(defHtml.match(/class="token-bar-item"/g)).toHaveLength(30);
    expect(defHtml).toContain("No conversations recorded in this period.");
    expect(defHtml).toContain('name="series" value="all" data-preserve-series-input disabled');
    expect(defHtml).not.toContain("Switch to weekly grouping");

    const r7Html = await (await webReq("/setup/usage?range=7&time_zone=America%2FNew_York")).text();
    expect(r7Html.match(/class="token-bar-item"/g)).toHaveLength(7);
    expect(r7Html).toContain("Time zone: America/New_York");
    expect(r7Html).toContain('name="time_zone" value="America/New_York"');

    const r90Html = await (await webReq("/setup/usage?range=90&series=input")).text();
    expect(r90Html.match(/class="token-bar-item"/g)).toHaveLength(90);
    expect(r90Html).toContain("Switch to weekly grouping");
    expect(r90Html).toContain('data-series="input"');
    expect(r90Html).toContain('name="series" value="input" data-preserve-series-input');
    expect(r90Html).not.toContain('name="series" value="input" data-preserve-series-input disabled');

    // Explicit 90d weekly hides the tip
    const r90WeekHtml = await (await webReq("/setup/usage?range=90&group_by=week")).text();
    expect(r90WeekHtml).not.toContain("Switch to weekly grouping");
  });

  it("rejects invalid dates, ranges, time zones, grouping, series, buckets, and cursors with 400", async () => {
    const badUrls = [
      "/setup/usage?start=2026-02-30&end=2026-03-01",
      "/setup/usage?start=not-a-date&end=2026-12-26",
      "/setup/usage?start=2026-12-01",
      "/setup/usage?end=2026-12-26",
      "/setup/usage?start=2026-12-27&end=2026-12-26",
      "/setup/usage?start=2025-12-01&end=2026-12-02", // 367 days > 366
      "/setup/usage?range=14",
      "/setup/usage?range=bogus",
      "/setup/usage?time_zone=Mars/Olympus",
      "/setup/usage?time_zone=%2B05:00",
      "/setup/usage?group_by=month",
      "/setup/usage?series=total",
      "/setup/usage?start=2026-12-01&end=2026-12-10&bucket_start=2026-02-30",
      "/setup/usage?start=2026-12-01&end=2026-12-10&bucket_start=2026-12-15", // outside range
      "/setup/usage?start=2026-12-02&end=2026-12-13&group_by=week&bucket_start=2026-12-03", // mid-week
      "/setup/usage?start=2026-12-01&end=2026-12-10&cursor=abc", // cursor without bucket
      "/setup/usage?start=2026-12-01&end=2026-12-10&bucket_start=2026-12-05&cursor=not-valid!",
    ];

    for (const url of badUrls) {
      const res = await webReq(url);
      expect(res.status, `Expected 400 for ${url}`).toBe(400);
      const html = await res.text();
      expect(html).toContain('href="/setup/usage"');
      expect(html).toContain("Return to usage");
    }

    // 366-day max boundary is accepted
    const maxOk = await webReq("/setup/usage?start=2026-01-01&end=2027-01-01");
    expect(maxOk.status).toBe(200);

    // Explicit invalid time_zone without tz_auto=1 returns 400
    expect((await webReq("/setup/usage?time_zone=Mars/Phobos")).status).toBe(400);

    // tz_auto=1 with invalid time_zone falls back cleanly to UTC (200) and keeps tz_auto=1
    const autoFallbackRes = await webReq("/setup/usage?time_zone=Mars/Phobos&tz_auto=1");
    expect(autoFallbackRes.status).toBe(200);
    const autoFallbackHtml = await autoFallbackRes.text();
    expect(autoFallbackHtml).toContain("Time zone: UTC");
    expect(autoFallbackHtml).toContain('name="tz_auto" value="1"');
    expect(autoFallbackHtml).toContain("tz_auto=1");
    expect(autoFallbackHtml).not.toContain("Mars/Phobos");

    // Missing DB returns 503 with Usage-specific copy
    const noDbRes = await app.request(
      "https://example.test/setup/usage",
      { headers: { Cookie: `setup_session=${sessionA}` } },
      { ...env, DB: undefined as unknown as D1Database },
    );
    expect(noDbRes.status).toBe(503);
    expect(await noDbRes.text()).toContain("Usage data is unavailable.");
  });

  it("reconciles summaries, bars, and drill-downs identically with GET /v1/usage across time zones, DST, and partial weeks", async () => {
    // DST spring-forward in America/New_York: 2026-03-08
    await seedTurnWithTokens(db, {
      userId: userA,
      clientCaptureId: "dst-sf-before",
      question: "Just before NY midnight",
      createdAt: "2026-03-08T04:30:00.000Z", // 2026-03-07 23:30 EST
      promptTokens: 100,
      outputTokens: 20,
    });
    await seedTurnWithTokens(db, {
      userId: userA,
      clientCaptureId: "dst-sf-after",
      question: "Just after NY spring-forward",
      createdAt: "2026-03-08T07:30:00.000Z", // 2026-03-08 03:30 EDT
      promptTokens: 200,
      outputTokens: 50,
    });

    // DST fall-back in America/New_York: 2026-11-01
    await seedTurnWithTokens(db, {
      userId: userA,
      clientCaptureId: "dst-fb-first",
      question: "Fall back 01:30 EDT",
      createdAt: "2026-11-01T05:30:00.000Z",
      promptTokens: 80,
      outputTokens: 0,
    });
    await seedTurnWithTokens(db, {
      userId: userA,
      clientCaptureId: "dst-fb-second",
      question: "Fall back 01:30 EST",
      createdAt: "2026-11-01T06:30:00.000Z",
      promptTokens: 90,
      outputTokens: null,
    });

    // Pacific/Auckland boundary (UTC+13 in December)
    await seedTurnWithTokens(db, {
      userId: userA,
      clientCaptureId: "akl-turn",
      question: "Auckland morning",
      createdAt: "2026-12-02T11:30:00.000Z", // 2026-12-03 00:30 NZDT
      promptTokens: 300,
      outputTokens: 150,
    });

    // Verify NY spring-forward matches /v1/usage
    const sfApi = (await (
      await apiReq("/v1/usage?start=2026-03-07&end=2026-03-09&time_zone=America%2FNew_York&bucket_start=2026-03-08")
    ).json()) as UsageResponse;
    expect(sfApi.summary).toEqual({
      input_tokens: 300,
      output_tokens: 70,
      total_tokens: 370,
      turn_count: 2,
      input_turn_count: 2,
      output_turn_count: 2,
    });
    const sfHtml = await (
      await webReq("/setup/usage?start=2026-03-07&end=2026-03-09&time_zone=America%2FNew_York&bucket_start=2026-03-08")
    ).text();
    expect(sfHtml).toContain("Time zone: America/New_York");
    expect(sfHtml).toContain('data-bar-label="Mar 7"');
    expect(sfHtml).toContain('data-bar-input="100"');
    expect(sfHtml).toContain('data-bar-output="20"');
    expect(sfHtml).toContain('data-bar-label="Mar 8"');
    expect(sfHtml).toContain('data-bar-input="200"');
    expect(sfHtml).toContain('data-bar-output="50"');
    expect(sfHtml).toContain(">370<");
    expect(sfHtml).toContain("Just after NY spring-forward");
    expect(sfHtml).not.toContain("Just before NY midnight");

    // Verify NY fall-back distinguishes explicit 0 vs missing — without repeated coverage disclosures
    const fbHtml = await (
      await webReq("/setup/usage?start=2026-11-01&end=2026-11-01&time_zone=America%2FNew_York&bucket_start=2026-11-01")
    ).text();
    expect(fbHtml).toContain(">170<");
    expect(fbHtml).toContain(">0<");
    expect(fbHtml).not.toContain("token-coverage-note");
    expect(fbHtml).not.toContain("Input: 2/2 turns · Output: 1/2 turns");
    expect(fbHtml).toContain("Out 0");
    expect(fbHtml).toContain("Out —");

    // Verify Pacific/Auckland vs UTC shifts 2026-12-02T11:30Z onto 2026-12-03 in Auckland
    const aklApi = (await (
      await apiReq("/v1/usage?start=2026-12-02&end=2026-12-03&time_zone=Pacific%2FAuckland&bucket_start=2026-12-03")
    ).json()) as UsageResponse;
    expect(aklApi.buckets[0]?.turn_count).toBe(0);
    expect(aklApi.buckets[1]?.total_tokens).toBe(450);

    const aklHtml = await (
      await webReq("/setup/usage?start=2026-12-02&end=2026-12-03&time_zone=Pacific%2FAuckland&bucket_start=2026-12-03")
    ).text();
    expect(aklHtml).toContain("Time zone: Pacific/Auckland");
    expect(aklHtml).toContain("Auckland morning");
    expect(aklHtml).toContain(">450<");

    const utcHtml = await (
      await webReq("/setup/usage?start=2026-12-02&end=2026-12-03&time_zone=UTC&bucket_start=2026-12-03")
    ).text();
    expect(utcHtml).toContain("No conversations contributed to December 3, 2026.");

    // Verify Monday-start clipped partial week: Wed 2026-12-02 .. Sun 2026-12-13
    const weekApi = (await (
      await apiReq("/v1/usage?start=2026-12-02&end=2026-12-13&time_zone=UTC&group_by=week&bucket_start=2026-12-02")
    ).json()) as UsageResponse;
    expect(weekApi.buckets).toHaveLength(2);
    expect(weekApi.buckets[0]?.start).toBe("2026-12-02");
    expect(weekApi.buckets[0]?.end).toBe("2026-12-06");
    expect(weekApi.buckets[1]?.start).toBe("2026-12-07");
    expect(weekApi.buckets[1]?.end).toBe("2026-12-13");

    const weekHtml = await (
      await webReq("/setup/usage?start=2026-12-02&end=2026-12-13&group_by=week&bucket_start=2026-12-02")
    ).text();
    expect(weekHtml).toContain("Partial week (5 days)");
    expect(weekHtml).toContain("Week Dec 2 – Dec 6, 2026");
    expect(weekHtml).toContain("–6 (5d)");
    expect(weekHtml).toContain("Auckland morning");
  });

  it("enforces account isolation, excludes deleted conversations, and handles missing vs zero counts", async () => {
    await seedTurnWithTokens(db, {
      userId: userA,
      clientCaptureId: "live-a",
      question: "Live A",
      createdAt: "2026-12-20T10:00:00.000Z",
      promptTokens: 100,
      outputTokens: 50,
    });
    await seedTurnWithTokens(db, {
      userId: userA,
      clientCaptureId: "missing-a",
      question: "Missing A",
      createdAt: "2026-12-20T11:00:00.000Z",
      promptTokens: null,
      outputTokens: null,
    });
    await seedTurnWithTokens(db, {
      userId: userA,
      clientCaptureId: "zero-a",
      question: "Zero A",
      createdAt: "2026-12-20T12:00:00.000Z",
      promptTokens: 0,
      outputTokens: 0,
    });
    await seedTurnWithTokens(db, {
      userId: userA,
      clientCaptureId: "deleted-a",
      question: "Deleted Secret A",
      createdAt: "2026-12-20T13:00:00.000Z",
      promptTokens: 9999,
      outputTokens: 9999,
    });
    await deleteConversation(db, userA, "deleted-a", "2026-12-21T00:00:00.000Z");

    await seedTurnWithTokens(db, {
      userId: userB,
      clientCaptureId: "secret-b",
      question: "Private Bob Thread",
      createdAt: "2026-12-20T14:00:00.000Z",
      promptTokens: 5555,
      outputTokens: 4444,
    });

    const html = await (
      await webReq("/setup/usage?start=2026-12-19&end=2026-12-21&bucket_start=2026-12-20")
    ).text();
    expect(html).toContain(">150<");
    expect(html).toContain("Live A");
    expect(html).toContain("Missing A");
    expect(html).toContain("Zero A");
    expect(html).toContain('data-state="missing"');
    expect(html).toContain('data-state="zero"');
    expect(html).not.toContain("history-partial-tag");
    expect(html).not.toContain("token-coverage-note");
    expect(html).not.toContain("Deleted Secret A");
    expect(html).not.toContain("Private Bob Thread");
    expect(html).not.toContain("9,999");
    expect(html).not.toContain("5,555");

    // Bob sees only his own thread
    const bobHtml = await (
      await webReq("/setup/usage?start=2026-12-19&end=2026-12-21&bucket_start=2026-12-20", sessionB)
    ).text();
    expect(bobHtml).toContain("Private Bob Thread");
    expect(bobHtml).toContain("9,999");
    expect(bobHtml).not.toContain("Live A");
  });

  it("paginates contributing conversations, escapes XSS, preserves return_to across Transcript/Tokens, and rejects malicious return_to", async () => {
    // Seed 22 conversations on 2026-12-20 to exercise bucket pagination
    for (let i = 1; i <= 22; i++) {
      const id = `pg-${String(i).padStart(2, "0")}`;
      await seedTurnWithTokens(db, {
        userId: userA,
        clientCaptureId: id,
        question: i === 22 ? '<script>alert("xss")</script> Big chat' : `Chat ${i}`,
        createdAt: `2026-12-20T10:${String(i).padStart(2, "0")}:00.000Z`,
        promptTokens: i * 100,
        outputTokens: i * 10,
      });
    }

    const page1Path =
      "/setup/usage?start=2026-12-18&end=2026-12-22&time_zone=America%2FNew_York&group_by=day&series=input&bucket_start=2026-12-20";
    const page1Html = await (await webReq(page1Path)).text();

    // Escaped XSS title
    expect(page1Html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; Big chat");
    expect(page1Html).not.toContain('<script>alert("xss")</script>');

    // Highest token conversation (pg-22) appears on page 1 with data-sync-return-to-series
    expect(page1Html).toContain("data-preserve-series data-sync-return-to-series");
    const detailLinkMatch = /href="(\/setup\/history\/pg-22\?[^"]+)"/.exec(page1Html);
    expect(detailLinkMatch?.[1]).toBeTruthy();
    const detailHref = unescapeAttr(detailLinkMatch![1]!);
    const parsedDetail = new URL(detailHref, "https://example.test");
    expect(parsedDetail.searchParams.get("tab")).toBe("transcript");
    expect(parsedDetail.searchParams.get("series")).toBe("input");
    const returnTo = parsedDetail.searchParams.get("return_to");
    expect(returnTo).toBeTruthy();
    const parsedReturnTo = new URL(returnTo!, "https://example.test");
    expect(parsedReturnTo.pathname).toBe("/setup/usage");
    expect(parsedReturnTo.searchParams.get("start")).toBe("2026-12-18");
    expect(parsedReturnTo.searchParams.get("end")).toBe("2026-12-22");
    expect(parsedReturnTo.searchParams.get("time_zone")).toBe("America/New_York");
    expect(parsedReturnTo.searchParams.get("series")).toBe("input");
    expect(parsedReturnTo.searchParams.get("bucket_start")).toBe("2026-12-20");

    // Conversation detail opens directly in Transcript with "← Back to Usage" preserving state
    const detailHtml = await (await webReq(detailHref)).text();
    const detailMarkup = detailHtml.replace(/<script>[\s\S]*?<\/script>/g, "");
    expect(detailHtml).toMatch(/class="tab-link is-active"[^>]*aria-current="page">Transcript<\/a>/);
    expect(detailMarkup).not.toContain("data-sync-return-to-series");
    const backMatch = /href="([^"]+)" class="btn btn-ghost btn-sm">← Back to Usage<\/a>/.exec(detailHtml);
    expect(backMatch?.[1]).toBeTruthy();
    expect(unescapeAttr(backMatch![1]!)).toBe(returnTo);

    // Switching to Tokens tab preserves return_to and leaves turn/tab links without data-sync-return-to-series
    const tokensTabMatch = /href="([^"]+)" class="tab-link"[^>]*>Tokens<\/a>/.exec(detailHtml);
    expect(tokensTabMatch?.[1]).toBeTruthy();
    const tokensTabHref = unescapeAttr(tokensTabMatch![1]!);
    expect(new URL(tokensTabHref, "https://example.test").searchParams.get("return_to")).toBe(returnTo);

    const tokensTabHtml = await (await webReq(tokensTabHref)).text();
    const tokensTabMarkup = tokensTabHtml.replace(/<script>[\s\S]*?<\/script>/g, "");
    expect(tokensTabHtml).toContain("← Back to Usage");
    expect(tokensTabHtml).toContain(encodeURIComponent(returnTo!));
    expect(tokensTabMarkup).not.toContain("data-sync-return-to-series");

    // Malicious return_to values are ignored and fall back to "← All conversations"
    for (const evil of [
      "https://evil.com",
      "//evil.com",
      "/setup/usage\\@evil.com",
      "javascript:alert(1)",
    ]) {
      const safeHtml = await (
        await webReq(`/setup/history/pg-22?tab=transcript&return_to=${encodeURIComponent(evil)}`)
      ).text();
      expect(safeHtml).not.toContain("← Back to Usage");
      expect(safeHtml).toContain('href="/setup/history" class="btn btn-ghost btn-sm">← All conversations</a>');
      expect(safeHtml).not.toContain("evil.com");
      expect(safeHtml).not.toContain("javascript:alert");
    }

    // Pagination Next page link preserves all filters and leads to pg-01 / pg-02
    expect(page1Html).not.toContain('href="/setup/history/pg-01?');
    const nextMatch = /<a class="btn btn-secondary" data-preserve-series href="([^"]+)">Next page →<\/a>/.exec(
      page1Html,
    );
    expect(nextMatch?.[1]).toBeTruthy();
    const nextHref = unescapeAttr(nextMatch![1]!);
    const nextUrl = new URL(nextHref, "https://example.test");
    expect(nextUrl.searchParams.get("start")).toBe("2026-12-18");
    expect(nextUrl.searchParams.get("end")).toBe("2026-12-22");
    expect(nextUrl.searchParams.get("time_zone")).toBe("America/New_York");
    expect(nextUrl.searchParams.get("series")).toBe("input");
    expect(nextUrl.searchParams.get("bucket_start")).toBe("2026-12-20");
    expect(nextUrl.searchParams.get("cursor")).toBeTruthy();

    const page2Html = await (await webReq(nextHref)).text();
    expect(page2Html).toContain("Chat 1");
    expect(page2Html).toContain("Chat 2");
    expect(page2Html).toContain("← First page");
    expect(page2Html).not.toContain("Next page →");
  });
});
