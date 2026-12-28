import type { Context } from "hono";
import { renderErrorHtml } from "../setup";
import type { AppVariables, Env } from "../types/env";
import { renderConsentOutcomeHtml } from "../ui/integrationsView";
import { requireIntegrationSession } from "./routeHelpers";
import {
  CLIENT_METADATA_PATH,
  buildClientMetadataDocument,
  buildOAuthCallbackUrl,
  completeConnectionOAuthCallback,
  resolveCimdUrl,
} from "./oauth";
import { getConnection } from "./registry";

type App = { Bindings: Env; Variables: AppVariables };

function readSingleQueryParam(
  c: Context<App>,
  name: string,
): { ok: true; value: string | undefined } | { ok: false } {
  const values = c.req.queries(name);
  if (!values || values.length === 0) return { ok: true, value: undefined };
  if (values.length > 1) return { ok: false };
  return { ok: true, value: values[0] };
}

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
  const auth = await requireIntegrationSession(c, { unauthStatus: 401 });
  if (auth.response) return auth.response;

  const code = readSingleQueryParam(c, "code");
  const state = readSingleQueryParam(c, "state");
  const iss = readSingleQueryParam(c, "iss");
  const error = readSingleQueryParam(c, "error");
  const errorDescription = readSingleQueryParam(c, "error_description");
  if (!code.ok || !state.ok || !iss.ok || !error.ok || !errorDescription.ok) {
    return renderErrorHtml(c, 400, "Duplicate OAuth callback parameter.", auth.nav);
  }

  const result = await completeConnectionOAuthCallback(
    auth.db,
    c.env,
    auth.session.user_id,
    auth.session.id,
    {
      code: code.value,
      state: state.value,
      iss: iss.value,
      error: error.value,
      errorDescription: errorDescription.value,
    },
  );

  if (result.status === "connected") {
    return c.html(
      renderConsentOutcomeHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        outcome: {
          kind: "connected",
          connection: result.connection,
          toolCount: result.tools.length,
        },
      }),
      200,
    );
  }
  if (result.status === "authorization_required") {
    return c.html(
      renderConsentOutcomeHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        outcome: {
          kind: "authorization_required",
          connection: result.connection,
          requiredScopes: result.requiredScopes,
          message: result.message,
        },
      }),
      200,
    );
  }
  if (result.status === "connected_unverified") {
    return c.html(
      renderConsentOutcomeHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        outcome: {
          kind: "connected_unverified",
          connection: result.connection,
          message: result.message,
        },
      }),
      200,
    );
  }

  const ownedConnection = result.connectionId
    ? (await getConnection(auth.db, c.env, auth.session.user_id, result.connectionId)) ?? undefined
    : undefined;
  const httpStatus =
    result.code === "connection_not_found" || result.code === "profile_not_found"
      ? 404
      : result.code === "token_exchange_failed" || result.code === "secret_save_failed"
        ? 502
        : 400;

  return c.html(
    renderConsentOutcomeHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      outcome: {
        kind: "error",
        message: result.message,
        connection: ownedConnection,
      },
    }),
    httpStatus,
  );
}
