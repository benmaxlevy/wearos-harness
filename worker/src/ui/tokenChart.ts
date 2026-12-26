import type { TokenSeriesFilter, TokenUsageSummary } from "../types/history";
import { escapeHtml } from "./layout";

export type TokenChartBar = {
  id: string;
  label: string;
  sublabel?: string;
  accessibleLabel: string;
  href: string;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  metaText?: string;
  isSelected?: boolean;
  isPartial?: boolean;
};

export type BarPercentages = {
  inputPct: number;
  outputPct: number;
  totalPct: number;
  inputOnlyPct: number;
  outputOnlyPct: number;
};

/** Formats a token count, distinguishing missing (`—`) from explicit zero (`0`). */
export function formatTokenCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US");
}

/** Returns true when a summary has saved turns missing either input or output counts. */
export function isPartialCoverage(
  summary: Pick<TokenUsageSummary, "turn_count" | "input_turn_count" | "output_turn_count">,
): boolean {
  return (
    summary.turn_count > 0 &&
    (summary.input_turn_count < summary.turn_count || summary.output_turn_count < summary.turn_count)
  );
}

/** Builds a human-readable partial coverage note, or null when all turns are fully reported or empty. */
export function formatCoverageLabel(
  summary: Pick<TokenUsageSummary, "turn_count" | "input_turn_count" | "output_turn_count">,
): string | null {
  if (summary.turn_count === 0) return null;
  if (!isPartialCoverage(summary)) return null;
  const turnWord = summary.turn_count === 1 ? "turn" : "turns";
  if (summary.input_turn_count === 0 && summary.output_turn_count === 0) {
    return summary.turn_count === 1
      ? "Token counts unavailable for 1 turn"
      : `Token counts unavailable for all ${summary.turn_count} turns`;
  }
  if (summary.input_turn_count === summary.output_turn_count) {
    return `${summary.input_turn_count} of ${summary.turn_count} ${turnWord} reported`;
  }
  return `Input: ${summary.input_turn_count}/${summary.turn_count} ${turnWord} · Output: ${summary.output_turn_count}/${summary.turn_count} ${turnWord}`;
}

/** Builds a compact row-level partial coverage label for list views, or null when complete. */
export function formatCompactRowCoverage(row: Partial<TokenUsageSummary>): string | null {
  if (
    row.turn_count === undefined ||
    row.input_turn_count === undefined ||
    row.output_turn_count === undefined ||
    !isPartialCoverage({
      turn_count: row.turn_count,
      input_turn_count: row.input_turn_count,
      output_turn_count: row.output_turn_count,
    })
  ) {
    return null;
  }
  if (row.input_turn_count === 0 && row.output_turn_count === 0) {
    return "No token data";
  }
  if (row.input_turn_count === row.output_turn_count) {
    return `${row.input_turn_count}/${row.turn_count} turns reported`;
  }
  return `In ${row.input_turn_count}/${row.turn_count} · Out ${row.output_turn_count}/${row.turn_count}`;
}

/** Returns the largest finite positive combined token total in a list, or `0` if none exist. */
export function computePageMaxTotal(
  rows: readonly { total_tokens?: number | null | undefined }[],
): number {
  let max = 0;
  for (const row of rows) {
    const val = row.total_tokens;
    if (typeof val === "number" && Number.isFinite(val) && val > max) {
      max = val;
    }
  }
  return max;
}

/** Returns the largest finite positive value for a numeric field extractor, or `0`. */
export function computeMaxMetric<T>(
  items: readonly T[],
  getValue: (item: T) => number | null | undefined,
): number {
  let max = 0;
  for (const item of items) {
    const val = getValue(item);
    if (typeof val === "number" && Number.isFinite(val) && val > max) {
      max = val;
    }
  }
  return max;
}

function pct(value: number | null | undefined, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || max <= 0) {
    return 0;
  }
  const raw = Math.min(100, (value / max) * 100);
  return Math.round(raw * 100) / 100;
}

/** Computes stacked and single-series bar percentages without divide-by-zero or NaN. */
export function computeBarPercentages(input: {
  inputTokens: number | null | undefined;
  outputTokens: number | null | undefined;
  maxTotal: number;
  maxInput?: number;
  maxOutput?: number;
}): BarPercentages {
  const inputPct = pct(input.inputTokens, input.maxTotal);
  const outputPct = pct(input.outputTokens, input.maxTotal);
  const totalPct = Math.min(100, Math.round((inputPct + outputPct) * 100) / 100);
  const inputOnlyPct = pct(input.inputTokens, input.maxInput ?? input.maxTotal);
  const outputOnlyPct = pct(input.outputTokens, input.maxOutput ?? input.maxTotal);
  return { inputPct, outputPct, totalPct, inputOnlyPct, outputOnlyPct };
}

/** Computes combined total for a single turn/item, returning null only when both fields are missing. */
export function computeCombinedTokens(
  inputTokens: number | null | undefined,
  outputTokens: number | null | undefined,
): number | null {
  const hasInput = typeof inputTokens === "number" && Number.isFinite(inputTokens);
  const hasOutput = typeof outputTokens === "number" && Number.isFinite(outputTokens);
  if (!hasInput && !hasOutput) return null;
  return (hasInput ? inputTokens : 0) + (hasOutput ? outputTokens : 0);
}

/** Classifies a token value pair as missing, explicit zero, or positive reported data. */
export function classifyTokenState(
  inputTokens: number | null | undefined,
  outputTokens: number | null | undefined,
): "missing" | "zero" | "value" {
  const total = computeCombinedTokens(inputTokens, outputTokens);
  if (total === null) return "missing";
  if (total === 0) return "zero";
  return "value";
}

/** Produces a deterministic, collision-free, HTML/CSS-safe DOM id for a turn capture ID. */
export function buildTurnDomId(clientCaptureId: string): string {
  const bytes = new TextEncoder().encode(clientCaptureId);
  let out = "turn-";
  for (const byte of bytes) {
    if (
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2d
    ) {
      out += String.fromCharCode(byte);
    } else if (byte === 0x5f) {
      out += "__";
    } else {
      out += `_${byte.toString(16).padStart(2, "0")}`;
    }
  }
  return out;
}

/** Validates an optional `series` query parameter (`all` | `input` | `output`). */
export function parseSeriesFilter(raw: string | undefined): TokenSeriesFilter | null {
  if (raw === undefined || raw === "all") return "all";
  if (raw === "input" || raw === "output") return raw;
  return null;
}

/** Renders the accessible color-and-shape legend shared across History and Usage charts. */
export function renderTokenLegendHtml(activeSeries: TokenSeriesFilter = "all"): string {
  return `<div class="token-legend" role="note" aria-label="Token chart legend" data-series="${activeSeries}">
    <span class="token-legend-item token-legend-input"><span class="token-swatch token-swatch-input" aria-hidden="true"></span>Input</span>
    <span class="token-legend-item token-legend-output"><span class="token-swatch token-swatch-output" aria-hidden="true"></span>Output</span>
    <span class="token-legend-item token-legend-missing"><span class="token-swatch token-swatch-missing" aria-hidden="true"></span>Missing (—)</span>
  </div>`;
}

/** Renders the accessible All / Input / Output segmented series filter control. */
export function renderTokenSeriesFilterHtml(input: {
  activeSeries: TokenSeriesFilter;
  hrefForSeries: (series: TokenSeriesFilter) => string;
  label?: string;
}): string {
  const options: Array<{ value: TokenSeriesFilter; label: string }> = [
    { value: "all", label: "All" },
    { value: "input", label: "Input" },
    { value: "output", label: "Output" },
  ];
  const links = options
    .map((option) => {
      const isActive = input.activeSeries === option.value;
      return `<a href="${escapeHtml(input.hrefForSeries(option.value))}" class="token-series-btn${isActive ? " is-active" : ""}" data-series-option="${option.value}"${isActive ? ' aria-current="true"' : ""}>${option.label}</a>`;
    })
    .join("");
  return `<nav class="token-series-filter" aria-label="${escapeHtml(input.label ?? "Token series filter")}">${links}</nav>`;
}

/** Renders a reusable summary strip of Input, Output, Total, and optional partial coverage status. */
export function renderTokenSummaryStripHtml(input: {
  summary: TokenUsageSummary;
  showTurnCount?: boolean;
  extraNote?: string;
}): string {
  const coverage = formatCoverageLabel(input.summary);
  const partial = isPartialCoverage(input.summary);
  const turnStat = input.showTurnCount
    ? `<div class="token-stat">
        <span class="token-stat-label">Turns</span>
        <span class="token-stat-value">${escapeHtml(input.summary.turn_count.toLocaleString("en-US"))}</span>
      </div>`
    : "";
  const noteParts = [coverage, input.extraNote].filter((v): v is string => Boolean(v));
  const noteHtml = noteParts.length
    ? `<p class="token-coverage-note${partial ? " is-partial" : ""}"${partial ? ' role="status"' : ""}>${escapeHtml(noteParts.join(" · "))}</p>`
    : "";

  return `<section class="token-summary-strip" aria-label="Token usage summary">
    <div class="token-summary-grid">
      <div class="token-stat token-stat-input">
        <span class="token-stat-label"><span class="token-swatch token-swatch-input" aria-hidden="true"></span>Input</span>
        <span class="token-stat-value" data-token-value="${input.summary.input_tokens === null ? "missing" : input.summary.input_tokens === 0 ? "zero" : "value"}">${escapeHtml(formatTokenCount(input.summary.input_tokens))}</span>
      </div>
      <div class="token-stat token-stat-output">
        <span class="token-stat-label"><span class="token-swatch token-swatch-output" aria-hidden="true"></span>Output</span>
        <span class="token-stat-value" data-token-value="${input.summary.output_tokens === null ? "missing" : input.summary.output_tokens === 0 ? "zero" : "value"}">${escapeHtml(formatTokenCount(input.summary.output_tokens))}</span>
      </div>
      <div class="token-stat token-stat-total">
        <span class="token-stat-label">Total</span>
        <span class="token-stat-value" data-token-value="${input.summary.total_tokens === null ? "missing" : input.summary.total_tokens === 0 ? "zero" : "value"}">${escapeHtml(formatTokenCount(input.summary.total_tokens))}</span>
      </div>
      ${turnStat}
    </div>
    ${noteHtml}
  </section>`;
}

/**
 * Renders a compact horizontal stacked bar suitable for conversation list rows
 * and usage bucket breakdown rows.
 */
export function renderCompactTokenBarHtml(input: {
  inputTokens: number | null | undefined;
  outputTokens: number | null | undefined;
  maxTotal: number;
  maxInput?: number;
  maxOutput?: number;
  label?: string;
}): string {
  const inputState = input.inputTokens === null || input.inputTokens === undefined ? "missing" : input.inputTokens === 0 ? "zero" : "value";
  const outputState = input.outputTokens === null || input.outputTokens === undefined ? "missing" : input.outputTokens === 0 ? "zero" : "value";
  const state = classifyTokenState(input.inputTokens, input.outputTokens);
  const total = computeCombinedTokens(input.inputTokens, input.outputTokens);
  const pcts = computeBarPercentages({
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    maxTotal: input.maxTotal,
    maxInput: input.maxInput,
    maxOutput: input.maxOutput,
  });
  const aria =
    input.label ??
    `Input ${formatTokenCount(input.inputTokens)}, Output ${formatTokenCount(input.outputTokens)}, Total ${formatTokenCount(total)} tokens`;
  const styleAttr = `--bar-input-pct:${pcts.inputPct}%;--bar-output-pct:${pcts.outputPct}%;--bar-input-only-pct:${pcts.inputOnlyPct}%;--bar-output-only-pct:${pcts.outputOnlyPct}%`;

  return `<div class="compact-token-bar" data-state="${state}" data-input-state="${inputState}" data-output-state="${outputState}" role="img" aria-label="${escapeHtml(aria)}" title="${escapeHtml(aria)}" style="${styleAttr}">
    <span class="compact-bar-segment compact-bar-input" aria-hidden="true"></span>
    <span class="compact-bar-segment compact-bar-output" aria-hidden="true"></span>
    <span class="compact-bar-zero" aria-hidden="true"></span>
    <span class="compact-bar-missing" aria-hidden="true"></span>
  </div>`;
}

/**
 * Renders a horizontally scrollable vertical stacked bar chart shared by
 * History's Tokens tab and WKR-077's Usage by date dashboard view.
 */
export function renderTokenBarChartHtml(input: {
  id: string;
  ariaLabel: string;
  bars: readonly TokenChartBar[];
  activeSeries?: TokenSeriesFilter;
  emptyMessage?: string;
  defaultReadout?: string;
}): string {
  const activeSeries = input.activeSeries ?? "all";
  if (input.bars.length === 0) {
    return `<div class="token-chart-empty muted">${escapeHtml(input.emptyMessage ?? "No token data to display.")}</div>`;
  }

  const maxTotal = computeMaxMetric(input.bars, (b) => b.totalTokens);
  const maxInput = computeMaxMetric(input.bars, (b) => b.inputTokens);
  const maxOutput = computeMaxMetric(input.bars, (b) => b.outputTokens);
  const hasAnyTotal = input.bars.some((b) => typeof b.totalTokens === "number" && Number.isFinite(b.totalTokens));
  const hasAnyInput = input.bars.some((b) => typeof b.inputTokens === "number" && Number.isFinite(b.inputTokens));
  const hasAnyOutput = input.bars.some((b) => typeof b.outputTokens === "number" && Number.isFinite(b.outputTokens));
  const scaleAllDisplay = hasAnyTotal ? formatTokenCount(maxTotal) : "—";
  const scaleInputDisplay = hasAnyInput ? formatTokenCount(maxInput) : "—";
  const scaleOutputDisplay = hasAnyOutput ? formatTokenCount(maxOutput) : "—";

  const barItems = input.bars
    .map((bar) => {
      const state = classifyTokenState(bar.inputTokens, bar.outputTokens);
      const inputState = bar.inputTokens === null ? "missing" : bar.inputTokens === 0 ? "zero" : "value";
      const outputState = bar.outputTokens === null ? "missing" : bar.outputTokens === 0 ? "zero" : "value";
      const pcts = computeBarPercentages({
        inputTokens: bar.inputTokens,
        outputTokens: bar.outputTokens,
        maxTotal,
        maxInput,
        maxOutput,
      });
      const styleAttr = `--bar-input-pct:${pcts.inputPct}%;--bar-output-pct:${pcts.outputPct}%;--bar-input-only-pct:${pcts.inputOnlyPct}%;--bar-output-only-pct:${pcts.outputOnlyPct}%`;
      const classes = [
        "token-bar-link",
        bar.isSelected ? "is-selected" : "",
        bar.isPartial ? "is-partial" : "",
      ]
        .filter(Boolean)
        .join(" ");

      const inputDisplay = formatTokenCount(bar.inputTokens);
      const outputDisplay = formatTokenCount(bar.outputTokens);
      const totalDisplay = formatTokenCount(bar.totalTokens);
      const sublabelHtml = bar.sublabel
        ? `<span class="token-bar-sublabel">${escapeHtml(bar.sublabel)}</span>`
        : "";

      return `<li class="token-bar-item">
        <a
          class="${classes}"
          href="${escapeHtml(bar.href)}"
          aria-label="${escapeHtml(bar.accessibleLabel)}"
          title="${escapeHtml(bar.accessibleLabel)}"
          data-bar-readout
          data-preserve-series
          data-bar-label="${escapeHtml(bar.label)}"
          data-bar-input="${escapeHtml(inputDisplay)}"
          data-bar-output="${escapeHtml(outputDisplay)}"
          data-bar-total="${escapeHtml(totalDisplay)}"
          data-bar-meta="${escapeHtml(bar.metaText ?? "")}"
          data-state="${state}"
          data-input-state="${inputState}"
          data-output-state="${outputState}"
          style="${styleAttr}"
        >
          <span class="token-bar-value token-bar-value-all" aria-hidden="true">${escapeHtml(totalDisplay)}</span>
          <span class="token-bar-value token-bar-value-input" aria-hidden="true">${escapeHtml(inputDisplay)}</span>
          <span class="token-bar-value token-bar-value-output" aria-hidden="true">${escapeHtml(outputDisplay)}</span>
          <span class="token-bar-track" aria-hidden="true">
            <span class="token-bar-stack">
              <span class="token-bar-seg token-bar-seg-output"></span>
              <span class="token-bar-seg token-bar-seg-input"></span>
            </span>
            <span class="token-bar-zero-tick"></span>
            <span class="token-bar-missing-tick"></span>
          </span>
          <span class="token-bar-label">${escapeHtml(bar.label)}</span>
          ${sublabelHtml}
        </a>
      </li>`;
    })
    .join("");

  const scaleNote =
    activeSeries === "input"
      ? `Scale max (input): ${scaleInputDisplay}`
      : activeSeries === "output"
        ? `Scale max (output): ${scaleOutputDisplay}`
        : `Scale max (total): ${scaleAllDisplay}`;

  const defaultReadout =
    input.defaultReadout ??
    "Hover, tap, or focus a bar for exact input and output counts.";

  return `<div class="token-chart-shell" id="${escapeHtml(input.id)}" data-series="${activeSeries}" data-scale-all="${escapeHtml(scaleAllDisplay)}" data-scale-input="${escapeHtml(scaleInputDisplay)}" data-scale-output="${escapeHtml(scaleOutputDisplay)}">
    <div class="token-chart-meta">
      <span class="token-chart-readout" data-chart-readout aria-live="polite">${escapeHtml(defaultReadout)}</span>
      <span class="token-chart-scale" data-chart-scale>${escapeHtml(scaleNote)}</span>
    </div>
    <div class="token-chart-scroll" role="region" aria-label="${escapeHtml(input.ariaLabel)}" tabindex="0">
      <ul class="token-chart-bars">${barItems}</ul>
    </div>
  </div>`;
}

/**
 * Progressive-enhancement script for shared token charts:
 * - Instant All / Input / Output series switching with URL sync (`replaceState`).
 * - Exact-value readout on hover, tap, and keyboard focus (never clipped by scroll).
 * - Two-tap inspect-then-navigate on touch pointers; immediate click/Enter on mouse/keyboard.
 * - Smooth anchor scrolling to highlighted turn cards by exact `id` via `getElementById`.
 */
export const TOKEN_CHART_SCRIPT = String.raw`(() => {
  document.querySelectorAll('[data-token-chart-root]').forEach((root) => {
    const readout = root.querySelector('[data-chart-readout]');
    const scale = root.querySelector('[data-chart-scale]');
    const scaleHost = root.querySelector('[data-scale-all]');
    const seriesTargets = root.querySelectorAll('[data-series]');
    const buttons = root.querySelectorAll('[data-series-option]');
    const bars = root.querySelectorAll('[data-bar-readout]');
    let lastPointerType = '';
    const clearTapSelection = () => {
      bars.forEach((bar) => {
        delete bar.dataset.tapSelected;
      });
    };
    const updateReadout = (el, extra) => {
      if (!readout) return;
      const label = el.dataset.barLabel || '';
      const inp = el.dataset.barInput || '—';
      const out = el.dataset.barOutput || '—';
      const tot = el.dataset.barTotal || '—';
      const meta = el.dataset.barMeta ? ' · ' + el.dataset.barMeta : '';
      const suffix = extra ? ' · ' + extra : '';
      readout.textContent = label + ' — Input: ' + inp + ' · Output: ' + out + ' · Total: ' + tot + meta + suffix;
    };
    const setSeries = (next) => {
      if (next !== 'all' && next !== 'input' && next !== 'output') return;
      clearTapSelection();
      root.dataset.series = next;
      seriesTargets.forEach((el) => {
        el.dataset.series = next;
      });
      buttons.forEach((btn) => {
        const active = btn.dataset.seriesOption === next;
        btn.classList.toggle('is-active', active);
        if (active) btn.setAttribute('aria-current', 'true');
        else btn.removeAttribute('aria-current');
      });
      if (scale && scaleHost) {
        const label = next === 'input' ? 'Scale max (input): ' : next === 'output' ? 'Scale max (output): ' : 'Scale max (total): ';
        const val = next === 'input' ? scaleHost.dataset.scaleInput : next === 'output' ? scaleHost.dataset.scaleOutput : scaleHost.dataset.scaleAll;
        scale.textContent = label + (val || '—');
      }
      try {
        const url = new URL(window.location.href);
        if (next === 'all') url.searchParams.delete('series');
        else url.searchParams.set('series', next);
        window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
      } catch {}
      root.querySelectorAll('[data-preserve-series]').forEach((link) => {
        try {
          const href = link.getAttribute('href');
          if (!href) return;
          const u = new URL(href, window.location.origin);
          if (u.origin !== window.location.origin || (u.protocol !== 'http:' && u.protocol !== 'https:')) return;
          if (next === 'all') u.searchParams.delete('series');
          else u.searchParams.set('series', next);
          if (link.hasAttribute('data-sync-return-to-series') && u.searchParams.has('return_to')) {
            const rt = u.searchParams.get('return_to') || '';
            if ((rt === '/setup/usage' || rt.startsWith('/setup/usage?')) && rt.indexOf('\\') === -1) {
              const ru = new URL(rt, window.location.origin);
              if (ru.origin === window.location.origin && ru.pathname === '/setup/usage') {
                if (next === 'all') ru.searchParams.delete('series');
                else ru.searchParams.set('series', next);
                u.searchParams.set('return_to', ru.pathname + ru.search);
              }
            }
          }
          link.setAttribute('href', u.pathname + u.search + u.hash);
        } catch {}
      });
      root.querySelectorAll('input[data-preserve-series-input]').forEach((inp) => {
        inp.value = next;
        inp.disabled = next === 'all';
      });
    };
    buttons.forEach((btn) => {
      btn.addEventListener('click', (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        setSeries(btn.dataset.seriesOption || 'all');
      });
    });
    bars.forEach((bar) => {
      bar.addEventListener('pointerenter', (event) => {
        if (event.pointerType === 'touch') return;
        updateReadout(bar);
      });
      bar.addEventListener('focus', () => {
        bars.forEach((other) => {
          if (other !== bar) delete other.dataset.tapSelected;
        });
        updateReadout(bar, bar.dataset.tapSelected === 'true' ? 'Tap again to open' : '');
      });
      bar.addEventListener('pointerdown', (event) => {
        lastPointerType = event.pointerType || '';
        updateReadout(bar, lastPointerType === 'touch' && bar.dataset.tapSelected !== 'true' ? 'Tap again to open' : '');
      });
      bar.addEventListener('keydown', () => {
        lastPointerType = '';
      });
      bar.addEventListener('click', (event) => {
        const isTouch = lastPointerType === 'touch';
        lastPointerType = '';
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        if (isTouch) {
          if (bar.dataset.tapSelected === 'true') {
            return;
          }
          event.preventDefault();
          clearTapSelection();
          bar.dataset.tapSelected = 'true';
          updateReadout(bar, 'Tap again to open');
        }
      });
      bar.addEventListener('blur', () => {
        delete bar.dataset.tapSelected;
      });
    });
    if (bars.length > 0) {
      document.addEventListener('pointerdown', (event) => {
        const el = event.target;
        if (!el || typeof el.closest !== 'function' || !el.closest('[data-bar-readout]')) {
          clearTapSelection();
        }
      });
    }
  });
  let target = document.querySelector('.turn-card.is-highlighted');
  if (!target && window.location.hash.length > 1) {
    try {
      const id = decodeURIComponent(window.location.hash.slice(1));
      const byId = document.getElementById(id);
      if (byId && byId.classList.contains('turn-card')) {
        byId.classList.add('is-highlighted');
        target = byId;
      }
    } catch {}
  }
  if (target && typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ behavior: 'auto', block: 'center' });
  }
})();`;

/** Content-Security-Policy SHA-256 hash of `TOKEN_CHART_SCRIPT`. */
export const TOKEN_CHART_SCRIPT_CSP_HASH = "'sha256-RLclu0jiHwjs67UgsBP6rPg4XOWA9NQN3yGw3yyIxPA='";
