import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);
const MIGRATION_STATEMENTS = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) =>
    readFileSync(new URL(name, MIGRATIONS_DIR), "utf8")
      .replace(/(CREATE TRIGGER[\s\S]*?BEGIN[\s\S]*?);([\s\S]*?END);/gi, "$1__TRIGGER_SEMICOLON__$2;")
      .split(";")
      .map((stmt) => stmt.replaceAll("__TRIGGER_SEMICOLON__", ";"))
      .map((stmt) => stmt.trim())
      .filter(Boolean),
  );

const RESET_TABLES = [
  "memory_notification_items",
  "memory_notification_candidates",
  "memory_notification_events",
  "memory_notification_targets",
  "push_devices",
  "outbox",
  "assistant_memory_imports",
  "assistant_memory_target_evidence",
  "assistant_memory_plans",
  "assistant_memory_fts",
  "assistant_memory_index_work",
  "assistant_memory_index_leases",
  "assistant_memory_mutation_replay",
  "assistant_memories",
  "memory_fts",
  "memory_tags",
  "memory_mutation_replay",
  "memory_index_work",
  "memory_index_leases",
  "memories",
  "capture_journal_steps",
  "capture_state",
  "mcp_encryption_migration_state",
  "mcp_invocation_approvals_v2",
  "mcp_execution_invocations_v2",
  "mcp_grant_rotations_v2",
  "mcp_connection_tools_v2",
  "mcp_oauth_transactions_v2",
  "mcp_connection_secrets_v2",
  "mcp_connections_v2",
  "oauth_profiles_v2",
  "mcp_invocation_approvals",
  "mcp_execution_invocations",
  "mcp_grant_rotations",
  "mcp_connection_tools",
  "mcp_oauth_transactions",
  "mcp_connection_secrets",
  "mcp_connections",
  "oauth_profiles",
  "conversation_turns",
  "conversations",
  "deleted_conversation_captures",
  "pairing_attempts",
  "devices",
  "oauth_transactions",
  "sessions",
  "rate_limits",
  "users",
];

export async function resetMockD1(db: D1Database): Promise<void> {
  await db.batch(RESET_TABLES.map((table) => db.prepare(`DELETE FROM ${table}`)));
}

export async function createMockD1(): Promise<{
  db: D1Database;
  dispose: () => Promise<void>;
}> {
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "d1-test-harness",
          compatibilityDate: "2025-01-01",
          manifest: {
            mainModule: "index.js",
            modules: {
              "index.js": {
                type: "esm",
                contents: "export default { fetch() { return new Response('ok'); } }",
              },
            },
          },
          env: {
            DB: { type: "d1", id: `test-db-${crypto.randomUUID()}` },
          },
        },
      },
    ],
  });

  try {
    const db = (await mf.getD1Database("DB")) as unknown as D1Database;
    for (const statements of MIGRATION_STATEMENTS) {
      if (statements.length) {
        await db.batch(statements.map((stmt) => db.prepare(stmt)));
      }
    }
    return {
      db,
      dispose: () => mf.dispose(),
    };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}
