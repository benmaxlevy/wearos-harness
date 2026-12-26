import type { ConversationRow, HistoryTurn } from "../types/history";
import { escapeHtml, formatTimestampHtml, renderPageShell, type PageNavContext } from "./layout";

/** Renders the paginated `/setup/history` conversation list page. */
export function renderHistoryListHtml(input: {
  nav: PageNavContext;
  rows: ConversationRow[];
  nextCursor: string | null;
  hasPrev?: boolean;
}): string {
  const items = input.rows
    .map(
      (row) => `
        <a class="card history-row" href="/setup/history/${encodeURIComponent(row.conversation_id)}">
          <div class="history-row-main">
            <strong class="history-row-title">${escapeHtml(row.title || "Conversation")}</strong>
          </div>
          ${formatTimestampHtml(row.updated_at)}
          <span class="history-row-arrow" aria-hidden="true">→</span>
        </a>`,
    )
    .join("");

  const emptyState = `
    <div class="card card-stack">
      <p class="muted">No conversations yet. Ask a question on your watch to get started.</p>
      <div>
        <a href="/setup" class="btn btn-secondary">Check watch setup</a>
      </div>
    </div>`;

  const prevLink = input.hasPrev
    ? `<a class="btn btn-ghost" href="/setup/history">← First page</a>`
    : "";
  const nextLink = input.nextCursor
    ? `<a class="btn btn-secondary" href="/setup/history?cursor=${encodeURIComponent(input.nextCursor)}">Older conversations →</a>`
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
      <div class="page-header">
        <div>
          <h1>Conversation history</h1>
          <p class="subtitle">Your questions and conversations, available across your linked watches.</p>
        </div>
      </div>
      <div class="history-list">
        ${items || emptyState}
      </div>
      ${pagination}
    `,
  });
}

/** Renders the `/setup/history/:conversation_id` conversation detail thread. */
export function renderHistoryDetailHtml(input: {
  nav: PageNavContext;
  conversationId: string;
  title: string;
  turns: HistoryTurn[];
}): string {
  const title = input.title || "Conversation";
  const turnLabel = input.turns.length === 1 ? "1 turn" : `${input.turns.length} turns`;

  const turnsHtml = input.turns
    .map((turn, index) => {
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
        <article class="card turn-card" id="capture-${escapeHtml(turn.client_capture_id)}">
          <div class="turn-meta">
            <span>Turn ${index + 1}</span>
            ${formatTimestampHtml(turn.created_at)}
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

  return renderPageShell({
    title: `${title} · History · Wear OS Capture`,
    nav: input.nav,
    body: `
      <div class="toolbar">
        <a href="/setup/history" class="btn btn-ghost btn-sm">← All conversations</a>
        <a href="/setup/history/${encodeURIComponent(input.conversationId)}/delete" class="btn btn-danger-outline btn-sm">Delete conversation</a>
      </div>
      <div class="page-header">
        <div>
          <h1>${escapeHtml(title)}</h1>
          <p class="subtitle">${escapeHtml(turnLabel)}</p>
        </div>
      </div>
      <div class="turns-list">
        ${turnsHtml}
      </div>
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
