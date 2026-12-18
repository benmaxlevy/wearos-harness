import type { IntegrationSummaryCounts } from "./integrations";

export type EnrollmentMode = "restricted" | "open";

export type OAuthTransactionKind = "signin" | "connect";

export type SetupUserRow = {
  user_id: string;
  google_sub: string;
  email: string | null;
  google_connected_at: string | null;
  google_scopes: string | null;
  created_at: string;
  updated_at: string;
};

export type SetupSessionRow = {
  id: string;
  token_hash: string;
  user_id: string;
  csrf_token: string;
  expires_at: string;
  created_at: string;
};

export type SetupSessionWithUser = SetupSessionRow & {
  google_sub: string;
  email: string | null;
  google_connected_at: string | null;
  google_scopes: string | null;
};

export type OAuthTransactionRow = {
  id: string;
  state_hash: string;
  kind: OAuthTransactionKind;
  session_id: string | null;
  user_id: string | null;
  nonce_hash: string;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
};

export type VerifiedGoogleIdentity = {
  sub: string;
  email: string | null;
  emailVerified: boolean;
};

export type GoogleJwk = {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
};

export type GoogleJwksResponse = {
  keys: GoogleJwk[];
};

export type JwtHeader = {
  alg?: string;
  kid?: string;
  typ?: string;
};

export type GoogleIdTokenClaims = {
  iss?: string;
  aud?: string | string[];
  sub?: string;
  email?: string;
  email_verified?: boolean;
  nonce?: string;
  exp?: number;
  iat?: number;
};

export type GoogleConnectionStatus = {
  tasksConnected: boolean;
  calendarConnected: boolean;
  hasRefreshToken: boolean;
  connectedAt: string | null;
  needsReconnect: boolean;
  scopes: string[];
};

export type SetupDeviceView = {
  id: string;
  label: string;
  createdAt: string;
  linkedAt: string | null;
  revokedAt: string | null;
  active: boolean;
};

export type SetupNotice = {
  kind: "success" | "error";
  message: string;
};

export type SetupPageViewModel =
  | {
      signedIn: false;
      notice?: SetupNotice;
    }
  | {
      signedIn: true;
      user: {
        userId: string;
        email: string | null;
        maskedSub: string;
      };
      integrationSummary: IntegrationSummaryCounts;
      devices: SetupDeviceView[];
      csrfToken: string;
      notice?: SetupNotice;
    };
