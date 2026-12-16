import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

const MIGRATION_PATH = new URL("../../migrations/0001_setup_auth.sql", import.meta.url);
const MIGRATION_SQL = readFileSync(MIGRATION_PATH, "utf8");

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
    const statements = MIGRATION_SQL.split(";")
      .map((stmt) => stmt.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await db.prepare(stmt).run();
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
