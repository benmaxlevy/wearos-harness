import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/auth";
import { saveHistoryTurn } from "../src/history";
import { app } from "../src/index";
import type { Env } from "../src/types/env";
import type { ConversationDetail, TokenUsageSummary } from "../src/types/history";
import {
  buildTurnDomId,
  computeBarPercentages,
  computePageMaxTotal,
  formatCoverageLabel,
  formatTokenCount,
  isPartialCoverage,
  parseSeriesFilter,
  renderCompactTokenBarHtml,
  renderTokenBarChartHtml,
  TOKEN_CHART_SCRIPT,
  TOKEN_CHART_SCRIPT_CSP_HASH,
} from "../src/ui/tokenChart";
import { renderHistoryDetailHtml } from "../src/ui/historyView";
import { SHARED_STYLES } from "../src/ui/styles";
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
    searchUsed?: boolean;
    searchSourceCount?: number;
    actions?: Array<{ domain: "tasks" | "calendar" | "keep"; op: "create" | "update" | "delete"; title: string; external_id: string; detail: string }>;
    responseJson?: string;
  },
): Promise<void> {
  await saveHistoryTurn(db, {
    userId: input.userId,
    clientCaptureId: input.clientCaptureId,
    previousClientCaptureId: input.previousClientCaptureId,
    question: input.question,
    answer: input.answer,
    createdAt: input.createdAt,
    actions: input.actions ?? [],
    searchUsed: input.searchUsed,
    searchSourceCount: input.searchSourceCount,
    responseJson: input.responseJson,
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

describe("shared tokenChart helpers", () => {
  it("formats missing counts as em-dash, explicit zero as '0', and positive counts with grouping", () => {
    expect(formatTokenCount(null)).toBe("—");
    expect(formatTokenCount(undefined)).toBe("—");
    expect(formatTokenCount(Number.NaN)).toBe("—");
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(42)).toBe("42");
    expect(formatTokenCount(12345)).toBe("12,345");
  });

  it("reports partial coverage accurately across full, empty, missing, and asymmetric turns", () => {
    expect(isPartialCoverage({ turn_count: 0, input_turn_count: 0, output_turn_count: 0 })).toBe(false);
    expect(formatCoverageLabel({ turn_count: 0, input_turn_count: 0, output_turn_count: 0 })).toBeNull();

    expect(isPartialCoverage({ turn_count: 3, input_turn_count: 3, output_turn_count: 3 })).toBe(false);
    expect(formatCoverageLabel({ turn_count: 3, input_turn_count: 3, output_turn_count: 3 })).toBeNull();

    expect(formatCoverageLabel({ turn_count: 1, input_turn_count: 0, output_turn_count: 0 })).toBe(
      "Token counts unavailable for 1 turn",
    );
    expect(formatCoverageLabel({ turn_count: 4, input_turn_count: 0, output_turn_count: 0 })).toBe(
      "Token counts unavailable for all 4 turns",
    );
    expect(formatCoverageLabel({ turn_count: 5, input_turn_count: 2, output_turn_count: 2 })).toBe(
      "2 of 5 turns reported",
    );
    expect(formatCoverageLabel({ turn_count: 5, input_turn_count: 4, output_turn_count: 2 })).toBe(
      "Input: 4/5 turns · Output: 2/5 turns",
    );
  });

  it("scales bar percentages safely with zero/null totals and independent series maxima", () => {
    expect(computePageMaxTotal([{ total_tokens: null }, { total_tokens: 0 }])).toBe(0);
    expect(computePageMaxTotal([{ total_tokens: 200 }, { total_tokens: null }, { total_tokens: 500 }])).toBe(500);

    const zeroScale = computeBarPercentages({ inputTokens: null, outputTokens: 0, maxTotal: 0 });
    expect(zeroScale).toEqual({
      inputPct: 0,
      outputPct: 0,
      totalPct: 0,
      inputOnlyPct: 0,
      outputOnlyPct: 0,
    });
    expect(Object.values(zeroScale).every(Number.isFinite)).toBe(true);

    const scaled = computeBarPercentages({
      inputTokens: 100,
      outputTokens: 50,
      maxTotal: 300,
      maxInput: 200,
      maxOutput: 50,
    });
    expect(scaled.inputPct).toBeCloseTo(33.33, 2);
    expect(scaled.outputPct).toBeCloseTo(16.67, 2);
    expect(scaled.totalPct).toBe(50);
    expect(scaled.inputOnlyPct).toBe(50);
    expect(scaled.outputOnlyPct).toBe(100);
  });

  it("builds injective, CSS/HTML-safe DOM IDs for arbitrary capture IDs", () => {
    const ids = [
      "a-b",
      "a_b",
      "a_3a",
      "a:b",
      'turn" onclick="alert(1)<script>',
      "unicode-héllo-🚀",
      "same/id?tab=tokens#frag",
    ];
    const domIds = ids.map(buildTurnDomId);
    expect(new Set(domIds).size).toBe(ids.length);
    for (const id of domIds) {
      expect(id).toMatch(/^turn-[A-Za-z0-9_-]+$/);
    }
    expect(buildTurnDomId("550e8400-e29b-41d4-a716-446655440000")).toBe(
      "turn-550e8400-e29b-41d4-a716-446655440000",
    );
  });

  it("validates series filters cleanly", () => {
    expect(parseSeriesFilter(undefined)).toBe("all");
    expect(parseSeriesFilter("all")).toBe("all");
    expect(parseSeriesFilter("input")).toBe("input");
    expect(parseSeriesFilter("output")).toBe("output");
    expect(parseSeriesFilter("total")).toBeNull();
  });

  it("exports an exact SHA-256 CSP hash matching TOKEN_CHART_SCRIPT and valid JS syntax", async () => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(TOKEN_CHART_SCRIPT));
    const b64 = btoa(String.fromCharCode(...new Uint8Array(digest)));
    expect(TOKEN_CHART_SCRIPT_CSP_HASH).toBe(`'sha256-${b64}'`);
    expect(() => new Function(TOKEN_CHART_SCRIPT)).not.toThrow();
    expect(TOKEN_CHART_SCRIPT).toContain("lastPointerType === 'touch'");
    expect(TOKEN_CHART_SCRIPT).toContain("Tap again to open");
    expect(TOKEN_CHART_SCRIPT).toContain("u.origin !== window.location.origin");
    expect(TOKEN_CHART_SCRIPT).toContain("u.protocol !== 'http:' && u.protocol !== 'https:'");
  });

  it("renders compact bars with both zero and missing markers for single-series CSS filtering and omits clipped tooltips", () => {
    const partialMissingOutput = renderCompactTokenBarHtml({ inputTokens: 120, outputTokens: null, maxTotal: 120 });
    expect(partialMissingOutput).toContain('data-state="value"');
    expect(partialMissingOutput).toContain('data-input-state="value"');
    expect(partialMissingOutput).toContain('data-output-state="missing"');
    expect(partialMissingOutput).toContain("compact-bar-zero");
    expect(partialMissingOutput).toContain("compact-bar-missing");

    const partialZeroOutput = renderCompactTokenBarHtml({ inputTokens: 50, outputTokens: 0, maxTotal: 50 });
    expect(partialZeroOutput).toContain('data-state="value"');
    expect(partialZeroOutput).toContain('data-input-state="value"');
    expect(partialZeroOutput).toContain('data-output-state="zero"');
    expect(partialZeroOutput).toContain("compact-bar-zero");
    expect(partialZeroOutput).toContain("compact-bar-missing");

    const partialMissingInputZeroOutput = renderCompactTokenBarHtml({ inputTokens: null, outputTokens: 0, maxTotal: 0 });
    expect(partialMissingInputZeroOutput).toContain('data-state="zero"');
    expect(partialMissingInputZeroOutput).toContain('data-input-state="missing"');
    expect(partialMissingInputZeroOutput).toContain('data-output-state="zero"');
    expect(partialMissingInputZeroOutput).toContain("compact-bar-zero");
    expect(partialMissingInputZeroOutput).toContain("compact-bar-missing");
    expect(partialMissingInputZeroOutput).not.toContain("NaN");

    // Verify stylesheet mirrors single-series visibility rules and removes clipped tooltips
    expect(SHARED_STYLES).toContain('[data-series="input"] .compact-token-bar[data-input-state="zero"] .compact-bar-zero');
    expect(SHARED_STYLES).toContain('[data-series="output"] .compact-token-bar[data-output-state="zero"] .compact-bar-zero');
    expect(SHARED_STYLES).toContain('[data-series="input"] .compact-token-bar[data-input-state="missing"] .compact-bar-missing');
    expect(SHARED_STYLES).toContain('[data-series="output"] .compact-token-bar[data-output-state="missing"] .compact-bar-missing');
    expect(SHARED_STYLES).not.toContain(".token-bar-tooltip");
    expect(SHARED_STYLES).toContain("grid-template-columns: minmax(0, 1fr);");

    const chart = renderTokenBarChartHtml({
      id: "usage-test-chart",
      ariaLabel: "Usage chart",
      activeSeries: "all",
      bars: [
        {
          id: "b1",
          label: "T1",
          accessibleLabel: "Turn 1",
          href: "/t1",
          inputTokens: 100,
          outputTokens: 25,
          totalTokens: 125,
        },
        {
          id: "b2",
          label: "T2",
          accessibleLabel: "Turn 2",
          href: "/t2",
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
        },
      ],
    });
    expect(chart).toContain('class="token-chart-scroll"');
    expect(chart).toContain('data-chart-readout');
    expect(chart).toContain('aria-live="polite"');
    expect(chart).toContain('data-preserve-series');
    expect(chart).toContain('data-state="missing"');
    expect(chart).toContain("Scale max (total): 125");
    expect(chart).not.toContain("token-bar-tooltip");
    expect(chart).not.toContain("NaN");

    // All-zero chart displays Scale max 0 (not —)
    const zeroChart = renderTokenBarChartHtml({
      id: "zero-test-chart",
      ariaLabel: "Zero chart",
      activeSeries: "all",
      bars: [
        {
          id: "z1",
          label: "T1",
          accessibleLabel: "Turn 1",
          href: "/z1",
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
        },
      ],
    });
    expect(zeroChart).toContain('data-scale-all="0"');
    expect(zeroChart).toContain('data-scale-input="0"');
    expect(zeroChart).toContain('data-scale-output="0"');
    expect(zeroChart).toContain("Scale max (total): 0");
    expect(zeroChart).not.toContain("Scale max (total): —");

    // All-missing chart displays Scale max —
    const missingChart = renderTokenBarChartHtml({
      id: "missing-test-chart",
      ariaLabel: "Missing chart",
      activeSeries: "all",
      bars: [
        {
          id: "m1",
          label: "T1",
          accessibleLabel: "Turn 1",
          href: "/m1",
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
        },
      ],
    });
    expect(missingChart).toContain('data-scale-all="—"');
    expect(missingChart).toContain("Scale max (total): —");
  });
});

describe("WKR-076 history list and per-turn token charts", () => {
  let db: D1Database;
  let disposeD1: () => Promise<void>;
  let env: Env;
  let restoreTimingSafeEqual: (() => void) | undefined;

  const userId = "usr-wkr076";
  const sessionToken = "sess-wkr076";
  const watchToken = "watch-wkr076";
  const csrfToken = "csrf-wkr076";

  beforeAll(async () => {
    const d1 = await createMockD1();
    db = d1.db;
    disposeD1 = d1.dispose;
  });

  beforeEach(async () => {
    restoreTimingSafeEqual = installTimingSafeEqualShim();
    await resetMockD1(db);
    const nowIso = "2026-12-26T12:00:00.000Z";
    await db
      .prepare("INSERT INTO users (user_id, google_sub, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .bind(userId, "sub-wkr076", "alice@example.com", nowIso, nowIso)
      .run();
    await db
      .prepare(
        "INSERT INTO sessions (id, token_hash, user_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind("sid-1", await sha256Hex(sessionToken), userId, csrfToken, "2027-01-01T00:00:00.000Z", nowIso)
      .run();
    await db
      .prepare("INSERT INTO devices (id, user_id, label, token_hash, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("dev-1", userId, "Watch", await sha256Hex(watchToken), nowIso)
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
    restoreTimingSafeEqual?.();
    restoreTimingSafeEqual = undefined;
  });

  afterAll(async () => {
    await disposeD1?.();
  });

  async function webReq(path: string): Promise<Response> {
    return app.request(
      `https://example.test${path}`,
      { headers: { Cookie: `setup_session=${sessionToken}` } },
      env,
    );
  }

  async function apiReq(path: string): Promise<Response> {
    return app.request(
      `https://example.test${path}`,
      { headers: { Authorization: `Bearer ${watchToken}` } },
      env,
    );
  }

  it("supports default recent sorting, cross-page token sorting, page-relative bar scaling, and rejects invalid/cross-sort cursors", async () => {
    // Seed 23 conversations: highest total token conversation is the OLDEST (day 01)
    for (let i = 1; i <= 23; i++) {
      const id = `c-${String(i).padStart(2, "0")}`;
      const promptTokens =
        i === 1 ? 4000 : i === 22 ? 100 : i === 23 ? 110 : i === 21 ? 0 : i === 20 ? null : i * 10;
      const outputTokens =
        i === 1 ? 1000 : i === 22 ? 50 : i === 23 ? 55 : i === 21 ? 0 : i === 20 ? null : i * 5;
      await seedTurnWithTokens(db, {
        userId,
        clientCaptureId: id,
        question: i === 22 ? '<img src=x onerror="alert(1)"> Title' : `Conv ${i}`,
        answer: `Answer ${i}`,
        createdAt: `2026-12-${String(i).padStart(2, "0")}T12:00:00.000Z`,
        promptTokens,
        outputTokens,
      });
    }

    // Default sort=recent page 1 includes c-22 (most recent), excludes c-01 (oldest)
    const recentRes = await webReq("/setup/history");
    expect(recentRes.status).toBe(200);
    expect(recentRes.headers.get("Content-Security-Policy")).toContain(TOKEN_CHART_SCRIPT_CSP_HASH);
    const recentHtml = await recentRes.text();
    expect(recentHtml).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt; Title");
    expect(recentHtml).not.toContain('<img src=x onerror="alert(1)">');
    expect(recentHtml).toContain('href="/setup/history/c-22"');
    expect(recentHtml).not.toContain('href="/setup/history/c-01"');
    expect(recentHtml).toContain("In 100");
    expect(recentHtml).toContain("Out 50");
    // Explicit 0 vs missing —
    expect(recentHtml).toContain("In 0");
    expect(recentHtml).toContain("In —");
    expect(recentHtml).toContain('data-state="zero"');
    expect(recentHtml).toContain('data-state="missing"');
    // Max on recent page 1 is c-19 (190 + 95 = 285), NOT c-01 (5000) which is on page 2
    const recentRow19 = recentHtml.slice(
      recentHtml.indexOf('href="/setup/history/c-19"'),
      recentHtml.indexOf('href="/setup/history/c-19"') + 1200,
    );
    expect(recentRow19).toContain("--bar-input-pct:66.67%");
    expect(recentRow19).toContain("--bar-output-pct:33.33%");
    // Clean default cursor URL (omits sort=recent and series=all)
    const recentCursorMatch = /href="\/setup\/history\?cursor=([^"]+)"/.exec(recentHtml);
    expect(recentCursorMatch?.[1]).toBeTruthy();

    // sort=tokens page 1 puts c-01 (5000) FIRST, preserves sort=tokens in pagination URL
    const tokensRes = await webReq("/setup/history?sort=tokens");
    expect(tokensRes.status).toBe(200);
    const tokensHtml = await tokensRes.text();
    const posC01 = tokensHtml.indexOf('href="/setup/history/c-01"');
    const posC19 = tokensHtml.indexOf('href="/setup/history/c-19"');
    expect(posC01).toBeGreaterThan(-1);
    expect(posC19).toBeGreaterThan(posC01);
    expect(tokensHtml).toContain("In 4,000");
    expect(tokensHtml).toContain("Out 1,000");
    expect(tokensHtml).toContain("--bar-input-pct:80%;--bar-output-pct:20%");
    // c-20 (null total) must be pushed past page 1 onto page 2 (nulls last)
    expect(tokensHtml).not.toContain('href="/setup/history/c-20"');
    const tokensCursorMatch = /href="\/setup\/history\?sort=tokens&amp;cursor=([^"]+)"/.exec(tokensHtml);
    expect(tokensCursorMatch?.[1]).toBeTruthy();

    const tokensPage2 = await webReq(`/setup/history?sort=tokens&cursor=${tokensCursorMatch![1]}`);
    expect(tokensPage2.status).toBe(200);
    const tokensPage2Html = await tokensPage2.text();
    expect(tokensPage2Html).toContain('href="/setup/history/c-20"');
    expect(tokensPage2Html).toContain('href="/setup/history/c-21"');
    // First page link preserves sort=tokens
    expect(tokensPage2Html).toContain('href="/setup/history?sort=tokens"');
    // Page 2 max is c-02 (20+10=30), so c-02 scales to 100% of page 2!
    const page2Row02 = tokensPage2Html.slice(
      tokensPage2Html.indexOf('href="/setup/history/c-02"'),
      tokensPage2Html.indexOf('href="/setup/history/c-02"') + 1200,
    );
    expect(page2Row02).toContain("--bar-input-pct:66.67%;--bar-output-pct:33.33%");

    // Cross-sort and invalid query parameters return 400
    expect((await webReq(`/setup/history?sort=tokens&cursor=${recentCursorMatch![1]}`)).status).toBe(400);
    expect((await webReq(`/setup/history?cursor=${tokensCursorMatch![1]}`)).status).toBe(400);
    expect((await webReq("/setup/history?sort=invalid")).status).toBe(400);
    expect((await webReq("/setup/history?series=invalid")).status).toBe(400);
    expect((await webReq("/setup/history?cursor=not-valid-base64!")).status).toBe(400);
  });

  it("handles all-null and all-zero history pages gracefully without NaN", async () => {
    await seedTurnWithTokens(db, {
      userId,
      clientCaptureId: "null-1",
      question: "Legacy one",
      answer: "Legacy answer",
      createdAt: "2026-12-20T10:00:00.000Z",
      promptTokens: null,
      outputTokens: null,
    });
    const nullPageHtml = await (await webReq("/setup/history")).text();
    expect(nullPageHtml).not.toContain("NaN");
    expect(nullPageHtml).not.toContain("Infinity");
    expect(nullPageHtml).toContain('data-state="missing"');
    expect(nullPageHtml).not.toContain("history-partial-tag");
    expect(nullPageHtml).toContain("In —");
    expect(nullPageHtml).toContain("Out —");

    await resetMockD1(db);
    await db
      .prepare("INSERT INTO users (user_id, google_sub, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .bind(userId, "sub-wkr076", "alice@example.com", "2026-12-26T12:00:00.000Z", "2026-12-26T12:00:00.000Z")
      .run();
    await db
      .prepare(
        "INSERT INTO sessions (id, token_hash, user_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind("sid-1", await sha256Hex(sessionToken), userId, csrfToken, "2027-01-01T00:00:00.000Z", "2026-12-26T12:00:00.000Z")
      .run();
    await seedTurnWithTokens(db, {
      userId,
      clientCaptureId: "zero-1",
      question: "Zero tokens",
      answer: "Zero answer",
      createdAt: "2026-12-20T10:00:00.000Z",
      promptTokens: 0,
      outputTokens: 0,
    });
    const zeroPageHtml = await (await webReq("/setup/history")).text();
    expect(zeroPageHtml).not.toContain("NaN");
    expect(zeroPageHtml).not.toContain("Infinity");
    expect(zeroPageHtml).toContain('data-state="zero"');
    expect(zeroPageHtml).toContain("In 0");
    expect(zeroPageHtml).toContain("Out 0");
    expect(zeroPageHtml).not.toContain("history-partial-tag");
  });

  it("opens Transcript by default with totals, partial coverage, per-turn counts, and preserved turn metadata", async () => {
    const convId = "conv-detail";
    await seedTurnWithTokens(db, {
      userId,
      clientCaptureId: convId,
      question: "What is my schedule?",
      answer: "You have lunch at noon.",
      createdAt: "2026-12-20T10:00:00.000Z",
      promptTokens: 120,
      outputTokens: null,
      searchUsed: true,
      searchSourceCount: 3,
      actions: [
        { domain: "calendar", op: "create", title: "Lunch", external_id: "evt-1", detail: "Added lunch at noon" },
      ],
    });
    await seedTurnWithTokens(db, {
      userId,
      clientCaptureId: "conv-detail-t2",
      previousClientCaptureId: convId,
      question: "Add milk too",
      answer: "Added milk to your list.",
      createdAt: "2026-12-20T10:05:00.000Z",
      promptTokens: 80,
      outputTokens: 40,
      responseJson: JSON.stringify({
        outcome: "stopped",
        confirmed_action_count: 1,
      }),
    });
    await seedTurnWithTokens(db, {
      userId,
      clientCaptureId: "conv-detail-t3",
      previousClientCaptureId: convId,
      question: "Check balance",
      answer: "Zero output test.",
      createdAt: "2026-12-20T10:10:00.000Z",
      promptTokens: 50,
      outputTokens: 0,
    });

    const apiDetail = (await (await apiReq(`/v1/conversations/${convId}`)).json()) as ConversationDetail;
    expect(apiDetail.input_tokens).toBe(250);
    expect(apiDetail.output_tokens).toBe(40);
    expect(apiDetail.total_tokens).toBe(290);
    expect(apiDetail.turn_count).toBe(3);
    expect(apiDetail.input_turn_count).toBe(3);
    expect(apiDetail.output_turn_count).toBe(2);

    const res = await webReq(`/setup/history/${convId}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    // Transcript active by default
    expect(html).toMatch(/class="tab-link is-active"[^>]*aria-current="page">Transcript<\/a>/);
    expect(html).toContain(">Tokens</a>");
    // Totals match API exactly without noisy coverage disclosures
    expect(html).toContain(">250<");
    expect(html).toContain(">40<");
    expect(html).toContain(">290<");
    expect(html).not.toContain("token-coverage-note");
    expect(html).not.toContain("Input: 3/3 turns · Output: 2/3 turns");
    // Per-turn counts beside each turn, distinguishing missing — vs explicit 0
    expect(html).toContain("In 120");
    expect(html).toContain("Out —");
    expect(html).toContain("In 80");
    expect(html).toContain("Out 40");
    expect(html).toContain("In 50");
    expect(html).toContain("Out 0");
    // Existing actions, sources, stopped state, and deletion preserved
    expect(html).toContain("Searched the web · 3 sources");
    expect(html).toContain("Added lunch at noon");
    expect(html).toContain("You stopped this response.");
    expect(html).not.toContain("Added milk to your list.");
    expect(html).toContain("1 action completed before stop");
    expect(html).toContain(`/setup/history/${convId}/delete`);

    // Invalid tab / series return 400
    expect((await webReq(`/setup/history/${convId}?tab=invalid`)).status).toBe(400);
    expect((await webReq(`/setup/history/${convId}?series=invalid`)).status).toBe(400);
  });

  it("renders Tokens tab chronologically with stable client_capture_id links even for identical timestamps and repeated questions", async () => {
    const convId = "same-ts-conv";
    const id1 = "turn-alpha";
    const id2 = "turn-beta";
    const id3 = 'turn<xss>"&\'gamma';
    const sameTs = "2026-12-20T10:00:00.000Z";

    await seedTurnWithTokens(db, {
      userId,
      clientCaptureId: convId,
      question: "What time is it?",
      answer: "First reply",
      createdAt: sameTs,
      promptTokens: 100,
      outputTokens: 20,
    });
    await seedTurnWithTokens(db, {
      userId,
      clientCaptureId: id1,
      previousClientCaptureId: convId,
      question: "What time is it?",
      answer: "Second reply",
      createdAt: sameTs,
      promptTokens: 200,
      outputTokens: 50,
    });
    await seedTurnWithTokens(db, {
      userId,
      clientCaptureId: id2,
      previousClientCaptureId: convId,
      question: "What time is it?",
      answer: "Third reply",
      createdAt: sameTs,
      promptTokens: null,
      outputTokens: 75,
    });
    await seedTurnWithTokens(db, {
      userId,
      clientCaptureId: id3,
      previousClientCaptureId: convId,
      question: "What time is it?",
      answer: '<script>alert("xss")</script>',
      createdAt: sameTs,
      promptTokens: 300,
      outputTokens: 0,
    });

    const tokensRes = await webReq(`/setup/history/${convId}?tab=tokens&series=input`);
    expect(tokensRes.status).toBe(200);
    const tokensHtml = await tokensRes.text();
    expect(tokensHtml).toMatch(/class="tab-link is-active"[^>]*aria-current="page">Tokens<\/a>/);
    expect(tokensHtml).toContain('data-series="input"');
    expect(tokensHtml).toContain('class="token-series-btn is-active" data-series-option="input" aria-current="true">Input</a>');
    expect(tokensHtml).toContain('class="token-chart-scroll"');
    expect(tokensHtml).not.toContain("token-bar-tooltip");
    expect(tokensHtml).toContain('class="token-turn-row"');
    expect(tokensHtml).toMatch(/<a class="token-turn-row" href="[^"]+" data-preserve-series>/);
    expect(tokensHtml).toMatch(/<a\s+class="token-bar-link[^"]*"[\s\S]*?data-preserve-series/);
    expect(tokensHtml).toContain("token-swatch-input");
    expect(tokensHtml).toContain("token-swatch-output");
    expect(tokensHtml).toContain("Missing (—)");

    // Exact XSS safety: raw capture ID / answer never interpolated unescaped
    expect(tokensHtml).not.toContain('turn<xss>"&\'gamma');
    expect(tokensHtml).not.toContain('<script>alert("xss")</script>');

    // Chronological bar order matches getConversation ORDER BY (created_at, client_capture_id)
    const domId1 = buildTurnDomId(id1);
    const domId2 = buildTurnDomId(id2);
    const domId3 = buildTurnDomId(id3);
    const expectedHref2 = `/setup/history/${convId}?tab=transcript&amp;series=input&amp;turn=${encodeURIComponent(id2)}#${domId2}`;
    const expectedParams3 = new URLSearchParams({
      tab: "transcript",
      series: "input",
      turn: id3,
    }).toString();
    const expectedHref3 = `/setup/history/${convId}?${expectedParams3.replace(/&/g, "&amp;")}#${domId3}`;
    expect(tokensHtml).toContain(`href="${expectedHref2}"`);
    expect(tokensHtml).toContain(`href="${expectedHref3}"`);
    expect(tokensHtml).toContain(`#${domId1}`);
    expect(domId1).not.toBe(domId2);
    expect(domId2).not.toBe(domId3);

    // Navigating to Transcript with ?turn=<id3> highlights ONLY turn matching id3
    const transcriptRes = await webReq(
      `/setup/history/${convId}?tab=transcript&turn=${encodeURIComponent(id3)}`,
    );
    expect(transcriptRes.status).toBe(200);
    const transcriptHtml = await transcriptRes.text();
    const highlightedMatches = transcriptHtml.match(/class="card turn-card is-highlighted"/g) ?? [];
    expect(highlightedMatches).toHaveLength(1);
    expect(transcriptHtml).toContain(`class="card turn-card is-highlighted" id="${domId3}"`);
    expect(transcriptHtml).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(transcriptHtml).not.toContain('<script>alert("xss")</script>');
  });

  it("renders long threads with scrollable bar container and zero inline event handlers", () => {
    const turns = Array.from({ length: 30 }, (_, i) => ({
      client_capture_id: `long-${i + 1}`,
      question: `Question ${i + 1}`,
      answer: `Answer ${i + 1}`,
      created_at: `2026-12-20T10:${String(i).padStart(2, "0")}:00.000Z`,
      actions: [],
      input_tokens: (i + 1) * 10,
      output_tokens: (i + 1) * 5,
    }));
    const summary: TokenUsageSummary = {
      input_tokens: 4650,
      output_tokens: 2325,
      total_tokens: 6975,
      turn_count: 30,
      input_turn_count: 30,
      output_turn_count: 30,
    };
    const html = renderHistoryDetailHtml({
      nav: { signedIn: true, userLabel: "alice", csrfToken: "csrf", activeTab: "history" },
      conversationId: "long-conv",
      title: "Long conversation",
      turns,
      summary,
      activeTab: "tokens",
    });
    expect(html.match(/class="token-bar-item"/g)).toHaveLength(30);
    expect(html).toContain('class="token-chart-scroll"');
    expect(html).toContain("4,650");
    expect(html).toContain("2,325");
    expect(html).toContain("6,975");
    expect(html).not.toMatch(/\sonclick=/i);
    expect(html).not.toMatch(/\sonfocus=/i);
    expect(html).not.toMatch(/\sonhover=/i);
  });

  it("preserves MCP actions and write_outcome_unknown warning alongside token badges", () => {
    const html = renderHistoryDetailHtml({
      nav: { signedIn: true, userLabel: "alice", csrfToken: "csrf", activeTab: "history" },
      conversationId: "mcp-warn-conv",
      title: "MCP warning check",
      turns: [
        {
          client_capture_id: "mcp-turn-1",
          question: "Create calendar event",
          answer: null,
          created_at: "2026-12-26T10:00:00.000Z",
          actions: [],
          mcp_actions: [
            {
              invocationId: "inv-1",
              connectionId: "conn-gcal",
              connectionName: "Google Calendar",
              toolName: "create_event",
              summary: "Timed out waiting for response",
              isReadOnly: false,
              isError: true,
              truncated: false,
              undoAvailable: false,
            },
          ],
          error: "write_outcome_unknown",
          connection_name: "Google Calendar",
          tool_name: "create_event",
          input_tokens: 180,
          output_tokens: 0,
        },
      ],
    });
    expect(html).toContain("In 180");
    expect(html).toContain("Out 0");
    expect(html).toContain("Google Calendar · Failed");
    expect(html).toContain("create_event");
    expect(html).toContain("Timed out waiting for response");
    expect(html).toContain("Outcome unknown; check the integration before retrying");
    expect(html).toContain('role="alert"');
  });
});
