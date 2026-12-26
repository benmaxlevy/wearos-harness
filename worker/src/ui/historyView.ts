import type {
  ConversationRow,
  ConversationSort,
  HistoryDetailTab,
  HistoryTurn,
  TokenSeriesFilter,
  TokenUsageSummary,
} from "../types/history";
import { summarizeTokenUsage } from "../usage";
import { escapeHtml, formatTimestampHtml, renderPageShell, type PageNavContext } from "./layout";
import {
  buildTurnDomId,
  computeCombinedTokens,
  computeMaxMetric,
  computePageMaxTotal,
  formatCompactRowCoverage,
  formatCoverageLabel,
  formatTokenCount,
  renderCompactTokenBarHtml,
  renderTokenBarChartHtml,
  renderTokenLegendHtml,
  renderTokenSeriesFilterHtml,
  renderTokenSummaryStripHtml,
  TOKEN_CHART_SCRIPT,
  type TokenChartBar,
} from "./tokenChart";
import { validateUsageReturnTo } from "./usageView";

function buildHistoryListHref(opts: {
  sort?: ConversationSort;
  cursor?: string | null;
  series?: TokenSeriesFilter;
}): string {
  const params = new URLSearchParams();
  if (opts.sort && opts.sort !== "recent") params.set("sort", opts.sort);
  if (opts.series && opts.series !== "all") params.set("series", opts.series);
  if (opts.cursor) params.set("cursor", opts.cursor);
  const qs = params.toString();
  return qs ? `/setup/history?${qs}` : "/setup/history";
}

function buildHistoryDetailHref(
  conversationId: string,
  opts: {
    tab?: HistoryDetailTab;
    series?: TokenSeriesFilter;
    turn?: string;
    hash?: string;
    returnTo?: string;
  },
): string {
  const params = new URLSearchParams();
  if (opts.tab && (opts.tab === "tokens" || opts.turn || opts.returnTo)) {
    params.set("tab", opts.tab);
  }
  if (opts.series && opts.series !== "all") {
    params.set("series", opts.series);
  }
  if (opts.turn !== undefined) {
    params.set("turn", opts.turn);
  }
  if (opts.returnTo) {
    params.set("return_to", opts.returnTo);
  }
  const qs = params.toString();
  const base = `/setup/history/${encodeURIComponent(conversationId)}`;
  const fragment = opts.hash ? `#${opts.hash}` : "";
  return `${base}${qs ? `?${qs}` : ""}${fragment}`;
}

function renderTurnPreview(turn: HistoryTurn, index: number): string {
  const trimmed = turn.question.trim().replace(/\s+/g, " ");
  if (trimmed) return trimmed.length > 72 ? `${trimmed.slice(0, 71)}…` : trimmed;
  if (turn.outcome === "stopped") return "Stopped response";
  return `Turn ${index + 1}`;
}

/** Renders the paginated `/setup/history` conversation list page. */
export function renderHistoryListHtml(input: {
  nav: PageNavContext;
  rows: ReadonlyArray<ConversationRow & Partial<TokenUsageSummary>>;
  nextCursor: string | null;
  hasPrev?: boolean;
  sort?: ConversationSort;
  series?: TokenSeriesFilter;
}): string {
  const sort: ConversationSort = input.sort ?? "recent";
  const series: TokenSeriesFilter = input.series ?? "all";

  const pageMaxTotal = computePageMaxTotal(
    input.rows.map((row) => ({
      total_tokens:
        row.total_tokens !== undefined
          ? row.total_tokens
          : computeCombinedTokens(row.input_tokens, row.output_tokens),
    })),
  );
  const pageMaxInput = computeMaxMetric(input.rows, (row) => row.input_tokens);
  const pageMaxOutput = computeMaxMetric(input.rows, (row) => row.output_tokens);

  const items = input.rows
    .map((row) => {
      const inputTokens = row.input_tokens ?? null;
      const outputTokens = row.output_tokens ?? null;
      const totalTokens =
        row.total_tokens !== undefined
          ? row.total_tokens
          : computeCombinedTokens(inputTokens, outputTokens);
      const coverageNote = formatCompactRowCoverage(row);
      const inputLabel = formatTokenCount(inputTokens);
      const outputLabel = formatTokenCount(outputTokens);
      const totalLabel = formatTokenCount(totalTokens);
      const barAria = `Input ${inputLabel}, Output ${outputLabel}, Total ${totalLabel} tokens${coverageNote ? ` (${coverageNote})` : ""}`;

      return `
        <a class="card history-row" href="/setup/history/${encodeURIComponent(row.conversation_id)}">
          <div class="history-row-main">
            <strong class="history-row-title">${escapeHtml(row.title || "Conversation")}</strong>
            ${coverageNote ? `<span class="history-partial-tag">${escapeHtml(coverageNote)}</span>` : ""}
          </div>
          <div class="history-row-tokens">
            <div class="history-token-counts">
              <span class="history-token-count history-token-count-input${inputTokens === null ? " is-missing" : ""}" aria-label="Input tokens: ${escapeHtml(inputLabel)}"><span class="token-swatch token-swatch-input" aria-hidden="true"></span>In ${escapeHtml(inputLabel)}</span>
              <span class="history-token-count history-token-count-output${outputTokens === null ? " is-missing" : ""}" aria-label="Output tokens: ${escapeHtml(outputLabel)}"><span class="token-swatch token-swatch-output" aria-hidden="true"></span>Out ${escapeHtml(outputLabel)}</span>
            </div>
            ${renderCompactTokenBarHtml({
              inputTokens,
              outputTokens,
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

  const emptyState = `
    <div class="card card-stack">
      <p class="muted">No conversations yet. Ask a question on your watch to get started.</p>
      <div>
        <a href="/setup" class="btn btn-secondary">Check watch setup</a>
      </div>
    </div>`;

  const sortControls = `
    <nav class="segmented-nav" aria-label="Sort conversations">
      <a href="${escapeHtml(buildHistoryListHref({ sort: "recent", series }))}" class="segmented-btn${sort === "recent" ? " is-active" : ""}" data-preserve-series${sort === "recent" ? ' aria-current="true"' : ""}>Recent</a>
      <a href="${escapeHtml(buildHistoryListHref({ sort: "tokens", series }))}" class="segmented-btn${sort === "tokens" ? " is-active" : ""}" data-preserve-series${sort === "tokens" ? ' aria-current="true"' : ""}>Total tokens</a>
    </nav>`;

  const controlsHtml =
    input.rows.length > 0 || input.hasPrev || sort === "tokens"
      ? `<div class="history-controls">
          <div class="history-controls-group">
            ${sortControls}
            ${renderTokenSeriesFilterHtml({
              activeSeries: series,
              label: "Filter history token bars",
              hrefForSeries: (nextSeries) =>
                buildHistoryListHref({ sort, series: nextSeries }),
            })}
          </div>
          ${renderTokenLegendHtml(series)}
        </div>`
      : "";

  const prevLink = input.hasPrev
    ? `<a class="btn btn-ghost" data-preserve-series href="${escapeHtml(buildHistoryListHref({ sort, series }))}">← First page</a>`
    : "";
  const nextLink = input.nextCursor
    ? `<a class="btn btn-secondary" data-preserve-series href="${escapeHtml(buildHistoryListHref({ sort, cursor: input.nextCursor, series }))}">Older conversations →</a>`
    : "";
  const paginationClass =
    prevLink && nextLink ? "pagination pagination-split" : "pagination";
  const pagination =
    prevLink || nextLink
      ? `<div class="${paginationClass}">${prevLink}${nextLink}</div>`
      : "";

  return renderPageShell({
    title: "History · Wear OS Capture",
    nav: input.nav,
    body: `
      <div class="history-list-root" data-token-chart-root data-series="${series}">
        <div class="page-header">
          <div>
            <h1>Conversation history</h1>
            <p class="subtitle">Your questions and conversations, available across your linked watches.</p>
          </div>
        </div>
        ${controlsHtml}
        <div class="history-list">
          ${items || emptyState}
        </div>
        ${pagination}
      </div>
      <script>${TOKEN_CHART_SCRIPT}</script>
    `,
  });
}

function renderTurnTokenBadgesHtml(turn: HistoryTurn): string {
  const inputLabel = formatTokenCount(turn.input_tokens);
  const outputLabel = formatTokenCount(turn.output_tokens);
  const inputAria =
    turn.input_tokens === null
      ? "Input tokens: not reported"
      : `Input tokens: ${inputLabel}`;
  const outputAria =
    turn.output_tokens === null
      ? "Output tokens: not reported"
      : `Output tokens: ${outputLabel}`;
  return `<div class="turn-token-badges">
    <span class="turn-token-badge turn-token-badge-input${turn.input_tokens === null ? " is-missing" : ""}" aria-label="${escapeHtml(inputAria)}" title="${escapeHtml(inputAria)}">In ${escapeHtml(inputLabel)}</span>
    <span class="turn-token-badge turn-token-badge-output${turn.output_tokens === null ? " is-missing" : ""}" aria-label="${escapeHtml(outputAria)}" title="${escapeHtml(outputAria)}">Out ${escapeHtml(outputLabel)}</span>
  </div>`;
}

function renderTokensTabHtml(input: {
  conversationId: string;
  turns: readonly HistoryTurn[];
  activeSeries: TokenSeriesFilter;
  returnTo?: string;
}): string {
  const turnItems = input.turns.map((turn, index) => {
    const total = computeCombinedTokens(turn.input_tokens, turn.output_tokens);
    const domId = buildTurnDomId(turn.client_capture_id);
    const href = buildHistoryDetailHref(input.conversationId, {
      tab: "transcript",
      series: input.activeSeries,
      turn: turn.client_capture_id,
      hash: domId,
      ...(input.returnTo ? { returnTo: input.returnTo } : {}),
    });
    const label = `T${index + 1}`;
    const inputDisplay = formatTokenCount(turn.input_tokens);
    const outputDisplay = formatTokenCount(turn.output_tokens);
    const totalDisplay = formatTokenCount(total);
    const missingParts: string[] = [];
    if (turn.input_tokens === null) missingParts.push("input missing");
    if (turn.output_tokens === null) missingParts.push("output missing");
    const isPartial = missingParts.length === 1;
    const metaText =
      missingParts.length === 2
        ? "No token data"
        : missingParts.length === 1
          ? missingParts[0]
          : undefined;
    const preview = renderTurnPreview(turn, index);
    const accessibleLabel = `Turn ${index + 1}: Input ${inputDisplay} tokens, Output ${outputDisplay} tokens, Total ${totalDisplay} tokens${metaText ? ` (${metaText})` : ""}. Open in transcript.`;

    const bar: TokenChartBar = {
      id: domId,
      label,
      accessibleLabel,
      href,
      inputTokens: turn.input_tokens,
      outputTokens: turn.output_tokens,
      totalTokens: total,
      ...(metaText ? { metaText } : {}),
      isPartial,
    };

    return { turn, index, total, domId, href, preview, metaText, bar };
  });

  const maxTotal = computePageMaxTotal(
    turnItems.map((item) => ({ total_tokens: item.total })),
  );
  const maxInput = computeMaxMetric(turnItems, (item) => item.turn.input_tokens);
  const maxOutput = computeMaxMetric(turnItems, (item) => item.turn.output_tokens);

  const rowsHtml = turnItems
    .map(({ turn, index, total, href, preview, metaText }) => {
      const inputDisplay = formatTokenCount(turn.input_tokens);
      const outputDisplay = formatTokenCount(turn.output_tokens);
      const totalDisplay = formatTokenCount(total);
      const rowBarAria = `Turn ${index + 1}: Input ${inputDisplay}, Output ${outputDisplay}, Total ${totalDisplay} tokens${metaText ? ` (${metaText})` : ""}`;
      return `<a class="token-turn-row" href="${escapeHtml(href)}" data-preserve-series>
        <span class="token-turn-id">Turn ${index + 1}</span>
        <span class="token-turn-preview">${escapeHtml(preview)}</span>
        <div class="token-turn-bar-cell">
          ${renderCompactTokenBarHtml({
            inputTokens: turn.input_tokens,
            outputTokens: turn.output_tokens,
            maxTotal,
            maxInput,
            maxOutput,
            label: rowBarAria,
          })}
        </div>
        <span class="token-turn-nums">
          <span class="history-token-count history-token-count-input${turn.input_tokens === null ? " is-missing" : ""}">In ${escapeHtml(inputDisplay)}</span>
          <span class="history-token-count history-token-count-output${turn.output_tokens === null ? " is-missing" : ""}">Out ${escapeHtml(outputDisplay)}</span>
          <span class="token-turn-total">${escapeHtml(totalDisplay)}</span>
        </span>
        <span class="history-row-arrow" aria-hidden="true">→</span>
      </a>`;
    })
    .join("");

  return `
    <section class="card token-chart-card" aria-label="Per-turn token usage">
      <div class="token-chart-header">
        ${renderTokenSeriesFilterHtml({
          activeSeries: input.activeSeries,
          label: "Filter per-turn token chart",
          hrefForSeries: (nextSeries) =>
            buildHistoryDetailHref(input.conversationId, {
              tab: "tokens",
              series: nextSeries,
              ...(input.returnTo ? { returnTo: input.returnTo } : {}),
            }),
        })}
        ${renderTokenLegendHtml(input.activeSeries)}
      </div>
      ${renderTokenBarChartHtml({
        id: "history-turn-token-chart",
        ariaLabel: "Chronological per-turn token chart",
        bars: turnItems.map((item) => item.bar),
        activeSeries: input.activeSeries,
        emptyMessage: "No turns recorded in this conversation.",
      })}
    </section>
    <div class="token-turn-list" aria-label="Per-turn token breakdown">
      ${rowsHtml || `<p class="muted">No turns recorded in this conversation.</p>`}
    </div>
  `;
}

/** Renders the `/setup/history/:conversation_id` conversation detail thread. */
export function renderHistoryDetailHtml(input: {
  nav: PageNavContext;
  conversationId: string;
  title: string;
  turns: HistoryTurn[];
  summary?: TokenUsageSummary;
  activeTab?: HistoryDetailTab;
  activeSeries?: TokenSeriesFilter;
  highlightedTurnId?: string;
  returnTo?: string;
}): string {
  const title = input.title || "Conversation";
  const activeTab: HistoryDetailTab = input.activeTab ?? "transcript";
  const activeSeries: TokenSeriesFilter = input.activeSeries ?? "all";
  const safeReturnTo = validateUsageReturnTo(input.returnTo) ?? undefined;
  const turnLabel = input.turns.length === 1 ? "1 turn" : `${input.turns.length} turns`;
  const summary =
    input.summary ??
    summarizeTokenUsage(
      input.turns.map((turn) => ({
        prompt_tokens: turn.input_tokens,
        output_tokens: turn.output_tokens,
      })),
    );
  const coverageLabel = formatCoverageLabel(summary);

  const turnsHtml = input.turns
    .map((turn, index) => {
      const domId = buildTurnDomId(turn.client_capture_id);
      const isHighlighted =
        input.highlightedTurnId !== undefined &&
        turn.client_capture_id === input.highlightedTurnId;
      const isStopped = turn.outcome === "stopped";
      const hasQuestion = turn.question.trim().length > 0;
      const questionHtml = hasQuestion
        ? `<div class="turn-block">
            <span class="turn-role">You (Watch)</span>
            <p class="turn-text">${escapeHtml(turn.question)}</p>
          </div>`
        : "";
      const answerHtml = isStopped
        ? `<div class="turn-block turn-stopped">
            <span class="turn-role">Assistant</span>
            <p class="turn-text">You stopped this response.</p>
          </div>`
        : turn.answer
          ? `<div class="turn-block turn-answer">
              <span class="turn-role">Assistant</span>
              <p class="turn-text">${escapeHtml(turn.answer)}</p>
            </div>`
          : "";

      const searchHtml = turn.search_used
        ? `<p class="search-pill">🌐 Searched the web${
            turn.search_source_count !== undefined
              ? ` · ${turn.search_source_count} ${turn.search_source_count === 1 ? "source" : "sources"}`
              : ""
          }</p>`
        : "";

      const confirmedCountHtml =
        isStopped && (turn.confirmed_action_count ?? 0) > 0
          ? `<p class="search-pill">${turn.confirmed_action_count} ${turn.confirmed_action_count === 1 ? "action" : "actions"} completed before stop</p>`
          : "";

      const actionsHtml = turn.actions.length
        ? `<div class="actions-box">
            <h2>Actions</h2>
            <ul class="actions-list">
              ${turn.actions
                .map(
                  (action) =>
                    `<li><span class="action-tag">${escapeHtml(action.connection_name || action.provider || action.domain)} · ${escapeHtml(action.op)}</span><span>${escapeHtml(action.detail || action.title)}</span></li>`,
                )
                .join("")}
            </ul>
          </div>`
        : "";
      const mcpActionsHtml = turn.mcp_actions?.length
        ? `<div class="actions-box"><h2>Integrations</h2><ul class="actions-list">${turn.mcp_actions.map((action) => {
            const kind = action.isError ? "Failed" : action.isReadOnly ? "Read" : "Write confirmed";
            return `<li><span class="action-tag">${escapeHtml(action.connectionName)} · ${escapeHtml(kind)}</span><span>${escapeHtml(action.toolName)}${action.summary ? ` · ${escapeHtml(action.summary)}` : ""}</span></li>`;
          }).join("")}</ul></div>`
        : "";

      const errorHtml =
        turn.error === "write_outcome_unknown"
          ? `<div class="turn-warning" role="alert">
              <strong>Outcome unknown; check the integration before retrying</strong>${
                turn.connection_name || turn.tool_name
                  ? ` <span>(${escapeHtml([turn.connection_name, turn.tool_name].filter(Boolean).join(" · "))})</span>`
                  : ""
              }
            </div>`
          : turn.error
            ? `<p class="search-pill">Outcome: ${escapeHtml(turn.error)}</p>`
            : "";

      return `
        <article class="card turn-card${isHighlighted ? " is-highlighted" : ""}" id="${escapeHtml(domId)}" data-turn-id="${escapeHtml(turn.client_capture_id)}" tabindex="-1">
          <div class="turn-meta">
            <div class="turn-meta-left">
              <span>Turn ${index + 1}</span>
              ${renderTurnTokenBadgesHtml(turn)}
            </div>
            <div class="turn-meta-right">
              ${formatTimestampHtml(turn.created_at)}
            </div>
          </div>
          ${questionHtml}
          ${answerHtml}
          ${searchHtml}
          ${confirmedCountHtml}
          ${actionsHtml}
          ${mcpActionsHtml}
          ${errorHtml}
        </article>`;
    })
    .join("");

  const transcriptHref = buildHistoryDetailHref(input.conversationId, {
    tab: "transcript",
    series: activeSeries,
    ...(safeReturnTo ? { returnTo: safeReturnTo } : {}),
  });
  const tokensHref = buildHistoryDetailHref(input.conversationId, {
    tab: "tokens",
    series: activeSeries,
    ...(safeReturnTo ? { returnTo: safeReturnTo } : {}),
  });

  const bodyContent =
    activeTab === "tokens"
      ? renderTokensTabHtml({
          conversationId: input.conversationId,
          turns: input.turns,
          activeSeries,
          ...(safeReturnTo ? { returnTo: safeReturnTo } : {}),
        })
      : `<div class="turns-list">${turnsHtml}</div>`;

  const backLinkHtml = safeReturnTo
    ? `<a href="${escapeHtml(safeReturnTo)}" class="btn btn-ghost btn-sm">← Back to Usage</a>`
    : `<a href="/setup/history" class="btn btn-ghost btn-sm">← All conversations</a>`;

  return renderPageShell({
    title: `${title} · History · Wear OS Capture`,
    nav: input.nav,
    body: `
      <div class="history-detail-root" data-token-chart-root data-series="${activeSeries}">
        <div class="toolbar">
          ${backLinkHtml}
          <a href="/setup/history/${encodeURIComponent(input.conversationId)}/delete" class="btn btn-danger-outline btn-sm">Delete conversation</a>
        </div>
        <div class="page-header">
          <div>
            <h1>${escapeHtml(title)}</h1>
            <p class="subtitle">${escapeHtml(coverageLabel ? `${turnLabel} · ${coverageLabel}` : turnLabel)}</p>
          </div>
        </div>
        ${renderTokenSummaryStripHtml({ summary, showTurnCount: false })}
        <nav class="tab-switch" aria-label="Conversation view">
          <a href="${escapeHtml(transcriptHref)}" class="tab-link${activeTab === "transcript" ? " is-active" : ""}" data-preserve-series${activeTab === "transcript" ? ' aria-current="page"' : ""}>Transcript</a>
          <a href="${escapeHtml(tokensHref)}" class="tab-link${activeTab === "tokens" ? " is-active" : ""}" data-preserve-series${activeTab === "tokens" ? ' aria-current="page"' : ""}>Tokens</a>
        </nav>
        ${bodyContent}
      </div>
      <script>${TOKEN_CHART_SCRIPT}</script>
    `,
  });
}

/** Renders the `/setup/history/:conversation_id/delete` confirmation page. */
export function renderHistoryDeleteConfirmHtml(input: {
  nav: PageNavContext;
  conversationId: string;
  title: string;
  csrfToken: string;
}): string {
  const title = input.title || "Conversation";
  return renderPageShell({
    title: "Delete conversation · Wear OS Capture",
    nav: input.nav,
    narrow: true,
    body: `
      <section class="card card-stack">
        <div>
          <h1>Delete conversation?</h1>
          <p class="muted">“${escapeHtml(title)}” will be removed from your history on all linked devices.</p>
        </div>
        <form method="post" action="/setup/history/${encodeURIComponent(input.conversationId)}/delete" class="button-row">
          <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
          <button type="submit" class="btn btn-danger">Delete conversation</button>
          <a href="/setup/history/${encodeURIComponent(input.conversationId)}" class="btn btn-secondary">Cancel</a>
        </form>
      </section>
    `,
  });
}
