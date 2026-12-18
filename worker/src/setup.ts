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
  approvePairingAttemptAndCreateDevice,
  consumeOAuthTransaction,
  consumeRateLimit,
  createOAuthTransaction,
  createSession,
  deleteSession,
  getActiveSession,
  listDevicesByUserId,
  recordUserGoogleConnection,
  revokeDeviceForUser,
  upsertUserByGoogleSub,
} from "./db";
import { deleteConversation, getConversation, listConversations } from "./history";
import { OidcVerificationError, verifyGoogleIdToken } from "./oidc";
import { normalizePairingCode, PAIRING_RATE_WINDOW_MS } from "./pairing";
import type { AppVariables, Env } from "./types/env";
import type { DeviceRow } from "./types/pairing";
import type {
  GoogleConnectionStatus,
  SetupDeviceView,
  SetupNotice,
  SetupPageViewModel,
  SetupSessionWithUser,
} from "./types/setup";
import { randomToken } from "./utils/base64";
import { UpstreamError } from "./utils/http";

type App = { Bindings: Env; Variables: AppVariables };

const SESSION_COOKIE = "setup_session";
const OAUTH_TX_COOKIE = "setup_oauth_tx";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const OAUTH_TX_TTL_SECONDS = 600;
const PAIRING_LINK_RATE_LIMIT = 10;
const TASKS_SCOPE = GOOGLE_OAUTH_SCOPES[0];
const CALENDAR_SCOPE = GOOGLE_OAUTH_SCOPES[1];

const STATUS_NOTICES: Record<string, SetupNotice> = {
  connected: { kind: "success", message: "Google Tasks and Calendar connected." },
  signed_out: { kind: "success", message: "Signed out." },
  linked: { kind: "success", message: "Watch linked." },
  removed: { kind: "success", message: "Watch removed." },
};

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

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function canonicalLoopbackRedirect(c: Context<App>, configuredUri: string): Response | null {
  try {
    const current = new URL(c.req.url);
    const configured = new URL(configuredUri);
    if (
      current.origin !== configured.origin &&
      LOOPBACK_HOSTS.has(current.hostname.toLowerCase()) &&
      LOOPBACK_HOSTS.has(configured.hostname.toLowerCase())
    ) {
      return c.redirect(`${configured.origin}${current.pathname}${current.search}`, 302);
    }
  } catch {
    return null;
  }
  return null;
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

async function readFormFields(c: Context<App>): Promise<Record<string, string>> {
  const contentType = (c.req.header("Content-Type") ?? "")
    .split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (
    contentType !== "application/x-www-form-urlencoded" &&
    contentType !== "multipart/form-data"
  ) {
    return {};
  }
  try {
    const body = await c.req.parseBody();
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(body)) {
      if (typeof value === "string") {
        fields[key] = value;
      }
    }
    return fields;
  } catch {
    return {};
  }
}

async function readCsrfToken(c: Context<App>, fields?: Record<string, string>): Promise<string | null> {
  const headerToken = c.req.header("X-CSRF-Token");
  if (headerToken) return headerToken;
  const parsed = fields ?? (await readFormFields(c));
  const value = parsed["csrf_token"];
  return typeof value === "string" ? value : null;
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

  const isVerifiedConnection = session.google_connected_at !== null;
  const tasksConnected =
    hasRefreshToken && isVerifiedConnection && scopes.includes(TASKS_SCOPE);
  const calendarConnected =
    hasRefreshToken && isVerifiedConnection && scopes.includes(CALENDAR_SCOPE);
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

function toDeviceView(row: DeviceRow): SetupDeviceView {
  return {
    id: row.id,
    label: row.label,
    createdAt: row.created_at,
    linkedAt: row.linked_at,
    revokedAt: row.revoked_at,
    active: row.revoked_at === null,
  };
}

async function buildSignedInViewModel(
  env: Env,
  db: D1Database,
  session: SetupSessionWithUser,
  notice?: SetupNotice,
): Promise<Extract<SetupPageViewModel, { signedIn: true }>> {
  const [status, deviceRows] = await Promise.all([
    getConnectionStatus(env, session),
    listDevicesByUserId(db, session.user_id),
  ]);
  return {
    signedIn: true,
    user: {
      userId: session.user_id,
      email: session.email,
      maskedSub: maskGoogleSub(session.google_sub),
    },
    status,
    devices: deviceRows.map(toDeviceView),
    csrfToken: session.csrf_token,
    notice,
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

function renderDeviceBadge(device: SetupDeviceView): string {
  if (!device.active) {
    return '<span class="badge badge-muted">Removed</span>';
  }
  if (device.linkedAt) {
    return '<span class="badge badge-ok">Linked</span>';
  }
  return '<span class="badge badge-warn">Pending watch</span>';
}

function renderDevicesSectionHtml(devices: SetupDeviceView[], csrfToken: string): string {
  const listHtml =
    devices.length === 0
      ? '<p class="muted">No watches linked yet.</p>'
      : `<ul class="device-list">${devices
          .map((device) => {
            const timestamp = device.revokedAt
              ? `Removed ${escapeHtml(device.revokedAt)}`
              : device.linkedAt
                ? `Linked ${escapeHtml(device.linkedAt)}`
                : `Approved ${escapeHtml(device.createdAt)}`;
            const removeForm = device.active
              ? `<form method="post" action="/setup/devices/${encodeURIComponent(device.id)}/remove" class="inline-form">
                  <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
                  <button type="submit" class="btn btn-danger">Remove</button>
                </form>`
              : "";
            return `
              <li class="device-row">
                <div>
                  <div class="device-title">${escapeHtml(device.label)} ${renderDeviceBadge(device)}</div>
                  <div class="meta">${timestamp}</div>
                </div>
                ${removeForm}
              </li>`;
          })
          .join("")}</ul>`;

  return `
    <section class="card">
      <h2>Link watch</h2>
      <p class="muted">Enter the pairing code displayed on your watch.</p>
      <form method="post" action="/setup/devices/link" class="stack-form">
        <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
        <label class="field">
          <span>Pairing code</span>
          <input type="text" name="code" placeholder="ABCD-2345" autocomplete="off" required />
        </label>
        <label class="field">
          <span>Watch name (optional)</span>
          <input type="text" name="label" placeholder="Galaxy Watch Ultra" maxlength="64" />
        </label>
        <button type="submit" class="btn btn-primary">Link watch</button>
      </form>
    </section>
    <section class="card">
      <h2>Watches</h2>
      ${listHtml}
    </section>
  `;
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
          <nav aria-label="Setup navigation" style="margin-bottom: 16px;"><a href="/setup/history" class="btn btn-secondary">Conversation history</a></nav>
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
          ${renderDevicesSectionHtml(model.devices, model.csrfToken)}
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
    .meta { color: #94a3b8; font-size: 0.85rem; margin: 6px 0 0; }
    .account-line { margin: 0 0 14px; word-break: break-word; }
    .status-list, .device-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
    .status-list li, .device-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 0; border-bottom: 1px solid #334155; }
    .status-list li:last-child, .device-row:last-child { border-bottom: none; }
    .device-title { font-weight: 600; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .badge { padding: 3px 10px; border-radius: 999px; font-size: 0.8rem; font-weight: 600; }
    .badge-ok { background: #14532d; color: #86efac; }
    .badge-warn { background: #78350f; color: #fde68a; }
    .badge-muted { background: #334155; color: #cbd5e1; }
    .btn { display: inline-block; padding: 10px 16px; border-radius: 8px; border: none; font-size: 0.95rem; font-weight: 600; cursor: pointer; text-decoration: none; }
    .btn-primary { background: #2563eb; color: #ffffff; }
    .btn-secondary { background: #334155; color: #f8fafc; }
    .btn-danger { background: #991b1b; color: #fee2e2; padding: 7px 12px; font-size: 0.85rem; }
    .stack-form { display: grid; gap: 12px; margin-top: 12px; }
    .field { display: grid; gap: 6px; font-size: 0.9rem; }
    .field input { padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.95rem; }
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
    <p class="subtitle">Manage your Google account, Tasks/Calendar access, and linked watches.</p>
    ${noticeHtml}
    ${bodyContent}
  </main>
</body>
</html>`;
}

function renderErrorHtml(
  c: Context<App>,
  status: 400 | 401 | 403 | 404 | 429 | 502 | 503,
  message: string,
): Response {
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

/** Serves `GET /setup` with Google sign-in, Tasks/Calendar status, and watch management. */
export async function handleSetupPage(c: Context<App>): Promise<Response> {
  applySecurityHeaders(c);
  if (!c.env.DB) {
    return renderErrorHtml(c, 503, "Setup database is not configured.");
  }

  const loopbackRedirect = canonicalLoopbackRedirect(c, getSignInRedirectUri(c));
  if (loopbackRedirect) return loopbackRedirect;

  const { session, hadSessionCookie } = await resolveSession(c);
  const statusKey = c.req.query("status");
  const notice = statusKey ? STATUS_NOTICES[statusKey] : undefined;

  if (!session) {
    if (hadSessionCookie) clearCookie(c, SESSION_COOKIE);
    return c.html(renderSetupPageHtml({ signedIn: false, notice }));
  }

  const viewModel = await buildSignedInViewModel(c.env, c.env.DB, session, notice);
  return c.html(renderSetupPageHtml(viewModel));
}

/** Initiates OIDC sign-in via `GET /setup/signin`. */
export async function handleSetupSignIn(c: Context<App>): Promise<Response> {
  const redirectUri = getSignInRedirectUri(c);
  const loopbackRedirect = canonicalLoopbackRedirect(c, redirectUri);
  if (loopbackRedirect) return loopbackRedirect;

  return beginOAuthTransaction(c, {
    kind: "signin",
    sessionId: null,
    userId: null,
    redirectUri,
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
  if (!code || !state) {
    return renderErrorHtml(c, 400, "Invalid or missing Google sign-in code or state.");
  }
  if (!txSecret) {
    return renderErrorHtml(
      c,
      400,
      `Missing browser sign-in cookie (${OAUTH_TX_COOKIE}). Ensure cookies are enabled and start from ${new URL(getSignInRedirectUri(c)).origin}/setup.`,
    );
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
    const hasAllowlist = Boolean(c.env.ALLOWED_GOOGLE_SUBS?.trim());
    const message = hasAllowlist
      ? "This Google account is not authorized for enrollment."
      : `This Google account is not authorized for enrollment. Set ALLOWED_GOOGLE_SUBS to "${identity.sub}" to admit this owner account.`;
    return renderErrorHtml(c, 403, message);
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
  if (!code || !state) {
    return renderErrorHtml(c, 400, "Invalid or missing Google consent code or state.");
  }
  if (!txSecret) {
    return renderErrorHtml(
      c,
      400,
      `Missing browser consent cookie (${OAUTH_TX_COOKIE}). Ensure cookies are enabled and start from ${new URL(getConnectRedirectUri(c)).origin}/setup.`,
    );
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

/** Approves a pending watch pairing code via `POST /setup/devices/link`. */
export async function handleSetupLinkDevice(c: Context<App>): Promise<Response> {
  applySecurityHeaders(c);
  const db = c.env.DB;
  if (!db) {
    return renderErrorHtml(c, 503, "Setup database is not configured.");
  }

  const { session, hadSessionCookie } = await resolveSession(c);
  if (!session) {
    if (hadSessionCookie) clearCookie(c, SESSION_COOKIE);
    return renderErrorHtml(c, 401, "Sign in before linking a watch.");
  }

  const fields = await readFormFields(c);
  const submittedCsrf = await readCsrfToken(c, fields);
  if (!submittedCsrf || !timingSafeEqual(submittedCsrf, session.csrf_token)) {
    return renderErrorHtml(c, 403, "Invalid CSRF token.");
  }

  const nowMs = Date.now();
  const rate = await consumeRateLimit(db, {
    bucketKey: `pairing_link:${session.user_id}`,
    limit: PAIRING_LINK_RATE_LIMIT,
    windowMs: PAIRING_RATE_WINDOW_MS,
    nowMs,
  });
  if (!rate.allowed) {
    const viewModel = await buildSignedInViewModel(c.env, db, session, {
      kind: "error",
      message: "Too many link attempts. Please wait a few minutes and try again.",
    });
    return c.html(renderSetupPageHtml(viewModel), 429);
  }

  const normalizedCode = normalizePairingCode(fields["code"] ?? "");
  if (!/^[A-Z0-9]{8}$/.test(normalizedCode)) {
    const viewModel = await buildSignedInViewModel(c.env, db, session, {
      kind: "error",
      message: "Enter the 8-character pairing code shown on your watch.",
    });
    return c.html(renderSetupPageHtml(viewModel), 400);
  }

  const labelOverride = (fields["label"] ?? "").trim().slice(0, 64);
  const result = await approvePairingAttemptAndCreateDevice(db, {
    codeHash: await sha256Hex(normalizedCode),
    userId: session.user_id,
    deviceId: `dev_${crypto.randomUUID()}`,
    labelOverride,
    nowIso: new Date(nowMs).toISOString(),
  });

  if (!result.approved) {
    const status = result.reason === "already_used" ? 409 : 400;
    const message =
      result.reason === "already_used"
        ? "That pairing code has already been used."
        : "Invalid or expired pairing code.";
    const viewModel = await buildSignedInViewModel(c.env, db, session, {
      kind: "error",
      message,
    });
    return c.html(renderSetupPageHtml(viewModel), status);
  }

  return c.redirect("/setup?status=linked", 302);
}

/** Revokes an active watch owned by the signed-in user via `POST /setup/devices/:deviceId/remove`. */
export async function handleSetupRemoveDevice(c: Context<App>): Promise<Response> {
  applySecurityHeaders(c);
  const db = c.env.DB;
  if (!db) {
    return renderErrorHtml(c, 503, "Setup database is not configured.");
  }

  const { session, hadSessionCookie } = await resolveSession(c);
  if (!session) {
    if (hadSessionCookie) clearCookie(c, SESSION_COOKIE);
    return renderErrorHtml(c, 401, "Sign in before removing a watch.");
  }

  const submittedCsrf = await readCsrfToken(c);
  if (!submittedCsrf || !timingSafeEqual(submittedCsrf, session.csrf_token)) {
    return renderErrorHtml(c, 403, "Invalid CSRF token.");
  }

  const deviceId = c.req.param("deviceId")?.trim();
  if (!deviceId) {
    return renderErrorHtml(c, 400, "Missing device identifier.");
  }

  const revoked = await revokeDeviceForUser(db, {
    deviceId,
    userId: session.user_id,
    nowIso: new Date().toISOString(),
  });
  if (!revoked) {
    return renderErrorHtml(c, 404, "Watch not found.");
  }

  return c.redirect("/setup?status=removed", 302);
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


const HISTORY_PAGE_SIZE = 20;
function historyPage(title: string, content: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} · Conversation history</title><style>
    :root { color-scheme: dark; font-family: system-ui, sans-serif; } body { margin:0; padding:24px 16px; background:#0f172a; color:#f8fafc; line-height:1.5; } main { max-width:720px; margin:auto; } a { color:#93c5fd; } nav { display:flex; gap:1rem; flex-wrap:wrap; margin-bottom:1.5rem; } h1 { font-size:1.6rem; overflow-wrap:anywhere; } h2 { font-size:1.05rem; } .card { background:#1e293b; border:1px solid #334155; border-radius:12px; padding:18px; margin:12px 0; overflow-wrap:anywhere; } .card p { white-space:pre-wrap; } .muted, time { color:#cbd5e1; font-size:.9rem; } ul { padding-left:1.3rem; } button,.button { display:inline-block; background:#991b1b; color:#fff; border:0; border-radius:8px; padding:10px 16px; font:inherit; cursor:pointer; } .row { display:block; text-decoration:none; color:inherit; } .row:hover { border-color:#93c5fd; } .row strong { display:block; } .search { color:#bfdbfe; font-size:.9rem; } @media(max-width:480px) { body { padding:16px 12px; } .card { padding:14px; } }
  </style></head><body><main><nav aria-label="Setup navigation"><a href="/setup">Setup</a><a href="/setup/history">History</a></nav>${content}</main></body></html>`;
}

async function historySession(c: Context<App>, unauthMessage?: string) {
  applySecurityHeaders(c);
  if (!c.env.DB) return { response: renderErrorHtml(c, 503, "History is unavailable.") };
  const { session, hadSessionCookie } = await resolveSession(c);
  if (!session) {
    if (hadSessionCookie) clearCookie(c, SESSION_COOKIE);
    return { response: unauthMessage ? renderErrorHtml(c, 401, unauthMessage) : c.redirect("/setup", 302) };
  }
  return { session, db: c.env.DB };
}

export async function handleHistoryList(c: Context<App>): Promise<Response> {
  const auth = await historySession(c);
  if (!auth.session || !auth.db) return auth.response!;
  let cursor: {updated_at: string; conversation_id: string} | undefined;
  const raw = c.req.query("cursor");
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(atob(raw.replace(/-/g, "+").replace(/_/g, "/")));
      if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || !Number.isFinite(Date.parse(parsed[0])) || typeof parsed[1] !== "string" || !parsed[1]) throw new Error();
      cursor = {updated_at: parsed[0], conversation_id: parsed[1]};
    } catch { return renderErrorHtml(c, 400, "Invalid history page."); }
  }
  try {
    const rows = await listConversations(auth.db, auth.session.user_id, HISTORY_PAGE_SIZE, cursor);
    const page = rows.slice(0, HISTORY_PAGE_SIZE);
    const last = page[page.length - 1];
    const next = rows.length > HISTORY_PAGE_SIZE && last ? btoa(JSON.stringify([last.updated_at, last.conversation_id])).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"") : null;
    const items = page.map(row => `<a class="card row" href="/setup/history/${encodeURIComponent(row.conversation_id)}"><strong>${escapeHtml(row.title || "Conversation")}</strong><time datetime="${escapeHtml(row.updated_at)}">${escapeHtml(row.updated_at)}</time></a>`).join("");
    return c.html(historyPage("History", `<h1>Conversation history</h1><p class="muted">Your questions and conversations, available across your linked watches.</p>${items || '<p class="card">No conversations yet. Ask a question on your watch to get started.</p>'}${next ? `<p><a href="/setup/history?cursor=${encodeURIComponent(next)}">Older conversations →</a></p>` : ""}`));
  } catch { return renderErrorHtml(c, 503, "History is unavailable. Please try again."); }
}

export async function handleHistoryDetail(c: Context<App>): Promise<Response> {
  const auth = await historySession(c);
  if (!auth.session || !auth.db) return auth.response!;
  try {
    const conversation = await getConversation(auth.db, auth.session.user_id, c.req.param("conversation_id") ?? "");
    if (!conversation) return renderErrorHtml(c, 404, "Conversation not found.");
    const title = conversation.title || "Conversation";
    const turns = conversation.turns.map(turn => {
      const actions = turn.actions.length ? `<h2>Actions</h2><ul>${turn.actions.map(action => `<li>${escapeHtml(action.detail || action.title)}</li>`).join("")}</ul>` : "";
      const search = turn.search_used ? `<p class="search">🌐 Searched the web${turn.search_source_count !== undefined ? ` · ${turn.search_source_count} ${turn.search_source_count === 1 ? "source" : "sources"}` : ""}</p>` : "";
      return `<article class="card"><time datetime="${escapeHtml(turn.created_at)}">${escapeHtml(turn.created_at)}</time><h2>Question</h2><p>${escapeHtml(turn.question)}</p>${turn.answer ? `<h2>Answer</h2><p>${escapeHtml(turn.answer)}</p>` : ""}${search}${actions}</article>`;
    }).join("");
    return c.html(historyPage(title, `<p><a href="/setup/history">← All conversations</a></p><h1>${escapeHtml(title)}</h1>${turns}<p><a href="/setup/history/${encodeURIComponent(conversation.conversation_id)}/delete">Delete conversation</a></p>`));
  } catch { return renderErrorHtml(c, 503, "History is unavailable. Please try again."); }
}

export async function handleHistoryDeleteConfirm(c: Context<App>): Promise<Response> {
  const auth = await historySession(c);
  if (!auth.session || !auth.db) return auth.response!;
  try {
    const conversation = await getConversation(auth.db, auth.session.user_id, c.req.param("conversation_id") ?? "");
    if (!conversation) return renderErrorHtml(c, 404, "Conversation not found.");
    const title = conversation.title || "Conversation";
    return c.html(historyPage("Delete conversation", `<h1>Delete conversation?</h1><p>“${escapeHtml(title)}” will be removed from your history on all linked devices.</p><form method="post" action="/setup/history/${encodeURIComponent(conversation.conversation_id)}/delete"><input type="hidden" name="csrf_token" value="${escapeHtml(auth.session.csrf_token)}"><button type="submit">Delete conversation</button> <a href="/setup/history/${encodeURIComponent(conversation.conversation_id)}">Cancel</a></form>`));
  } catch { return renderErrorHtml(c, 503, "History is unavailable. Please try again."); }
}

export async function handleHistoryDelete(c: Context<App>): Promise<Response> {
  const auth = await historySession(c, "Sign in before deleting a conversation.");
  if (!auth.session || !auth.db) return auth.response!;
  const csrf = await readCsrfToken(c);
  if (!csrf || !timingSafeEqual(csrf, auth.session.csrf_token)) return renderErrorHtml(c, 403, "Invalid CSRF token.");
  try {
    if (!await deleteConversation(auth.db, auth.session.user_id, c.req.param("conversation_id") ?? "", new Date().toISOString())) return renderErrorHtml(c, 404, "Conversation not found.");
    return c.redirect("/setup/history", 303);
  } catch { return renderErrorHtml(c, 503, "History is unavailable. Please try again."); }
}
