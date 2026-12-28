import type { Context } from "hono";
import { sha256Hex, timingSafeEqual } from "./auth";
import {
  approvePairingAttemptAndCreateDevice,
  consumeOAuthTransaction,
  consumeRateLimit,
  createOAuthTransaction,
  createSession,
  deleteSession,
  getActiveSession,
  listDevicesByUserId,
  revokeDeviceForUser,
  upsertUserByGoogleSub,
} from "./db";
import { deleteConversation, getConversation } from "./history";
import {
  addDaysToDateKey,
  createLocalDateFormatter,
  decodeRecentCursor,
  decodeTokensCursor,
  diffDaysInclusive,
  formatLocalDate,
  getUsageReport,
  listConversationsPage,
  MAX_USAGE_RANGE_DAYS,
  parseDateKeyToUtcMs,
  validateTimeZone,
} from "./usage";
import { listConnections } from "./integrations/registry";
import { OidcVerificationError, exchangeGoogleSignInCode, verifyGoogleIdToken } from "./oidc";
import { normalizePairingCode, PAIRING_RATE_WINDOW_MS } from "./pairing";
import type { AppVariables, Env } from "./types/env";
import type { ConversationSort, HistoryDetailTab, UsageGroupBy, UsagePresetRange } from "./types/history";
import type { IntegrationSummaryCounts, McpConnectionView } from "./types/integrations";
import type { DeviceRow } from "./types/pairing";
import type {
  SetupDeviceView,
  SetupNotice,
  SetupPageViewModel,
  SetupSessionWithUser,
} from "./types/setup";
import { randomToken } from "./utils/base64";
import { UpstreamError } from "./utils/http";
import {
  LOCAL_TIME_SCRIPT_CSP_HASH,
  renderErrorPageHtml,
  type ActiveNavTab,
  type PageNavContext,
} from "./ui/layout";
import { PAIRING_INPUT_SCRIPT_CSP_HASH } from "./ui/pairingInput";
import {
  IMPORT_CAPACITY_SCRIPT_CSP_HASH,
  IMPORT_COPY_SCRIPT_CSP_HASH,
} from "./ui/memoryImportView";
import { parseSeriesFilter, TOKEN_CHART_SCRIPT_CSP_HASH } from "./ui/tokenChart";
import { renderSetupViewHtml } from "./ui/setupView";
import {
  renderHistoryDeleteConfirmHtml,
  renderHistoryDetailHtml,
  renderHistoryListHtml,
} from "./ui/historyView";
import {
  renderUsagePageHtml,
  USAGE_TZ_SCRIPT_CSP_HASH,
  validateUsageReturnTo,
  type UsageQueryState,
} from "./ui/usageView";

type App = { Bindings: Env; Variables: AppVariables };

export const SESSION_COOKIE = "setup_session";
const OAUTH_TX_COOKIE = "setup_oauth_tx";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const OAUTH_TX_TTL_SECONDS = 600;
const PAIRING_LINK_RATE_LIMIT = 10;

const STATUS_NOTICES: Record<string, SetupNotice> = {
  signed_out: { kind: "success", message: "Signed out." },
  linked: { kind: "success", message: "Watch linked." },
  removed: { kind: "success", message: "Watch removed." },
};

export function buildSessionNav(
  session: SetupSessionWithUser,
  activeTab: ActiveNavTab,
): PageNavContext {
  const maskedSub = maskGoogleSub(session.google_sub);
  return {
    signedIn: true,
    userLabel: session.email ?? `Google (${maskedSub})`,
    userTitle: session.email ?? maskedSub,
    csrfToken: session.csrf_token,
    activeTab,
  };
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

export function clearCookie(c: Context<App>, name: string): void {
  setCookie(c, name, "", 0);
}

export function applySecurityHeaders(c: Context<App>): void {
  c.header("Cache-Control", "no-store");
  c.header(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; script-src ${LOCAL_TIME_SCRIPT_CSP_HASH} ${PAIRING_INPUT_SCRIPT_CSP_HASH} ${IMPORT_COPY_SCRIPT_CSP_HASH} ${IMPORT_CAPACITY_SCRIPT_CSP_HASH} ${TOKEN_CHART_SCRIPT_CSP_HASH} ${USAGE_TZ_SCRIPT_CSP_HASH}; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  );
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

export async function resolveSession(c: Context<App>): Promise<{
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

export async function readFormFields(c: Context<App>): Promise<Record<string, string>> {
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

export async function readCsrfToken(c: Context<App>, fields?: Record<string, string>): Promise<string | null> {
  const headerToken = c.req.header("X-CSRF-Token");
  if (headerToken) return headerToken;
  const parsed = fields ?? (await readFormFields(c));
  const value = parsed["csrf_token"];
  return typeof value === "string" ? value : null;
}

/** Summarizes per-user MCP integration connections for the `/setup` overview card. */
export function summarizeConnections(connections: McpConnectionView[]): IntegrationSummaryCounts {
  let connected = 0;
  let attention = 0;
  let disabled = 0;
  let enabledTools = 0;

  for (const conn of connections) {
    if (!conn.enabled || conn.status === "disabled") {
      disabled++;
    } else if (conn.status === "connected") {
      connected++;
      enabledTools += conn.enabledToolCount;
    } else {
      attention++;
    }
  }

  return {
    total: connections.length,
    connected,
    attention,
    disabled,
    enabledTools,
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
  const [connections, deviceRows] = await Promise.all([
    listConnections(db, env, session.user_id),
    listDevicesByUserId(db, session.user_id),
  ]);
  return {
    signedIn: true,
    user: {
      userId: session.user_id,
      email: session.email,
      maskedSub: maskGoogleSub(session.google_sub),
    },
    integrationSummary: summarizeConnections(connections),
    devices: deviceRows.map(toDeviceView),
    csrfToken: session.csrf_token,
    notice,
  };
}

export function renderErrorHtml(
  c: Context<App>,
  status: 400 | 401 | 403 | 404 | 429 | 502 | 503,
  message: string,
  nav: PageNavContext = { signedIn: false },
  options?: { heading?: string; title?: string; returnHref?: string; returnLabel?: string },
): Response {
  applySecurityHeaders(c);
  return c.html(
    renderErrorPageHtml(
      message,
      nav,
      options?.heading,
      options?.title,
      options?.returnHref,
      options?.returnLabel,
    ),
    status,
  );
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
    return c.html(renderSetupViewHtml({ signedIn: false, notice }));
  }

  const viewModel = await buildSignedInViewModel(c.env, c.env.DB, session, notice);
  return c.html(renderSetupViewHtml(viewModel));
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
    token = await exchangeGoogleSignInCode(c.env, code, getSignInRedirectUri(c));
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
    return c.html(renderSetupViewHtml(viewModel), 429);
  }

  const normalizedCode = normalizePairingCode(fields["code"] ?? "");
  if (!/^[A-Z0-9]{8}$/.test(normalizedCode)) {
    const viewModel = await buildSignedInViewModel(c.env, db, session, {
      kind: "error",
      message: "Enter the 8-character pairing code shown on your watch.",
    });
    return c.html(renderSetupViewHtml(viewModel), 400);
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
    return c.html(renderSetupViewHtml(viewModel), status);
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
const USAGE_PAGE_SIZE = 20;

async function historySession(
  c: Context<App>,
  unauthMessage?: string,
  activeTab: ActiveNavTab = "history",
) {
  applySecurityHeaders(c);
  if (!c.env.DB) {
    const unavailableMessage = activeTab === "usage" ? "Usage data is unavailable." : "History is unavailable.";
    return { response: renderErrorHtml(c, 503, unavailableMessage) };
  }
  const { session, hadSessionCookie } = await resolveSession(c);
  if (!session) {
    if (hadSessionCookie) clearCookie(c, SESSION_COOKIE);
    return { response: unauthMessage ? renderErrorHtml(c, 401, unauthMessage) : c.redirect("/setup", 302) };
  }
  return { session, db: c.env.DB, nav: buildSessionNav(session, activeTab) };
}

function parseUsagePresetRange(raw: string | undefined): UsagePresetRange | null {
  if (raw === undefined || raw === "30") return 30;
  if (raw === "7") return 7;
  if (raw === "90") return 90;
  return null;
}

export async function handleUsagePage(c: Context<App>): Promise<Response> {
  const auth = await historySession(c, undefined, "usage");
  if (!auth.session || !auth.db) return auth.response!;

  const errOpts = {
    heading: "Usage filter is invalid",
    title: "Usage Error · Wear OS Capture",
    returnHref: "/setup/usage",
    returnLabel: "Return to usage",
  };

  const rawTzAuto = c.req.query("tz_auto");
  const tzAuto = rawTzAuto === "1";

  const rawTimeZone = c.req.query("time_zone");
  const validatedTimeZone = validateTimeZone(rawTimeZone);
  if (!validatedTimeZone && !tzAuto) {
    return renderErrorHtml(c, 400, "Invalid time zone.", auth.nav, errOpts);
  }
  const timeZone = validatedTimeZone ?? "UTC";
  const explicitTimeZone = validatedTimeZone !== null && rawTimeZone !== undefined;

  const rawGroupBy = c.req.query("group_by");
  const groupBy: UsageGroupBy | null =
    rawGroupBy === undefined || rawGroupBy === "day"
      ? "day"
      : rawGroupBy === "week"
        ? "week"
        : null;
  if (!groupBy) {
    return renderErrorHtml(c, 400, "Invalid grouping interval.", auth.nav, errOpts);
  }

  const series = parseSeriesFilter(c.req.query("series"));
  if (!series) {
    return renderErrorHtml(c, 400, "Invalid series filter.", auth.nav, errOpts);
  }

  const rawRange = c.req.query("range");
  const parsedRange = parseUsagePresetRange(rawRange);
  if (parsedRange === null) {
    return renderErrorHtml(c, 400, "Invalid date range preset. Choose 7, 30, or 90 days.", auth.nav, errOpts);
  }

  const rawStart = c.req.query("start");
  const rawEnd = c.req.query("end");
  const hasStart = rawStart !== undefined;
  const hasEnd = rawEnd !== undefined;
  if (hasStart !== hasEnd) {
    return renderErrorHtml(c, 400, "Both start and end dates are required for a custom range.", auth.nav, errOpts);
  }

  let presetRange: UsagePresetRange | null;
  let start: string;
  let end: string;
  let rangeDays: number;

  if (hasStart && hasEnd) {
    if (
      !Number.isFinite(parseDateKeyToUtcMs(rawStart)) ||
      !Number.isFinite(parseDateKeyToUtcMs(rawEnd))
    ) {
      return renderErrorHtml(c, 400, "Invalid calendar date. Use YYYY-MM-DD.", auth.nav, errOpts);
    }
    rangeDays = diffDaysInclusive(rawStart, rawEnd);
    if (rangeDays < 1) {
      return renderErrorHtml(c, 400, "Start date must be on or before end date.", auth.nav, errOpts);
    }
    if (rangeDays > MAX_USAGE_RANGE_DAYS) {
      return renderErrorHtml(
        c,
        400,
        `Date range cannot exceed ${MAX_USAGE_RANGE_DAYS} days.`,
        auth.nav,
        errOpts,
      );
    }
    presetRange = null;
    start = rawStart;
    end = rawEnd;
  } else {
    presetRange = parsedRange;
    const today = formatLocalDate(Date.now(), createLocalDateFormatter(timeZone));
    end = today;
    start = addDaysToDateKey(today, -(presetRange - 1));
    rangeDays = presetRange;
  }

  const rawBucketStart = c.req.query("bucket_start");
  if (rawBucketStart !== undefined && !Number.isFinite(parseDateKeyToUtcMs(rawBucketStart))) {
    return renderErrorHtml(c, 400, "Invalid selected bucket date.", auth.nav, errOpts);
  }

  const rawCursor = c.req.query("cursor");
  if (rawCursor !== undefined && rawBucketStart === undefined) {
    return renderErrorHtml(c, 400, "A bucket must be selected when paging conversations.", auth.nav, errOpts);
  }
  const cursor = rawCursor === undefined ? undefined : decodeTokensCursor(rawCursor);
  if (rawCursor !== undefined && !cursor) {
    return renderErrorHtml(c, 400, "Invalid usage page cursor.", auth.nav, errOpts);
  }

  try {
    const report = await getUsageReport(auth.db, auth.session.user_id, {
      start,
      end,
      time_zone: timeZone,
      group_by: groupBy,
      ...(rawBucketStart !== undefined ? { bucket_start: rawBucketStart } : {}),
      limit: USAGE_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    if (!report) {
      return renderErrorHtml(
        c,
        400,
        "Selected bucket does not match the active date range and grouping.",
        auth.nav,
        errOpts,
      );
    }

    const state: UsageQueryState = {
      presetRange,
      start,
      end,
      rangeDays,
      timeZone,
      explicitTimeZone,
      groupBy,
      series,
      ...(rawBucketStart !== undefined ? { bucketStart: rawBucketStart } : {}),
      ...(rawCursor !== undefined ? { cursor: rawCursor } : {}),
      ...(tzAuto ? { tzAuto: true } : {}),
    };

    return c.html(renderUsagePageHtml({ nav: auth.nav, state, report }));
  } catch {
    return renderErrorHtml(c, 503, "Usage data is unavailable. Please try again.", auth.nav, errOpts);
  }
}

export async function handleHistoryList(c: Context<App>): Promise<Response> {
  const auth = await historySession(c);
  if (!auth.session || !auth.db) return auth.response!;
  const rawSort = c.req.query("sort");
  const sort: ConversationSort | null =
    rawSort === undefined || rawSort === "recent"
      ? "recent"
      : rawSort === "tokens"
        ? "tokens"
        : null;
  if (!sort) return renderErrorHtml(c, 400, "Invalid sort order.", auth.nav);

  const series = parseSeriesFilter(c.req.query("series"));
  if (!series) return renderErrorHtml(c, 400, "Invalid series filter.", auth.nav);

  const rawCursor = c.req.query("cursor");
  const cursor =
    rawCursor === undefined
      ? undefined
      : sort === "recent"
        ? decodeRecentCursor(rawCursor)
        : decodeTokensCursor(rawCursor);
  if (rawCursor !== undefined && !cursor) {
    return renderErrorHtml(c, 400, "Invalid history page.", auth.nav);
  }
  try {
    const page = await listConversationsPage(auth.db, auth.session.user_id, {
      sort,
      limit: HISTORY_PAGE_SIZE,
      cursor: cursor ?? undefined,
    });
    return c.html(
      renderHistoryListHtml({
        nav: auth.nav,
        rows: page.conversations,
        nextCursor: page.next_cursor,
        hasPrev: Boolean(cursor),
        sort,
        series,
      }),
    );
  } catch { return renderErrorHtml(c, 503, "History is unavailable. Please try again.", auth.nav); }
}

export async function handleHistoryDetail(c: Context<App>): Promise<Response> {
  const auth = await historySession(c);
  if (!auth.session || !auth.db) return auth.response!;
  const rawTab = c.req.query("tab");
  const activeTab: HistoryDetailTab | null =
    rawTab === undefined || rawTab === "transcript"
      ? "transcript"
      : rawTab === "tokens"
        ? "tokens"
        : null;
  if (!activeTab) return renderErrorHtml(c, 400, "Invalid conversation tab.", auth.nav);

  const activeSeries = parseSeriesFilter(c.req.query("series"));
  if (!activeSeries) return renderErrorHtml(c, 400, "Invalid series filter.", auth.nav);

  const highlightedTurnId = c.req.query("turn");
  const returnTo = validateUsageReturnTo(c.req.query("return_to")) ?? undefined;
  try {
    const conversation = await getConversation(auth.db, auth.session.user_id, c.req.param("conversation_id") ?? "");
    if (!conversation) return renderErrorHtml(c, 404, "Conversation not found.", auth.nav);
    return c.html(renderHistoryDetailHtml({
      nav: auth.nav,
      conversationId: conversation.conversation_id,
      title: conversation.title,
      turns: conversation.turns,
      summary: {
        input_tokens: conversation.input_tokens,
        output_tokens: conversation.output_tokens,
        total_tokens: conversation.total_tokens,
        turn_count: conversation.turn_count,
        input_turn_count: conversation.input_turn_count,
        output_turn_count: conversation.output_turn_count,
      },
      activeTab,
      activeSeries,
      ...(highlightedTurnId !== undefined ? { highlightedTurnId } : {}),
      ...(returnTo !== undefined ? { returnTo } : {}),
    }));
  } catch { return renderErrorHtml(c, 503, "History is unavailable. Please try again.", auth.nav); }
}

export async function handleHistoryDeleteConfirm(c: Context<App>): Promise<Response> {
  const auth = await historySession(c);
  if (!auth.session || !auth.db) return auth.response!;
  try {
    const conversation = await getConversation(auth.db, auth.session.user_id, c.req.param("conversation_id") ?? "");
    if (!conversation) return renderErrorHtml(c, 404, "Conversation not found.", auth.nav);
    return c.html(renderHistoryDeleteConfirmHtml({
      nav: auth.nav,
      conversationId: conversation.conversation_id,
      title: conversation.title,
      csrfToken: auth.session.csrf_token,
    }));
  } catch { return renderErrorHtml(c, 503, "History is unavailable. Please try again.", auth.nav); }
}

export async function handleHistoryDelete(c: Context<App>): Promise<Response> {
  const auth = await historySession(c, "Sign in before deleting a conversation.");
  if (!auth.session || !auth.db) return auth.response!;
  const csrf = await readCsrfToken(c);
  if (!csrf || !timingSafeEqual(csrf, auth.session.csrf_token)) return renderErrorHtml(c, 403, "Invalid CSRF token.", auth.nav);
  try {
    if (!await deleteConversation(auth.db, auth.session.user_id, c.req.param("conversation_id") ?? "", new Date().toISOString())) return renderErrorHtml(c, 404, "Conversation not found.", auth.nav);
    return c.redirect("/setup/history", 303);
  } catch { return renderErrorHtml(c, 503, "History is unavailable. Please try again.", auth.nav); }
}

/** Serves a styled 404 page for browser HTML requests and JSON 404 for API callers. */
export async function handleNotFound(c: Context<App>): Promise<Response> {
  const path = c.req.path;
  const accept = c.req.header("Accept") ?? "";
  const isApiPath = path.startsWith("/v1/") || path.startsWith("/pairing/") || path === "/health";
  if (isApiPath || !accept.includes("text/html")) {
    return c.json({ error: "not_found", display_summary: "Not found" }, 404);
  }

  applySecurityHeaders(c);
  const { session } = await resolveSession(c);
  const nav = session ? buildSessionNav(session, "none") : ({ signedIn: false } as const);
  return c.html(
    renderErrorPageHtml(
      "The page you requested could not be found.",
      nav,
      "Page not found",
      "Page not found · Wear OS Capture",
    ),
    404,
  );
}
