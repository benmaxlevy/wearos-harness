import { sha256Hex } from "../../src/auth";
import type { DeviceAuthRow } from "../../src/types/pairing";

export function mockDeviceAuth() {
  const devices = new Map<string, DeviceAuthRow>();
  const db = {
    batch: async () => [],
    prepare(query: string) {
      if (query !== "SELECT id, user_id, revoked_at FROM devices WHERE token_hash = ?") {
        if (/conversation_turns|deleted_conversation_captures/.test(query)) {
          return { bind: () => ({ first: async () => null }) };
        }
        if (/conversations/.test(query)) return { bind: () => ({}) };
        if (/mcp_connection_tools_v2/.test(query)) {
          return { bind: () => ({ all: async () => ({ results: [] }) }) };
        }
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
        id: "test-device", user_id: userId,
        revoked_at: revoked ? new Date().toISOString() : null,
      });
      return token;
    },
  };
}
