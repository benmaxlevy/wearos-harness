export type FcmResult =
  | { status: "sent" }
  | { status: "invalid_token" }
  | { status: "retry"; retryAfterSeconds?: number }
  | { status: "configuration_error" };
