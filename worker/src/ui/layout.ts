import { SHARED_STYLES } from "./styles";

export type ActiveNavTab = "setup" | "history" | "usage" | "memories" | "assistant-memory" | "integrations" | "none";

export type PageNavContext =
  | { signedIn: false }
  | {
      signedIn: true;
      userLabel: string;
      userTitle?: string;
      csrfToken: string;
      activeTab: ActiveNavTab;
    };

/** Escapes dynamic text for safe insertion into HTML content and attributes. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Formats an ISO timestamp for display while preserving the raw ISO string in `<time datetime>`. */
export function formatTimestampHtml(iso: string): string {
  const parsed = Date.parse(iso);
  const label = Number.isFinite(parsed)
    ? `${new Intl.DateTimeFormat("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: "UTC",
      }).format(new Date(parsed))} UTC`
    : iso;
  return `<time datetime="${escapeHtml(iso)}">${escapeHtml(label)}</time>`;
}

function renderTopBar(nav: PageNavContext): string {
  const watchIcon = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="3"/><path d="M9 6V3h6v3"/><path d="M9 18v3h6v-3"/><path d="M12 10v2l1.5 1.5"/></svg>`;

  if (!nav.signedIn) {
    return `<header class="topbar">
      <div class="topbar-inner">
        <div class="topbar-left">
          <a href="/setup" class="brand"><span class="brand-icon">${watchIcon}</span><span>Wear OS Capture</span></a>
        </div>
      </div>
    </header>`;
  }

  const setupActive = nav.activeTab === "setup";
  const historyActive = nav.activeTab === "history";
  const usageActive = nav.activeTab === "usage";
  const memoriesActive = nav.activeTab === "memories";
  const assistantMemoryActive = nav.activeTab === "assistant-memory";
  const integrationsActive = nav.activeTab === "integrations";
  const titleAttr = nav.userTitle ? ` title="${escapeHtml(nav.userTitle)}"` : "";

  return `<header class="topbar">
    <div class="topbar-inner">
      <div class="topbar-left">
        <a href="/setup" class="brand"><span class="brand-icon">${watchIcon}</span><span>Wear OS Capture</span></a>
        <nav class="topnav" aria-label="Setup navigation">
          <a href="/setup" class="nav-link${setupActive ? " is-active" : ""}"${setupActive ? ' aria-current="page"' : ""}>Setup</a>
          <a href="/setup/history" class="nav-link${historyActive ? " is-active" : ""}"${historyActive ? ' aria-current="page"' : ""}>History</a>
          <a href="/setup/usage" class="nav-link${usageActive ? " is-active" : ""}"${usageActive ? ' aria-current="page"' : ""}>Usage</a>
          <a href="/setup/notes" class="nav-link${memoriesActive ? " is-active" : ""}"${memoriesActive ? ' aria-current="page"' : ""}>Notes</a>
          <a href="/setup/memory" class="nav-link${assistantMemoryActive ? " is-active" : ""}"${assistantMemoryActive ? ' aria-current="page"' : ""}>Memory</a>
          <a href="/setup/integrations" class="nav-link${integrationsActive ? " is-active" : ""}"${integrationsActive ? ' aria-current="page"' : ""}>Integrations</a>
        </nav>
      </div>
      <div class="topbar-right">
        <span class="user-chip"${titleAttr}>${escapeHtml(nav.userLabel)}</span>
        <form method="post" action="/setup/logout" class="inline-form">
          <input type="hidden" name="csrf_token" value="${escapeHtml(nav.csrfToken)}" />
          <button type="submit" class="btn btn-ghost btn-sm">Sign out</button>
        </form>
      </div>
    </div>
  </header>`;
}

const LOCAL_TIME_SCRIPT =
  "document.querySelectorAll('time[datetime]').forEach(function(e){var d=Date.parse(e.getAttribute('datetime')||'');if(isFinite(d))e.textContent=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'}).format(new Date(d));});";

/** Base64 SHA-256 hash of `LOCAL_TIME_SCRIPT` for Content-Security-Policy `script-src`. */
export const LOCAL_TIME_SCRIPT_CSP_HASH =
  "'sha256-c0hiFlRAPTq4Q2/n3jauLwx7vrNn2XZb715XzamQkwo='";

const WATCH_FAVICON_DATA_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2393c5fd' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='6' y='6' width='12' height='12' rx='3'/%3E%3Cpath d='M9 6V3h6v3'/%3E%3Cpath d='M9 18v3h6v-3'/%3E%3Cpath d='M12 10v2l1.5 1.5'/%3E%3C/svg%3E";

/** Renders the shared HTML5 document shell, top navigation bar, and page container. */
export function renderPageShell(options: {
  title: string;
  nav: PageNavContext;
  body: string;
  narrow?: boolean;
}): string {
  const containerClass = options.narrow ? "container container-narrow" : "container";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(options.title)}</title>
  <link rel="icon" type="image/svg+xml" href="${WATCH_FAVICON_DATA_URI}" />
  <style>${SHARED_STYLES}</style>
</head>
<body>
  ${renderTopBar(options.nav)}
  <main class="${containerClass}">
    ${options.body}
  </main>
  <script>${LOCAL_TIME_SCRIPT}</script>
</body>
</html>`;
}

/** Renders a styled error page using the shared shell. */
export function renderErrorPageHtml(
  message: string,
  nav: PageNavContext = { signedIn: false },
  heading = "Setup could not be completed",
  title = "Setup Error · Wear OS Capture",
  returnHref = "/setup",
  returnLabel = "Return to setup",
): string {
  return renderPageShell({
    title,
    nav,
    narrow: true,
    body: `
      <section class="card">
        <h1>${escapeHtml(heading)}</h1>
        <div class="notice notice-error">${escapeHtml(message)}</div>
        <div class="button-row">
          <a href="${escapeHtml(returnHref)}" class="btn btn-primary">${escapeHtml(returnLabel)}</a>
        </div>
      </section>
    `,
  });
}
