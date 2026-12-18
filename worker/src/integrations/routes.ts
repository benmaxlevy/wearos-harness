import type { Context } from "hono";
import {
  SESSION_COOKIE,
  applySecurityHeaders,
  buildSessionNav,
  clearCookie,
  renderErrorHtml,
  resolveSession,
} from "../setup";
import type { AppVariables, Env } from "../types/env";
import {
  CLIENT_METADATA_PATH,
  buildClientMetadataDocument,
  buildOAuthCallbackUrl,
  completeConnectionOAuthCallback,
  resolveCimdUrl,
} from "./oauth";

type App = { Bindings: Env; Variables: AppVariables };

/** Serves the public OAuth Client ID Metadata Document at `GET /oauth/client-metadata.json`. */
export function handleClientMetadataDocument(c: Context<App>): Response {
  const requestOrigin = new URL(c.req.url).origin;
  const candidateUrl =
    c.env.MCP_OAUTH_CLIENT_METADATA_URL?.trim() || `${requestOrigin}${CLIENT_METADATA_PATH}`;
  const clientMetadataUrl = resolveCimdUrl(candidateUrl);
  if (!clientMetadataUrl) {
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    return c.json(
      {
        error: "cimd_unavailable",
        message: "Client metadata document requires a public HTTPS URL.",
      },
      404,
    );
  }

  let redirectUri: string;
  try {
    redirectUri = buildOAuthCallbackUrl(
      new URL(clientMetadataUrl).origin,
      c.env.MCP_OAUTH_REDIRECT_URI,
    );
  } catch {
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    return c.json(
      {
        error: "invalid_redirect_uri",
        message: "Configured integration OAuth redirect URI is invalid.",
      },
      500,
    );
  }

  const doc = buildClientMetadataDocument(clientMetadataUrl, redirectUri);
  c.header("Cache-Control", "public, max-age=3600");
  c.header("X-Content-Type-Options", "nosniff");
  return c.json(doc, 200);
}

/** Handles session-bound MCP integration OAuth callbacks at `GET /setup/integrations/oauth/callback`. */
export async function handleIntegrationOAuthCallback(c: Context<App>): Promise<Response> {
  applySecurityHeaders(c);
  if (!c.env.DB) {
    return renderErrorHtml(c, 503, "Setup database is not configured.");
  }

  const { session, hadSessionCookie } = await resolveSession(c);
  if (!session) {
    if (hadSessionCookie) clearCookie(c, SESSION_COOKIE);
    return renderErrorHtml(c, 401, "Active browser session required.");
  }

  const nav = buildSessionNav(session, "none");
  const result = await completeConnectionOAuthCallback(
    c.env.DB,
    c.env,
    session.user_id,
    session.id,
    {
      code: c.req.query("code"),
      state: c.req.query("state"),
      iss: c.req.query("iss"),
      error: c.req.query("error"),
      errorDescription: c.req.query("error_description"),
    },
  );

  if (result.status === "connected") {
    return c.redirect("/setup?status=integration_connected", 302);
  }
  if (result.status === "authorization_required") {
    return c.redirect("/setup?status=integration_step_up_required", 302);
  }
  if (result.status === "connected_unverified") {
    return c.redirect("/setup?status=integration_unverified", 302);
  }

  const httpStatus =
    result.code === "connection_not_found" || result.code === "profile_not_found"
      ? 404
      : result.code === "token_exchange_failed" || result.code === "secret_save_failed"
        ? 502
        : 400;
  return renderErrorHtml(c, httpStatus, result.message, nav);
}
