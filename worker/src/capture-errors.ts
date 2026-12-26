import { McpExecutionError } from "./integrations/dispatcher";
import { UpstreamError } from "./utils/http";
import { formatDisplaySummary } from "./utils/format";
import type { ApiErrorResponse } from "./types/env";

const displayErrors = {
  approval_denied: "Action declined",
  approval_unavailable: "Confirmation needed",
  google_policy_block: "Blocked by provider policy",
  write_outcome_unknown: "Check integration before retrying",
  upstream_error: "Service unavailable",
  ai_rate_limited: "AI rate limit reached",
  capture_in_progress: "Still working...",
  answer_unavailable: "Could not finish answer",
  search_replay_unavailable: "Search result expired",
  search_mixed_unavailable: "Try search and action separately",
  search_attribution_unavailable: "Search unavailable",
  tool_denied: "Tool is disabled",
  approval_invalidated: "Approval expired",
  connection_authorization_required: "Reconnect integration",
  connection_unavailable: "Integration unavailable",
  connection_disabled: "Integration is disabled",
  authorization_changed: "Reconnect integration",
  tool_unavailable: "Tool unavailable",
  invalid_arguments: "Invalid tool arguments",
  request_rejected: "Integration rejected action",
  undo_unavailable: "Undo unavailable",
  legacy_integration_removed: "Integration removed",
};

export function errorResponse(error: unknown): ApiErrorResponse {
  if (error instanceof McpExecutionError) {
    return {
      error: error.code,
      display_summary: formatDisplaySummary(error.displaySummary ?? displayErrors[error.code]),
      message: error.message,
      ...(error.connectionId ? { connection_id: error.connectionId } : {}),
      ...(error.connectionName ? { connection_name: error.connectionName } : {}),
      ...(error.toolName ? { tool_name: error.toolName } : {}),
    };
  }
  if (error instanceof UpstreamError && error.service === "gemini" && error.status === 429) {
    return { error: "ai_rate_limited", display_summary: displayErrors.ai_rate_limited };
  }
  const code =
    error instanceof UpstreamError &&
    (error.service === "search_replay_unavailable" ||
      error.service === "search_attribution_unavailable" ||
      error.service === "search_mixed_unavailable" ||
      error.service === "answer_unavailable")
      ? error.service
      : "upstream_error";
  return { error: code, display_summary: displayErrors[code] };
}

export function failureStatus(code: ApiErrorResponse["error"]): 400 | 403 | 409 | 410 | 429 | 502 {
  if (code === "ai_rate_limited") return 429;
  if (code === "invalid_arguments") return 400;
  if (code === "legacy_integration_removed") return 410;
  if (
    code === "approval_denied" ||
    code === "google_policy_block" ||
    code === "tool_denied" ||
    code === "connection_authorization_required" ||
    code === "connection_disabled" ||
    code === "authorization_changed"
  )
    return 403;
  if (
    code === "search_mixed_unavailable" ||
    code === "search_replay_unavailable" ||
    code === "approval_unavailable" ||
    code === "write_outcome_unknown" ||
    code === "approval_invalidated" ||
    code === "no_integrations" ||
    code === "undo_unavailable" ||
    code === "capture_in_progress"
  )
    return 409;
  return 502;
}
