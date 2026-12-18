export type Env = {
  PIPELINE_KV: KVNamespace;
  DB?: D1Database;
  GEMINI_MODEL: string;
  GEMINI_SEARCH_ENABLED?: string;
  DEFAULT_TASKS_LIST: string;
  DEFAULT_CALENDAR_ID: string;
  KEEP_BRIDGE_URL: string;
  GOOGLE_SIGNIN_REDIRECT_URI?: string;
  GOOGLE_CONNECT_REDIRECT_URI?: string;
  ENROLLMENT_MODE?: string;
  ALLOWED_GOOGLE_SUBS?: string;
  GEMINI_API_KEY: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  KEEP_BRIDGE_TOKEN: string;
  INTEGRATION_ENCRYPTION_KEY?: string;
  INTEGRATION_ENCRYPTION_KEYS?: string;
  MCP_OAUTH_REDIRECT_URI?: string;
  MCP_OAUTH_CLIENT_METADATA_URL?: string;
};
export type AppVariables = {
  userId: string;
  sessionId?: string;
  sessionUserId?: string;
};
export type ErrorCode =
  | "empty_transcript"
  | "target_not_found"
  | "ambiguous_target"
  | "invalid_request"
  | "unauthorized"
  | "payload_too_large"
  | "capture_cancelled"
  | "approval_required"
  | "approval_denied"
  | "approval_unavailable"
  | "google_policy_block"
  | "google_authorization_required"
  | "google_request_rejected"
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
  | "upstream_error"
  | "not_found";
export type ApiErrorResponse = {
  error: ErrorCode;
  display_summary: string;
  message?: string;
  connection_id?: string;
  connection_name?: string;
  tool_name?: string;
};
