/** Current opted-in registration. Tokens are sensitive and must not be logged. */
export type PushRegistration = {
  device_id: string;
  user_id: string;
  token: string;
  generation: string;
  registered_at: string;
  updated_at: string;
};
export type PutPushTokenRequest = { token: string };
export type PutPushTokenResponse = { generation: string };

export type MemoryNotificationReview = {
  eventId: string; createdAt: number; expiresAt: number;
  memories: Array<{ memory_id: string; content: string; version: number }>;
};
export type MemoryNotificationForgetRequest = { version: number; mutation_id: string };
