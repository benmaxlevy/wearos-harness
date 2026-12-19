import type {
  IntegrationConsentOutcomeView,
  IntegrationFormDraft,
  IntegrationNotice,
  IntegrationToolAnnotationHints,
  IntegrationToolSchemaDiagnostic,
  McpAuthMode,
  McpConnectionStatus,
  McpConnectionView,
  McpDiscoveredOAuthSummary,
  McpProbeResult,
  McpToolPermission,
  McpToolView,
  OAuthProfileView,
  ToolSchemaDiagnostic,
} from "../types/integrations";
import { escapeHtml, formatTimestampHtml, renderPageShell, type PageNavContext } from "./layout";

const AUTH_MODE_LABELS: Record<McpAuthMode, string> = {
  auto: "Auto-detect",
  none: "None",
  token: "Token / API key",
  oauth: "OAuth 2.0",
};

const UNSUPPORTED_SCHEMA_KEYWORDS = ["$ref", "oneOf", "anyOf", "allOf", "not", "patternProperties"] as const;

function renderIntegrationStatusBadge(status: McpConnectionStatus): string {
  switch (status) {
    case "connected":
      return '<span class="badge badge-ok">Connected</span>';
    case "authorization_required":
      return '<span class="badge badge-warn">Authorization required</span>';
    case "unavailable":
      return '<span class="badge badge-warn">Unavailable</span>';
    case "pending":
      return '<span class="badge badge-info">Pending setup</span>';
    case "disabled":
      return '<span class="badge badge-muted">Disabled</span>';
    case "error":
      return '<span class="badge badge-error">Error</span>';
  }
}

function renderAuthModeLabel(authMode: McpAuthMode): string {
  return AUTH_MODE_LABELS[authMode];
}

function renderNotice(notice?: IntegrationNotice): string {
  if (!notice) return "";
  const cls =
    notice.kind === "error"
      ? "notice notice-error"
      : notice.kind === "warn"
        ? "notice notice-warn"
        : "notice notice-success";
  const role = notice.kind === "error" ? "alert" : "status";
  return `<div class="${cls}" role="${role}">${escapeHtml(notice.message)}</div>`;
}

function renderBreadcrumb(items: Array<{ label: string; href?: string }>): string {
  const parts = items.map((item, idx) => {
    const label = escapeHtml(item.label);
    const sep = idx > 0 ? '<span aria-hidden="true">/</span>' : "";
    if (item.href) {
      return `${sep}<a href="${escapeHtml(item.href)}">${label}</a>`;
    }
    return `${sep}<span>${label}</span>`;
  });
  return `<nav class="breadcrumb" aria-label="Breadcrumb">${parts.join("")}</nav>`;
}

function renderScopeChips(scopes: string[]): string {
  if (scopes.length === 0) return '<span class="muted">None configured</span>';
  return `<ul class="scope-list">${scopes
    .map((scope) => `<li class="scope-chip">${escapeHtml(scope)}</li>`)
    .join("")}</ul>`;
}

function renderCallbackUrlBox(callbackUrl: string | null): string {
  if (!callbackUrl) {
    return '<div class="notice notice-warn" role="status">OAuth callback URL could not be generated. Check MCP_OAUTH_REDIRECT_URI configuration.</div>';
  }
  return `
    <div class="field">
      <span>Harness OAuth callback URL</span>
      <div class="code-box" role="region" aria-label="Harness OAuth callback URL">${escapeHtml(callbackUrl)}</div>
      <span class="field-hint">Register this exact redirect URI in your OAuth provider when using manual credentials.</span>
    </div>`;
}

function renderToolCountLabel(conn: McpConnectionView): string {
  if (conn.toolCount === 0) return "0 tools";
  if (!conn.enabled) return `${conn.toolCount} discovered (disabled)`;
  return `${conn.enabledToolCount} of ${conn.toolCount} enabled`;
}

function extractAnnotationHints(
  annotations: Record<string, unknown> | null,
): IntegrationToolAnnotationHints {
  return {
    readOnly: annotations?.readOnlyHint === true,
    destructive: annotations?.destructiveHint === true,
    idempotent: annotations?.idempotentHint === true,
    openWorld: annotations?.openWorldHint === true,
  };
}

function scanUnsupportedKeyword(value: unknown, depth: number): string | undefined {
  if (depth > 8 || value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const key of UNSUPPORTED_SCHEMA_KEYWORDS) {
    if (key in record) {
      return `Schema uses ${key}, which may not be compatible with model declarations.`;
    }
  }
  if (record.additionalProperties && typeof record.additionalProperties === "object") {
    return "Schema uses object additionalProperties, which may not be compatible with model declarations.";
  }
  if (record.properties && typeof record.properties === "object" && !Array.isArray(record.properties)) {
    for (const propSchema of Object.values(record.properties as Record<string, unknown>)) {
      const nested = scanUnsupportedKeyword(propSchema, depth + 1);
      if (nested) return nested;
    }
  }
  if (record.items && typeof record.items === "object") {
    const nestedItems = scanUnsupportedKeyword(record.items, depth + 1);
    if (nestedItems) return nestedItems;
  }
  return undefined;
}

function inspectToolSchemaDiagnostic(
  schema: Record<string, unknown>,
): IntegrationToolSchemaDiagnostic {
  if (schema.type !== undefined && schema.type !== "object") {
    return {
      supported: false,
      reason: `Root input schema type "${String(schema.type)}" must be "object".`,
    };
  }
  const unsupported = scanUnsupportedKeyword(schema, 0);
  if (unsupported) {
    return { supported: false, reason: unsupported };
  }
  return { supported: true };
}

function renderOAuthSummaryDetails(oauth: McpDiscoveredOAuthSummary): string {
  const methodLabel =
    oauth.registrationMethod === "cimd"
      ? "Client metadata document (CIMD)"
      : oauth.registrationMethod === "dcr"
        ? "Dynamic client registration (DCR)"
        : "Pre-registered client credentials required";

  return `
    <dl class="kv-list">
      <div class="kv-row">
        <dt>Authorization issuer</dt>
        <dd class="mono">${escapeHtml(oauth.issuer)}</dd>
      </div>
      <div class="kv-row">
        <dt>Client registration</dt>
        <dd>${escapeHtml(methodLabel)}</dd>
      </div>
      <div class="kv-row">
        <dt>Authorization URL</dt>
        <dd class="mono">${escapeHtml(oauth.authorizationUrl ?? "Not advertised")}</dd>
      </div>
      <div class="kv-row">
        <dt>Token URL</dt>
        <dd class="mono">${escapeHtml(oauth.tokenUrl ?? "Not advertised")}</dd>
      </div>
      <div class="kv-row">
        <dt>Supported scopes</dt>
        <dd>${renderScopeChips(oauth.scopesSupported)}</dd>
      </div>
    </dl>`;
}

function renderOAuthMethodShortLabel(oauth: McpDiscoveredOAuthSummary): string {
  if (oauth.registrationMethod === "cimd") return "CIMD";
  if (oauth.registrationMethod === "dcr") return "DCR";
  return "Manual credentials";
}

function renderOAuthSummaryBar(
  oauth: McpDiscoveredOAuthSummary,
  options: { open?: boolean; extraHtml?: string } = {},
): string {
  const methodBadge = `<span class="badge ${oauth.requiresManualCredentials ? "badge-warn" : "badge-info"}">${escapeHtml(renderOAuthMethodShortLabel(oauth))}</span>`;
  return `
    <details class="meta-details"${options.open ? " open" : ""}>
      <summary>
        <span class="meta-details-label">
          <strong>Discovered</strong>
          <span class="mono">${escapeHtml(oauth.issuer)}</span>
          ${methodBadge}
        </span>
        <span class="meta-details-toggle">Details</span>
      </summary>
      <div class="meta-details-body">
        ${renderOAuthSummaryDetails(oauth)}
        ${options.extraHtml ?? ""}
      </div>
    </details>`;
}

function renderProfileSelectOptions(
  profiles: OAuthProfileView[],
  selectedProfileId: string,
  issuer: string | null,
): string {
  const formatOption = (profile: OAuthProfileView): string => {
    const selected = profile.id === selectedProfileId ? " selected" : "";
    const secretLabel = profile.hasClientSecret ? "secret saved" : "public";
    return `<option value="${escapeHtml(profile.id)}"${selected}>${escapeHtml(profile.name)} (${escapeHtml(profile.clientIdMasked)} · ${secretLabel})</option>`;
  };
  if (!issuer) {
    return profiles.map(formatOption).join("");
  }
  const matching = profiles.filter((p) => p.issuer === issuer);
  const others = profiles.filter((p) => p.issuer !== issuer);
  const parts: string[] = [];
  if (matching.length > 0) {
    parts.push(`<optgroup label="Matching issuer (${escapeHtml(issuer)})">${matching.map(formatOption).join("")}</optgroup>`);
  }
  if (others.length > 0) {
    parts.push(
      `<optgroup label="Other issuers">${others
        .map((profile) => {
          const selected = profile.id === selectedProfileId ? " selected" : "";
          return `<option value="${escapeHtml(profile.id)}"${selected}>${escapeHtml(profile.name)} — ${escapeHtml(profile.issuer)} (${escapeHtml(profile.clientIdMasked)})</option>`;
        })
        .join("")}</optgroup>`,
    );
  }
  return parts.join("");
}

function renderAuthModeRadio(
  value: McpAuthMode,
  selected: McpAuthMode,
  title: string,
  description: string,
): string {
  const checked = value === selected ? " checked" : "";
  return `
    <label class="radio-card">
      <input type="radio" name="auth_mode" value="${value}"${checked} />
      <span>
        <span class="radio-card-title">${escapeHtml(title)}</span>
        <span class="radio-card-desc">${escapeHtml(description)}</span>
      </span>
    </label>`;
}

/** Renders `GET /setup/integrations` listing user connections or the empty state. */
export function renderIntegrationsListHtml(input: {
  nav: PageNavContext;
  connections: McpConnectionView[];
  profileCount: number;
  catalogSummary?: {
    declaredCount: number;
    maxTools: number;
    diagnostics: ToolSchemaDiagnostic[];
  };
  notice?: IntegrationNotice;
}): string {
  const profileLabel =
    input.profileCount === 1
      ? "Manage OAuth profiles (1)"
      : `Manage OAuth profiles (${input.profileCount})`;

  const diagnostics = input.catalogSummary?.diagnostics ?? [];
  const excludedByConnection = new Map<string, number>();
  let limitExcluded = 0;
  let schemaExcluded = 0;
  for (const diag of diagnostics) {
    excludedByConnection.set(diag.connectionId, (excludedByConnection.get(diag.connectionId) ?? 0) + 1);
    if (diag.reason === "catalog_limit_exceeded") limitExcluded++;
    else schemaExcluded++;
  }
  const catalogNoticeHtml =
    input.catalogSummary && diagnostics.length > 0
      ? (() => {
          const parts: string[] = [];
          if (limitExcluded > 0) {
            parts.push(
              `${limitExcluded} over the ${input.catalogSummary.maxTools}-tool limit`,
            );
          }
          if (schemaExcluded > 0) {
            parts.push(`${schemaExcluded} with incompatible schema`);
          }
          const affected = Array.from(new Set(diagnostics.map((d) => d.connectionName))).join(", ");
          return `<div class="notice notice-warn" role="status">${escapeHtml(
            `${diagnostics.length} enabled tool${diagnostics.length === 1 ? " is" : "s are"} excluded from the assistant (${parts.join(", ")}). Affected: ${affected}.`,
          )}</div>`;
        })()
      : "";

  const emptyHtml = `
    <section class="card empty-state">
      <h2>No integrations connected yet</h2>
      <p class="muted">Add a remote HTTPS Streamable HTTP MCP server to extend your watch assistant with custom tools. General voice questions work even without integrations.</p>
      <div class="button-row">
        <a href="/setup/integrations/new" class="btn btn-primary">+ Add server</a>
      </div>
    </section>`;

  const listHtml = input.connections
    .map((conn) => {
      const encodedId = encodeURIComponent(conn.id);
      const needsAttention =
        conn.enabled &&
        (conn.status === "authorization_required" ||
          conn.status === "error" ||
          conn.status === "unavailable");
      const reconnectLink = needsAttention
        ? `<a href="/setup/integrations/${encodedId}/reconnect" class="btn btn-primary btn-sm">Reconnect</a>`
        : "";
      const excludedCount = excludedByConnection.get(conn.id) ?? 0;
      const excludedMeta =
        excludedCount > 0
          ? `<span>${excludedCount} excluded from assistant</span>`
          : "";
      const errorLine = conn.lastError
        ? `<p class="integration-error-line">${escapeHtml(conn.lastError)}</p>`
        : "";

      return `
        <article class="card integration-card">
          <div class="integration-card-main">
            <div class="integration-title-row">
              <a href="/setup/integrations/${encodedId}" class="integration-title">${escapeHtml(conn.name)}</a>
              ${renderIntegrationStatusBadge(conn.status)}
            </div>
            <div class="integration-meta-row">
              <span class="mono">${escapeHtml(conn.endpointHost)}</span>
              <span>${escapeHtml(renderAuthModeLabel(conn.authMode))}</span>
              <span>${escapeHtml(renderToolCountLabel(conn))}</span>
              ${excludedMeta}
            </div>
            ${errorLine}
          </div>
          <div class="integration-actions">
            ${reconnectLink}
            <a href="/setup/integrations/${encodedId}/tools" class="btn btn-ghost btn-sm">Tools</a>
            <a href="/setup/integrations/${encodedId}" class="btn btn-secondary btn-sm">Manage</a>
          </div>
        </article>`;
    })
    .join("");

  return renderPageShell({
    title: "Integrations · Wear OS Capture",
    nav: input.nav,
    body: `
      <div class="page-header">
        <div>
          <h1>Integrations</h1>
          <p class="subtitle">Connect remote HTTPS Streamable HTTP MCP servers and control per-tool permissions.</p>
        </div>
        <div class="integration-header-actions">
          <a href="/setup/integrations/profiles" class="btn btn-ghost btn-sm">${escapeHtml(profileLabel)}</a>
          <a href="/setup/integrations/new" class="btn btn-primary btn-sm">+ Add server</a>
        </div>
      </div>
      ${renderNotice(input.notice)}
      ${catalogNoticeHtml}
      ${input.connections.length === 0 ? emptyHtml : `<div class="integration-list">${listHtml}</div>`}
    `,
  });
}

/** Renders `GET /setup/integrations/new` for adding or retrying an MCP server setup. */
export function renderAddServerHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  draft?: IntegrationFormDraft;
  notice?: IntegrationNotice;
}): string {
  const draft = input.draft ?? {};
  const selectedAuth: McpAuthMode = draft.authMode ?? "auto";
  const isRetry = Boolean(draft.connectionId);
  const openAdvanced = Boolean(draft.issuer || draft.authorizationUrl || draft.tokenUrl || draft.scopes);

  const connectionIdField = draft.connectionId
    ? `<input type="hidden" name="connection_id" value="${escapeHtml(draft.connectionId)}" />`
    : "";

  return renderPageShell({
    title: `${isRetry ? "Retry server setup" : "Add server"} · Integrations · Wear OS Capture`,
    nav: input.nav,
    body: `
      ${renderBreadcrumb([
        { label: "Integrations", href: "/setup/integrations" },
        { label: isRetry ? "Retry setup" : "Add server" },
      ])}
      <div class="page-header">
        <div>
          <h1>${isRetry ? "Retry MCP server setup" : "Add MCP server"}</h1>
          <p class="subtitle">Enter a display name and HTTPS Streamable HTTP endpoint. We validate transport and discover OAuth metadata before saving credentials.</p>
        </div>
      </div>
      ${renderNotice(input.notice)}
      <section class="card card-stack">
        <form method="post" action="/setup/integrations/new" class="stack-form mode-scoped-form">
          <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
          ${connectionIdField}
          <label class="field">
            <span>Connection name</span>
            <input type="text" name="name" value="${escapeHtml(draft.name ?? "")}" placeholder="Google Tasks" maxlength="120" required />
            <span class="field-hint">Shown on the watch and in approval prompts.</span>
          </label>
          <label class="field">
            <span>HTTPS MCP endpoint URL</span>
            <input type="url" name="endpoint_url" value="${escapeHtml(draft.endpointUrl ?? "")}" placeholder="https://mcp.example.com/mcp" required />
            <span class="field-hint">Remote HTTPS Streamable HTTP only. Stdio and legacy HTTP+SSE endpoints are rejected.</span>
          </label>
          <fieldset class="field">
            <legend>Authentication mode</legend>
            <div class="auth-mode-grid">
              ${renderAuthModeRadio("auto", selectedAuth, "Auto-detect", "Probe tools and discover OAuth metadata automatically.")}
              ${renderAuthModeRadio("none", selectedAuth, "None", "Connect without credentials to a public MCP server.")}
              ${renderAuthModeRadio("token", selectedAuth, "Token / API key", "Send a bearer token or validated custom auth header.")}
              ${renderAuthModeRadio("oauth", selectedAuth, "OAuth 2.0", "Discover metadata or use a reusable OAuth profile.")}
            </div>
          </fieldset>
          <details class="advanced-details only-oauth"${openAdvanced ? " open" : ""}>
            <summary>Advanced OAuth discovery overrides (optional)</summary>
            <div class="stack-form">
              <label class="field">
                <span>OAuth issuer URL</span>
                <input type="url" name="issuer" value="${escapeHtml(draft.issuer ?? "")}" placeholder="https://accounts.google.com" />
              </label>
              <label class="field">
                <span>Authorization URL override</span>
                <input type="url" name="authorization_url" value="${escapeHtml(draft.authorizationUrl ?? "")}" placeholder="https://accounts.google.com/o/oauth2/v2/auth" />
              </label>
              <label class="field">
                <span>Token URL override</span>
                <input type="url" name="token_url" value="${escapeHtml(draft.tokenUrl ?? "")}" placeholder="https://oauth2.googleapis.com/token" />
              </label>
              <label class="field">
                <span>Requested scopes (space-separated)</span>
                <input type="text" name="scopes" value="${escapeHtml(draft.scopes ?? "")}" placeholder="openid email https://www.googleapis.com/auth/tasks" />
              </label>
            </div>
          </details>
          <div class="button-row">
            <button type="submit" class="btn btn-primary">Discover &amp; continue</button>
            <a href="/setup/integrations" class="btn btn-secondary">Cancel</a>
          </div>
          <p class="field-hint">Discovery runs on submission with bounded timeouts and response sizes; no duplicate connection is created if discovery fails.</p>
        </form>
      </section>
    `,
  });
}

/** Renders authentication selection / discovery result step for a connection. */
export function renderAuthSelectionHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  connection: McpConnectionView;
  probe: McpProbeResult;
  callbackUrl: string | null;
  notice?: IntegrationNotice;
}): string {
  const { connection, probe } = input;
  const encodedId = encodeURIComponent(connection.id);
  const options: string[] = [];
  const unavailableLabels: string[] = [];
  let banner: IntegrationNotice | undefined = input.notice;
  let oauthDetailsHtml = "";

  const canConnectNone = connection.authMode === "auto" || connection.authMode === "none";
  const canUseOAuth = connection.authMode === "auto" || connection.authMode === "oauth";
  const canUseToken = connection.authMode === "auto" || connection.authMode === "token";

  if (probe.kind === "anonymous_ok") {
    banner ??= {
      kind: "success",
      message: `Anonymous tool discovery succeeded (${probe.tools.length} ${probe.tools.length === 1 ? "tool" : "tools"} found). Choose how to connect.`,
    };
    if (probe.oauth) {
      oauthDetailsHtml = renderOAuthSummaryBar(probe.oauth);
    }
    if (canConnectNone) {
      options.push(`
      <div class="option-card option-card-primary">
        <h3>Anonymous connection</h3>
        <p class="muted">Connect without credentials using the ${probe.tools.length} discovered ${probe.tools.length === 1 ? "tool" : "tools"}.</p>
        <form method="post" action="/setup/integrations/${encodedId}/connect-none" class="inline-form">
          <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
          <button type="submit" class="btn btn-primary">Connect without authentication</button>
        </form>
      </div>`);
    } else {
      unavailableLabels.push("Anonymous");
    }
    if (canUseOAuth) {
      options.push(`
      <div class="option-card${canConnectNone ? "" : " option-card-primary"}">
        <h3>Configure OAuth 2.0 instead</h3>
        <p class="muted">Some servers (such as Google Workspace MCP) allow anonymous tool listing while requiring OAuth to call tools.</p>
        <div><a href="/setup/integrations/${encodedId}/oauth" class="btn ${canConnectNone ? "btn-secondary" : "btn-primary"}">Set up OAuth 2.0</a></div>
      </div>`);
    } else {
      unavailableLabels.push("OAuth 2.0");
    }
    if (canUseToken) {
      options.push(`
      <div class="option-card${!canConnectNone && !canUseOAuth ? " option-card-primary" : ""}">
        <h3>Use a token / API key</h3>
        <p class="muted">Send a bearer token or validated custom header on every call.</p>
        <div><a href="/setup/integrations/${encodedId}/token" class="btn ${!canConnectNone && !canUseOAuth ? "btn-primary" : "btn-ghost"}">Enter token or API key</a></div>
      </div>`);
    } else {
      unavailableLabels.push("Token / API key");
    }
  } else if (probe.kind === "oauth_discovered") {
    banner ??= { kind: "success", message: probe.message };
    oauthDetailsHtml = renderOAuthSummaryBar(probe.oauth);
    if (canUseOAuth) {
      options.push(`
      <div class="option-card option-card-primary">
        <h3>Automatic OAuth 2.0 (${escapeHtml(probe.oauth.registrationMethod.toUpperCase())})</h3>
        <p class="muted">This authorization server supports automatic client setup. Continue to authorize.</p>
        <div><a href="/setup/integrations/${encodedId}/oauth" class="btn btn-primary">Continue with OAuth 2.0</a></div>
      </div>`);
    } else {
      unavailableLabels.push(`Automatic OAuth 2.0 (${probe.oauth.registrationMethod.toUpperCase()})`);
    }
    if (canUseToken) {
      options.push(`
      <div class="option-card">
        <h3>Use a token / API key instead</h3>
        <p class="muted">Switch to static token authentication if your server accepts API keys.</p>
        <div><a href="/setup/integrations/${encodedId}/token" class="btn btn-ghost">Enter token or API key</a></div>
      </div>`);
    } else {
      unavailableLabels.push("Token / API key");
    }
  } else if (probe.kind === "manual_credentials_required") {
    banner ??= { kind: "warn", message: probe.message };
    oauthDetailsHtml = renderOAuthSummaryBar(probe.oauth, {
      open: true,
      extraHtml: renderCallbackUrlBox(input.callbackUrl),
    });
    if (canUseOAuth) {
      options.push(`
      <div class="option-card option-card-primary">
        <h3>Pre-registered OAuth credentials</h3>
        <p class="muted">Reuse a saved OAuth profile or enter your client ID and optional secret.</p>
        <div class="button-row">
          <a href="/setup/integrations/${encodedId}/oauth" class="btn btn-primary">Set up OAuth credentials</a>
          <a href="/setup/integrations/profiles" class="btn btn-secondary">Manage OAuth profiles</a>
        </div>
      </div>`);
    } else {
      unavailableLabels.push("Pre-registered OAuth credentials");
    }
  } else if (probe.kind === "token_required") {
    banner ??= { kind: "warn", message: probe.message };
    if (canUseToken) {
      options.push(`
      <div class="option-card option-card-primary">
        <h3>Token / API key</h3>
        <p class="muted">Enter a bearer token or validated custom authentication header. Saved values are never shown again.</p>
        <div><a href="/setup/integrations/${encodedId}/token" class="btn btn-primary">Enter token or API key</a></div>
      </div>`);
    } else {
      unavailableLabels.push("Token / API key");
    }
    if (canUseOAuth) {
      options.push(`
      <div class="option-card">
        <h3>Configure OAuth 2.0 manually</h3>
        <p class="muted">If metadata was not advertised, supply issuer and endpoint overrides on the OAuth setup screen.</p>
        <div><a href="/setup/integrations/${encodedId}/oauth" class="btn btn-secondary">Try OAuth 2.0</a></div>
      </div>`);
    } else {
      unavailableLabels.push("OAuth 2.0");
    }
  } else {
    banner ??= { kind: "error", message: probe.message };
    options.push(`
      <div class="option-card">
        <h3>Retry discovery</h3>
        <p class="muted">Update the endpoint URL or authentication settings and retry without duplicating this connection.</p>
        <div class="button-row">
          <a href="/setup/integrations/new?connection_id=${encodedId}" class="btn btn-primary">Edit &amp; retry setup</a>
          <a href="/setup/integrations/${encodedId}" class="btn btn-secondary">Connection details</a>
        </div>
      </div>`);
  }

  const unavailableNote =
    unavailableLabels.length > 0
      ? `<p class="inline-note">${escapeHtml(unavailableLabels.join(" and "))} ${unavailableLabels.length === 1 ? "is" : "are"} hidden while authentication mode is set to <strong>${escapeHtml(renderAuthModeLabel(connection.authMode))}</strong>. <a href="/setup/integrations/${encodedId}/edit">Change auth mode</a></p>`
      : "";

  return renderPageShell({
    title: `Authentication · ${connection.name} · Wear OS Capture`,
    nav: input.nav,
    body: `
      ${renderBreadcrumb([
        { label: "Integrations", href: "/setup/integrations" },
        { label: connection.name, href: `/setup/integrations/${encodedId}` },
        { label: "Authentication" },
      ])}
      <div class="page-header">
        <div>
          <h1>Choose authentication</h1>
          <p class="subtitle">${escapeHtml(connection.name)} · <span class="mono">${escapeHtml(connection.endpointHost)}</span></p>
        </div>
        ${renderIntegrationStatusBadge(connection.status)}
      </div>
      ${renderNotice(banner)}
      ${oauthDetailsHtml}
      <div class="stack-actions">
        ${options.join("")}
        ${unavailableNote}
      </div>
    `,
  });
}

/** Renders `GET /setup/integrations/:id/token` for static bearer token or custom header entry. */
export function renderTokenSetupHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  connection: McpConnectionView;
  draftHeaderName?: string;
  notice?: IntegrationNotice;
}): string {
  const { connection } = input;
  const encodedId = encodeURIComponent(connection.id);
  const headerName = input.draftHeaderName ?? connection.customHeaderName ?? "Authorization";
  const savedNotice = connection.hasActiveGrant
    ? `<div class="notice notice-warn" role="status">A credential is currently saved (header: ${escapeHtml(connection.customHeaderName ?? "Authorization")}). Submitting a new value replaces it. Saved values are never displayed.</div>`
    : "";

  return renderPageShell({
    title: `Token authentication · ${connection.name} · Wear OS Capture`,
    nav: input.nav,
    narrow: true,
    body: `
      ${renderBreadcrumb([
        { label: "Integrations", href: "/setup/integrations" },
        { label: connection.name, href: `/setup/integrations/${encodedId}` },
        { label: "Token" },
      ])}
      <div class="page-header">
        <div>
          <h1>Token / API key</h1>
          <p class="subtitle">Verify and encrypt credentials for ${escapeHtml(connection.name)}.</p>
        </div>
      </div>
      ${renderNotice(input.notice)}
      ${savedNotice}
      <section class="card card-stack">
        <form method="post" action="/setup/integrations/${encodedId}/token" class="stack-form">
          <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
          <label class="field">
            <span>Header name</span>
            <input type="text" name="header_name" value="${escapeHtml(headerName)}" placeholder="Authorization" required />
            <span class="field-hint">Use <span class="mono">Authorization</span> to send <span class="mono">Bearer &lt;token&gt;</span>, or a custom header such as <span class="mono">X-API-Key</span>.</span>
          </label>
          <label class="field">
            <span>Token or API key value</span>
            <input type="password" name="header_value" value="" placeholder="Enter secret token" autocomplete="new-password" required />
            <span class="field-hint">Stored encrypted at rest. Never shown again after saving.</span>
          </label>
          <div class="button-row">
            <button type="submit" class="btn btn-primary">Verify &amp; save token</button>
            <a href="/setup/integrations/${encodedId}" class="btn btn-secondary">Cancel</a>
          </div>
        </form>
      </section>
    `,
  });
}

/** Renders `GET /setup/integrations/:id/oauth` for automatic OAuth, profile selection, manual credentials, and overrides. */
export function renderOAuthSetupHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  connection: McpConnectionView;
  profiles: OAuthProfileView[];
  oauthSummary: McpDiscoveredOAuthSummary | null;
  callbackUrl: string | null;
  anonymousListingSucceeded?: boolean;
  draft?: IntegrationFormDraft;
  notice?: IntegrationNotice;
}): string {
  const { connection, oauthSummary, profiles } = input;
  const draft = input.draft ?? {};
  const encodedId = encodeURIComponent(connection.id);
  const autoAvailable = Boolean(oauthSummary && !oauthSummary.requiresManualCredentials);
  const effectiveIssuer = draft.issuer || oauthSummary?.issuer || connection.issuer || "";
  const matchingProfiles = effectiveIssuer
    ? profiles.filter((p) => p.issuer === effectiveIssuer)
    : profiles;
  const otherProfiles = effectiveIssuer
    ? profiles.filter((p) => p.issuer !== effectiveIssuer)
    : [];

  const defaultMode: "auto" | "profile" | "manual" =
    draft.clientMode ??
    (connection.oauthProfileId
      ? "profile"
      : autoAvailable
        ? "auto"
        : matchingProfiles.length > 0
          ? "profile"
          : "manual");

  const hasDiscoveredScopes = Boolean(oauthSummary && oauthSummary.scopesSupported.length > 0);
  const hasExplicitScopes = draft.scopes !== undefined || connection.scopes.length > 0;
  const scopesAutopopulated = hasDiscoveredScopes && !hasExplicitScopes;
  const scopesFieldValue = hasExplicitScopes
    ? (draft.scopes ?? connection.scopes.join(" "))
    : "";

  const selectedProfileId = draft.oauthProfileId ?? connection.oauthProfileId ?? "";
  const missingDiscoveredUrls = Boolean(
    oauthSummary && (!oauthSummary.authorizationUrl || !oauthSummary.tokenUrl),
  );
  const hasExplicitEndpointOverrides = Boolean(
    draft.issuer ||
      draft.authorizationUrl ||
      draft.tokenUrl ||
      connection.authorizationUrl ||
      connection.tokenUrl,
  );
  const openAdvanced = Boolean(
    (!oauthSummary && !draft.clientMode) || missingDiscoveredUrls || hasExplicitEndpointOverrides,
  );

  const profileOptions = matchingProfiles
    .map((profile) => {
      const selected = profile.id === selectedProfileId ? " selected" : "";
      const secretLabel = profile.hasClientSecret ? "secret saved" : "public client";
      return `<option value="${escapeHtml(profile.id)}"${selected}>${escapeHtml(profile.name)} (${escapeHtml(profile.clientIdMasked)} · ${secretLabel})</option>`;
    })
    .join("");

  const createProfileHref = effectiveIssuer
    ? `/setup/integrations/profiles/new?issuer=${encodeURIComponent(effectiveIssuer)}`
    : "/setup/integrations/profiles/new";

  const mismatchHint =
    otherProfiles.length > 0 && effectiveIssuer
      ? `<span class="field-hint">${otherProfiles.length} saved ${otherProfiles.length === 1 ? "profile belongs" : "profiles belong"} to a different issuer and cannot be reused here.</span>`
      : "";

  const profilePanelBody =
    matchingProfiles.length > 0
      ? `
        <label class="field">
          <span>Saved OAuth profile</span>
          <select name="oauth_profile_id">
            <option value="">— Select an OAuth profile —</option>
            ${profileOptions}
          </select>
          ${mismatchHint}
        </label>`
      : `
        <p class="inline-note">No saved profiles match ${effectiveIssuer ? `<span class="mono">${escapeHtml(effectiveIssuer)}</span>` : "this issuer"} yet. Enter credentials below or <a href="${escapeHtml(createProfileHref)}">create an OAuth profile</a>.</p>
        ${mismatchHint}`;

  const anonNote = input.anonymousListingSucceeded
    ? '<div class="notice notice-warn" role="status">This server allowed anonymous tool listing, but you can still authorize with OAuth 2.0 to invoke protected tools.</div>'
    : "";

  const autoPanel =
    autoAvailable && oauthSummary
      ? `
        <div class="choice-panel">
          <label class="choice-panel-header">
            <input type="radio" name="client_mode" value="auto"${defaultMode === "auto" ? " checked" : ""} />
            <span>
              <span class="radio-card-title">Automatic client setup (${escapeHtml(oauthSummary.registrationMethod.toUpperCase())})</span>
              <span class="radio-card-desc">Uses ${oauthSummary.registrationMethod === "cimd" ? "client metadata document identification" : "dynamic client registration"} — no client ID or secret needed.</span>
            </span>
          </label>
        </div>`
      : "";

  const scopesFieldHtml = `
    <label class="field">
      <span>Requested scopes (space-separated)</span>
      <input type="text" name="scopes" value="${escapeHtml(scopesFieldValue)}" placeholder="${escapeHtml(oauthSummary?.scopesSupported.join(" ") || "openid email https://www.googleapis.com/auth/tasks")}" />
      <span class="field-hint">${scopesAutopopulated ? "Leave blank to request the discovered scopes shown above." : "Google Workspace MCP credentials stay separate from your harness Google sign-in."}</span>
    </label>`;

  const advancedSummaryLabel = scopesAutopopulated
    ? "Customize scopes & endpoint overrides (optional)"
    : "Advanced OAuth endpoint overrides (optional)";

  const discoveredEndpointsNote =
    oauthSummary && !missingDiscoveredUrls && !draft.issuer
      ? `<span class="field-hint">Using discovered issuer <span class="mono">${escapeHtml(oauthSummary.issuer)}</span> and advertised endpoints. Only fill these in to override.</span>`
      : "";

  return renderPageShell({
    title: `OAuth 2.0 setup · ${connection.name} · Wear OS Capture`,
    nav: input.nav,
    body: `
      ${renderBreadcrumb([
        { label: "Integrations", href: "/setup/integrations" },
        { label: connection.name, href: `/setup/integrations/${encodedId}` },
        { label: "OAuth setup" },
      ])}
      <div class="page-header">
        <div>
          <h1>OAuth 2.0 authorization</h1>
          <p class="subtitle">${escapeHtml(connection.name)} · <span class="mono">${escapeHtml(connection.endpointHost)}</span></p>
        </div>
        <a href="/setup/integrations/profiles" class="btn btn-ghost btn-sm">Manage OAuth profiles</a>
      </div>
      ${renderNotice(input.notice)}
      ${anonNote}
      ${oauthSummary ? renderOAuthSummaryBar(oauthSummary) : ""}
      <section class="card card-stack">
        <form method="post" action="/setup/integrations/${encodedId}/oauth" class="stack-form">
          <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
          <div class="form-section form-section-first">
            <h2 class="form-section-title">OAuth client</h2>
            <div class="choice-list">
              ${autoPanel}
              <div class="choice-panel">
                <label class="choice-panel-header">
                  <input type="radio" name="client_mode" value="profile"${defaultMode === "profile" ? " checked" : ""} />
                  <span>
                    <span class="radio-card-title">Reuse a saved OAuth profile</span>
                    <span class="radio-card-desc">Share an issuer-bound client ID &amp; secret across connections while keeping grants separate.</span>
                  </span>
                </label>
                <div class="choice-panel-body">
                  ${profilePanelBody}
                </div>
              </div>
              <div class="choice-panel">
                <label class="choice-panel-header">
                  <input type="radio" name="client_mode" value="manual"${defaultMode === "manual" ? " checked" : ""} />
                  <span>
                    <span class="radio-card-title">Enter pre-registered client credentials</span>
                    <span class="radio-card-desc">Provide a client ID and optional secret (for example, a Google Cloud OAuth client).</span>
                  </span>
                </label>
                <div class="choice-panel-body">
                  ${renderCallbackUrlBox(input.callbackUrl)}
                  <div class="setup-grid setup-grid-tight">
                    <label class="field">
                      <span>Client ID</span>
                      <input type="text" name="client_id" value="${escapeHtml(draft.clientId ?? "")}" autocomplete="off" placeholder="client-id.apps.googleusercontent.com" />
                    </label>
                    <label class="field">
                      <span>Client secret (optional)</span>
                      <input type="password" name="client_secret" value="" autocomplete="new-password" placeholder="Leave blank for public client" />
                    </label>
                  </div>
                  <label class="field">
                    <span>Save as reusable profile (optional)</span>
                    <input type="text" name="save_profile_name" value="${escapeHtml(draft.saveProfileName ?? "")}" maxlength="120" placeholder="Google Workspace MCP" />
                  </label>
                </div>
              </div>
            </div>
          </div>

          ${scopesAutopopulated ? "" : `<div class="form-section">${scopesFieldHtml}</div>`}

          <details class="advanced-details"${openAdvanced ? " open" : ""}>
            <summary>${escapeHtml(advancedSummaryLabel)}</summary>
            <div class="stack-form">
              ${scopesAutopopulated ? scopesFieldHtml : ""}
              ${discoveredEndpointsNote}
              <label class="field">
                <span>Authorization issuer override</span>
                <input type="url" name="issuer" value="${escapeHtml(draft.issuer ?? "")}" placeholder="${escapeHtml(effectiveIssuer || "https://accounts.google.com")}" />
              </label>
              <label class="field">
                <span>Authorization URL override</span>
                <input type="url" name="authorization_url" value="${escapeHtml(draft.authorizationUrl ?? connection.authorizationUrl ?? "")}" placeholder="${escapeHtml(oauthSummary?.authorizationUrl || "https://accounts.google.com/o/oauth2/v2/auth")}" />
              </label>
              <label class="field">
                <span>Token URL override</span>
                <input type="url" name="token_url" value="${escapeHtml(draft.tokenUrl ?? connection.tokenUrl ?? "")}" placeholder="${escapeHtml(oauthSummary?.tokenUrl || "https://oauth2.googleapis.com/token")}" />
              </label>
            </div>
          </details>

          <div class="button-row">
            <button type="submit" class="btn btn-primary">Continue to authorization</button>
            <a href="/setup/integrations/${encodedId}" class="btn btn-secondary">Cancel</a>
          </div>
        </form>
      </section>
    `,
  });
}

/** Renders OAuth consent callback success, step-up, unverified discovery, or error outcome. */
export function renderConsentOutcomeHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  outcome: IntegrationConsentOutcomeView;
}): string {
  const { outcome } = input;

  if (outcome.kind === "connected") {
    const encodedId = encodeURIComponent(outcome.connection.id);
    const toolLabel = outcome.toolCount === 1 ? "1 tool discovered" : `${outcome.toolCount} tools discovered`;
    return renderPageShell({
      title: `Connected · ${outcome.connection.name} · Wear OS Capture`,
      nav: input.nav,
      narrow: true,
      body: `
        <section class="card card-stack">
          <div class="outcome-icon outcome-ok" aria-hidden="true">✓</div>
          <div>
            <h1>Authorization complete</h1>
            <p class="subtitle">${escapeHtml(outcome.connection.name)} (<span class="mono">${escapeHtml(outcome.connection.endpointHost)}</span>) is connected.</p>
          </div>
          <div class="notice notice-success" role="status">Verified OAuth grant saved · ${escapeHtml(toolLabel)}. Read-only tools default to Allow; write and unknown tools default to Ask until you change them.</div>
          <div class="button-row">
            <a href="/setup/integrations/${encodedId}/tools" class="btn btn-primary">Review tools</a>
            <a href="/setup/integrations/${encodedId}" class="btn btn-secondary">Connection details</a>
            <a href="/setup/integrations" class="btn btn-ghost">Back to integrations</a>
          </div>
        </section>
      `,
    });
  }

  if (outcome.kind === "authorization_required") {
    const encodedId = encodeURIComponent(outcome.connection.id);
    const needsScopes = outcome.requiredScopes.length > 0;
    const heading = needsScopes ? "Additional scopes required" : "Authorization required";
    return renderPageShell({
      title: `${heading} · ${outcome.connection.name} · Wear OS Capture`,
      nav: input.nav,
      narrow: true,
      body: `
        <section class="card card-stack">
          <div class="outcome-icon outcome-warn" aria-hidden="true">!</div>
          <div>
            <h1>${heading}</h1>
            <p class="subtitle">${escapeHtml(outcome.connection.name)} ${needsScopes ? "authorized, but tool discovery needs more permissions." : "completed OAuth, but the server rejected authorization during tool discovery."}</p>
          </div>
          <div class="notice notice-warn" role="status">${escapeHtml(outcome.message)}</div>
          ${outcome.requiredScopes.length > 0 ? `<div><p class="meta">Requested scopes:</p>${renderScopeChips(outcome.requiredScopes)}</div>` : ""}
          <div class="button-row">
            <a href="/setup/integrations/${encodedId}/oauth" class="btn btn-primary">${needsScopes ? "Authorize required scopes" : "Authorize again"}</a>
            <a href="/setup/integrations/${encodedId}" class="btn btn-secondary">Connection details</a>
            <a href="/setup/integrations" class="btn btn-ghost">Back to integrations</a>
          </div>
        </section>
      `,
    });
  }

  if (outcome.kind === "connected_unverified") {
    const encodedId = encodeURIComponent(outcome.connection.id);
    return renderPageShell({
      title: `Tool discovery incomplete · ${outcome.connection.name} · Wear OS Capture`,
      nav: input.nav,
      narrow: true,
      body: `
        <section class="card card-stack">
          <div class="outcome-icon outcome-warn" aria-hidden="true">!</div>
          <div>
            <h1>Authorized, tool discovery incomplete</h1>
            <p class="subtitle">Credentials were saved for ${escapeHtml(outcome.connection.name)}, but the tool catalog could not be verified yet.</p>
          </div>
          <div class="notice notice-warn" role="status">${escapeHtml(outcome.message)}</div>
          <div class="button-row">
            <form method="post" action="/setup/integrations/${encodedId}/refresh" class="inline-form">
              <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
              <button type="submit" class="btn btn-primary">Retry tool discovery</button>
            </form>
            <a href="/setup/integrations/${encodedId}" class="btn btn-secondary">Connection details</a>
            <a href="/setup/integrations" class="btn btn-ghost">Back to integrations</a>
          </div>
        </section>
      `,
    });
  }

  const encodedId = outcome.connection ? encodeURIComponent(outcome.connection.id) : null;
  return renderPageShell({
    title: "Authorization error · Integrations · Wear OS Capture",
    nav: input.nav,
    narrow: true,
    body: `
      <section class="card card-stack">
        <div class="outcome-icon outcome-error" aria-hidden="true">×</div>
        <div>
          <h1>Authorization could not be completed</h1>
          ${outcome.connection ? `<p class="subtitle">${escapeHtml(outcome.connection.name)} (<span class="mono">${escapeHtml(outcome.connection.endpointHost)}</span>)</p>` : ""}
        </div>
        <div class="notice notice-error" role="alert">${escapeHtml(outcome.message)}</div>
        <div class="button-row">
          ${encodedId ? `<a href="/setup/integrations/${encodedId}/oauth" class="btn btn-primary">Retry authorization</a>` : ""}
          ${encodedId ? `<a href="/setup/integrations/${encodedId}/edit" class="btn btn-secondary">Edit OAuth settings</a>` : ""}
          <a href="/setup/integrations" class="btn btn-ghost">Back to integrations</a>
        </div>
      </section>
    `,
  });
}

/** Renders `GET /setup/integrations/:id` showing status, metadata, errors, and management actions. */
export function renderConnectionDetailHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  connection: McpConnectionView;
  profile: OAuthProfileView | null;
  notice?: IntegrationNotice;
}): string {
  const { connection, profile } = input;
  const encodedId = encodeURIComponent(connection.id);
  const credentialLabel =
    connection.authMode === "none"
      ? "Not required (anonymous)"
      : connection.hasActiveGrant
        ? connection.authMode === "token"
          ? `Token saved (header: ${connection.customHeaderName ?? "Authorization"})`
          : "OAuth grant saved"
        : "Not configured";

  const statusNotice = !connection.enabled
    ? '<div class="notice notice-warn" role="status">This connection is disabled. All of its tools are suppressed until you enable it.</div>'
    : connection.status === "error" || connection.status === "unavailable"
      ? `<div class="notice notice-error" role="alert">${escapeHtml(connection.lastError ?? "Connection is currently unavailable.")}</div>`
      : connection.status === "authorization_required"
        ? `<div class="notice notice-warn" role="status">${escapeHtml(connection.lastError ?? "Authorization is required before this connection can run tools.")}</div>`
        : "";

  const toggleAction = connection.enabled
    ? `<a href="/setup/integrations/${encodedId}/disable" class="btn btn-ghost">Disable</a>`
    : `<form method="post" action="/setup/integrations/${encodedId}/enable" class="inline-form">
         <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
         <button type="submit" class="btn btn-primary">Enable connection</button>
       </form>`;

  const connectOrReconnectLabel = connection.hasActiveGrant ? "Reconnect" : "Connect";

  return renderPageShell({
    title: `${connection.name} · Integrations · Wear OS Capture`,
    nav: input.nav,
    body: `
      ${renderBreadcrumb([
        { label: "Integrations", href: "/setup/integrations" },
        { label: connection.name },
      ])}
      <div class="page-header">
        <div>
          <div class="integration-title-row">
            <h1>${escapeHtml(connection.name)}</h1>
            ${renderIntegrationStatusBadge(connection.status)}
          </div>
          <p class="subtitle mono">${escapeHtml(connection.endpointHost)}</p>
        </div>
        <div class="integration-header-actions">
          <a href="/setup/integrations/${encodedId}/tools" class="btn btn-primary btn-sm">Manage tools</a>
          <a href="/setup/integrations/${encodedId}/reconnect" class="btn btn-secondary btn-sm">${connectOrReconnectLabel}</a>
        </div>
      </div>
      ${renderNotice(input.notice)}
      ${statusNotice}
      <section class="card card-full">
        <h2>Connection details</h2>
        <dl class="kv-list">
          <div class="kv-row">
            <dt>Endpoint URL</dt>
            <dd class="mono">${escapeHtml(connection.endpointUrl)}</dd>
          </div>
          <div class="kv-row">
            <dt>Authentication mode</dt>
            <dd>${escapeHtml(renderAuthModeLabel(connection.authMode))}</dd>
          </div>
          <div class="kv-row">
            <dt>Credentials</dt>
            <dd>${escapeHtml(credentialLabel)}</dd>
          </div>
          ${connection.authMode === "oauth" || connection.authMode === "auto" || profile ? `<div class="kv-row">
            <dt>OAuth profile</dt>
            <dd>${profile ? `<a href="/setup/integrations/profiles/${encodeURIComponent(profile.id)}">${escapeHtml(profile.name)}</a> <span class="muted mono">(${escapeHtml(profile.clientIdMasked)})</span>` : '<span class="muted">None attached</span>'}</dd>
          </div>` : ""}
          ${connection.authMode === "oauth" || connection.authMode === "auto" || connection.issuer ? `<div class="kv-row">
            <dt>Authorization issuer</dt>
            <dd class="mono">${escapeHtml(connection.issuer ?? "Not set")}</dd>
          </div>` : ""}
          ${connection.authMode === "oauth" || connection.authMode === "auto" || connection.scopes.length > 0 ? `<div class="kv-row">
            <dt>Requested scopes</dt>
            <dd>${renderScopeChips(connection.scopes)}</dd>
          </div>` : ""}
          <div class="kv-row">
            <dt>Tools</dt>
            <dd>${escapeHtml(renderToolCountLabel(connection))} (catalog rev ${connection.catalogRevision})</dd>
          </div>
          <div class="kv-row">
            <dt>Protocol version</dt>
            <dd class="mono">${escapeHtml(connection.protocolVersion ?? "Not negotiated yet")}</dd>
          </div>
          <div class="kv-row">
            <dt>Last catalog refresh</dt>
            <dd>${connection.catalogFetchedAt ? formatTimestampHtml(connection.catalogFetchedAt) : '<span class="muted">Never</span>'}</dd>
          </div>
          ${connection.lastError ? `<div class="kv-row"><dt>Last error</dt><dd class="integration-error-line">${escapeHtml(connection.lastError)}</dd></div>` : ""}
        </dl>
      </section>
      <section class="card card-stack">
        <h2>Actions</h2>
        <div class="button-row">
          <a href="/setup/integrations/${encodedId}/edit" class="btn btn-secondary">Edit connection</a>
          <form method="post" action="/setup/integrations/${encodedId}/refresh" class="inline-form">
            <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
            <button type="submit" class="btn btn-secondary">Refresh tools</button>
          </form>
          ${toggleAction}
          <a href="/setup/integrations/${encodedId}/delete" class="btn btn-danger-outline">Delete</a>
        </div>
      </section>
    `,
  });
}

/** Renders `GET /setup/integrations/:id/edit` for updating connection settings. */
export function renderEditConnectionHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  connection: McpConnectionView;
  profiles: OAuthProfileView[];
  draft?: IntegrationFormDraft;
  notice?: IntegrationNotice;
}): string {
  const { connection, profiles } = input;
  const draft = input.draft ?? {};
  const encodedId = encodeURIComponent(connection.id);
  const selectedAuth: McpAuthMode = draft.authMode ?? connection.authMode;
  const selectedProfileId = draft.oauthProfileId ?? connection.oauthProfileId ?? "";
  const effectiveIssuer = draft.issuer ?? connection.issuer ?? null;
  const profileOptions = renderProfileSelectOptions(profiles, selectedProfileId, effectiveIssuer);
  const openAdvanced = Boolean(
    draft.issuer ||
      draft.authorizationUrl ||
      draft.tokenUrl ||
      connection.authorizationUrl ||
      connection.tokenUrl,
  );

  return renderPageShell({
    title: `Edit ${connection.name} · Integrations · Wear OS Capture`,
    nav: input.nav,
    body: `
      ${renderBreadcrumb([
        { label: "Integrations", href: "/setup/integrations" },
        { label: connection.name, href: `/setup/integrations/${encodedId}` },
        { label: "Edit" },
      ])}
      <div class="page-header">
        <div>
          <h1>Edit connection</h1>
          <p class="subtitle">${escapeHtml(connection.name)}</p>
        </div>
      </div>
      ${renderNotice(input.notice)}
      <div class="notice notice-warn" role="status">Renaming is safe. Changing the endpoint, auth mode, issuer, scopes, OAuth profile, header name, or OAuth URLs resets the saved credential grant (and endpoint or auth mode changes clear the tool catalog).</div>
      <section class="card card-stack">
        <form method="post" action="/setup/integrations/${encodedId}/edit" class="stack-form mode-scoped-form">
          <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
          <div class="form-section form-section-first">
            <h2 class="form-section-title">Connection</h2>
            <label class="field">
              <span>Connection name</span>
              <input type="text" name="name" value="${escapeHtml(draft.name ?? connection.name)}" maxlength="120" required />
            </label>
            <label class="field">
              <span>HTTPS MCP endpoint URL</span>
              <input type="url" name="endpoint_url" value="${escapeHtml(draft.endpointUrl ?? connection.endpointUrl)}" required />
            </label>
          </div>
          <div class="form-section">
            <fieldset class="field">
              <legend class="form-section-title">Authentication mode</legend>
              <div class="auth-mode-grid">
                ${renderAuthModeRadio("auto", selectedAuth, "Auto-detect", "Probe tools and discover OAuth metadata automatically.")}
                ${renderAuthModeRadio("none", selectedAuth, "None", "Connect without credentials to a public MCP server.")}
                ${renderAuthModeRadio("token", selectedAuth, "Token / API key", "Send a bearer token or validated custom auth header.")}
                ${renderAuthModeRadio("oauth", selectedAuth, "OAuth 2.0", "Discover metadata or use a reusable OAuth profile.")}
              </div>
            </fieldset>
          </div>
          <div class="form-section only-token">
            <h2 class="form-section-title">Token settings</h2>
            <label class="field">
              <span>Custom auth header name</span>
              <input type="text" name="custom_header_name" value="${escapeHtml(draft.customHeaderName ?? connection.customHeaderName ?? "")}" placeholder="Leave blank for Authorization: Bearer" />
            </label>
          </div>
          <div class="form-section only-oauth">
            <h2 class="form-section-title">OAuth settings</h2>
            <label class="field">
              <span>OAuth profile</span>
              <select name="oauth_profile_id">
                <option value="">None (automatic or manual)</option>
                ${profileOptions}
              </select>
            </label>
            <label class="field">
              <span>Requested scopes (space-separated)</span>
              <input type="text" name="scopes" value="${escapeHtml(draft.scopes ?? connection.scopes.join(" "))}" placeholder="Leave blank to use discovered scopes" />
            </label>
            <details class="advanced-details"${openAdvanced ? " open" : ""}>
              <summary>Advanced OAuth settings</summary>
              <div class="stack-form">
                <label class="field">
                  <span>Authorization issuer URL</span>
                  <input type="url" name="issuer" value="${escapeHtml(draft.issuer ?? connection.issuer ?? "")}" />
                </label>
                <label class="field">
                  <span>Authorization URL override</span>
                  <input type="url" name="authorization_url" value="${escapeHtml(draft.authorizationUrl ?? connection.authorizationUrl ?? "")}" />
                </label>
                <label class="field">
                  <span>Token URL override</span>
                  <input type="url" name="token_url" value="${escapeHtml(draft.tokenUrl ?? connection.tokenUrl ?? "")}" />
                </label>
              </div>
            </details>
          </div>
          <div class="button-row">
            <button type="submit" class="btn btn-primary">Save changes</button>
            <a href="/setup/integrations/${encodedId}" class="btn btn-secondary">Cancel</a>
          </div>
        </form>
      </section>
    `,
  });
}

function renderPolicyButton(input: {
  action: string;
  csrfToken: string;
  toolName: string;
  value: McpToolPermission;
  label: string;
  current: McpToolPermission;
}): string {
  const isActive = input.current === input.value;
  return `
    <form method="post" action="${escapeHtml(input.action)}" class="policy-form">
      <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
      <input type="hidden" name="tool_name" value="${escapeHtml(input.toolName)}" />
      <input type="hidden" name="permission" value="${input.value}" />
      <button type="submit" class="policy-btn is-${input.value}${isActive ? " is-active" : ""}" aria-pressed="${isActive ? "true" : "false"}">${input.label}</button>
    </form>`;
}

/** Renders `GET /setup/integrations/:id/tools` with Deny / Ask / Allow controls and catalog refresh. */
export function renderToolPermissionsHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  connection: McpConnectionView;
  tools: McpToolView[];
  catalogDiagnostics?: ToolSchemaDiagnostic[];
  notice?: IntegrationNotice;
}): string {
  const { connection, tools } = input;
  const encodedId = encodeURIComponent(connection.id);
  const actionUrl = `/setup/integrations/${encodedId}/tools/permission`;
  const catalogDiagnosticsByTool = new Map(
    (input.catalogDiagnostics ?? []).map((diag) => [diag.toolName, diag]),
  );
  const catalogExcludedCount = catalogDiagnosticsByTool.size;
  const excludedNoticeHtml =
    catalogExcludedCount > 0
      ? `<div class="notice notice-warn" role="status">${escapeHtml(
          `${catalogExcludedCount} enabled tool${catalogExcludedCount === 1 ? " on this server is" : "s on this server are"} currently excluded from the assistant. See warnings below.`,
        )}</div>`
      : "";

  const toolsHtml =
    tools.length === 0
      ? `<section class="card empty-state">
           <h2>No tools discovered yet</h2>
           <p class="muted">Refresh the tool catalog after connecting to review and configure per-tool permissions.</p>
           <form method="post" action="/setup/integrations/${encodedId}/refresh" class="inline-form">
             <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
             <button type="submit" class="btn btn-primary">Refresh tools</button>
           </form>
         </section>`
      : `<div class="tool-list">${tools
          .map((tool) => {
            const hints = extractAnnotationHints(tool.annotations);
            const catalogDiag = catalogDiagnosticsByTool.get(tool.toolName);
            const fallbackDiagnostic = inspectToolSchemaDiagnostic(tool.inputSchema);
            const diagnostic = catalogDiag
              ? {
                  supported: false,
                  reason:
                    catalogDiag.reason === "unsupported_root_schema" &&
                    !fallbackDiagnostic.supported &&
                    fallbackDiagnostic.reason
                      ? fallbackDiagnostic.reason
                      : catalogDiag.message,
                }
              : fallbackDiagnostic;
            const hintPills: string[] = [];
            if (hints.readOnly) hintPills.push('<span class="hint-pill hint-readonly">Read-only hint</span>');
            if (hints.destructive) hintPills.push('<span class="hint-pill hint-destructive">Destructive hint</span>');
            if (hints.idempotent) hintPills.push('<span class="hint-pill">Idempotent hint</span>');
            if (hints.openWorld) hintPills.push('<span class="hint-pill">Open-world hint</span>');
            if (catalogDiag?.reason === "catalog_limit_exceeded") {
              hintPills.push('<span class="hint-pill hint-warning">Excluded (limit)</span>');
            } else if (!diagnostic.supported) {
              hintPills.push('<span class="hint-pill hint-warning">Schema notice</span>');
            }

            return `
              <article class="card tool-card">
                <div class="tool-header">
                  <div class="tool-info">
                    <div class="tool-name">${escapeHtml(tool.toolName)}</div>
                    ${tool.title && tool.title !== tool.toolName ? `<div class="tool-title-sub">${escapeHtml(tool.title)}</div>` : ""}
                    ${tool.description ? `<p class="tool-desc">${escapeHtml(tool.description)}</p>` : '<p class="tool-desc">No description provided by server.</p>'}
                    ${hintPills.length > 0 ? `<div class="tool-hints">${hintPills.join("")}</div>` : ""}
                    ${!diagnostic.supported && diagnostic.reason ? `<p class="field-hint">${escapeHtml(diagnostic.reason)}</p>` : ""}
                  </div>
                  <div class="policy-group" role="group" aria-label="Permission for ${escapeHtml(tool.toolName)}">
                    ${renderPolicyButton({ action: actionUrl, csrfToken: input.csrfToken, toolName: tool.toolName, value: "deny", label: "Deny", current: tool.permission })}
                    ${renderPolicyButton({ action: actionUrl, csrfToken: input.csrfToken, toolName: tool.toolName, value: "ask", label: "Ask", current: tool.permission })}
                    ${renderPolicyButton({ action: actionUrl, csrfToken: input.csrfToken, toolName: tool.toolName, value: "allow", label: "Allow", current: tool.permission })}
                  </div>
                </div>
              </article>`;
          })
          .join("")}</div>`;

  return renderPageShell({
    title: `Tools · ${connection.name} · Wear OS Capture`,
    nav: input.nav,
    body: `
      ${renderBreadcrumb([
        { label: "Integrations", href: "/setup/integrations" },
        { label: connection.name, href: `/setup/integrations/${encodedId}` },
        { label: "Tool permissions" },
      ])}
      <div class="page-header">
        <div>
          <h1>Tool permissions</h1>
          <p class="subtitle">${escapeHtml(connection.name)} · ${escapeHtml(renderToolCountLabel(connection))}</p>
        </div>
        <div class="integration-header-actions">
          ${renderIntegrationStatusBadge(connection.status)}
          <form method="post" action="/setup/integrations/${encodedId}/refresh" class="inline-form">
            <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
            <button type="submit" class="btn btn-secondary btn-sm">Refresh tools</button>
          </form>
        </div>
      </div>
      ${renderNotice(input.notice)}
      ${excludedNoticeHtml}
      <div class="notice notice-info" role="note"><strong>Deny</strong> hides and blocks a tool. <strong>Ask</strong> (default for write/unknown tools) requires per-invocation watch approval. <strong>Allow</strong> (default for read-only tools) executes immediately when authorized. Material changes to write or unknown tools reset Allow to Ask while preserving Deny.</div>
      ${toolsHtml}
    `,
  });
}

/** Renders `GET /setup/integrations/:id/reconnect` confirmation page. */
export function renderReconnectConfirmHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  connection: McpConnectionView;
  notice?: IntegrationNotice;
}): string {
  const { connection } = input;
  const encodedId = encodeURIComponent(connection.id);
  const actionDescription =
    connection.authMode === "token"
      ? "Enter a new bearer token or API key to verify and restore this connection."
      : connection.authMode === "none"
        ? "Re-verify this anonymous MCP endpoint and refresh its tool catalog."
        : "Re-authorize this connection with your OAuth provider and refresh its tool catalog.";

  return renderPageShell({
    title: `Reconnect ${connection.name} · Wear OS Capture`,
    nav: input.nav,
    narrow: true,
    body: `
      ${renderBreadcrumb([
        { label: "Integrations", href: "/setup/integrations" },
        { label: connection.name, href: `/setup/integrations/${encodedId}` },
        { label: "Reconnect" },
      ])}
      <section class="card card-stack">
        <div>
          <h1>Reconnect ${escapeHtml(connection.name)}?</h1>
          <p class="muted">${escapeHtml(actionDescription)}</p>
        </div>
        ${renderNotice(input.notice)}
        ${connection.lastError ? `<div class="notice notice-warn" role="status">${escapeHtml(connection.lastError)}</div>` : ""}
        <p class="field-hint">Pending watch approvals bound to previous credentials will not execute under a new grant.</p>
        <form method="post" action="/setup/integrations/${encodedId}/reconnect" class="button-row">
          <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
          <button type="submit" class="btn btn-primary">Continue to reconnect</button>
          <a href="/setup/integrations/${encodedId}" class="btn btn-secondary">Cancel</a>
        </form>
      </section>
    `,
  });
}

/** Renders `GET /setup/integrations/:id/disable` confirmation page. */
export function renderDisableConfirmHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  connection: McpConnectionView;
}): string {
  const { connection } = input;
  const encodedId = encodeURIComponent(connection.id);
  return renderPageShell({
    title: `Disable ${connection.name} · Wear OS Capture`,
    nav: input.nav,
    narrow: true,
    body: `
      ${renderBreadcrumb([
        { label: "Integrations", href: "/setup/integrations" },
        { label: connection.name, href: `/setup/integrations/${encodedId}` },
        { label: "Disable" },
      ])}
      <section class="card card-stack">
        <div>
          <h1>Disable ${escapeHtml(connection.name)}?</h1>
          <p class="muted">All tools from this connection will be suppressed immediately. Your saved settings, credentials, and Deny/Ask/Allow permissions stay intact so you can re-enable later.</p>
        </div>
        <form method="post" action="/setup/integrations/${encodedId}/disable" class="button-row">
          <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
          <button type="submit" class="btn btn-primary">Disable connection</button>
          <a href="/setup/integrations/${encodedId}" class="btn btn-secondary">Cancel</a>
        </form>
      </section>
    `,
  });
}

/** Renders `GET /setup/integrations/:id/delete` confirmation page. */
export function renderDeleteConfirmHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  connection: McpConnectionView;
}): string {
  const { connection } = input;
  const encodedId = encodeURIComponent(connection.id);
  return renderPageShell({
    title: `Delete ${connection.name} · Wear OS Capture`,
    nav: input.nav,
    narrow: true,
    body: `
      ${renderBreadcrumb([
        { label: "Integrations", href: "/setup/integrations" },
        { label: connection.name, href: `/setup/integrations/${encodedId}` },
        { label: "Delete" },
      ])}
      <section class="card card-stack">
        <div>
          <h1>Delete ${escapeHtml(connection.name)}?</h1>
          <p class="muted">This permanently removes the connection, its encrypted tokens (with best-effort OAuth revocation when supported), and its tool permissions. Pending calls cannot rebind to another server.</p>
        </div>
        <form method="post" action="/setup/integrations/${encodedId}/delete" class="button-row">
          <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
          <button type="submit" class="btn btn-danger">Delete connection</button>
          <a href="/setup/integrations/${encodedId}" class="btn btn-secondary">Cancel</a>
        </form>
      </section>
    `,
  });
}

/** Renders `GET /setup/integrations/profiles` listing reusable per-user OAuth profiles. */
export function renderOAuthProfilesListHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  profiles: OAuthProfileView[];
  usageCounts: Record<string, number>;
  callbackUrl: string | null;
  notice?: IntegrationNotice;
}): string {
  const emptyHtml = `
    <section class="card empty-state">
      <h2>No OAuth profiles yet</h2>
      <p class="muted">Create a reusable profile to share a pre-registered OAuth client ID and secret across multiple connections with the same issuer.</p>
      <a href="/setup/integrations/profiles/new" class="btn btn-primary">+ New OAuth profile</a>
    </section>`;

  const listHtml = input.profiles
    .map((profile) => {
      const encodedId = encodeURIComponent(profile.id);
      const count = input.usageCounts[profile.id] ?? 0;
      const usageLabel = count === 1 ? "1 connection" : `${count} connections`;
      return `
        <article class="card profile-card">
          <div class="profile-card-main">
            <div class="profile-title-row">
              <a href="/setup/integrations/profiles/${encodedId}" class="integration-title">${escapeHtml(profile.name)}</a>
              <span class="badge ${profile.hasClientSecret ? "badge-ok" : "badge-muted"}">${profile.hasClientSecret ? "Secret saved" : "No secret"}</span>
            </div>
            <div class="integration-meta-row">
              <span class="mono">${escapeHtml(profile.issuer)}</span>
              <span class="mono">Client ID: ${escapeHtml(profile.clientIdMasked)}</span>
              <span>${escapeHtml(usageLabel)}</span>
            </div>
          </div>
          <div class="profile-actions">
            <a href="/setup/integrations/profiles/${encodedId}" class="btn btn-secondary btn-sm">Edit</a>
            <details class="confirm-remove">
              <summary class="btn btn-danger-outline btn-sm">Delete</summary>
              <div class="confirm-remove-box">
                <span>Revoke dependent grants?</span>
                <form method="post" action="/setup/integrations/profiles/${encodedId}/delete" class="inline-form">
                  <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
                  <button type="submit" class="btn btn-danger">Confirm delete</button>
                </form>
              </div>
            </details>
          </div>
        </article>`;
    })
    .join("");

  return renderPageShell({
    title: "OAuth profiles · Integrations · Wear OS Capture",
    nav: input.nav,
    body: `
      ${renderBreadcrumb([
        { label: "Integrations", href: "/setup/integrations" },
        { label: "OAuth profiles" },
      ])}
      <div class="page-header">
        <div>
          <h1>OAuth profiles</h1>
          <p class="subtitle">Saved OAuth clients (ID &amp; secret) bound to an issuer. Each connection retains its own authorization grant and scopes.</p>
        </div>
        <a href="/setup/integrations/profiles/new" class="btn btn-primary btn-sm">+ New OAuth profile</a>
      </div>
      ${renderNotice(input.notice)}
      <details class="meta-details">
        <summary>
          <span class="meta-details-label"><strong>Harness OAuth callback URL</strong></span>
          <span class="meta-details-toggle">Show</span>
        </summary>
        <div class="meta-details-body">
          ${renderCallbackUrlBox(input.callbackUrl)}
        </div>
      </details>
      ${input.profiles.length === 0 ? emptyHtml : `<div class="profile-list">${listHtml}</div>`}
    `,
  });
}

/** Renders OAuth profile create or edit form (never exposing saved raw secrets). */
export function renderOAuthProfileFormHtml(input: {
  nav: PageNavContext;
  csrfToken: string;
  mode: "create" | "edit";
  profile?: OAuthProfileView;
  dependentCount?: number;
  dependentConnections?: Array<{ id: string; name: string }>;
  callbackUrl: string | null;
  draft?: { name?: string; issuer?: string; clientId?: string };
  notice?: IntegrationNotice;
}): string {
  const isEdit = input.mode === "edit" && input.profile;
  const action = isEdit
    ? `/setup/integrations/profiles/${encodeURIComponent(input.profile!.id)}`
    : "/setup/integrations/profiles/new";
  const heading = isEdit ? `Edit ${input.profile!.name}` : "New OAuth profile";
  const submitLabel = isEdit ? "Save profile" : "Create profile";

  const dependentCount = input.dependentCount ?? input.dependentConnections?.length ?? 0;
  const dependentLinksHtml =
    isEdit && input.dependentConnections && input.dependentConnections.length > 0
      ? `<ul class="inline-list">${input.dependentConnections
          .map((conn) => `<li><a href="/setup/integrations/${encodeURIComponent(conn.id)}">${escapeHtml(conn.name)}</a></li>`)
          .join("")}</ul>`
      : "";

  const warningHtml = isEdit
    ? `<div class="notice notice-warn" role="status">Changing the issuer, client ID, or client secret atomically revokes active grants on ${dependentCount === 1 ? "1 dependent connection" : `${dependentCount} dependent connections`}.</div>`
    : "";

  const usedByHtml =
    isEdit && dependentLinksHtml
      ? `<div class="field"><span>Used by</span>${dependentLinksHtml}</div>`
      : "";

  const currentCredsHtml = isEdit
    ? `<div class="meta">Saved client ID: <span class="mono">${escapeHtml(input.profile!.clientIdMasked)}</span> · ${input.profile!.hasClientSecret ? "Secret saved" : "No client secret saved"}</div>`
    : "";

  const clearSecretCheckbox =
    isEdit && input.profile!.hasClientSecret
      ? `<label class="checkbox-row">
           <input type="checkbox" name="clear_client_secret" value="1" />
           <span>Remove saved client secret (switch to public client)</span>
         </label>`
      : "";

  const deleteCard = isEdit
    ? `<section class="card card-stack">
         <h2>Delete profile</h2>
         <p class="muted">Deleting this profile revokes active grants and detaches it from dependent connections.</p>
         <details class="confirm-remove confirm-remove-start">
           <summary class="btn btn-danger-outline btn-sm">Delete profile</summary>
           <div class="confirm-remove-box">
             <span>Revoke dependent grants?</span>
             <form method="post" action="/setup/integrations/profiles/${encodeURIComponent(input.profile!.id)}/delete" class="inline-form">
               <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
               <button type="submit" class="btn btn-danger">Confirm delete</button>
             </form>
           </div>
         </details>
       </section>`
    : "";

  return renderPageShell({
    title: `${heading} · OAuth profiles · Wear OS Capture`,
    nav: input.nav,
    narrow: true,
    body: `
      ${renderBreadcrumb([
        { label: "Integrations", href: "/setup/integrations" },
        { label: "OAuth profiles", href: "/setup/integrations/profiles" },
        { label: isEdit ? input.profile!.name : "New profile" },
      ])}
      <div class="page-header">
        <div>
          <h1>${escapeHtml(heading)}</h1>
          <p class="subtitle">Credentials are encrypted at rest and masked after saving.</p>
        </div>
      </div>
      ${renderNotice(input.notice)}
      ${warningHtml}
      <section class="card card-full card-stack">
        ${renderCallbackUrlBox(input.callbackUrl)}
        ${currentCredsHtml}
        ${usedByHtml}
        <form method="post" action="${action}" class="stack-form">
          <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}" />
          <label class="field">
            <span>Profile name</span>
            <input type="text" name="name" value="${escapeHtml(input.draft?.name ?? input.profile?.name ?? "")}" maxlength="120" placeholder="Google Workspace MCP" required />
          </label>
          <label class="field">
            <span>Authorization issuer URL</span>
            <input type="url" name="issuer" value="${escapeHtml(input.draft?.issuer ?? input.profile?.issuer ?? "")}" placeholder="https://accounts.google.com" required />
          </label>
          <label class="field">
            <span>Client ID${isEdit ? " (leave blank to keep saved)" : ""}</span>
            <input type="text" name="client_id" value="${escapeHtml(input.draft?.clientId ?? "")}" autocomplete="off" placeholder="${isEdit ? escapeHtml(input.profile!.clientIdMasked) : "client-id.apps.googleusercontent.com"}"${isEdit ? "" : " required"} />
          </label>
          <label class="field">
            <span>Client secret (${isEdit ? "leave blank to keep saved" : "optional"})</span>
            <input type="password" name="client_secret" value="" autocomplete="new-password" placeholder="${isEdit && input.profile!.hasClientSecret ? "Secret saved" : "Optional for public clients"}" />
          </label>
          ${clearSecretCheckbox}
          <div class="button-row">
            <button type="submit" class="btn btn-primary">${submitLabel}</button>
            <a href="/setup/integrations/profiles" class="btn btn-secondary">Cancel</a>
          </div>
        </form>
      </section>
      ${deleteCard}
    `,
  });
}
