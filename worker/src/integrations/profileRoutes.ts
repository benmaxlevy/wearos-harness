import type { Context } from "hono";
import { renderErrorHtml } from "../setup";
import type { AppVariables, Env } from "../types/env";
import type { IntegrationNotice } from "../types/integrations";
import { renderOAuthProfileFormHtml, renderOAuthProfilesListHtml } from "../ui/integrationsView";
import {
  createOAuthProfile,
  deleteOAuthProfile,
  getOAuthProfile,
  listConnections,
  listOAuthProfiles,
  updateOAuthProfile,
} from "./registry";
import {
  formatIntegrationError,
  parsePostWithCsrf,
  requireIntegrationSession,
  resolveCallbackUrl,
} from "./routeHelpers";

type App = { Bindings: Env; Variables: AppVariables };

const PROFILE_STATUS_NOTICES: Record<string, IntegrationNotice> = {
  created: { kind: "success", message: "OAuth profile created." },
  updated: { kind: "success", message: "OAuth profile updated." },
  deleted: { kind: "success", message: "OAuth profile deleted and dependent grants revoked." },
};

/** Serves `GET /setup/integrations/profiles` listing reusable per-user OAuth profiles. */
export async function handleOAuthProfilesList(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c);
  if (auth.response) return auth.response;

  const [profiles, connections] = await Promise.all([
    listOAuthProfiles(auth.db, c.env, auth.session.user_id),
    listConnections(auth.db, c.env, auth.session.user_id),
  ]);
  const usageCounts: Record<string, number> = {};
  for (const conn of connections) {
    if (conn.oauthProfileId) {
      usageCounts[conn.oauthProfileId] = (usageCounts[conn.oauthProfileId] ?? 0) + 1;
    }
  }
  const statusKey = c.req.query("status");
  const notice = statusKey ? PROFILE_STATUS_NOTICES[statusKey] : undefined;

  return c.html(
    renderOAuthProfilesListHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      profiles,
      usageCounts,
      callbackUrl: resolveCallbackUrl(c),
      notice,
    }),
  );
}

/** Serves `GET /setup/integrations/profiles/new`. */
export async function handleOAuthProfileNewForm(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c);
  if (auth.response) return auth.response;

  const issuerParam = c.req.query("issuer")?.trim();
  let prefillIssuer: string | undefined;
  if (issuerParam) {
    try {
      const parsed = new URL(issuerParam);
      if (parsed.protocol === "https:") {
        prefillIssuer = issuerParam;
      }
    } catch {
      prefillIssuer = undefined;
    }
  }

  return c.html(
    renderOAuthProfileFormHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      mode: "create",
      callbackUrl: resolveCallbackUrl(c),
      ...(prefillIssuer ? { draft: { issuer: prefillIssuer } } : {}),
    }),
  );
}

/** Creates a reusable OAuth profile via `POST /setup/integrations/profiles/new`. */
export async function handleOAuthProfileNewSubmit(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;
  const { fields } = parsed;

  const name = fields["name"]?.trim() ?? "";
  const issuer = fields["issuer"]?.trim() ?? "";
  const clientId = fields["client_id"]?.trim() ?? "";
  const clientSecret = fields["client_secret"]?.trim() || undefined;

  try {
    await createOAuthProfile(auth.db, c.env, auth.session.user_id, {
      name,
      issuer,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
    });
    return c.redirect("/setup/integrations/profiles?status=created", 303);
  } catch (error) {
    const formatted = formatIntegrationError(error, [clientSecret]);
    return c.html(
      renderOAuthProfileFormHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        mode: "create",
        callbackUrl: resolveCallbackUrl(c),
        draft: { name, issuer, clientId },
        notice: { kind: "error", message: formatted.message },
      }),
      formatted.status,
    );
  }
}

/** Serves `GET /setup/integrations/profiles/:profileId` (masked credentials only). */
export async function handleOAuthProfileEditForm(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c);
  if (auth.response) return auth.response;

  const profileId = c.req.param("profileId")?.trim() ?? "";
  const [profile, connections] = await Promise.all([
    getOAuthProfile(auth.db, c.env, auth.session.user_id, profileId),
    listConnections(auth.db, c.env, auth.session.user_id),
  ]);
  if (!profile) return renderErrorHtml(c, 404, "OAuth profile not found.", auth.nav);

  const dependentConnections = connections
    .filter((conn) => conn.oauthProfileId === profile.id)
    .map((conn) => ({ id: conn.id, name: conn.name }));
  return c.html(
    renderOAuthProfileFormHtml({
      nav: auth.nav,
      csrfToken: auth.session.csrf_token,
      mode: "edit",
      profile,
      dependentCount: dependentConnections.length,
      dependentConnections,
      callbackUrl: resolveCallbackUrl(c),
    }),
  );
}

/** Updates a reusable OAuth profile via `POST /setup/integrations/profiles/:profileId`. */
export async function handleOAuthProfileEditSubmit(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;
  const { fields } = parsed;

  const profileId = c.req.param("profileId")?.trim() ?? "";
  const [profile, connections] = await Promise.all([
    getOAuthProfile(auth.db, c.env, auth.session.user_id, profileId),
    listConnections(auth.db, c.env, auth.session.user_id),
  ]);
  if (!profile) return renderErrorHtml(c, 404, "OAuth profile not found.", auth.nav);

  const name = fields["name"]?.trim();
  const issuer = fields["issuer"]?.trim();
  const clientIdInput = fields["client_id"]?.trim() || undefined;
  const clientSecretInput = fields["client_secret"]?.trim() || undefined;
  const clearSecret = fields["clear_client_secret"] === "1";

  try {
    const updated = await updateOAuthProfile(auth.db, c.env, auth.session.user_id, profile.id, {
      ...(name !== undefined ? { name } : {}),
      ...(issuer !== undefined ? { issuer } : {}),
      ...(clientIdInput !== undefined ? { clientId: clientIdInput } : {}),
      ...(clearSecret ? { clientSecret: null } : clientSecretInput !== undefined ? { clientSecret: clientSecretInput } : {}),
    });
    if (!updated) return renderErrorHtml(c, 404, "OAuth profile not found.", auth.nav);
    return c.redirect("/setup/integrations/profiles?status=updated", 303);
  } catch (error) {
    const formatted = formatIntegrationError(error, [clientSecretInput]);
    const dependentConnections = connections
      .filter((conn) => conn.oauthProfileId === profile.id)
      .map((conn) => ({ id: conn.id, name: conn.name }));
    return c.html(
      renderOAuthProfileFormHtml({
        nav: auth.nav,
        csrfToken: auth.session.csrf_token,
        mode: "edit",
        profile,
        dependentCount: dependentConnections.length,
        dependentConnections,
        callbackUrl: resolveCallbackUrl(c),
        draft: { name, issuer, clientId: clientIdInput },
        notice: { kind: "error", message: formatted.message },
      }),
      formatted.status,
    );
  }
}

/** Deletes an OAuth profile and revokes dependent grants via `POST /setup/integrations/profiles/:profileId/delete`. */
export async function handleOAuthProfileDelete(c: Context<App>): Promise<Response> {
  const auth = await requireIntegrationSession(c, { isPost: true });
  if (auth.response) return auth.response;

  const parsed = await parsePostWithCsrf(c, auth.session, auth.nav);
  if (parsed.response) return parsed.response;

  const profileId = c.req.param("profileId")?.trim() ?? "";
  const deleted = await deleteOAuthProfile(auth.db, c.env, auth.session.user_id, profileId);
  if (!deleted) return renderErrorHtml(c, 404, "OAuth profile not found.", auth.nav);

  return c.redirect("/setup/integrations/profiles?status=deleted", 303);
}
