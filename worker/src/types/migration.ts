export type OwnerMigrationRequest = {
  user_id: string;
  google_sub: string;
  email?: string;
};

export type OwnerMigrationResponse = {
  migrated: true;
  user_id: string;
  google_sub: string;
  google_reconnect_required: boolean;
  imported_devices: number;
  skipped_existing_devices: number;
  preserved_revoked_devices: number;
};

export type MigrationErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "migration_conflict"
  | "service_unavailable";

export type MigrationErrorResponse = {
  error: MigrationErrorCode;
  display_summary: string;
  message?: string;
};

export type MigrationDeviceInsert = {
  id: string;
  userId: string;
  label: string;
  tokenHash: string;
  createdAt: string;
  linkedAt: string;
  revokedAt: string | null;
};

export type OwnerMigrationResult =
  | { ok: true; status: 200; body: OwnerMigrationResponse }
  | { ok: false; status: 400 | 409 | 503; body: MigrationErrorResponse };
