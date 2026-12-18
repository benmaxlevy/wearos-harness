import { defaultToolPermission } from "../../src/integrations/helpers";
import {
  createConnection,
  saveConnectionCatalog,
  saveConnectionSecrets,
  setToolPermission,
} from "../../src/integrations/registry";
import type {
  CatalogToolInput,
  GoogleAdapterContext,
  IntegrationCryptoEnv,
  McpConnectionView,
  McpToolPermission,
} from "../../src/types/integrations";
import type { McpService } from "../../src/types/mcp";
import { GOOGLE_MCP_CATALOGS } from "./mockMcp";

export const TEST_INTEGRATION_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(11)));

const SERVICE_DEFAULTS: Record<McpService, { name: string; scopes: string[] }> = {
  tasks: {
    name: "Google Tasks",
    scopes: ["https://www.googleapis.com/auth/tasks"],
  },
  calendar: {
    name: "Google Calendar",
    scopes: ["https://www.googleapis.com/auth/calendar.events"],
  },
};

export async function seedGoogleMcpConnection(input: {
  db: D1Database;
  env: IntegrationCryptoEnv;
  userId: string;
  service: McpService;
  name?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string | null;
  withGrant?: boolean;
  withCatalog?: boolean;
  defaultPermission?: McpToolPermission;
  permissions?: Partial<Record<string, McpToolPermission>>;
  extraTools?: CatalogToolInput[];
  clientId?: string;
  clientSecret?: string;
  nowIso?: string;
}): Promise<{
  connection: McpConnectionView;
  grantId: string | null;
  context: GoogleAdapterContext;
}> {
  const { db, env, userId, service } = input;
  const defaults = SERVICE_DEFAULTS[service];
  let connection = await createConnection(db, userId, {
    name: input.name ?? defaults.name,
    endpointUrl: `https://${service}mcp.googleapis.com/mcp/v1`,
    authMode: "oauth",
    issuer: "https://accounts.google.com",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: defaults.scopes,
    nowIso: input.nowIso,
  });

  if (input.withGrant !== false) {
    const saved = await saveConnectionSecrets(db, env, userId, connection.id, {
      kind: "oauth",
      issuer: "https://accounts.google.com",
      accessToken: input.accessToken ?? `${service}-access-token`,
      refreshToken: input.refreshToken ?? `${service}-refresh-token`,
      tokenType: "Bearer",
      expiresAt: input.expiresAt ?? new Date(Date.now() + 3_600_000).toISOString(),
      scope: defaults.scopes.join(" "),
      clientId: input.clientId ?? "google-oauth-client-id",
      clientSecret: input.clientSecret ?? "google-oauth-client-secret",
      clientMode: "manual",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      nowIso: input.nowIso,
    });
    if (saved) connection = saved;
  }

  if (input.withCatalog !== false) {
    const baseTools: CatalogToolInput[] = GOOGLE_MCP_CATALOGS[service].map((toolName) => ({
      name: toolName,
      inputSchema: { type: "object" },
      annotations: {
        readOnlyHint:
          toolName === "list_tasks" ||
          toolName === "list_task_lists" ||
          toolName === "get_task" ||
          toolName === "list_events" ||
          toolName === "get_event",
      },
    }));
    const allTools = [...baseTools, ...(input.extraTools ?? [])];
    await saveConnectionCatalog(db, userId, connection.id, {
      tools: allTools,
      protocolVersion: "2026-07-28",
      fetchedAt: input.nowIso,
    });
    const fallbackPermission = input.defaultPermission ?? "allow";
    for (const tool of allTools) {
      const perm = input.permissions?.[tool.name] ?? fallbackPermission;
      if (perm !== defaultToolPermission(tool.annotations)) {
        await setToolPermission(db, userId, connection.id, tool.name, perm, input.nowIso);
      }
    }
  }

  const context: GoogleAdapterContext = {
    connectionId: connection.id,
    connectionName: connection.name,
    endpointUrl: connection.endpointUrl,
    endpointHost: connection.endpointHost,
    grantId: connection.activeGrantId,
    clientCaptureId: "test-capture",
    stepPrefix: "step-0",
  };

  return { connection, grantId: connection.activeGrantId, context };
}

export async function ensureTestUser(db: D1Database, userId: string, nowIso = "2026-01-01T00:00:00Z") {
  await db
    .prepare(
      "INSERT OR IGNORE INTO users (user_id, google_sub, created_at, updated_at) VALUES (?, ?, ?, ?)",
    )
    .bind(userId, `sub_${userId}`, nowIso, nowIso)
    .run();
}
