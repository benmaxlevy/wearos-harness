import type { Context } from "hono";
import {
  exchangeGoogleCode,
  GOOGLE_OAUTH_SCOPES,
  hasRequiredGoogleScopes,
  saveGoogleTokens,
  sha256Hex,
  timingSafeEqual,
} from "./auth";
import {
  consumeOAuthTransaction,
  createOAuthTransaction,
  createSession,
  deleteSession,
  getActiveSession,
  recordUserGoogleConnection,
  upsertUserByGoogleSub,
} from "./db";
import { OidcVerificationError, verifyGoogleIdToken } from "./oidc";
import type { AppVariables, Env } from "./types/env";
import type {
  GoogleConnectionStatus,
  SetupNotice,
  SetupPageViewModel,
  SetupSessionWithUser,
} from "./types/setup";
import { UpstreamError } from "./utils/http";

type App = { Bindings: Env; Variables: AppVariables };

const SESSION_COOKIE = "setup_session";
const OAUTH_TX_COOKIE = "setup_oauth_tx";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const OAUTH_TX_TTL_SECONDS = 600;
const TASKS_SCOPE = GOOGLE_OAUTH_SCOPES[0];
const CALENDAR_SCOPE = GOOGLE_OAUTH_SCOPES[1];

const STATUS_NOTICES: Record<string, SetupNotice> = {
  connected: { kind: "success", message: "Google Tasks and Calendar connected." },
  signed_out: { kind: "success", message: "Signed out." },
};

function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      result[name] = decodeURIComponent(rawValue);
    } catch {
      result[name] = rawValue;
    }
  }
  return result;
}

function isSecureRequest(c: Context<App>): boolean {
  if (c.req.header("X-Forwarded-Proto")?.toLowerCase() === "https") return true;
  try {
    return new URL(c.req.url).protocol === "https:";
  } catch {
    return false;
  }
}

function setCookie(
  c: Context<App>,
  name: string,
  value: string,
  maxAgeSeconds: number,
): void {
  const secure = isSecureRequest(c) ? "; Secure" : "";
  c.header(
    "Set-Cookie",
    `${name}=${encodeURIComponent(value)}; HttpOnly; Path=/setup; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`,
    { append: true },
  );
}

function clearCookie(c: Context<App>, name: string): void {
  setCookie(c, name, "", 0);
}

function applySecurityHeaders(c: Context<App>): void {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
}

function getSignInRedirectUri(c: Context<App>): string {
  return (
    c.env.GOOGLE_SIGNIN_REDIRECT_URI?.trim() ||
    `${new URL(c.req.url).origin}/setup/callback`
  );
}

function getConnectRedirectUri(c: Context<App>): string {
  return (
    c.env.GOOGLE_CONNECT_REDIRECT_URI?.trim() ||
    `${new URL(c.req.url).origin}/setup/google/callback`
  );
}

function isEnrollmentOpen(env: Env): boolean {
  return env.ENROLLMENT_MODE?.trim().toLowerCase() === "open";
}

function isGoogleSubAllowed(env: Env, sub: string): boolean {
  if (isEnrollmentOpen(env)) return true;
  const allowed = new Set(
    (env.ALLOWED_GOOGLE_SUBS ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  return allowed.has(sub);
}

function maskGoogleSub(sub: string): string {
  if (sub.length <= 8) return `****${sub.slice(-4)}`;
  return `${sub.slice(0, 4)}...${sub.slice(-4)}`;
}

async function resolveSession(c: Context<App>): Promise<{
  session: SetupSessionWithUser | null;
  hadSessionCookie: boolean;
}> {
  if (!c.env.DB) return { session: null, hadSessionCookie: false };
  const cookies = parseCookies(c.req.header("Cookie"));
  const rawToken = cookies[SESSION_COOKIE];
  if (!rawToken) return { session: null, hadSessionCookie: false };
  const tokenHash = await sha256Hex(rawToken);
  const session = await getActiveSession(c.env.DB, tokenHash, new Date().toISOString());
  return { session, hadSessionCookie: true };
}

async function readCsrfToken(c: Context<App>): Promise<string | null> {
  const headerToken = c.req.header("X-CSRF-Token");
  if (headerToken) return headerToken;
  const contentType = (c.req.header("Content-Type") ?? "")
    .split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (
    contentType === "application/x-www-form-urlencoded" ||
    contentType === "multipart/form-data"
  ) {
    try {
      const body = await c.req.parseBody();
      const value = body["csrf_token"];
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  }
  return null;
}

async function getConnectionStatus(
  env: Env,
  session: SetupSessionWithUser,
): Promise<GoogleConnectionStatus> {
  const refreshToken = await env.PIPELINE_KV.get(
    `oauth:google:refresh_token:${session.user_id}`,
  );
  const hasRefreshToken = typeof refreshToken === "string" && refreshToken.length > 0;
  const scopes = (session.google_scopes ?? "")
    .split(/\s+/)
    .map((scope) => scope.trim())
    .filter(Boolean);

  const tasksConnected = hasRefreshToken && (scopes.length === 0 || scopes.includes(TASKS_SCOPE));
  const calendarConnected =
    hasRefreshToken && (scopes.length === 0 || scopes.includes(CALENDAR_SCOPE));
  const needsReconnect =
    hasRefreshToken || session.google_connected_at !== null;

  return {
    tasksConnected,
    calendarConnected,
    hasRefreshToken,
    connectedAt: session.google_connected_at,
    needsReconnect,
    scopes,
  };
}

function renderStatusBadge(connected: boolean, wasPreviouslyConnected: boolean): string {
  if (connected) {
    return '<span class="badge badge-ok">Connected</span>';
  }
  if (wasPreviouslyConnected) {
    return '<span class="badge badge-warn">Reconnect needed</span>';
  }
  return '<span class="badge badge-muted">Not connected</span>';
}

function renderSetupPageHtml(model: SetupPageViewModel): string {
  const noticeHtml = model.notice
    ? `<div class="notice ${model.notice.kind === "error" ? "notice-error" : "notice-success"}">${escapeHtml(model.notice.message)}</div>`
    : "";

  const bodyContent = model.signedIn
    ? (() => {
        const accountLabel = model.user.email
          ? `${escapeHtml(model.user.email)} <span class="muted">(${escapeHtml(model.user.maskedSub)})</span>`
          : `Google account <span class="muted">(${escapeHtml(model.user.maskedSub)})</span>`;
        const connectLabel = model.status.needsReconnect
          ? "Reconnect Google"
          : "Connect Google";
        const connectedAtHtml = model.status.connectedAt
          ? `<p class="meta">Last connected: ${escapeHtml(model.status.connectedAt)}</p>`
          : "";

        return `
          <section class="card">
            <h2>Account</h2>
            <p class="account-line">${accountLabel}</p>
            <form method="post" action="/setup/logout" class="inline-form">
              <input type="hidden" name="csrf_token" value="${escapeHtml(model.csrfToken)}" />
              <button type="submit" class="btn btn-secondary">Sign out</button>
            </form>
          </section>
          <section class="card">
            <h2>Google Connections</h2>
            <ul class="status-list">
              <li>
                <span>Google Tasks</span>
                ${renderStatusBadge(model.status.tasksConnected, model.status.needsReconnect)}
              </li>
              <li>
                <span>Google Calendar</span>
                ${renderStatusBadge(model.status.calendarConnected, model.status.needsReconnect)}
              </li>
            </ul>
            ${connectedAtHtml}
            <form method="post" action="/setup/google/connect" class="action-form">
              <input type="hidden" name="csrf_token" value="${escapeHtml(model.csrfToken)}" />
              <button type="submit" class="btn btn-primary">${escapeHtml(connectLabel)}</button>
            </form>
          </section>
        `;
      })()
    : `
        <section class="card">
          <h2>Sign in</h2>
          <p class="muted">Sign in with your Google account to check your connection status and link Google Tasks and Calendar.</p>
          <a href="/setup/signin" class="btn btn-primary">Sign in with Google</a>
        </section>
      `;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Wear OS Capture Setup</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; padding: 24px 16px; background: #0f172a; color: #f8fafc; }
    .container { max-width: 520px; margin: 0 auto; }
    h1 { font-size: 1.5rem; margin: 0 0 8px; }
    h2 { font-size: 1.1rem; margin: 0 0 12px; }
    .subtitle { color: #94a3b8; margin: 0 0 20px; font-size: 0.95rem; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 18px; margin-bottom: 16px; }
    .muted { color: #94a3b8; font-size: 0.9rem; }
    .meta { color: #94a3b8; font-size: 0.85rem; margin: 10px 0 0; }
    .account-line { margin: 0 0 14px; word-break: break-word; }
    .status-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
    .status-list li { display: flex; justify-content: space-between; align-items: center; padding: 8px 0; border-bottom: 1px solid #334155; }
    .status-list li:last-child { border-bottom: none; }
    .badge { padding: 3px 10px; border-radius: 999px; font-size: 0.8rem; font-weight: 600; }
    .badge-ok { background: #14532d; color: #86efac; }
    .badge-warn { background: #78350f; color: #fde68a; }
    .badge-muted { background: #334155; color: #cbd5e1; }
    .btn { display: inline-block; padding: 10px 16px; border-radius: 8px; border: none; font-size: 0.95rem; font-weight: 600; cursor: pointer; text-decoration: none; }
    .btn-primary { background: #2563eb; color: #ffffff; }
    .btn-secondary { background: #334155; color: #f8fafc; }
    .action-form { margin-top: 16px; }
    .inline-form { margin: 0; }
    .notice { padding: 12px 14px; border-radius: 8px; margin-bottom: 16px; font-size: 0.92rem; }
    .notice-success { background: #14532d; color: #bbf7d0; border: 1px solid #166534; }
    .notice-error { background: #7f1d1d; color: #fecaca; border: 1px solid #991b1b; }
  </style>
</head>
<body>
  <main class="container">
    <h1>Wear OS Capture Setup</h1>
    <p class="subtitle">Manage your Google account and Tasks/Calendar access.</p>
    ${noticeHtml}
    ${bodyContent}
  </main>
</body>
</html>`;
}

function renderErrorHtml(c: Context<App>, status: 400 | 401 | 403 | 502 | 503, message: string): Response {
  applySecurityHeaders(c);
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Setup Error</title>
</head>
<body>
  <main>
    <h1>Setup could not be completed</h1>
    <p>${escapeHtml(message)}</p>
    <p><a href="/setup">Return to setup</a></p>
  </main>
</body>
</html>`;
  return c.html(html, status);
}

async function beginOAuthTransaction(
  c: Context<App>,
  input: {
    kind: "signin" | "connect";
    sessionId: string | null;
    userId: string | null;
    redirectUri: string;
    scope: string;
    extraParams?: Record<string, string>;
  },
): Promise<Response> {
  const db = c.env.DB;
  if (!db) {
    return renderErrorHtml(c, 503, "Setup database is not configured.");
  }

  const state = randomToken(32);
  const nonce = randomToken(32);
  const txSecret = randomToken(24);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + OAUTH_TX_TTL_SECONDS * 1000).toISOString();

  await createOAuthTransaction(db, {
    id: await sha256Hex(txSecret),
    state_hash: await sha256Hex(state),
    kind: input.kind,
    session_id: input.sessionId,
    user_id: input.userId,
    nonce_hash: await sha256Hex(nonce),
    expires_at: expiresAt,
    created_at: createdAt,
  });

  setCookie(c, OAUTH_TX_COOKIE, txSecret, OAUTH_TX_TTL_SECONDS);
  applySecurityHeaders(c);

  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.search = new URLSearchParams({
    client_id: c.env.GOOGLE_CLIENT_ID,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope: input.scope,
    state,
    nonce,
    ...input.extraParams,
  }).toString();

  return c.redirect(authUrl.toString(), 302);
}

/** Serves `GET /setup` with Google sign-in or per-user Tasks/Calendar connection status. */
export async function handleSetupPage(c: Context<App>): Promise<Response> {
  applySecurityHeaders(c);
  if (!c.env.DB) {
    return renderErrorHtml(c, 503, "Setup database is not configured.");
  }

  const { session, hadSessionCookie } = await resolveSession(c);
  const statusKey = c.req.query("status");
  const notice = statusKey ? STATUS_NOTICES[statusKey] : undefined;

  if (!session) {
    if (hadSessionCookie) clearCookie(c, SESSION_COOKIE);
    return c.html(renderSetupPageHtml({ signedIn: false, notice }));
  }

  const status = await getConnectionStatus(c.env, session);
  return c.html(
    renderSetupPageHtml({
      signedIn: true,
      user: {
        userId: session.user_id,
        email: session.email,
        maskedSub: maskGoogleSub(session.google_sub),
      },
      status,
      csrfToken: session.csrf_token,
      notice,
    }),
  );
}

/** Initiates OIDC sign-in via `GET /setup/signin`. */
export async function handleSetupSignIn(c: Context<App>): Promise<Response> {
  return beginOAuthTransaction(c, {
    kind: "signin",
    sessionId: null,
    userId: null,
    redirectUri: getSignInRedirectUri(c),
    scope: "openid email",
    extraParams: { prompt: "select_account" },
  });
}

/** Handles OIDC sign-in callback at `GET /setup/callback`. */
export async function handleSetupSignInCallback(c: Context<App>): Promise<Response> {
  applySecurityHeaders(c);
  if (!c.env.DB) {
    return renderErrorHtml(c, 503, "Setup database is not configured.");
  }

  const cookies = parseCookies(c.req.header("Cookie"));
  const txSecret = cookies[OAUTH_TX_COOKIE];
  clearCookie(c, OAUTH_TX_COOKIE);

  if (c.req.query("error")) {
    return renderErrorHtml(c, 400, "Google sign-in was cancelled or denied.");
  }

  const code = c.req.query("code");
  const state = c.req.query("state");
  if (!code || !state || !txSecret) {
    return renderErrorHtml(c, 400, "Invalid or missing sign-in state.");
  }

  const nowIso = new Date().toISOString();
  const tx = await consumeOAuthTransaction(c.env.DB, {
    id: await sha256Hex(txSecret),
    stateHash: await sha256Hex(state),
    kind: "signin",
    sessionId: null,
    userId: null,
    nowIso,
  });
  if (!tx) {
    return renderErrorHtml(c, 400, "Sign-in request expired or already used.");
  }

  let token;
  try {
    token = await exchangeGoogleCode(c.env, code, getSignInRedirectUri(c));
  } catch (error) {
    if (error instanceof UpstreamError) {
      return renderErrorHtml(c, 502, "Failed to verify sign-in with Google.");
    }
    throw error;
  }

  if (typeof token.id_token !== "string" || !token.id_token) {
    return renderErrorHtml(c, 400, "Google did not return an ID token.");
  }

  let identity;
  try {
    identity = await verifyGoogleIdToken(c.env, token.id_token, tx.nonce_hash);
  } catch (error) {
    if (error instanceof OidcVerificationError) {
      return renderErrorHtml(c, error.status, error.message);
    }
    if (error instanceof UpstreamError) {
      return renderErrorHtml(c, 502, "Failed to fetch Google signing keys.");
    }
    throw error;
  }

  if (!isGoogleSubAllowed(c.env, identity.sub)) {
    return renderErrorHtml(
      c,
      403,
      "This Google account is not authorized for enrollment.",
    );
  }

  const user = await upsertUserByGoogleSub(c.env.DB, {
    googleSub: identity.sub,
    email: identity.email,
    nowIso,
  });

  const sessionToken = randomToken(32);
  const csrfToken = randomToken(32);
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
  await createSession(c.env.DB, {
    id: crypto.randomUUID(),
    token_hash: await sha256Hex(sessionToken),
    user_id: user.user_id,
    csrf_token: csrfToken,
    expires_at: expiresAt,
    created_at: nowIso,
  });

  setCookie(c, SESSION_COOKIE, sessionToken, SESSION_TTL_SECONDS);
  return c.redirect("/setup", 302);
}

/** Initiates session-bound Google Tasks & Calendar consent via `POST /setup/google/connect`. */
export async function handleSetupGoogleConnect(c: Context<App>): Promise<Response> {
  applySecurityHeaders(c);
  if (!c.env.DB) {
    return renderErrorHtml(c, 503, "Setup database is not configured.");
  }

  const { session, hadSessionCookie } = await resolveSession(c);
  if (!session) {
    if (hadSessionCookie) clearCookie(c, SESSION_COOKIE);
    return renderErrorHtml(c, 401, "Sign in before connecting Google.");
  }

  const submittedCsrf = await readCsrfToken(c);
  if (!submittedCsrf || !timingSafeEqual(submittedCsrf, session.csrf_token)) {
    return renderErrorHtml(c, 403, "Invalid CSRF token.");
  }

  return beginOAuthTransaction(c, {
    kind: "connect",
    sessionId: session.id,
    userId: session.user_id,
    redirectUri: getConnectRedirectUri(c),
    scope: `openid email ${GOOGLE_OAUTH_SCOPES.join(" ")}`,
    extraParams: { access_type: "offline", prompt: "consent" },
  });
}

/** Handles session-bound Google Tasks & Calendar consent callback at `GET /setup/google/callback`. */
export async function handleSetupGoogleCallback(c: Context<App>): Promise<Response> {
  applySecurityHeaders(c);
  if (!c.env.DB) {
    return renderErrorHtml(c, 503, "Setup database is not configured.");
  }

  const cookies = parseCookies(c.req.header("Cookie"));
  const txSecret = cookies[OAUTH_TX_COOKIE];
  clearCookie(c, OAUTH_TX_COOKIE);

  const { session, hadSessionCookie } = await resolveSession(c);
  if (!session) {
    if (hadSessionCookie) clearCookie(c, SESSION_COOKIE);
    return renderErrorHtml(c, 401, "Active browser session required.");
  }

  if (c.req.query("error")) {
    return renderErrorHtml(c, 400, "Google consent was cancelled or denied.");
  }

  const code = c.req.query("code");
  const state = c.req.query("state");
  if (!code || !state || !txSecret) {
    return renderErrorHtml(c, 400, "Invalid or missing consent state.");
  }

  const nowIso = new Date().toISOString();
  const tx = await consumeOAuthTransaction(c.env.DB, {
    id: await sha256Hex(txSecret),
    stateHash: await sha256Hex(state),
    kind: "connect",
    sessionId: session.id,
    userId: session.user_id,
    nowIso,
  });
  if (!tx) {
    return renderErrorHtml(c, 400, "Consent request expired, used, or session mismatched.");
  }

  let token;
  try {
    token = await exchangeGoogleCode(c.env, code, getConnectRedirectUri(c));
  } catch (error) {
    if (error instanceof UpstreamError) {
      return renderErrorHtml(c, 502, "Failed to exchange Google consent code.");
    }
    throw error;
  }

  if (typeof token.id_token !== "string" || !token.id_token) {
    return renderErrorHtml(c, 400, "Google did not return an ID token.");
  }

  let identity;
  try {
    identity = await verifyGoogleIdToken(c.env, token.id_token, tx.nonce_hash);
  } catch (error) {
    if (error instanceof OidcVerificationError) {
      return renderErrorHtml(c, error.status, error.message);
    }
    if (error instanceof UpstreamError) {
      return renderErrorHtml(c, 502, "Failed to fetch Google signing keys.");
    }
    throw error;
  }

  if (!timingSafeEqual(identity.sub, session.google_sub)) {
    return renderErrorHtml(
      c,
      403,
      "Google consent account does not match the signed-in account.",
    );
  }

  if (!hasRequiredGoogleScopes(token.scope)) {
    return renderErrorHtml(
      c,
      400,
      "Authorize both Google Tasks and Google Calendar permissions.",
    );
  }

  if (typeof token.refresh_token !== "string" || !token.refresh_token) {
    return renderErrorHtml(
      c,
      400,
      "Google did not return an offline refresh token. Try connecting again.",
    );
  }

  await saveGoogleTokens(c.env, session.user_id, token);
  await recordUserGoogleConnection(c.env.DB, {
    userId: session.user_id,
    connectedAt: nowIso,
    scopes: token.scope!,
    updatedAt: nowIso,
  });

  return c.redirect("/setup?status=connected", 302);
}

/** Signs out the current browser session via `POST /setup/logout`. */
export async function handleSetupLogout(c: Context<App>): Promise<Response> {
  applySecurityHeaders(c);
  if (!c.env.DB) {
    return renderErrorHtml(c, 503, "Setup database is not configured.");
  }

  const { session, hadSessionCookie } = await resolveSession(c);
  if (!session) {
    if (hadSessionCookie) clearCookie(c, SESSION_COOKIE);
    return renderErrorHtml(c, 401, "Not signed in.");
  }

  const submittedCsrf = await readCsrfToken(c);
  if (!submittedCsrf || !timingSafeEqual(submittedCsrf, session.csrf_token)) {
    return renderErrorHtml(c, 403, "Invalid CSRF token.");
  }

  await deleteSession(c.env.DB, session.id);
  clearCookie(c, SESSION_COOKIE);
  return c.redirect("/setup?status=signed_out", 302);
}
