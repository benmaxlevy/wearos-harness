import type {
  TokenSeriesFilter,
  UsageBucket,
  UsageGroupBy,
  UsagePresetRange,
  UsageResponse,
} from "../types/history";
import { diffDaysInclusive, parseDateKeyToUtcMs } from "../usage";
import { escapeHtml, formatTimestampHtml, renderPageShell, type PageNavContext } from "./layout";
import {
  computeMaxMetric,
  computePageMaxTotal,
  formatCompactRowCoverage,
  formatCoverageLabel,
  formatTokenCount,
  isPartialCoverage,
  renderCompactTokenBarHtml,
  renderTokenBarChartHtml,
  renderTokenLegendHtml,
  renderTokenSeriesFilterHtml,
  renderTokenSummaryStripHtml,
  TOKEN_CHART_SCRIPT,
  type TokenChartBar,
} from "./tokenChart";

export type UsageQueryState = {
  presetRange: UsagePresetRange | null;
  start: string;
  end: string;
  rangeDays: number;
  timeZone: string;
  explicitTimeZone: boolean;
  groupBy: UsageGroupBy;
  series: TokenSeriesFilter;
  bucketStart?: string;
  cursor?: string;
  tzAuto?: boolean;
};

const ALLOWED_RETURN_TO_PARAMS = new Set([
  "range",
  "start",
  "end",
  "time_zone",
  "group_by",
  "bucket_start",
  "series",
  "cursor",
  "tz_auto",
]);

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Strictly validates a `return_to` target so only same-origin `/setup/usage`
 * URLs with allowlisted query parameters are ever accepted for back-links.
 */
export function validateUsageReturnTo(raw: string | undefined): string | null {
  if (!raw || raw.length > 1024) return null;
  if (raw !== "/setup/usage" && !raw.startsWith("/setup/usage?")) return null;
  if (raw.includes("\\") || raw.includes("#") || CONTROL_CHAR_RE.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw, "https://example.invalid");
  } catch {
    return null;
  }
  if (parsed.origin !== "https://example.invalid") return null;
  if (parsed.pathname !== "/setup/usage") return null;
  if (parsed.hash !== "") return null;

  const clean = new URLSearchParams();
  for (const [key, value] of parsed.searchParams.entries()) {
    if (ALLOWED_RETURN_TO_PARAMS.has(key)) {
      clean.set(key, value);
    }
  }
  const qs = clean.toString();
  return qs ? `/setup/usage?${qs}` : "/setup/usage";
}

/** Builds a `/setup/usage` href preserving active range, time zone, grouping, series, and optional bucket/cursor. */
export function buildUsageHref(
  state: UsageQueryState,
  overrides: Partial<{
    presetRange: UsagePresetRange | null;
    start: string;
    end: string;
    timeZone: string;
    explicitTimeZone: boolean;
    groupBy: UsageGroupBy;
    series: TokenSeriesFilter;
    bucketStart: string | null;
    cursor: string | null;
    tzAuto: boolean;
  }> = {},
): string {
  const presetRange =
    overrides.presetRange !== undefined ? overrides.presetRange : state.presetRange;
  const start = overrides.start ?? state.start;
  const end = overrides.end ?? state.end;
  const timeZone = overrides.timeZone ?? state.timeZone;
  const explicitTimeZone = overrides.explicitTimeZone ?? state.explicitTimeZone;
  const groupBy = overrides.groupBy ?? state.groupBy;
  const series = overrides.series ?? state.series;
  const bucketStart =
    overrides.bucketStart !== undefined
      ? overrides.bucketStart ?? undefined
      : state.bucketStart;
  const cursor =
    overrides.cursor !== undefined ? overrides.cursor ?? undefined : state.cursor;
  const tzAuto = overrides.tzAuto !== undefined ? overrides.tzAuto : state.tzAuto;

  const params = new URLSearchParams();
  if (presetRange !== null) {
    params.set("range", String(presetRange));
  } else {
    params.set("start", start);
    params.set("end", end);
  }
  if (timeZone !== "UTC" || explicitTimeZone) {
    params.set("time_zone", timeZone);
  }
  if (groupBy !== "day") {
    params.set("group_by", groupBy);
  }
  if (series !== "all") {
    params.set("series", series);
  }
  if (bucketStart) {
    params.set("bucket_start", bucketStart);
    if (cursor) {
      params.set("cursor", cursor);
    }
  }
  if (tzAuto) {
    params.set("tz_auto", "1");
  }
  const qs = params.toString();
  return qs ? `/setup/usage?${qs}` : "/setup/usage";
}

const UTC_SHORT_MONTH_DAY = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const UTC_DAY_ONLY = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  timeZone: "UTC",
});
const UTC_WEEKDAY_SHORT = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  timeZone: "UTC",
});
const UTC_FULL_DATE = new Intl.DateTimeFormat("en-US", {
  month: "long",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const UTC_MONTH_DAY_YEAR = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

function formatDateKey(dateKey: string, formatter: Intl.DateTimeFormat): string {
  const ms = parseDateKeyToUtcMs(dateKey);
  if (!Number.isFinite(ms)) return dateKey;
  return formatter.format(new Date(ms));
}

function formatBucketTitle(bucket: UsageBucket, groupBy: UsageGroupBy): string {
  if (groupBy === "day" || bucket.start === bucket.end) {
    return formatDateKey(bucket.start, UTC_FULL_DATE);
  }
  const startYear = bucket.start.slice(0, 4);
  const endYear = bucket.end.slice(0, 4);
  if (startYear !== endYear) {
    return `Week ${formatDateKey(bucket.start, UTC_MONTH_DAY_YEAR)} – ${formatDateKey(bucket.end, UTC_MONTH_DAY_YEAR)}`;
  }
  return `Week ${formatDateKey(bucket.start, UTC_SHORT_MONTH_DAY)} – ${formatDateKey(bucket.end, UTC_MONTH_DAY_YEAR)}`;
}

function formatPeriodLabel(start: string, end: string, rangeDays: number, groupBy: UsageGroupBy): string {
  const dayWord = rangeDays === 1 ? "day" : "days";
  const groupLabel = groupBy === "week" ? "weekly" : "daily";
  return `${formatDateKey(start, UTC_MONTH_DAY_YEAR)} – ${formatDateKey(end, UTC_MONTH_DAY_YEAR)} (${rangeDays} ${dayWord}, ${groupLabel})`;
}

/**
 * Progressive-enhancement script that detects the viewer's IANA time zone when
 * `time_zone` is not yet specified in the URL, redirecting once with `tz_auto=1`.
 */
export const USAGE_TZ_SCRIPT = String.raw`(() => {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has('time_zone') || url.searchParams.get('tz_auto') === '1') return;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!tz || tz === 'UTC' || tz === 'Etc/UTC') return;
    url.searchParams.set('time_zone', tz);
    url.searchParams.set('tz_auto', '1');
    window.location.replace(url.pathname + url.search + url.hash);
  } catch {}
})();`;

/** Content-Security-Policy SHA-256 hash of `USAGE_TZ_SCRIPT`. */
export const USAGE_TZ_SCRIPT_CSP_HASH = "'sha256-8YdMS2xuhejpztlwlLj1Sj5pQYnRzRCZIEiv/M40Ols='";

function buildChartBars(
  report: UsageResponse,
  state: UsageQueryState,
): TokenChartBar[] {
  const multiYear = report.start.slice(0, 4) !== report.end.slice(0, 4);
  return report.buckets.map((bucket) => {
    const label = formatDateKey(bucket.start, UTC_SHORT_MONTH_DAY);
    const spanDays = diffDaysInclusive(bucket.start, bucket.end);
    let sublabel: string;
    if (state.groupBy === "day") {
      sublabel = multiYear && bucket.start.endsWith("-01-01")
        ? bucket.start.slice(0, 4)
        : formatDateKey(bucket.start, UTC_WEEKDAY_SHORT);
    } else if (bucket.start === bucket.end) {
      sublabel = "1d";
    } else if (bucket.start.slice(0, 7) === bucket.end.slice(0, 7)) {
      sublabel = `–${formatDateKey(bucket.end, UTC_DAY_ONLY)}${spanDays < 7 ? ` (${spanDays}d)` : ""}`;
    } else {
      sublabel = `–${formatDateKey(bucket.end, UTC_SHORT_MONTH_DAY)}${spanDays < 7 ? ` (${spanDays}d)` : ""}`;
    }

    const inputDisplay = formatTokenCount(bucket.input_tokens);
    const outputDisplay = formatTokenCount(bucket.output_tokens);
    const totalDisplay = formatTokenCount(bucket.total_tokens);
    const coverage = formatCoverageLabel(bucket);
    const metaParts: string[] = [];
    if (bucket.turn_count === 0) {
      metaParts.push("No conversations");
    } else {
      metaParts.push(bucket.turn_count === 1 ? "1 turn" : `${bucket.turn_count} turns`);
      if (coverage) metaParts.push(coverage);
    }
    if (state.groupBy === "week" && spanDays < 7) {
      metaParts.push(`Partial week (${spanDays} ${spanDays === 1 ? "day" : "days"})`);
    }
    const metaText = metaParts.join(" · ");
    const title = formatBucketTitle(bucket, state.groupBy);
    const accessibleLabel = `${title}: Input ${inputDisplay} tokens, Output ${outputDisplay} tokens, Total ${totalDisplay} tokens (${metaText}). Select to view contributing conversations.`;
    const href = buildUsageHref(state, { bucketStart: bucket.start, cursor: null });

    return {
      id: `bucket-${bucket.start}`,
      label,
      sublabel,
      accessibleLabel,
      href,
      inputTokens: bucket.input_tokens,
      outputTokens: bucket.output_tokens,
      totalTokens: bucket.total_tokens,
      metaText,
      isSelected: state.bucketStart === bucket.start,
      isPartial: isPartialCoverage(bucket),
    };
  });
}

function renderBucketDrilldownHtml(input: {
  report: UsageResponse;
  state: UsageQueryState;
}): string {
  const { report, state } = input;
  if (!state.bucketStart || !report.conversations) {
    return `<section class="card usage-bucket-placeholder" aria-label="Contributing conversations">
      <p class="muted">Select a bar in the chart above to inspect the conversations that contributed to that ${state.groupBy === "week" ? "week" : "day"}.</p>
    </section>`;
  }

  const bucket = report.buckets.find((b) => b.start === state.bucketStart);
  const bucketTitle = bucket
    ? formatBucketTitle(bucket, state.groupBy)
    : state.bucketStart;
  const bucketDays = bucket ? diffDaysInclusive(bucket.start, bucket.end) : 1;
  const partialWeekNote =
    state.groupBy === "week" && bucketDays < 7
      ? `Partial week (${bucketDays} ${bucketDays === 1 ? "day" : "days"})`
      : undefined;

  const clearHref = buildUsageHref(state, { bucketStart: null, cursor: null });
  const returnToHref = buildUsageHref(state);

  const rows = report.conversations;
  const pageMaxTotal = computePageMaxTotal(rows);
  const pageMaxInput = computeMaxMetric(rows, (row) => row.input_tokens);
  const pageMaxOutput = computeMaxMetric(rows, (row) => row.output_tokens);

  const rowsHtml = rows
    .map((row) => {
      const coverageNote = formatCompactRowCoverage(row);
      const inputLabel = formatTokenCount(row.input_tokens);
      const outputLabel = formatTokenCount(row.output_tokens);
      const totalLabel = formatTokenCount(row.total_tokens);
      const barAria = `Input ${inputLabel}, Output ${outputLabel}, Total ${totalLabel} tokens${coverageNote ? ` (${coverageNote})` : ""}`;
      const detailParams = new URLSearchParams({ tab: "transcript" });
      if (state.series !== "all") {
        detailParams.set("series", state.series);
      }
      detailParams.set("return_to", returnToHref);
      const detailHref = `/setup/history/${encodeURIComponent(row.conversation_id)}?${detailParams.toString()}`;

      return `<a class="history-row usage-conv-row" href="${escapeHtml(detailHref)}" data-preserve-series data-sync-return-to-series>
        <div class="history-row-main">
          <strong class="history-row-title">${escapeHtml(row.title || "Conversation")}</strong>
          ${coverageNote ? `<span class="history-partial-tag">${escapeHtml(coverageNote)}</span>` : ""}
        </div>
        <div class="history-row-tokens">
          <div class="history-token-counts">
            <span class="history-token-count history-token-count-input${row.input_tokens === null ? " is-missing" : ""}" aria-label="Input tokens: ${escapeHtml(inputLabel)}"><span class="token-swatch token-swatch-input" aria-hidden="true"></span>In ${escapeHtml(inputLabel)}</span>
            <span class="history-token-count history-token-count-output${row.output_tokens === null ? " is-missing" : ""}" aria-label="Output tokens: ${escapeHtml(outputLabel)}"><span class="token-swatch token-swatch-output" aria-hidden="true"></span>Out ${escapeHtml(outputLabel)}</span>
          </div>
          ${renderCompactTokenBarHtml({
            inputTokens: row.input_tokens,
            outputTokens: row.output_tokens,
            maxTotal: pageMaxTotal,
            maxInput: pageMaxInput,
            maxOutput: pageMaxOutput,
            label: barAria,
          })}
        </div>
        ${formatTimestampHtml(row.updated_at)}
        <span class="history-row-arrow" aria-hidden="true">→</span>
      </a>`;
    })
    .join("");

  const emptyBucketHtml = `<p class="muted usage-empty-bucket">No conversations contributed to ${escapeHtml(bucketTitle)}.</p>`;

  const prevLink = state.cursor
    ? `<a class="btn btn-ghost" data-preserve-series href="${escapeHtml(buildUsageHref(state, { cursor: null }))}">← First page</a>`
    : "";
  const nextLink = report.next_cursor
    ? `<a class="btn btn-secondary" data-preserve-series href="${escapeHtml(buildUsageHref(state, { cursor: report.next_cursor }))}">Next page →</a>`
    : "";
  const paginationClass =
    prevLink && nextLink ? "pagination pagination-split" : "pagination";
  const pagination =
    prevLink || nextLink
      ? `<div class="${paginationClass}">${prevLink}${nextLink}</div>`
      : "";

  const bucketSummaryHtml = bucket
    ? renderTokenSummaryStripHtml({
        summary: {
          input_tokens: bucket.input_tokens,
          output_tokens: bucket.output_tokens,
          total_tokens: bucket.total_tokens,
          turn_count: bucket.turn_count,
          input_turn_count: bucket.input_turn_count,
          output_turn_count: bucket.output_turn_count,
        },
        showTurnCount: true,
        ...(partialWeekNote ? { extraNote: partialWeekNote } : {}),
      })
    : "";

  return `<section class="card usage-bucket-panel" id="usage-bucket-detail" aria-label="Contributing conversations for ${escapeHtml(bucketTitle)}">
    <div class="card-header">
      <div>
        <h2>${escapeHtml(bucketTitle)}</h2>
        <p class="subtitle">Contributing conversations scoped to this ${state.groupBy === "week" ? "week" : "day"}.</p>
      </div>
      <a href="${escapeHtml(clearHref)}" class="btn btn-ghost btn-sm" data-preserve-series>Clear selection</a>
    </div>
    ${bucketSummaryHtml}
    ${rows.length > 0 ? `<div class="history-list usage-conv-list">${rowsHtml}</div>` : emptyBucketHtml}
    ${pagination}
  </section>`;
}

/** Renders the `/setup/usage` dashboard page. */
export function renderUsagePageHtml(input: {
  nav: PageNavContext;
  state: UsageQueryState;
  report: UsageResponse;
}): string {
  const { state, report } = input;
  const presets: readonly UsagePresetRange[] = [7, 30, 90];
  const presetLinks = presets
    .map((days) => {
      const active = state.presetRange === days;
      const href = buildUsageHref(state, {
        presetRange: days,
        bucketStart: null,
        cursor: null,
      });
      return `<a href="${escapeHtml(href)}" class="segmented-btn${active ? " is-active" : ""}" data-preserve-series${active ? ' aria-current="true"' : ""}>${days}d</a>`;
    })
    .join("");

  const dayActive = state.groupBy === "day";
  const weekActive = state.groupBy === "week";
  const groupLinks = `
    <a href="${escapeHtml(buildUsageHref(state, { groupBy: "day", bucketStart: null, cursor: null }))}" class="segmented-btn${dayActive ? " is-active" : ""}" data-preserve-series${dayActive ? ' aria-current="true"' : ""}>Daily</a>
    <a href="${escapeHtml(buildUsageHref(state, { groupBy: "week", bucketStart: null, cursor: null }))}" class="segmented-btn${weekActive ? " is-active" : ""}" data-preserve-series${weekActive ? ' aria-current="true"' : ""}>Weekly</a>`;

  const weeklyTipHtml =
    state.rangeDays > 45 && state.groupBy === "day"
      ? `<p class="usage-hint">Viewing ${state.rangeDays} days daily. <a href="${escapeHtml(buildUsageHref(state, { groupBy: "week", bucketStart: null, cursor: null }))}" data-preserve-series>Switch to weekly grouping</a> for a wider overview.</p>`
      : "";

  const emptyRangeHtml =
    report.summary.turn_count === 0
      ? `<div class="notice notice-info usage-empty-range" role="status">No conversations recorded in this period.</div>`
      : "";

  const bars = buildChartBars(report, state);
  const periodLabel = formatPeriodLabel(report.start, report.end, state.rangeDays, state.groupBy);

  return renderPageShell({
    title: "Usage · Wear OS Capture",
    nav: input.nav,
    body: `
      <div class="usage-page-root" data-token-chart-root data-series="${state.series}">
        <div class="page-header">
          <div>
            <h1>Usage by date</h1>
            <p class="subtitle">Input and output token totals across your conversations.</p>
          </div>
          <span class="usage-tz-badge">Time zone: ${escapeHtml(state.timeZone)}</span>
        </div>

        <section class="card usage-controls-card" aria-label="Usage date range and grouping controls">
          <div class="usage-controls-row">
            <div class="usage-control-group">
              <span class="usage-control-label">Range</span>
              <nav class="segmented-nav" aria-label="Preset date ranges">${presetLinks}</nav>
            </div>
            <div class="usage-control-group">
              <span class="usage-control-label">Group by</span>
              <nav class="segmented-nav" aria-label="Grouping interval">${groupLinks}</nav>
            </div>
          </div>

          <form method="get" action="/setup/usage" class="usage-custom-form" aria-label="Custom date range">
            <label class="field usage-date-field">
              <span>Start date</span>
              <input type="date" name="start" value="${escapeHtml(state.start)}" required />
            </label>
            <label class="field usage-date-field">
              <span>End date</span>
              <input type="date" name="end" value="${escapeHtml(state.end)}" required />
            </label>
            <label class="field usage-group-field">
              <span>Grouping</span>
              <select name="group_by">
                <option value="day"${dayActive ? " selected" : ""}>Daily</option>
                <option value="week"${weekActive ? " selected" : ""}>Weekly</option>
              </select>
            </label>
            <input type="hidden" name="time_zone" value="${escapeHtml(state.timeZone)}" />
            ${state.tzAuto ? '<input type="hidden" name="tz_auto" value="1" />' : ""}
            <input type="hidden" name="series" value="${escapeHtml(state.series)}" data-preserve-series-input${state.series === "all" ? " disabled" : ""} />
            <button type="submit" class="btn btn-secondary usage-apply-btn">Apply range</button>
          </form>
          ${weeklyTipHtml}
        </section>

        ${renderTokenSummaryStripHtml({
          summary: report.summary,
          showTurnCount: true,
          extraNote: periodLabel,
        })}

        ${emptyRangeHtml}

        <section class="card token-chart-card" aria-label="Token usage chart">
          <div class="token-chart-header">
            ${renderTokenSeriesFilterHtml({
              activeSeries: state.series,
              label: "Filter usage token chart",
              hrefForSeries: (nextSeries) =>
                buildUsageHref(state, { series: nextSeries }),
            })}
            ${renderTokenLegendHtml(state.series)}
          </div>
          ${renderTokenBarChartHtml({
            id: "usage-date-token-chart",
            ariaLabel: `${state.groupBy === "week" ? "Weekly" : "Daily"} token usage chart`,
            bars,
            activeSeries: state.series,
            emptyMessage: "No dates to display.",
          })}
        </section>

        ${renderBucketDrilldownHtml({ report, state })}
      </div>
      <script>${USAGE_TZ_SCRIPT}</script>
      <script>${TOKEN_CHART_SCRIPT}</script>
    `,
  });
}
