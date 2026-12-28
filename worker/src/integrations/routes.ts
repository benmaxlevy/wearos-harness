import type { Context } from "hono";
import { renderErrorHtml } from "../setup";
import type { AppVariables, Env } from "../types/env";
import type {
  IntegrationFormDraft,
  IntegrationNotice,
  McpAuthMode,
  McpConnectionView,
  McpDiscoveredOAuthSummary,
  McpOAuthOverridesInput,
  McpToolPermission,
} from "../types/integrations";
import {
  renderAddServerHtml,
  renderAuthSelectionHtml,
  renderConnectionDetailHtml,
  renderDeleteConfirmHtml,
  renderDisableConfirmHtml,
  renderEditConnectionHtml,
  renderIntegrationsListHtml,
  renderOAuthSetupHtml,
  renderReconnectConfirmHtml,
  renderTokenSetupHtml,
  renderToolPermissionsHtml,
} from "../ui/integrationsView";
import {
  configureNoneConnection,
  configureStaticTokenConnection,
  probeMcpConnection,
} from "./authLifecycle";
import { normalizeEndpoint } from "./helpers";
import {
  collectUrlSecrets,
  discoverAndSaveCatalog,
  extractAuthHeaderSecrets,
  getValidConnectionAuthHeaders,
  revokeConnectionOAuthToken,
  sanitizeSecretMessage,
  splitScopes,
  startConnectionOAuth,
} from "./oauth";
import {
  createConnection,
  deleteConnection,
  getConnection,
  getOAuthProfile,
  listConnectionTools,
  listConnections,
  listEnabledCatalogToolsForUser,
  listOAuthProfiles,
  markConnectionStatus,
  setConnectionEnabled,
  setToolPermission,
  updateConnection,
} from "./registry";
import { MAX_DYNAMIC_TOOLS, buildDynamicToolCatalog } from "./schema";
import {
  formatIntegrationError,
  parsePostWithCsrf,
  requireIntegrationSession,
  resolveCallbackUrl,
} from "./routeHelpers";

export {
  handleOAuthProfilesList,
  handleOAuthProfileNewForm,
  handleOAuthProfileNewSubmit,
  handleOAuthProfileEditForm,
  handleOAuthProfileEditSubmit,
  handleOAuthProfileDelete,
} from "./profileRoutes";

type App = { Bindings: Env; Variables: AppVariables };

const VALID_AUTH_MODES = new Set<McpAuthMode>(["auto", "none", "token", "oauth"]);
const VALID_PERMISSIONS = new Set<McpToolPermission>(["deny", "ask", "allow"]);
const PROBE_BAD_REQUEST_CODES = new Set<string>([
  "invalid_endpoint",
  "invalid_input",
  "insecure_scheme",
  "blocked_hostname",
  "blocked_ip_literal",
  "blocked_resolved_ip",
  "url_credentials_forbidden",
  "invalid_url",
  "incomplete_oauth_metadata",
  "issuer_mismatch",
]);

const LIST_STATUS_NOTICES: Record<string, IntegrationNotice> = {
  deleted: { kind: "success", message: "Integration deleted." },
};

const DETAIL_STATUS_NOTICES: Record<string, IntegrationNotice> = {
  updated: { kind: "success", message: "Connection settings updated." },
  disabled: { kind: "success", message: "Connection disabled. Its tools are now suppressed." },
  enabled: { kind: "success", message: "Connection enabled." },
};

function parseOptionalAuthMode(raw: string | undefined): McpAuthMode | null {
  const trimmed = (raw ?? "auto").trim().toLowerCase();
  if (!trimmed) return "auto";
  if (VALID_AUTH_MODES.has(trimmed as McpAuthMode)) {
    return trimmed as McpAuthMode;
  }
  return null;
}

function buildOverridesFromFields(fields: Record<string, string>): McpOAuthOverridesInput | undefined {
  const issuer = fields["issuer"]?.trim() || undefined;
  const authorizationUrl = fields["authorization_url"]?.trim() || undefined;
  const tokenUrl = fields["token_url"]?.trim() || undefined;
  const scopesRaw = fields["scopes"]?.trim() || "";
  const scopes = scopesRaw ? splitScopes(scopesRaw) : undefined;
  if (!issuer && !authorizationUrl && !tokenUrl && !scopes?.length) {
    return undefined;
  }
  return { issuer, authorizationUrl, tokenUrl, scopes };
}

function buildOverridesFromConnection(conn: McpConnectionView): McpOAuthOverridesInput | undefined {
  if (!conn.issuer && !conn.authorizationUrl && !conn.tokenUrl && conn.scopes.length === 0) {
    return undefined;
  }
  return {
    issuer: conn.issuer ?? undefined,
    authorizationUrl: conn.authorizationUrl ?? undefined,
    tokenUrl: conn.tokenUrl ?? undefined,
    scopes: conn.scopes.length > 0 ? conn.scopes : undefined,
  };
}

function buildDraftFromFields(fields: Record<string, string>, authMode: McpAuthMode): IntegrationFormDraft {
  return {
    connectionId: fields["connection_id"]?.trim() || undefined,
    name: "name" in fields ? fields["name"]!.trim() : "",
    endpointUrl: "endpoint_url" in fields ? fields["endpoint_url"]!.trim() : "",
    authMode,
    issuer: "issuer" in fields ? fields["issuer"]!.trim() : undefined,
    authorizationUrl: "authorization_url" in fields ? fields["authorization_url"]!.trim() : undefined,
    tokenUrl: "token_url" in fields ? fields["token_url"]!.trim() : undefined,
    scopes: "scopes" in fields ? fields["scopes"]!.trim() : undefined,
    customHeaderName: "custom_header_name" in fields ? fields["custom_header_name"]!.trim() : undefined,
    oauthProfileId: "oauth_profile_id" in fields ? fields["oauth_profile_id"]!.trim() : undefined,
    clientId: "client_id" in fields ? fields["client_id"]!.trim() : undefined,
    saveProfileName: "save_profile_name" in fields ? fields["save_profile_name"]!.trim() : undefined,
  };
}

function redactDraftForRender(draft: IntegrationFormDraft): IntegrationFormDraft {
  return { ...draft, endpointUrl: "" };
}

function buildToolsNotice(
  c: Context<App>,
  tools: Array<{ toolId: string; toolName: string }> = [],
): IntegrationNotice | undefined {
  const noticeKey = c.req.query("notice");
  if (!noticeKey) return undefined;
  if (noticeKey === "connected") {
    return { kind: "success", message: "Connection verified and tool catalog discovered." };
  }
  if (noticeKey === "token_saved") {
    return { kind: "success", message: "Token verified, encrypted, and tool catalog discovered." };
  }
  if (noticeKey === "refreshed") {
    const added = Number(c.req.query("added") ?? "0") || 0;
    const updated = Number(c.req.query("updated") ?? "0") || 0;
    const reset = Number(c.req.query("reset") ?? "0") || 0;
    const removed = Number(c.req.query("removed") ?? "0") || 0;
    return {
      kind: reset > 0 ? "warn" : "success",
      message: `Catalog refreshed: ${added} added, ${updated} updated, ${reset} reset to Ask, ${removed} removed.`,
    };
  }
  if (noticeKey === "auth_required") {
    return {
      kind: "warn",
      message: "Authorization is required before refreshing tools. Reconnect this integration.",
    };
  }
  if (noticeKey === "refresh_failed") {
    return {
      kind: "error",
      message: "Could not refresh tools from the remote server. Check connection details for the latest error.",
    };
  }
  if (noticeKey === "permission_updated") {
    const toolId = c.req.query("tool_id") ?? "";
    const tool = tools.find((entry) => entry.toolId === toolId)?.toolName ?? "";
    const perm = c.req.query("perm") ?? "";
    if (tool && VALID_PERMISSIONS.has(perm as McpToolPermission)) {
      const label = perm === "deny" ? "Deny" : perm === "allow" ? "Allow" : "Ask";
      return { kind: "success", message: `Permission updated: ${tool} → ${label}.` };
    }
    return { kind: "success", message: "Tool permission updated." };
  }
  return undefined;
}

export { handleClientMetadataDocument, handleIntegrationOAuthCallback } from "./oauthRoutes";

/** Serves `GET /setup/integrations` listing the signed-in user's MCP connections. */
export async function handleIntegrationsList(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c);
  if (auth.response) return auth.response;

  const [connections, profiles, enabledTools] = await Promise.all([
    listConnections(auth.db, c.env, auth.session.user_id),
    listOAuthProfiles(auth.db, c.env, auth.session.user_id),
    listEnabledCatalogToolsForUser(auth.db, c.env, auth.session.user_id),
  ]);
  const catalog = await buildDynamicToolCatalog(enabledTools);
  const statusKey = c.req.query("status");
  const notice = statusKey ? LIST_STATUS_NOTICES[statusKey] : undefined;

  return c.html(
    renderIntegrationsListHtml({
      nav: auth.nav,
      connections,
      profileCount: profiles.length,
      catalogSummary: {
        declaredCount: catalog.declarations.length,
        maxTools: MAX_DYNAMIC_TOOLS,
        diagnostics: catalog.diagnostics,
      },
      notice,
    }),
  );
}

/** Serves `GET /setup/integrations/new` for adding a server or retrying an existing failed setup. */
export async function handleIntegrationNewForm(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c);
  if (auth.response) return auth.response;

  const retryId = c.req.query("connection_id")?.trim();
  let draft: IntegrationFormDraft | undefined;
  let savedEndpointHost: string | undefined;
  if (retryId) {
    const existing = await getConnection(auth.db, c.env, auth.session.user_id, retryId);
    if (!existing) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);
    savedEndpointHost = existing.endpointHost;
    draft = {
      connectionId: existing.id,
      name: existing.name,
      authMode: existing.authMode,
      issuer: existing.issuer ?? undefined,
      authorizationUrl: existing.authorizationUrl ?? undefined,
      tokenUrl: existing.tokenUrl ?? undefined,
      scopes: existing.scopes.length > 0 ? existing.scopes.join(" ") : undefined,
    };
  }

  return c.html(
    renderAddServerHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      draft,
      savedEndpointHost,
    }),
  );
}

/** Probes a Streamable HTTP MCP server and creates/reuses its connection record without duplicates. */
export async function handleIntegrationNewSubmit(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;
  const { fields } = parsed;

  const connectionIdField = fields["connection_id"]?.trim() || undefined;
  let existingById: McpConnectionView | null = null;
  if (connectionIdField) {
    existingById = await getConnection(auth.db, c.env, auth.session.user_id, connectionIdField);
    if (!existingById) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);
  }
  const savedEndpointHost = existingById?.endpointHost;

  const authMode = parseOptionalAuthMode(fields["auth_mode"]);
  if (!authMode) {
    return c.html(
      renderAddServerHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        draft: redactDraftForRender(buildDraftFromFields(fields, existingById?.authMode ?? "auto")),
        savedEndpointHost,
        notice: { kind: "error", message: "Unsupported authentication mode." },
      }),
      400,
    );
  }

  const draft = buildDraftFromFields(fields, authMode);
  const safeDraft = redactDraftForRender(draft);
  const name = draft.name ?? "";
  const submittedEndpointUrl = draft.endpointUrl ?? "";

  const endpointUrl = submittedEndpointUrl || existingById?.endpointUrl || "";
  const endpointSecrets = [
    ...collectUrlSecrets(submittedEndpointUrl),
    ...collectUrlSecrets(existingById?.endpointUrl),
  ];

  if (!name || name.length > 120) {
    return c.html(
      renderAddServerHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        draft: safeDraft,
        savedEndpointHost,
        notice: { kind: "error", message: "Connection name must be between 1 and 120 characters." },
      }),
      400,
    );
  }
  if (!endpointUrl) {
    return c.html(
      renderAddServerHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        draft: safeDraft,
        savedEndpointHost,
        notice: { kind: "error", message: "HTTPS MCP endpoint URL is required." },
      }),
      400,
    );
  }

  const overrides = buildOverridesFromFields(fields);
  const probe = await probeMcpConnection({
    endpointUrl,
    authMode,
    clientMetadataUrl: c.env.MCP_OAUTH_CLIENT_METADATA_URL,
    overrides,
  });

  if (probe.kind === "unsupported_transport" || probe.kind === "error") {
    const safeProbeMessage = sanitizeSecretMessage(
      probe.message,
      endpointSecrets,
      "Failed to probe MCP endpoint",
    );
    if (existingById) {
      await markConnectionStatus(auth.db, c.env, auth.session.user_id, existingById.id, {
        status: "error",
        lastError: safeProbeMessage,
      }).catch(() => null);
    }
    const status = probe.kind === "unsupported_transport" || PROBE_BAD_REQUEST_CODES.has(probe.code)
      ? 400
      : 502;
    return c.html(
      renderAddServerHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        draft: safeDraft,
        savedEndpointHost,
        notice: { kind: "error", message: safeProbeMessage },
      }),
      status,
    );
  }

  let normalizedEndpointUrl = probe.endpointUrl;
  try {
    normalizedEndpointUrl = normalizeEndpoint(probe.endpointUrl).endpointUrl;
  } catch {
    // Keep validated URL returned by probeMcpConnection.
  }

  const discoveredOAuth =
    probe.kind === "oauth_discovered" || probe.kind === "manual_credentials_required"
      ? probe.oauth
      : probe.kind === "anonymous_ok"
        ? probe.oauth
        : undefined;
  const resolvedIssuer = overrides?.issuer ?? discoveredOAuth?.issuer ?? null;
  const resolvedScopes = overrides?.scopes ?? [];

  let connection: McpConnectionView | null;
  try {
    let target = existingById;
    if (!target) {
      const existingList = await listConnections(auth.db, c.env, auth.session.user_id);
      target =
        existingList.find(
          (item) =>
            item.endpointUrl === normalizedEndpointUrl &&
            item.name === name &&
            !item.hasActiveGrant &&
            item.status !== "connected",
        ) ?? null;
    }

    if (target) {
      const endpointChanged = target.endpointUrl !== normalizedEndpointUrl;
      const clearIncompatibleProfile =
        authMode === "none" ||
        authMode === "token" ||
        endpointChanged ||
        (target.oauthProfileId !== null && target.issuer !== resolvedIssuer);
      connection = await updateConnection(auth.db, c.env, auth.session.user_id, target.id, {
        name,
        endpointUrl: normalizedEndpointUrl,
        authMode,
        issuer: resolvedIssuer,
        authorizationUrl: overrides?.authorizationUrl ?? null,
        tokenUrl: overrides?.tokenUrl ?? null,
        scopes: resolvedScopes,
        ...(clearIncompatibleProfile ? { oauthProfileId: null } : {}),
        lastError: null,
      });
    } else {
      connection = await createConnection(auth.db, c.env, auth.session.user_id, {
        name,
        endpointUrl: normalizedEndpointUrl,
        authMode,
        issuer: resolvedIssuer,
        authorizationUrl: overrides?.authorizationUrl ?? null,
        tokenUrl: overrides?.tokenUrl ?? null,
        scopes: resolvedScopes,
      });
    }
  } catch (error) {
    const formatted = formatIntegrationError(error, endpointSecrets);
    return c.html(
      renderAddServerHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        draft: safeDraft,
        savedEndpointHost,
        notice: { kind: "error", message: formatted.message },
      }),
      formatted.status,
    );
  }

  if (!connection) {
    return renderErrorHtml(c, 404, "Integration not found.", auth.nav);
  }

  return c.html(
    renderAuthSelectionHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      connection,
      probe,
      callbackUrl: resolveCallbackUrl(c),
    }),
    200,
  );
}

/** Serves `GET /setup/integrations/:id/auth` by probing the connection and showing auth choices. */
export async function handleIntegrationAuthStep(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c);
  if (auth.response) return auth.response;

  const id = c.req.param("id")?.trim() ?? "";
  const connection = await getConnection(auth.db, c.env, auth.session.user_id, id);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);

  const probe = await probeMcpConnection({
    endpointUrl: connection.endpointUrl,
    authMode: connection.authMode,
    clientMetadataUrl: c.env.MCP_OAUTH_CLIENT_METADATA_URL,
    overrides: buildOverridesFromConnection(connection),
  });

  return c.html(
    renderAuthSelectionHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      connection,
      probe,
      callbackUrl: resolveCallbackUrl(c),
    }),
  );
}

/** Verifies and connects an unauthenticated MCP server via `POST /setup/integrations/:id/connect-none`. */
export async function handleIntegrationConnectNone(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;

  const id = c.req.param("id")?.trim() ?? "";
  const connection = await getConnection(auth.db, c.env, auth.session.user_id, id);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);

  const result = await configureNoneConnection(auth.db, c.env, auth.session.user_id, {
    connectionId: connection.id,
  });
  if (result.status === "connected") {
    return c.redirect(`/setup/integrations/${encodeURIComponent(connection.id)}/tools?notice=connected`, 303);
  }

  return renderErrorHtml(
    c,
    result.status === "authorization_required" || result.status === "unsupported_transport" ? 400 : 502,
    sanitizeSecretMessage(
      result.message,
      collectUrlSecrets(connection.endpointUrl),
      "Failed to verify connection",
    ),
    auth.nav,
  );
}

/** Serves `GET /setup/integrations/:id` with connection metadata, status, and actions. */
export async function handleIntegrationDetail(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c);
  if (auth.response) return auth.response;

  const id = c.req.param("id")?.trim() ?? "";
  const connection = await getConnection(auth.db, c.env, auth.session.user_id, id);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);

  const profile = connection.oauthProfileId
    ? await getOAuthProfile(auth.db, c.env, auth.session.user_id, connection.oauthProfileId)
    : null;
  const statusKey = c.req.query("status");
  const notice = statusKey ? DETAIL_STATUS_NOTICES[statusKey] : undefined;

  return c.html(
    renderConnectionDetailHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      connection,
      profile,
      notice,
    }),
  );
}

/** Serves `GET /setup/integrations/:id/edit`. */
export async function handleIntegrationEditForm(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c);
  if (auth.response) return auth.response;

  const id = c.req.param("id")?.trim() ?? "";
  const [connection, profiles] = await Promise.all([
    getConnection(auth.db, c.env, auth.session.user_id, id),
    listOAuthProfiles(auth.db, c.env, auth.session.user_id),
  ]);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);

  return c.html(
    renderEditConnectionHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      connection,
      profiles,
    }),
  );
}

/** Updates connection settings via `POST /setup/integrations/:id/edit`. */
export async function handleIntegrationEditSubmit(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;
  const { fields } = parsed;

  const id = c.req.param("id")?.trim() ?? "";
  const [connection, profiles] = await Promise.all([
    getConnection(auth.db, c.env, auth.session.user_id, id),
    listOAuthProfiles(auth.db, c.env, auth.session.user_id),
  ]);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);

  const authMode = parseOptionalAuthMode(fields["auth_mode"] ?? connection.authMode);
  if (!authMode) {
    return c.html(
      renderEditConnectionHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        connection,
        profiles,
        draft: redactDraftForRender(buildDraftFromFields(fields, connection.authMode)),
        notice: { kind: "error", message: "Unsupported authentication mode." },
      }),
      400,
    );
  }

  const draft = buildDraftFromFields(fields, authMode);
  const safeDraft = redactDraftForRender(draft);
  const submittedEndpointUrl = draft.endpointUrl?.trim() ?? "";
  const endpointSecrets = [
    ...collectUrlSecrets(connection.endpointUrl),
    ...collectUrlSecrets(submittedEndpointUrl),
  ];
  const scopes = fields["scopes"] !== undefined ? splitScopes(fields["scopes"]) : undefined;
  const customHeaderRaw = fields["custom_header_name"];
  const oauthProfileId =
    authMode === "none" || authMode === "token"
      ? null
      : fields["oauth_profile_id"] !== undefined
        ? fields["oauth_profile_id"].trim() || null
        : undefined;

  try {
    const updated = await updateConnection(auth.db, c.env, auth.session.user_id, connection.id, {
      name: draft.name,
      // Blank endpoint_url retains the saved endpoint URL and active grant.
      ...(submittedEndpointUrl ? { endpointUrl: submittedEndpointUrl } : {}),
      authMode,
      oauthProfileId,
      issuer: fields["issuer"] !== undefined ? fields["issuer"].trim() || null : undefined,
      authorizationUrl:
        fields["authorization_url"] !== undefined
          ? fields["authorization_url"].trim() || null
          : undefined,
      tokenUrl:
        fields["token_url"] !== undefined ? fields["token_url"].trim() || null : undefined,
      scopes,
      customHeaderName:
        customHeaderRaw !== undefined ? customHeaderRaw.trim() || null : undefined,
    });
    if (!updated) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);
    return c.redirect(`/setup/integrations/${encodeURIComponent(updated.id)}?status=updated`, 303);
  } catch (error) {
    const formatted = formatIntegrationError(error, endpointSecrets);
    return c.html(
      renderEditConnectionHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        connection,
        profiles,
        draft: safeDraft,
        notice: { kind: "error", message: formatted.message },
      }),
      formatted.status,
    );
  }
}

/** Serves `GET /setup/integrations/:id/token` (never displays saved token values). */
export async function handleIntegrationTokenForm(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c);
  if (auth.response) return auth.response;

  const id = c.req.param("id")?.trim() ?? "";
  const connection = await getConnection(auth.db, c.env, auth.session.user_id, id);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);
  if (connection.authMode !== "token" && connection.authMode !== "auto") {
    return renderErrorHtml(
      c,
      400,
      `Switch authentication mode from "${connection.authMode}" to "Token / API key" or "Auto-detect" before saving a static token.`,
      auth.nav,
    );
  }

  return c.html(
    renderTokenSetupHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      connection,
    }),
  );
}

/** Verifies and saves encrypted static token/API key via `POST /setup/integrations/:id/token`. */
export async function handleIntegrationTokenSubmit(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;
  const { fields } = parsed;

  const id = c.req.param("id")?.trim() ?? "";
  const connection = await getConnection(auth.db, c.env, auth.session.user_id, id);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);

  const rawHeaderName = (fields["header_name"] ?? "Authorization").trim() || "Authorization";
  const customHeaderName = rawHeaderName.toLowerCase() === "authorization" ? null : rawHeaderName;
  const tokenValue = (fields["header_value"] ?? "").trim();

  if (!tokenValue) {
    return c.html(
      renderTokenSetupHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        connection,
        draftHeaderName: rawHeaderName,
        notice: { kind: "error", message: "Token or API key value is required." },
      }),
      400,
    );
  }

  let result;
  const tokenSecrets = [tokenValue, ...collectUrlSecrets(connection.endpointUrl)];
  try {
    result = await configureStaticTokenConnection(auth.db, c.env, auth.session.user_id, {
      connectionId: connection.id,
      token: tokenValue,
      customHeaderName,
    });
  } catch (error) {
    const formatted = formatIntegrationError(error, tokenSecrets);
    return c.html(
      renderTokenSetupHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        connection,
        draftHeaderName: rawHeaderName,
        notice: { kind: "error", message: formatted.message },
      }),
      formatted.status,
    );
  }

  if (result.status === "connected") {
    return c.redirect(`/setup/integrations/${encodeURIComponent(connection.id)}/tools?notice=token_saved`, 303);
  }

  const httpStatus =
    result.status === "authorization_required" || result.status === "unsupported_transport"
      ? 400
      : result.code === "invalid_header" || result.code === "invalid_token" || result.code === "invalid_auth_mode" || result.code === "unsafe_header"
        ? 400
        : result.code === "missing_encryption_key" || result.code === "invalid_encryption_key"
          ? 503
          : 502;

  return c.html(
    renderTokenSetupHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      connection,
      draftHeaderName: rawHeaderName,
      notice: {
        kind: "error",
        message: sanitizeSecretMessage(result.message, tokenSecrets),
      },
    }),
    httpStatus,
  );
}

async function loadOAuthDiscoveryForView(
  c: Context<App>,
  connection: McpConnectionView,
): Promise<{
  oauthSummary: McpDiscoveredOAuthSummary | null;
  anonymousListingSucceeded: boolean;
  discoveryNotice?: IntegrationNotice;
}> {
  const probe = await probeMcpConnection({
    endpointUrl: connection.endpointUrl,
    authMode: "oauth",
    clientMetadataUrl: c.env.MCP_OAUTH_CLIENT_METADATA_URL,
    overrides: buildOverridesFromConnection(connection),
  });
  if (probe.kind === "oauth_discovered" || probe.kind === "manual_credentials_required") {
    return {
      oauthSummary: probe.oauth,
      anonymousListingSucceeded: probe.anonymousListingSucceeded,
    };
  }
  if (probe.kind === "error" || probe.kind === "unsupported_transport") {
    return {
      oauthSummary: null,
      anonymousListingSucceeded: false,
      discoveryNotice: {
        kind: probe.code === "incomplete_oauth_metadata" ? "warn" : "error",
        message: sanitizeSecretMessage(
          probe.message,
          collectUrlSecrets(connection.endpointUrl),
          "OAuth discovery failed",
        ),
      },
    };
  }
  return { oauthSummary: null, anonymousListingSucceeded: false };
}

/** Serves `GET /setup/integrations/:id/oauth` for OAuth setup, profile selection, or manual creds. */
export async function handleIntegrationOAuthForm(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c);
  if (auth.response) return auth.response;

  const id = c.req.param("id")?.trim() ?? "";
  const [connection, profiles] = await Promise.all([
    getConnection(auth.db, c.env, auth.session.user_id, id),
    listOAuthProfiles(auth.db, c.env, auth.session.user_id),
  ]);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);
  if (connection.authMode === "none" || connection.authMode === "token") {
    return renderErrorHtml(
      c,
      400,
      `Switch authentication mode from "${connection.authMode}" to "OAuth 2.0" or "Auto-detect" before starting OAuth.`,
      auth.nav,
    );
  }

  const discovery = await loadOAuthDiscoveryForView(c, connection);
  return c.html(
    renderOAuthSetupHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      connection,
      profiles,
      oauthSummary: discovery.oauthSummary,
      callbackUrl: resolveCallbackUrl(c),
      anonymousListingSucceeded: discovery.anonymousListingSucceeded,
      notice: discovery.discoveryNotice,
    }),
  );
}

/** Starts OAuth authorization and redirects (`302`) to the provider via `POST /setup/integrations/:id/oauth`. */
export async function handleIntegrationOAuthSubmit(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;
  const { fields } = parsed;

  const id = c.req.param("id")?.trim() ?? "";
  const [connection, profiles] = await Promise.all([
    getConnection(auth.db, c.env, auth.session.user_id, id),
    listOAuthProfiles(auth.db, c.env, auth.session.user_id),
  ]);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);

  const callbackUrl = resolveCallbackUrl(c);
  const rawClientMode = (fields["client_mode"] ?? "auto").trim();
  const clientMode: "auto" | "profile" | "manual" =
    rawClientMode === "profile" || rawClientMode === "manual" ? rawClientMode : "auto";
  const oauthProfileId = fields["oauth_profile_id"]?.trim() || undefined;
  const clientId = fields["client_id"]?.trim() || "";
  const clientSecret = fields["client_secret"]?.trim() || undefined;
  const saveProfileName = fields["save_profile_name"]?.trim() || undefined;
  const scopesRaw = fields["scopes"]?.trim() || "";
  const scopes = scopesRaw ? splitScopes(scopesRaw) : undefined;
  const overrides = buildOverridesFromFields(fields);

  const draft: IntegrationFormDraft = {
    clientMode,
    oauthProfileId,
    clientId: clientId || undefined,
    saveProfileName,
    scopes: scopesRaw || undefined,
    issuer: overrides?.issuer ?? undefined,
    authorizationUrl: overrides?.authorizationUrl ?? undefined,
    tokenUrl: overrides?.tokenUrl ?? undefined,
  };

  if (!callbackUrl) {
    return c.html(
      renderOAuthSetupHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        connection,
        profiles,
        oauthSummary: null,
        callbackUrl: null,
        draft,
        notice: { kind: "error", message: "OAuth callback URL is misconfigured on this Worker." },
      }),
      500,
    );
  }

  if (clientMode === "profile" && !oauthProfileId) {
    return c.html(
      renderOAuthSetupHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        connection,
        profiles,
        oauthSummary: null,
        callbackUrl,
        draft,
        notice: { kind: "error", message: "Select a saved OAuth profile to continue." },
      }),
      400,
    );
  }

  if (clientMode === "manual" && !clientId) {
    return c.html(
      renderOAuthSetupHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        connection,
        profiles,
        oauthSummary: null,
        callbackUrl,
        draft,
        notice: { kind: "error", message: "Enter a pre-registered OAuth client ID to continue." },
      }),
      400,
    );
  }

  let result;
  try {
    result = await startConnectionOAuth(
      auth.db,
      c.env,
      auth.session.user_id,
      auth.session.id,
      {
        connectionId: connection.id,
        redirectUri: callbackUrl,
        clientMetadataUrl: c.env.MCP_OAUTH_CLIENT_METADATA_URL,
        oauthProfileId:
          clientMode === "profile"
            ? oauthProfileId
            : clientMode === "auto"
              ? null
              : undefined,
        manualCredentials:
          clientMode === "manual"
            ? {
                clientId,
                ...(clientSecret ? { clientSecret } : {}),
                ...(saveProfileName ? { saveAsProfileName: saveProfileName } : {}),
              }
            : undefined,
        scopes,
        overrides,
        forceReauthorization: true,
      },
    );
  } catch (error) {
    const formatted = formatIntegrationError(error, [
      clientSecret,
      ...collectUrlSecrets(connection.endpointUrl),
    ]);
    return c.html(
      renderOAuthSetupHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        connection,
        profiles,
        oauthSummary: null,
        callbackUrl,
        draft,
        notice: { kind: "error", message: formatted.message },
      }),
      formatted.status,
    );
  }

  if (result.status === "redirect") {
    return c.redirect(result.authorizationUrl, 302);
  }

  if (result.status === "manual_credentials_required") {
    return c.html(
      renderOAuthSetupHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        connection,
        profiles,
        oauthSummary: result.oauth,
        callbackUrl,
        draft: { ...draft, clientMode: "manual" },
        notice: { kind: "warn", message: result.message },
      }),
      400,
    );
  }

  const httpStatus =
    result.code === "connection_not_found" || result.code === "profile_not_found"
      ? 404
      : result.code === "missing_encryption_key" || result.code === "invalid_encryption_key"
        ? 503
        : 400;

  return c.html(
    renderOAuthSetupHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      connection,
      profiles,
      oauthSummary: null,
      callbackUrl,
      draft,
      notice: {
        kind: "error",
        message: sanitizeSecretMessage(result.message, [
          clientSecret,
          ...collectUrlSecrets(connection.endpointUrl),
        ]),
      },
    }),
    httpStatus,
  );
}

/** Serves `GET /setup/integrations/:id/tools` with Deny/Ask/Allow controls. */
export async function handleIntegrationTools(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c);
  if (auth.response) return auth.response;

  const id = c.req.param("id")?.trim() ?? "";
  const connection = await getConnection(auth.db, c.env, auth.session.user_id, id);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);

  const [tools, enabledTools] = await Promise.all([
    listConnectionTools(auth.db, c.env, auth.session.user_id, connection.id),
    listEnabledCatalogToolsForUser(auth.db, c.env, auth.session.user_id),
  ]);
  const catalog = await buildDynamicToolCatalog(enabledTools);
  const catalogDiagnostics = catalog.diagnostics.filter((d) => d.connectionId === connection.id);
  const acceptedToolNames = new Set<string>();
  for (const binding of catalog.byFunctionName.values()) {
    if (binding.connectionId === connection.id) {
      acceptedToolNames.add(binding.toolName);
    }
  }
  return c.html(
    renderToolPermissionsHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      connection,
      tools,
      catalogDiagnostics,
      acceptedToolNames,
      notice: buildToolsNotice(c, tools),
    }),
  );
}

/** Updates a single tool's permission (`deny` | `ask` | `allow`) via `POST /setup/integrations/:id/tools/permission`. */
export async function handleIntegrationToolPermission(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;
  const { fields } = parsed;

  const id = c.req.param("id")?.trim() ?? "";
  const connection = await getConnection(auth.db, c.env, auth.session.user_id, id);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);

  const toolId = (fields["tool_id"] ?? "").trim();
  const permission = (fields["permission"] ?? "").trim();
  if (!toolId || !VALID_PERMISSIONS.has(permission as McpToolPermission)) {
    return renderErrorHtml(c, 400, "Invalid tool permission request.", auth.nav);
  }

  const updated = await setToolPermission(
    auth.db,
    c.env,
    auth.session.user_id,
    connection.id,
    toolId,
    permission as McpToolPermission,
  );
  if (!updated) return renderErrorHtml(c, 404, "Tool not found in this connection catalog.", auth.nav);

  return c.redirect(
    `/setup/integrations/${encodeURIComponent(connection.id)}/tools?notice=permission_updated&tool_id=${encodeURIComponent(toolId)}&perm=${encodeURIComponent(permission)}`,
    303,
  );
}

/** Refreshes a connection's discovered tool catalog via `POST /setup/integrations/:id/refresh`. */
export async function handleIntegrationRefresh(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;

  const id = c.req.param("id")?.trim() ?? "";
  const connection = await getConnection(auth.db, c.env, auth.session.user_id, id);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);
  if (!connection.enabled) {
    return renderErrorHtml(c, 400, "Enable this connection before refreshing tools.", auth.nav);
  }

  const endpointSecrets = collectUrlSecrets(connection.endpointUrl);
  let headersResult;
  try {
    headersResult = await getValidConnectionAuthHeaders(auth.db, c.env, auth.session.user_id, connection.id);
  } catch (error) {
    const formatted = formatIntegrationError(error, endpointSecrets);
    return renderErrorHtml(c, formatted.status, formatted.message, auth.nav);
  }

  const encodedId = encodeURIComponent(connection.id);
  if (headersResult.kind === "authorization_required") {
    return c.redirect(`/setup/integrations/${encodedId}/tools?notice=auth_required`, 303);
  }
  if (headersResult.kind === "error") {
    await markConnectionStatus(auth.db, c.env, auth.session.user_id, connection.id, {
      status: "error",
      lastError: sanitizeSecretMessage(headersResult.message, endpointSecrets),
    }).catch(() => null);
    return c.redirect(`/setup/integrations/${encodedId}/tools?notice=refresh_failed`, 303);
  }

  const discovery = await discoverAndSaveCatalog({
    db: auth.db,
    env: c.env,
    userId: auth.session.user_id,
    connectionId: connection.id,
    endpointUrl: connection.endpointUrl,
    headers: headersResult.headers,
  });

  const secretsToScrub = [
    ...endpointSecrets,
    ...extractAuthHeaderSecrets(headersResult.headers),
  ];
  const grantGuard = headersResult.kind === "headers" ? headersResult.grantId : null;

  if (discovery.ok) {
    await markConnectionStatus(auth.db, c.env, auth.session.user_id, connection.id, {
      status: "connected",
      lastError: null,
      expectedGrantId: grantGuard,
    }).catch(() => null);
    const { addedCount, updatedCount, resetToAskCount, removedCount } = discovery.catalog;
    return c.redirect(
      `/setup/integrations/${encodedId}/tools?notice=refreshed&added=${addedCount}&updated=${updatedCount}&reset=${resetToAskCount}&removed=${removedCount}`,
      303,
    );
  }

  const sanitizedMsg = sanitizeSecretMessage(discovery.message, secretsToScrub);
  const nextStatus =
    discovery.code === "authorization_required" || discovery.status === 401 || discovery.status === 403
      ? "authorization_required"
      : "unavailable";
  await markConnectionStatus(auth.db, c.env, auth.session.user_id, connection.id, {
    status: nextStatus,
    lastError: sanitizedMsg,
    expectedGrantId: grantGuard,
  }).catch(() => null);

  return c.redirect(
    `/setup/integrations/${encodedId}/tools?notice=${nextStatus === "authorization_required" ? "auth_required" : "refresh_failed"}`,
    303,
  );
}

async function renderConnectionConfirmation(
  c: Context<App>,
  render: typeof renderDisableConfirmHtml,
): Promise<Response> {
  const auth = await requireIntegrationSession(c);
  if (auth.response) return auth.response;

  const id = c.req.param("id")?.trim() ?? "";
  const connection = await getConnection(auth.db, c.env, auth.session.user_id, id);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);
  return c.html(render({ nav: auth.nav, csrfToken: auth.session.csrf_token, connection }));
}

/** Serves `GET /setup/integrations/:id/reconnect` confirmation page. */
export async function handleIntegrationReconnectConfirm(c: Context<App>): Promise<Response> {
  return renderConnectionConfirmation(c, renderReconnectConfirmHtml);
}

/** Routes reconnect flow appropriately via `POST /setup/integrations/:id/reconnect`. */
export async function handleIntegrationReconnectSubmit(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;

  const id = c.req.param("id")?.trim() ?? "";
  const connection = await getConnection(auth.db, c.env, auth.session.user_id, id);
  if (!connection) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);

  const encodedId = encodeURIComponent(connection.id);
  if (connection.authMode === "token") {
    return c.redirect(`/setup/integrations/${encodedId}/token`, 303);
  }
  if (connection.authMode === "oauth") {
    return c.redirect(`/setup/integrations/${encodedId}/oauth`, 303);
  }
  if (connection.authMode === "none") {
    const result = await configureNoneConnection(auth.db, c.env, auth.session.user_id, {
      connectionId: connection.id,
    });
    if (result.status === "connected") {
      return c.redirect(`/setup/integrations/${encodedId}/tools?notice=connected`, 303);
    }
    return c.html(
      renderReconnectConfirmHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        connection,
        notice: {
          kind: "error",
          message: sanitizeSecretMessage(
            result.message,
            collectUrlSecrets(connection.endpointUrl),
            "Failed to verify connection",
          ),
        },
      }),
      result.status === "authorization_required" || result.status === "unsupported_transport" ? 400 : 502,
    );
  }
  return c.redirect(`/setup/integrations/${encodedId}/auth`, 303);
}

/** Serves `GET /setup/integrations/:id/disable` confirmation page. */
export async function handleIntegrationDisableConfirm(c: Context<App>): Promise<Response> {
  return renderConnectionConfirmation(c, renderDisableConfirmHtml);
}

async function setConnectionEnabledFromRequest(c: Context<App>, enabled: boolean): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;

  const id = c.req.param("id")?.trim() ?? "";
  const updated = await setConnectionEnabled(auth.db, c.env, auth.session.user_id, id, enabled);
  if (!updated) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);

  return c.redirect(`/setup/integrations/${encodeURIComponent(id)}?status=${enabled ? "enabled" : "disabled"}`, 303);
}

/** Disables a connection via `POST /setup/integrations/:id/disable`. */
export function handleIntegrationDisableSubmit(c: Context<App>): Promise<Response> {
  return setConnectionEnabledFromRequest(c, false);
}

/** Enables a disabled connection via `POST /setup/integrations/:id/enable`. */
export function handleIntegrationEnableSubmit(c: Context<App>): Promise<Response> {
  return setConnectionEnabledFromRequest(c, true);
}

/** Serves `GET /setup/integrations/:id/delete` confirmation page. */
export async function handleIntegrationDeleteConfirm(c: Context<App>): Promise<Response> {
  return renderConnectionConfirmation(c, renderDeleteConfirmHtml);
}

/** Best-effort revokes OAuth token and deletes a connection via `POST /setup/integrations/:id/delete`. */
export async function handleIntegrationDeleteSubmit(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;

  const id = c.req.param("id")?.trim() ?? "";
  const existing = await getConnection(auth.db, c.env, auth.session.user_id, id);
  if (!existing) return renderErrorHtml(c, 404, "Integration not found.", auth.nav);

  if (existing.hasActiveGrant) {
    await revokeConnectionOAuthToken(auth.db, c.env, auth.session.user_id, id).catch(() => null);
  }
  await deleteConnection(auth.db, c.env, auth.session.user_id, id);

  return c.redirect("/setup/integrations?status=deleted", 303);
}
