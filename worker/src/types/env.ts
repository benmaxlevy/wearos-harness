export type Env = {
  PIPELINE_KV: KVNamespace;
  GEMINI_MODEL: string;
  DEFAULT_TASKS_LIST: string;
  DEFAULT_CALENDAR_ID: string;
  KEEP_BRIDGE_URL: string;
  GOOGLE_REDIRECT_URI: string;
  AUTH_SETUP_SECRET: string;
  GEMINI_API_KEY: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  KEEP_BRIDGE_TOKEN: string;
};
export type AppVariables = { userId: string };
export type ErrorCode =
  | "empty_transcript"
  | "target_not_found"
  | "ambiguous_target"
  | "invalid_request"
  | "unauthorized"
  | "payload_too_large"
  | "upstream_error"
  | "not_found";
export type ApiErrorResponse = {
  error: ErrorCode;
  display_summary: string;
  message?: string;
};
