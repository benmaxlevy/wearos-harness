import type { Context } from "hono";
import { timingSafeEqual } from "../auth";
import {
  SESSION_COOKIE,
  applySecurityHeaders,
  buildSessionNav,
  clearCookie,
  readCsrfToken,
  readFormFields,
  renderErrorHtml,
  resolveSession,
} from "../setup";
import type { AppVariables, Env } from "../types/env";
import type { SetupSessionWithUser } from "../types/setup";
import type { PageNavContext } from "../ui/layout";
import { OutboundPolicyError } from "../utils/outbound";
import { IntegrationCryptoError } from "./crypto";
import { IntegrationRegistryError } from "./helpers";
import { buildOAuthCallbackUrl, sanitizeSecretMessage } from "./oauth";

type App = { Bindings: Env; Variables: AppVariables };

export function resolveCallbackUrl(c: Context<App>): string | null {
  try {
    return buildOAuthCallbackUrl(new URL(c.req.url).origin, c.env.MCP_OAUTH_REDIRECT_URI);
  } catch {
    return null;
  }
}

export async function requireIntegrationSession(
  c: Context<App>,
  options: { isPost?: boolean; unauthStatus?: 401; unauthMessage?: string } = {},
): Promise<
  | { session: SetupSessionWithUser; db: D1Database; nav: PageNavContext; response?: undefined }
  | { session?: undefined; db?: undefined; nav?: undefined; response: Response }
> {
  applySecurityHeaders(c);
  if (!c.env.DB) {
    return { response: renderErrorHtml(c, 503, "Setup database is not configured.") };
  }
  const { session, hadSessionCookie } = await resolveSession(c);
  if (!session) {
    if (hadSessionCookie) clearCookie(c, SESSION_COOKIE);
    if (options.isPost || options.unauthStatus === 401) {
      return {
        response: renderErrorHtml(
          c,
          401,
          options.unauthMessage ?? "Active browser session required.",
        ),
      };
    }
    return { response: c.redirect("/setup", 302) };
  }
  return { session, db: c.env.DB, nav: buildSessionNav(session, "integrations") };
}

export async function parsePostWithCsrf(
  c: Context<App>,
  session: SetupSessionWithUser,
  nav: PageNavContext,
): Promise<{ fields: Record<string, string>; response?: undefined } | { fields?: undefined; response: Response }> {
  const fields = await readFormFields(c);
  const submittedCsrf = await readCsrfToken(c, fields);
  if (!submittedCsrf || !timingSafeEqual(submittedCsrf, session.csrf_token)) {
    return { response: renderErrorHtml(c, 403, "Invalid CSRF token.", nav) };
  }
  return { fields };
}

export function formatIntegrationError(error: unknown, secrets: Array<string | undefined> = []): {
  status: 400 | 404 | 502 | 503;
  message: string;
} {
  if (error instanceof IntegrationCryptoError) {
    return {
      status: 503,
      message: "Integration credential encryption is not properly configured on this Worker.",
    };
  }
  if (error instanceof IntegrationRegistryError) {
    const status =
      error.code === "connection_not_found" ||
      error.code === "profile_not_found" ||
      error.code === "tool_not_found"
        ? 404
        : 400;
    return { status, message: sanitizeSecretMessage(error.message, secrets) };
  }
  if (error instanceof OutboundPolicyError) {
    return { status: 400, message: sanitizeSecretMessage(error.message, secrets) };
  }
  return {
    status: 502,
    message: sanitizeSecretMessage(
      error instanceof Error ? error.message : "Integration request failed.",
      secrets,
    ),
  };
}
