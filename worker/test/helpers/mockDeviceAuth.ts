import { sha256Hex } from "../../src/auth";
import type { DeviceAuthRow } from "../../src/types/pairing";

export function mockDeviceAuth() {
  const devices = new Map<string, DeviceAuthRow>();
  const db = {
    prepare(query: string) {
      if (query !== "SELECT user_id, revoked_at FROM devices WHERE token_hash = ?") {
        throw new Error("Unexpected device auth query");
      }
      return {
        bind(hash: string) {
          return { first: async () => devices.get(hash) ?? null };
        },
      };
    },
  } as unknown as D1Database;

  return {
    db,
    async add(token: string, userId: string, revoked = false) {
      devices.set(await sha256Hex(token), {
        user_id: userId,
        revoked_at: revoked ? new Date().toISOString() : null,
      });
      return token;
    },
  };
}
