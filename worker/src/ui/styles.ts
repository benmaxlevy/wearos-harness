/** Shared CSS stylesheet preserving the dark slate and blue palette across all web views. */
export const SHARED_STYLES = `
  :root {
    color-scheme: dark;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --bg: #0f172a;
    --surface: #1e293b;
    --surface-hover: #253349;
    --border: #334155;
    --border-input: #475569;
    --text: #f8fafc;
    --text-secondary: #cbd5e1;
    --text-muted: #94a3b8;
    --accent: #2563eb;
    --accent-hover: #1d4ed8;
    --link: #93c5fd;
    --search-text: #bfdbfe;
    --ok-bg: #14532d;
    --ok-text: #86efac;
    --ok-border: #166534;
    --ok-notice-text: #bbf7d0;
    --warn-bg: #78350f;
    --warn-text: #fde68a;
    --danger-bg: #991b1b;
    --danger-hover: #b91c1c;
    --danger-text: #fee2e2;
    --danger-notice-bg: #7f1d1d;
    --danger-notice-text: #fecaca;
  }

  *, *::before, *::after { box-sizing: border-box; }

  body {
    margin: 0;
    min-height: 100vh;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
    display: flex;
    flex-direction: column;
  }

  a { color: var(--link); }
  a:hover { text-decoration: underline; }

  :focus-visible {
    outline: 2px solid var(--link);
    outline-offset: 2px;
  }

  /* Persistent top navigation bar */
  .topbar {
    position: sticky;
    top: 0;
    z-index: 10;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }

  .topbar-inner {
    max-width: 820px;
    margin: 0 auto;
    padding: 12px 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .topbar-left {
    display: flex;
    align-items: center;
    gap: 18px;
    flex-wrap: wrap;
  }

  .brand {
    display: inline-flex;
    align-items: center;
    gap: 9px;
    color: var(--text);
    text-decoration: none;
    font-weight: 700;
    font-size: 1rem;
    letter-spacing: -0.01em;
  }
  .brand:hover { text-decoration: none; color: var(--link); }
  .brand-icon {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    background: rgba(37, 99, 235, 0.18);
    border: 1px solid rgba(147, 197, 253, 0.3);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--link);
    flex-shrink: 0;
  }

  .topnav {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .nav-link {
    display: inline-flex;
    align-items: center;
    padding: 6px 12px;
    border-radius: 8px;
    color: var(--text-secondary);
    text-decoration: none;
    font-size: 0.9rem;
    font-weight: 600;
    transition: background-color 0.15s ease, color 0.15s ease;
  }
  .nav-link:hover {
    text-decoration: none;
    background: rgba(51, 65, 85, 0.55);
    color: var(--text);
  }
  .nav-link.is-active {
    background: var(--accent);
    color: #ffffff;
  }
  .nav-link.is-active:hover {
    background: var(--accent-hover);
  }

  .topbar-right {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-left: auto;
    flex-wrap: wrap;
  }

  .user-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--text-secondary);
    font-size: 0.82rem;
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Main layout */
  .container {
    width: 100%;
    max-width: 820px;
    margin: 0 auto;
    padding: 24px 16px 40px;
    flex: 1;
  }

  .container-narrow {
    max-width: 520px;
  }

  .page-header {
    margin-bottom: 20px;
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    flex-wrap: wrap;
  }

  h1 {
    font-size: 1.55rem;
    line-height: 1.25;
    margin: 0 0 6px;
    overflow-wrap: anywhere;
  }

  h2 {
    font-size: 1.08rem;
    margin: 0 0 10px;
    line-height: 1.3;
  }

  .subtitle {
    color: var(--text-muted);
    margin: 0;
    font-size: 0.94rem;
  }

  /* Readiness strip */
  .readiness-strip {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
    margin-bottom: 18px;
  }

  .readiness-item {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .readiness-label {
    font-size: 0.78rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted);
    font-weight: 600;
  }

  .readiness-value {
    font-size: 0.92rem;
    font-weight: 600;
    color: var(--text);
    display: flex;
    align-items: center;
    gap: 6px;
    overflow-wrap: anywhere;
  }

  /* Grid & Cards */
  .setup-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
    margin-bottom: 16px;
    align-items: stretch;
  }

  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 20px;
    overflow-wrap: anywhere;
  }

  .card-stack {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .card-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin-bottom: 8px;
    flex-wrap: wrap;
  }
  .card-header h2 { margin: 0; }

  .card-full { margin-bottom: 16px; }

  .muted { color: var(--text-muted); font-size: 0.9rem; margin: 0; }
  .meta { color: var(--text-muted); font-size: 0.84rem; margin: 6px 0 0; }

  /* Lists */
  .status-list, .device-list {
    list-style: none;
    padding: 0;
    margin: 0;
    display: grid;
    gap: 4px;
  }

  .status-list li, .device-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 10px 0;
    border-bottom: 1px solid var(--border);
  }
  .status-list li:last-child, .device-row:last-child { border-bottom: none; }

  .device-title {
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .removed-details {
    margin-top: 14px;
    border-top: 1px solid var(--border);
    padding-top: 12px;
  }
  .removed-details summary {
    cursor: pointer;
    color: var(--text-muted);
    font-size: 0.88rem;
    font-weight: 600;
    user-select: none;
  }
  .removed-details summary:hover { color: var(--text-secondary); }

  /* Badges */
  .badge {
    display: inline-flex;
    align-items: center;
    padding: 3px 10px;
    border-radius: 999px;
    font-size: 0.78rem;
    font-weight: 600;
    white-space: nowrap;
  }
  .badge-ok { background: var(--ok-bg); color: var(--ok-text); }
  .badge-warn { background: var(--warn-bg); color: var(--warn-text); }
  .badge-muted { background: var(--border); color: var(--text-secondary); }

  /* Buttons */
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 10px 16px;
    border-radius: 8px;
    border: 1px solid transparent;
    font-family: inherit;
    font-size: 0.92rem;
    font-weight: 600;
    line-height: 1.2;
    cursor: pointer;
    text-decoration: none;
    transition: background-color 0.15s ease, border-color 0.15s ease;
  }
  .btn:hover { text-decoration: none; }

  .btn-sm { padding: 6px 11px; font-size: 0.83rem; }
  .btn-primary { background: var(--accent); color: #ffffff; }
  .btn-primary:hover { background: var(--accent-hover); }
  .btn-secondary { background: var(--border); color: var(--text); }
  .btn-secondary:hover { background: #475569; }
  .btn-ghost {
    background: transparent;
    color: var(--text-secondary);
    border-color: var(--border);
  }
  .btn-ghost:hover {
    background: rgba(51, 65, 85, 0.55);
    color: var(--text);
  }
  .btn-danger {
    background: var(--danger-bg);
    color: var(--danger-text);
    padding: 7px 12px;
    font-size: 0.85rem;
  }
  .btn-danger:hover { background: var(--danger-hover); }
  .btn-danger-outline {
    background: transparent;
    color: var(--danger-notice-text);
    border-color: rgba(153, 27, 27, 0.85);
  }
  .btn-danger-outline:hover {
    background: var(--danger-bg);
    color: #ffffff;
  }

  /* Forms */
  .stack-form { display: grid; gap: 12px; margin-top: 8px; }
  .field { display: grid; gap: 6px; font-size: 0.88rem; font-weight: 500; color: var(--text-secondary); }
  .field input {
    width: 100%;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--border-input);
    background: var(--bg);
    color: var(--text);
    font-family: inherit;
    font-size: 0.95rem;
  }
  .field input.code-input {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .field input:focus {
    outline: none;
    border-color: var(--link);
    box-shadow: 0 0 0 2px rgba(147, 197, 253, 0.2);
  }

  .action-form { margin-top: 14px; }
  .inline-form { margin: 0; display: inline-flex; }
  .button-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }

  /* Notices */
  .notice {
    padding: 12px 14px;
    border-radius: 10px;
    margin-bottom: 18px;
    font-size: 0.92rem;
    font-weight: 500;
  }
  .notice-success {
    background: var(--ok-bg);
    color: var(--ok-notice-text);
    border: 1px solid var(--ok-border);
  }
  .notice-error {
    background: var(--danger-notice-bg);
    color: var(--danger-notice-text);
    border: 1px solid var(--danger-bg);
  }

  /* Onboarding list (signed out) */
  .step-list {
    margin: 14px 0 18px;
    padding: 0;
    list-style: none;
    display: grid;
    gap: 10px;
  }
  .step-list li {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    font-size: 0.92rem;
    color: var(--text-secondary);
  }
  .step-num {
    width: 22px;
    height: 22px;
    border-radius: 999px;
    background: rgba(37, 99, 235, 0.22);
    color: var(--link);
    font-size: 0.78rem;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-top: 1px;
  }

  /* History List & Detail */
  .history-list {
    display: grid;
    gap: 10px;
  }

  .history-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 14px;
    text-decoration: none;
    color: inherit;
    padding: 16px 18px;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }
  .history-row:hover {
    text-decoration: none;
    border-color: var(--link);
    background: var(--surface-hover);
  }
  .history-row-main { min-width: 0; }
  .history-row-title {
    display: block;
    font-weight: 600;
    font-size: 1rem;
    color: var(--text);
    margin-bottom: 4px;
  }
  .history-row time {
    color: var(--text-muted);
    font-size: 0.84rem;
  }
  .history-row-arrow {
    color: var(--text-muted);
    font-size: 1.05rem;
    flex-shrink: 0;
  }
  .history-row:hover .history-row-arrow { color: var(--link); }

  .toolbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 16px;
  }

  .turns-list {
    display: grid;
    gap: 14px;
  }

  .turn-card {
    display: grid;
    gap: 12px;
  }
  .turn-meta {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    font-size: 0.82rem;
    color: var(--text-muted);
    border-bottom: 1px solid var(--border);
    padding-bottom: 8px;
  }
  .turn-block {
    display: grid;
    gap: 4px;
  }
  .turn-role {
    font-size: 0.76rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-muted);
  }
  .turn-text {
    margin: 0;
    white-space: pre-wrap;
    color: var(--text);
  }
  .turn-answer {
    border-left: 3px solid var(--accent);
    padding-left: 12px;
  }
  .turn-answer .turn-role { color: var(--link); }

  .search-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    width: fit-content;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(37, 99, 235, 0.14);
    border: 1px solid rgba(147, 197, 253, 0.28);
    color: var(--search-text);
    font-size: 0.84rem;
    margin: 0;
  }

  .actions-box {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
  }
  .actions-box h2 {
    font-size: 0.82rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted);
    margin: 0 0 8px;
  }
  .actions-list {
    list-style: none;
    padding: 0;
    margin: 0;
    display: grid;
    gap: 6px;
    font-size: 0.9rem;
    color: var(--text-secondary);
  }
  .actions-list li {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
  }
  .action-tag {
    font-size: 0.75rem;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 6px;
    background: var(--border);
    color: var(--text-secondary);
    text-transform: capitalize;
  }

  .confirm-remove {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 8px;
  }
  .confirm-remove summary {
    list-style: none;
    cursor: pointer;
  }
  .confirm-remove summary::-webkit-details-marker { display: none; }
  .confirm-remove[open] summary {
    background: var(--border);
    color: var(--text);
    border-color: var(--border-input);
  }
  .confirm-remove-box {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    background: var(--bg);
    border: 1px solid var(--danger-bg);
    border-radius: 8px;
    padding: 6px 8px;
    font-size: 0.84rem;
    color: var(--danger-notice-text);
  }

  .pagination {
    margin-top: 18px;
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .pagination-split {
    justify-content: space-between;
  }

  @media (max-width: 680px) {
    .readiness-strip { grid-template-columns: 1fr; }
    .setup-grid { grid-template-columns: 1fr; }
    .topbar-inner { padding: 10px 12px; }
    .container { padding: 18px 12px 32px; }
    .card { padding: 16px; }
  }
`;
