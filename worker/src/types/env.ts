import type { OutboxMessage } from "./outbox";

export type Env = {
  CAPTURE_COORDINATOR?: DurableObjectNamespace;
  captureFetch?: typeof fetch;
  DB: D1Database;
  FCM_SERVICE_ACCOUNT_JSON?: string;
  FCM_QUEUE?: Queue<OutboxMessage>;
  MEMORY_VECTORS?: Vectorize;
  MEMORY_INDEX_QUEUE?: Queue<OutboxMessage>;
  MEMORY_EXTRACT_QUEUE?: Queue<OutboxMessage>;
  GEMINI_MODEL: string;
  GEMINI_SEARCH_ENABLED?: string;
  GOOGLE_SIGNIN_REDIRECT_URI?: string;
  ENROLLMENT_MODE?: string;
  ALLOWED_GOOGLE_SUBS?: string;
  GEMINI_API_KEY: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  INTEGRATION_ENCRYPTION_KEY?: string;
  INTEGRATION_ENCRYPTION_KEYS?: string;
  MCP_OAUTH_REDIRECT_URI?: string;
  MCP_OAUTH_CLIENT_METADATA_URL?: string;
};
export type AppVariables = {
  userId: string;
  deviceId: string;
  sessionId?: string;
  sessionUserId?: string;
};
export type ErrorCode =
  | "empty_transcript"
  | "no_integrations"
  | "target_not_found"
  | "ambiguous_target"
  | "invalid_request"
  | "unauthorized"
  | "payload_too_large"
  | "approval_required"
  | "approval_denied"
  | "approval_unavailable"
  | "google_policy_block"
  | "write_outcome_unknown"
  | "search_mixed_unavailable"
  | "search_replay_unavailable"
  | "search_attribution_unavailable"
  | "answer_unavailable"
  | "context_not_found"
  | "tool_denied"
  | "approval_invalidated"
  | "connection_authorization_required"
  | "connection_unavailable"
  | "connection_disabled"
  | "authorization_changed"
  | "tool_unavailable"
  | "invalid_arguments"
  | "request_rejected"
  | "undo_unavailable"
  | "legacy_integration_removed"
  | "upstream_error"
  | "ai_rate_limited"
  | "capture_in_progress"
  | "not_found";
export type ApiErrorResponse = {
  error: ErrorCode;
  display_summary: string;
  message?: string;
  connection_id?: string;
  connection_name?: string;
  tool_name?: string;
};
