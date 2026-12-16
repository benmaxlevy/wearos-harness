export type ApiKeyRecord = { userId: string; label: string; active: boolean; createdAt: string };
export type OAuthStateRecord = { userId: string };
export type IssueApiKeyRequest = { user_id: string; label?: string };
export type IssueApiKeyResponse = { api_key: string; user_id: string; label: string };
export type GoogleTokenResponse = {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  id_token?: string;
};
export type LegacyAuthRetiredResponse = {
  error: "legacy_auth_retired";
  display_summary: string;
};
