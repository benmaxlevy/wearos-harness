import type { Context } from "hono";
import { isValidAdminSecret, sha256Hex } from "./auth";
import {
  applyOwnerMigration,
  findUsersByIdOrGoogleSub,
  getDeviceById,
  getDeviceByTokenHash,
} from "./db";
import type { ApiKeyRecord } from "./types/auth";
import type { AppVariables, Env } from "./types/env";
import type {
  MigrationDeviceInsert,
  MigrationErrorResponse,
  OwnerMigrationRequest,
  OwnerMigrationResult,
} from "./types/migration";
import type { SetupUserRow } from "./types/setup";

type App = { Bindings: Env; Variables: AppVariables };

function invalidMigrationRequest(): OwnerMigrationResult {
  return {
    ok: false,
    status: 400,
    body: { error: "invalid_request", display_summary: "Invalid request" },
  };
}

function migrationConflict(): OwnerMigrationResult {
  return {
    ok: false,
    status: 409,
    body: { error: "migration_conflict", display_summary: "Account mapping conflict" },
  };
}

function parseMigrationRequest(input: unknown): {
  userId: string;
  googleSub: string;
  email: string | null;
} | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const candidate = input as Partial<Record<keyof OwnerMigrationRequest, unknown>>;
  if (
    typeof candidate.user_id !== "string" ||
    !candidate.user_id.trim() ||
    typeof candidate.google_sub !== "string" ||
    !candidate.google_sub.trim()
  ) {
    return null;
  }
  if (candidate.email !== undefined && typeof candidate.email !== "string") {
    return null;
  }
  const email =
    typeof candidate.email === "string" && candidate.email.trim()
      ? candidate.email.trim()
      : null;
  return {
    userId: candidate.user_id.trim(),
    googleSub: candidate.google_sub.trim(),
    email,
  };
}

async function resolveMigratedDeviceId(
  db: D1Database,
  tokenHash: string,
  usedIds: Set<string>,
): Promise<string> {
  const shortId = `dev_mig_${tokenHash.slice(0, 16)}`;
  if (!usedIds.has(shortId) && !(await getDeviceById(db, shortId))) {
    usedIds.add(shortId);
    return shortId;
  }
  const fallbackId = `dev_mig_${(await sha256Hex(tokenHash)).slice(0, 24)}`;
  usedIds.add(fallbackId);
  return fallbackId;
}

/**
 * Binds the owner's verified Google subject to their existing internal userId and
 * idempotently imports legacy KV device credential hashes into D1.
 */
export async function migrateOwnerAccount(
  env: Env,
  input: unknown,
): Promise<OwnerMigrationResult> {
  if (!env.DB) {
    return {
      ok: false,
      status: 503,
      body: {
        error: "service_unavailable",
        display_summary: "Migration database is not configured",
      },
    };
  }

  const parsed = parseMigrationRequest(input);
  if (!parsed) {
    return invalidMigrationRequest();
  }

  const { userId, googleSub, email } = parsed;
  const matchingUsers = await findUsersByIdOrGoogleSub(env.DB, userId, googleSub);
  let existingUser: SetupUserRow | undefined;
  for (const row of matchingUsers) {
    if (
      (row.user_id === userId && row.google_sub !== googleSub) ||
      (row.google_sub === googleSub && row.user_id !== userId)
    ) {
      return migrationConflict();
    }
    if (row.user_id === userId && row.google_sub === googleSub) {
      existingUser = row;
    }
  }

  const nowIso = new Date().toISOString();
  const devicesToInsert: MigrationDeviceInsert[] = [];
  const seenTokenHashes = new Set<string>();
  const usedDeviceIds = new Set<string>();
  let skippedExistingDevices = 0;
  let preservedRevokedDevices = 0;

  let cursor: string | undefined;
  do {
    const page = await env.PIPELINE_KV.list(
      cursor ? { prefix: "apikey:", cursor } : { prefix: "apikey:" },
    );
    for (const key of page.keys) {
      const tokenHash = key.name.slice("apikey:".length);
      if (!tokenHash || seenTokenHashes.has(tokenHash)) continue;

      const record = await env.PIPELINE_KV.get<ApiKeyRecord>(key.name, "json");
      if (!record || typeof record !== "object" || record.userId !== userId) continue;

      seenTokenHashes.add(tokenHash);
      const existingDevice = await getDeviceByTokenHash(env.DB, tokenHash);
      if (existingDevice) {
        if (existingDevice.user_id !== userId) {
          return migrationConflict();
        }
        skippedExistingDevices += 1;
        if (existingDevice.revoked_at !== null) {
          preservedRevokedDevices += 1;
        }
        continue;
      }

      const createdAt =
        typeof record.createdAt === "string" && record.createdAt.trim()
          ? record.createdAt.trim()
          : nowIso;
      const label =
        typeof record.label === "string" && record.label.trim()
          ? record.label.trim().slice(0, 64)
          : "Legacy Watch";
      const revokedAt = record.active === true ? null : nowIso;
      if (revokedAt !== null) {
        preservedRevokedDevices += 1;
      }

      devicesToInsert.push({
        id: await resolveMigratedDeviceId(env.DB, tokenHash, usedDeviceIds),
        userId,
        label,
        tokenHash,
        createdAt,
        linkedAt: createdAt,
        revokedAt,
      });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  await applyOwnerMigration(env.DB, {
    userExists: existingUser !== undefined,
    userId,
    googleSub,
    email,
    nowIso,
    devicesToInsert,
  });

  let googleReconnectRequired = true;
  if (existingUser && existingUser.google_connected_at !== null) {
    const refreshToken = await env.PIPELINE_KV.get(
      `oauth:google:refresh_token:${userId}`,
    );
    googleReconnectRequired = !(
      typeof refreshToken === "string" && refreshToken.length > 0
    );
  }

  return {
    ok: true,
    status: 200,
    body: {
      migrated: true,
      user_id: userId,
      google_sub: googleSub,
      google_reconnect_required: googleReconnectRequired,
      imported_devices: devicesToInsert.length,
      skipped_existing_devices: skippedExistingDevices,
      preserved_revoked_devices: preservedRevokedDevices,
    },
  };
}

/** Handles `POST /admin/migrate-owner` gated by `AUTH_SETUP_SECRET`. */
export async function handleOwnerMigration(c: Context<App>): Promise<Response> {
  if (!isValidAdminSecret(c)) {
    const body: MigrationErrorResponse = {
      error: "unauthorized",
      display_summary: "Unauthorized",
    };
    return c.json(body, 401);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    const errBody: MigrationErrorResponse = {
      error: "invalid_request",
      display_summary: "Invalid request",
    };
    return c.json(errBody, 400);
  }

  const result = await migrateOwnerAccount(c.env, body);
  return c.json(result.body, result.status);
}
