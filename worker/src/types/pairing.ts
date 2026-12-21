export type PairingAttemptStatus = "pending" | "approved" | "completed" | "expired";

export type PairingAttemptRow = {
  id: string;
  code_hash: string;
  poll_secret_hash: string;
  status: PairingAttemptStatus;
  user_id: string | null;
  device_id: string | null;
  device_label: string | null;
  encrypted_delivery: string | null;
  expires_at: string;
  approved_at: string | null;
  delivered_at: string | null;
  created_at: string;
};

export type DeviceRow = {
  id: string;
  user_id: string;
  label: string;
  token_hash: string | null;
  created_at: string;
  linked_at: string | null;
  revoked_at: string | null;
};

export type DeviceAuthRow = {
  id: string;
  user_id: string;
  revoked_at: string | null;
};

export type RateLimitRow = {
  bucket_key: string;
  window_start_ms: number;
  count: number;
};

export type EncryptedPairingDelivery = {
  iv: string;
  ct: string;
};

export type PairingStartRequest = {
  label?: string;
};

export type PairingStartResponse = {
  attempt_id: string;
  user_code: string;
  poll_secret: string;
  setup_url: string;
  expires_at: string;
  expires_in: number;
  interval_seconds: number;
};

export type PairingPollRequest = {
  attempt_id: string;
  poll_secret: string;
};

export type PairingPollResponse =
  | {
      status: "pending";
      expires_at: string;
    }
  | {
      status: "linked";
      device_id: string;
      user_id: string;
      label: string;
      device_token: string;
    };

export type PairingErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "not_found"
  | "rate_limited"
  | "pairing_expired"
  | "device_revoked"
  | "service_unavailable";

export type PairingErrorResponse = {
  error: PairingErrorCode;
  status?: "expired" | "revoked";
  display_summary: string;
};
