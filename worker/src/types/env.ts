export type Env = {
  PIPELINE_KV: KVNamespace;
  DB?: D1Database;
  GEMINI_MODEL: string;
  DEFAULT_TASKS_LIST: string;
  DEFAULT_CALENDAR_ID: string;
  KEEP_BRIDGE_URL: string;
  GOOGLE_REDIRECT_URI: string;
  GOOGLE_SIGNIN_REDIRECT_URI?: string;
  GOOGLE_CONNECT_REDIRECT_URI?: string;
  ENROLLMENT_MODE?: string;
  ALLOWED_GOOGLE_SUBS?: string;
  RETIRE_LEGACY_AUTH?: string;
  AUTH_SETUP_SECRET: string;
  GEMINI_API_KEY: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  KEEP_BRIDGE_TOKEN: string;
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
  | "upstream_error"
  | "not_found";
export type ApiErrorResponse = {
  error: ErrorCode;
  display_summary: string;
  message?: string;
};
