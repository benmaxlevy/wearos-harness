/** Shared CSS stylesheet using neutral charcoal surfaces and restrained accents across all web views. */
export const SHARED_STYLES = `
  :root {
    color-scheme: dark;
    --mono-font: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --bg: #181818;
    --surface: #222222;
    --surface-hover: #292929;
    --border: #383838;
    --border-input: #545454;
    --text: #ededed;
    --text-secondary: #c7c7c7;
    --text-muted: #a0a0a0;
    --accent: #dededb;
    --accent-hover: #ffffff;
    --link: #abc6e4;
    --search-text: #c0d0e2;
    --ok-bg: #223b2d;
    --ok-text: #a6d9b6;
    --ok-border: #365c43;
    --ok-notice-text: #c3e5ce;
    --warn-bg: #44351e;
    --warn-text: #e7c785;
    --danger-bg: #733737;
    --danger-hover: #8c4444;
    --danger-text: #fee2e2;
    --danger-notice-bg: #452828;
    --danger-notice-text: #efb4b4;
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

  time { font-family: var(--mono-font); font-size: 0.8rem; }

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
    max-width: 1080px;
    margin: 0 auto;
    padding: 0 24px;
    min-height: 52px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .topbar-left {
    display: flex;
    align-items: center;
    gap: 24px;
    flex-wrap: wrap;
  }

  .brand {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    color: var(--text);
    text-decoration: none;
    font-weight: 600;
    font-size: 0.95rem;
    letter-spacing: -0.01em;
  }
  .brand:hover { text-decoration: none; color: var(--link); }
  .brand-icon {
    width: 20px;
    height: 20px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-secondary);
    flex-shrink: 0;
  }

  .topnav {
    display: flex;
    align-items: center;
    gap: 16px;
  }

  .nav-link {
    display: inline-flex;
    align-items: center;
    padding: 16px 3px 14px;
    border-bottom: 2px solid transparent;
    color: var(--text-muted);
    text-decoration: none;
    font-size: 0.88rem;
    font-weight: 400;
    transition: background-color 0.15s ease, color 0.15s ease;
  }
  .nav-link:hover {
    text-decoration: none;
    color: var(--text);
  }
  .nav-link.is-active {
    color: var(--text);
    border-bottom-color: var(--accent);
  }

  .topbar-right {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-left: auto;
    flex-wrap: wrap;
  }

  .user-chip {
    display: block;
    color: var(--text-muted);
    font-size: 0.82rem;
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Memory dashboard form and confirmation */
  .assistant-memory-page { max-width: 740px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
  .assistant-memory-search { display: flex; flex-direction: column; gap: 10px; padding: 16px; }
  .assistant-memory-search-row { display: flex; gap: 10px; align-items: end; }
  .assistant-memory-search-row .field { flex: 1; min-width: 0; }
  .assistant-memory-search p { margin: 0; color: #abc6e4; font-size: 0.85rem; }
  .assistant-memory-page .memory-card > .memory-content { font-weight: 600; }
  .assistant-memory-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
  .assistant-memory-card-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; }
  .memory-source-badge { font-size: 0.76rem; white-space: nowrap; }
  .assistant-memory-page .subtitle { margin: 0; }
  .assistant-memory-form, .assistant-memory-actions { display: flex; flex-direction: column; align-items: flex-start; gap: 14px; }
  .assistant-memory-form > .card { width: 100%; }
  .assistant-memory-actions .btn { width: 220px; max-width: 100%; }
  .assistant-memory-warning { color: #efb4b4; }
  .assistant-memory-delete { color: var(--danger, #efb4b4); }
  @media (max-width: 680px) {
    .assistant-memory-page { margin-inline: 8px; }
    .assistant-memory-card-footer { justify-content: flex-start; }
  }

  /* Main layout */
  .container {
    width: 100%;
    max-width: 1080px;
    margin: 0 auto;
    padding: 32px 24px 48px;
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
    font-size: 1.6rem;
    font-weight: 600;
    line-height: 1.25;
    margin: 0 0 6px;
    overflow-wrap: anywhere;
  }

  h2 {
    font-size: 1rem;
    font-weight: 600;
    margin: 0 0 10px;
    line-height: 1.3;
  }

  .subtitle {
    color: var(--text-muted);
    margin: 0;
    font-size: 0.94rem;
  }

  /* Grid & Cards */
  .setup-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
    margin-bottom: 12px;
    align-items: stretch;
  }

  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 3px;
    padding: 20px;
    overflow-wrap: anywhere;
  }

  .card-stack {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .card-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin-bottom: 4px;
    flex-wrap: wrap;
  }
  .card-header h2 { margin: 0; }
  .setup-grid > .card-stack > .button-row { margin-top: auto; }

  .card-full { margin-bottom: 16px; }

  .muted { color: var(--text-muted); font-size: 0.9rem; margin: 0; }
  .meta { color: var(--text-muted); font-size: 0.84rem; margin: 6px 0 0; }

  /* Lists */
  .status-list, .device-list {
    list-style: none;
    padding: 0;
    margin: 0;
    display: grid;
    gap: 0;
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

  .device-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(108px, 0.65fr) minmax(0, 1.4fr) 90px;
    gap: 16px;
  }
  .device-list { border-top: 1px solid var(--border); margin-top: 12px; }
  .device-title { font-weight: 500; min-width: 0; }
  .device-time { margin: 0; }
  .device-row .confirm-remove { justify-self: end; }
  .device-row .confirm-remove[open] { grid-column: 1 / -1; }
  .device-row .confirm-remove-box { width: max-content; max-width: 240px; }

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
    gap: 6px;
    font-size: 0.8rem;
    font-weight: 400;
    color: var(--text-secondary);
  }
  .badge::before {
    content: "";
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    flex-shrink: 0;
  }
  .badge-ok { color: var(--ok-text); }
  .badge-warn { color: var(--warn-text); }
  .badge-error { color: var(--danger-notice-text); }
  .badge-info { color: var(--search-text); }
  .badge-muted { color: var(--text-muted); }

  /* Buttons */
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 10px 16px;
    border-radius: 3px;
    border: 1px solid transparent;
    font-family: inherit;
    font-size: 0.9rem;
    font-weight: 500;
    line-height: 1.2;
    cursor: pointer;
    text-decoration: none;
    transition: background-color 0.15s ease, border-color 0.15s ease;
  }
  .btn:hover { text-decoration: none; }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }

  .btn-sm { padding: 6px 11px; font-size: 0.83rem; }
  .btn-primary { background: var(--accent); color: #181818; }
  .btn-primary:hover { background: var(--accent-hover); }
  .btn-secondary { background: transparent; color: var(--text); border-color: var(--border-input); }
  .btn-secondary:hover { background: var(--surface-hover); border-color: var(--text-muted); }
  .btn-ghost {
    background: transparent;
    color: var(--text-secondary);
  }
  .btn-ghost:hover {
    color: var(--text);
    text-decoration: underline;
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
    border-color: var(--danger-bg);
  }
  .btn-danger-outline:hover {
    background: var(--danger-bg);
    color: #ffffff;
  }

  /* Forms */
  .stack-form { display: grid; gap: 12px; margin-top: 8px; }
  .field { display: grid; gap: 6px; font-size: 0.88rem; font-weight: 500; color: var(--text-secondary); }
  fieldset.field {
    border: 0;
    margin: 0;
    padding: 0;
    min-width: 0;
  }
  fieldset.field > legend {
    padding: 0;
    margin-bottom: 6px;
    font-size: 0.88rem;
    font-weight: 500;
    color: var(--text-secondary);
  }
  .field input:not([type="radio"]):not([type="checkbox"]),
  .field select,
  .field textarea {
    width: 100%;
    padding: 10px 12px;
    border-radius: 3px;
    border: 1px solid var(--border-input);
    background: var(--bg);
    color: var(--text);
    font-family: inherit;
    font-size: 0.95rem;
  }
  .field textarea {
    min-height: 76px;
    resize: vertical;
  }
  .field input.code-input {
    font-family: var(--mono-font);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .field input:not([type="radio"]):not([type="checkbox"]):focus,
  .field select:focus,
  .field textarea:focus {
    outline: none;
    border-color: var(--link);
    box-shadow: 0 0 0 2px rgba(171, 198, 228, 0.2);
  }
  .pairing-code {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr)) 12px repeat(4, minmax(0, 1fr));
    gap: 5px;
    align-items: center;
    max-width: 408px;
  }
  .field input.pairing-character {
    min-width: 0;
    padding: 0;
    height: 46px;
    text-align: center;
    font-family: var(--mono-font);
    font-size: 1.25rem;
    font-weight: 600;
  }
  .pairing-separator {
    text-align: center;
    color: var(--text-muted);
    font-family: ui-monospace, monospace;
    font-size: 1.25rem;
  }
  .field-hint {
    font-size: 0.8rem;
    font-weight: 400;
    color: var(--text-muted);
  }
  .checkbox-row {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 0.88rem;
    color: var(--text-secondary);
    cursor: pointer;
  }
  .checkbox-row input[type="checkbox"] {
    width: 16px;
    height: 16px;
    padding: 0;
    border: 0;
    background: transparent;
    flex-shrink: 0;
    accent-color: var(--accent);
  }

  .action-form { margin-top: 14px; }
  .inline-form { margin: 0; display: inline-flex; }
  .button-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }

  /* Notices */
  .notice {
    padding: 12px 14px;
    border-radius: 3px;
    margin-bottom: 18px;
    font-size: 0.92rem;
    font-weight: 500;
  }
  .notice-success {
    background: var(--ok-bg);
    color: var(--ok-notice-text);
    border: 1px solid var(--ok-border);
  }
  .notice-info {
    background: rgba(171, 198, 228, 0.14);
    color: var(--search-text);
    border: 1px solid rgba(171, 198, 228, 0.28);
  }
  .notice-warn {
    background: var(--warn-bg);
    color: var(--warn-text);
    border: 1px solid rgba(253, 230, 138, 0.3);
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
    border-radius: 3px;
    background: rgba(171, 198, 228, 0.22);
    color: var(--link);
    font-size: 0.78rem;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-top: 1px;
  }

  /* History List & Detail */
  .history-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 210px) auto;
    align-items: center;
    gap: 14px;
    text-decoration: none;
    color: inherit;
    padding: 14px 18px;
    transition: background-color 0.15s ease;
  }
  .history-row:hover {
    text-decoration: none;
    background: var(--surface-hover);
  }
  .history-row-main { min-width: 0; }
  .history-row-title {
    display: block;
    font-weight: 500;
    font-size: 0.95rem;
    color: var(--text);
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
    font-weight: 600;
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
  .turn-stopped {
    border-left: 3px solid var(--border-input);
    padding-left: 12px;
  }
  .turn-stopped .turn-text { color: var(--text-muted); }
  .turn-warning {
    padding: 8px 12px;
    border-radius: 3px;
    background: var(--warn-bg);
    color: var(--warn-text);
    border: 1px solid rgba(231, 199, 133, 0.35);
    font-size: 0.88rem;
  }

  .search-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    width: fit-content;
    padding: 4px 10px;
    border-radius: 3px;
    background: rgba(171, 198, 228, 0.14);
    border: 1px solid rgba(171, 198, 228, 0.28);
    color: var(--search-text);
    font-size: 0.84rem;
    margin: 0;
  }

  .actions-box {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 3px;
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
    border-radius: 3px;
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
  .confirm-remove-start {
    align-items: flex-start;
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
    border-radius: 3px;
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

  /* Integrations dashboard */
  .integration-header-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .breadcrumb {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 14px;
    font-size: 0.88rem;
    color: var(--text-muted);
    flex-wrap: wrap;
  }
  .breadcrumb a {
    color: var(--link);
    text-decoration: none;
    font-weight: 500;
  }
  .breadcrumb a:hover { text-decoration: underline; }

  .summary-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }
  .summary-stat {
    border-left: 1px solid var(--border);
    padding: 10px 12px;
    display: grid;
    gap: 2px;
  }
  .summary-stat:first-child { border-left: 0; padding-left: 0; }
  .summary-value {
    font-size: 1.35rem;
    font-weight: 500;
    line-height: 1.2;
    color: var(--text);
  }
  .summary-label {
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .history-list,
  .integration-list,
  .profile-list,
  .tool-list {
    display: grid;
    gap: 0;
    border-block: 1px solid var(--border);
  }
  .history-list > .history-row,
  .integration-list > .integration-card,
  .profile-list > .profile-card,
  .tool-list > .tool-card {
    border: 0;
    border-radius: 0;
    background: transparent;
  }
  .history-list > .history-row + .history-row,
  .integration-list > .integration-card + .integration-card,
  .profile-list > .profile-card + .profile-card,
  .tool-list > .tool-card + .tool-card { border-top: 1px solid var(--border); }
  .history-list > .history-row:hover { background: var(--surface-hover); }
  .history-list > .card:only-child:not(.history-row) { border-block: 0; }

  .integration-card,
  .profile-card {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(120px, 0.5fr) 240px;
    align-items: center;
    gap: 16px;
    padding: 14px 0;
  }
  .profile-card { grid-template-columns: minmax(0, 1fr) minmax(120px, 0.5fr) 160px; }
  .integration-card-main,
  .profile-card-main {
    min-width: 0;
    flex: 1;
    display: grid;
    gap: 6px;
  }
  .integration-title-row,
  .profile-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .integration-title {
    font-size: 0.95rem;
    font-weight: 500;
    color: var(--text);
    text-decoration: none;
  }
  .integration-title:hover { color: var(--link); text-decoration: underline; }
  .integration-meta-row {
    display: flex;
    align-items: center;
    gap: 8px 14px;
    flex-wrap: wrap;
    font-size: 0.85rem;
    color: var(--text-muted);
  }
  .integration-actions,
  .profile-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    justify-content: flex-end;
    min-width: 0;
  }
  .profile-actions .confirm-remove-box { max-width: 240px; width: max-content; }
  .profile-actions:has(.confirm-remove[open]) { grid-column: 1 / -1; }
  .integration-error-line {
    font-size: 0.84rem;
    color: var(--danger-notice-text);
    margin: 2px 0 0;
  }

  .mono {
    font-family: var(--mono-font);
    font-size: 0.86em;
  }
  .code-box {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 3px;
    padding: 10px 12px;
    font-family: var(--mono-font);
    font-size: 0.84rem;
    color: var(--search-text);
    overflow-wrap: anywhere;
    user-select: all;
  }
  .kv-list {
    margin: 0;
    display: grid;
    gap: 0;
  }
  .kv-row {
    display: grid;
    grid-template-columns: 180px minmax(0, 1fr);
    gap: 12px;
    padding: 10px 0;
    border-bottom: 1px solid var(--border);
    align-items: start;
  }
  .kv-row:last-child { border-bottom: none; }
  .kv-row dt {
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text-muted);
  }
  .kv-row dd {
    margin: 0;
    font-size: 0.9rem;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .scope-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .scope-chip {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 3px;
    background: var(--bg);
    border: 1px solid var(--border);
    font-family: var(--mono-font);
    font-size: 0.78rem;
    color: var(--text-secondary);
    overflow-wrap: anywhere;
  }

  .auth-mode-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }
  .radio-card {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 12px 14px;
    border-radius: 3px;
    border: 1px solid var(--border);
    background: var(--bg);
    cursor: pointer;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }
  .radio-card:hover { border-color: var(--border-input); }
  .radio-card:has(input:checked) {
    border-color: var(--link);
    background: rgba(171, 198, 228, 0.12);
  }
  .radio-card input[type="radio"] {
    width: 16px;
    height: 16px;
    margin: 3px 0 0;
    padding: 0;
    border: 0;
    background: transparent;
    box-shadow: none;
    accent-color: var(--accent);
    flex-shrink: 0;
  }
  .radio-card > span {
    min-width: 0;
    flex: 1;
  }
  .radio-card-title {
    display: block;
    font-size: 0.92rem;
    font-weight: 600;
    color: var(--text);
  }
  .radio-card-desc {
    display: block;
    font-size: 0.8rem;
    color: var(--text-muted);
    margin-top: 2px;
  }

  .advanced-details {
    border: 1px solid var(--border);
    border-radius: 3px;
    background: var(--bg);
    padding: 10px 14px;
  }
  .advanced-details summary {
    cursor: pointer;
    font-size: 0.88rem;
    font-weight: 600;
    color: var(--text-secondary);
    user-select: none;
  }
  .advanced-details[open] summary {
    margin-bottom: 12px;
  }

  /* Flat form sections to avoid nested bordered cards */
  .form-section {
    border-top: 1px solid var(--border);
    padding-top: 16px;
    display: grid;
    gap: 12px;
  }
  .form-section-first {
    border-top: 0;
    padding-top: 0;
  }
  .form-section-title {
    margin: 0;
    font-size: 0.82rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-muted);
  }
  .form-section-desc {
    margin: -6px 0 0;
    font-size: 0.84rem;
    color: var(--text-muted);
  }

  /* Selectable radio panel with pure-CSS progressive disclosure */
  .choice-list {
    display: grid;
    gap: 10px;
  }
  .choice-panel {
    border: 1px solid var(--border);
    border-radius: 3px;
    background: var(--bg);
    overflow: hidden;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }
  .choice-panel:hover { border-color: var(--border-input); }
  .choice-panel:has(> .choice-panel-header input:checked) {
    border-color: var(--link);
    background: rgba(171, 198, 228, 0.08);
  }
  .choice-panel-header {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 12px 14px;
    cursor: pointer;
  }
  .choice-panel-header input[type="radio"] {
    width: 16px;
    height: 16px;
    margin: 3px 0 0;
    padding: 0;
    border: 0;
    background: transparent;
    box-shadow: none;
    accent-color: var(--accent);
    flex-shrink: 0;
  }
  .choice-panel-header > span {
    min-width: 0;
    flex: 1;
  }
  .choice-panel-body {
    border-top: 1px solid var(--border);
    padding: 14px;
    display: grid;
    gap: 12px;
    background: var(--bg);
  }
  .choice-panel:not(:has(> .choice-panel-header input:checked)) > .choice-panel-body {
    display: none;
  }

  /* Compact metadata disclosure bar */
  .meta-details {
    border: 1px solid var(--border);
    border-radius: 3px;
    background: var(--surface);
    padding: 10px 14px;
    margin-bottom: 16px;
  }
  .meta-details summary {
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    font-size: 0.86rem;
    color: var(--text-secondary);
    list-style: none;
    user-select: none;
  }
  .meta-details summary::-webkit-details-marker { display: none; }
  .meta-details-label {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .meta-details-toggle {
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--link);
    flex-shrink: 0;
  }
  .meta-details-toggle::after { content: " ▾"; }
  .meta-details[open] .meta-details-toggle::after { content: " ▴"; }
  .meta-details-body {
    border-top: 1px solid var(--border);
    margin-top: 10px;
    padding-top: 8px;
    display: grid;
    gap: 10px;
  }

  /* Pure-CSS auth-mode section visibility */
  .mode-scoped-form .only-oauth,
  .mode-scoped-form .only-token {
    display: none;
  }
  .mode-scoped-form:has(input[name="auth_mode"][value="auto"]:checked) .only-oauth,
  .mode-scoped-form:has(input[name="auth_mode"][value="oauth"]:checked) .only-oauth {
    display: grid;
  }
  .mode-scoped-form:has(input[name="auth_mode"][value="token"]:checked) .only-token {
    display: grid;
  }
  .mode-scoped-form:has(input[name="auth_mode"][value="auto"]:checked) details.only-oauth,
  .mode-scoped-form:has(input[name="auth_mode"][value="oauth"]:checked) details.only-oauth {
    display: block;
  }

  .inline-note {
    font-size: 0.85rem;
    color: var(--text-muted);
    margin: 0;
  }
  .inline-list {
    margin: 0;
    padding-left: 18px;
    display: grid;
    gap: 4px;
    font-size: 0.88rem;
    color: var(--text-secondary);
  }
  .setup-grid-tight {
    margin-bottom: 0;
  }

  .tool-card {
    display: grid;
    gap: 10px;
    padding: 14px 0;
  }
  .tool-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 14px;
  }
  .tool-info {
    min-width: 0;
    flex: 1;
    display: grid;
    gap: 4px;
  }
  .tool-name {
    font-family: var(--mono-font);
    font-size: 0.96rem;
    font-weight: 600;
    color: var(--text);
    overflow-wrap: anywhere;
  }
  .tool-title-sub {
    font-size: 0.85rem;
    color: var(--text-secondary);
    font-weight: 500;
  }
  .tool-desc {
    margin: 0;
    font-size: 0.88rem;
    color: var(--text-muted);
    overflow-wrap: anywhere;
  }
  .tool-hints {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }
  .hint-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 3px;
    font-size: 0.74rem;
    font-weight: 600;
    background: var(--border);
    color: var(--text-secondary);
  }
  .hint-readonly {
    background: var(--ok-bg);
    color: var(--ok-text);
  }
  .hint-destructive {
    background: var(--danger-notice-bg);
    color: var(--danger-notice-text);
  }
  .hint-warning {
    background: var(--warn-bg);
    color: var(--warn-text);
  }

  .policy-group {
    display: inline-grid;
    grid-template-columns: repeat(3, minmax(72px, 1fr));
    border: 1px solid var(--border-input);
    border-radius: 3px;
    overflow: hidden;
    background: var(--bg);
    flex-shrink: 0;
  }
  .policy-form {
    margin: 0;
    display: flex;
    min-width: 0;
  }
  .policy-btn {
    border: none;
    border-right: 1px solid var(--border);
    background: transparent;
    color: var(--text-secondary);
    font-family: inherit;
    font-size: 0.82rem;
    font-weight: 600;
    padding: 8px 16px;
    min-height: 36px;
    white-space: nowrap;
    overflow-wrap: normal;
    cursor: pointer;
    width: 100%;
    transition: background-color 0.15s ease, color 0.15s ease;
  }
  .policy-form:last-child .policy-btn { border-right: none; }
  .policy-btn:hover { background: var(--surface-hover); color: var(--text); }
  .policy-btn:focus-visible {
    outline: 2px solid var(--link);
    outline-offset: -2px;
    position: relative;
    z-index: 1;
  }
  .policy-btn.is-active.is-deny { background: var(--danger-bg); color: #ffffff; }
  .policy-btn.is-active.is-ask { background: var(--warn-bg); color: var(--warn-text); }
  .policy-btn.is-active.is-allow { background: var(--ok-bg); color: var(--ok-text); }

  .empty-state {
    padding: 24px 20px;
    display: grid;
    gap: 12px;
    justify-items: start;
  }
  .empty-state h2 { margin: 0; }
  .empty-state p { max-width: 440px; }

  .section-divider {
    border: 0;
    border-top: 1px solid var(--border);
    margin: 4px 0;
  }

  .outcome-icon {
    width: 44px;
    height: 44px;
    border-radius: 3px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 1.35rem;
    font-weight: 600;
  }
  .outcome-ok { background: var(--ok-bg); color: var(--ok-text); }
  .outcome-warn { background: var(--warn-bg); color: var(--warn-text); }
  .outcome-error { background: var(--danger-notice-bg); color: var(--danger-notice-text); }

  .stack-actions {
    display: grid;
    gap: 10px;
  }

  .option-card {
    border: 1px solid var(--border);
    border-radius: 3px;
    padding: 16px;
    background: var(--bg);
    display: grid;
    gap: 10px;
  }
  .option-card-primary {
    border-color: rgba(171, 198, 228, 0.45);
    background: rgba(171, 198, 228, 0.1);
  }
  .option-card h3 {
    margin: 0;
    font-size: 0.98rem;
  }

  @media (max-width: 760px) {
    .setup-grid { grid-template-columns: 1fr; }
    .device-row { grid-template-columns: minmax(0, 1fr) auto; gap: 6px 12px; }
    .device-time { grid-column: 1; }
    .device-row .confirm-remove:not([open]) { grid-column: 2; }
    .integration-card,
    .profile-card { grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr); gap: 8px 16px; }
    .integration-card-main,
    .profile-card-main { grid-column: 1 / -1; }
  }

  @media (max-width: 680px) {
    .auth-mode-grid { grid-template-columns: 1fr; }
    .topbar-inner { padding: 8px 12px 0; gap: 4px 12px; display: grid; grid-template-columns: minmax(0, 1fr) auto; }
    .topbar-left { display: contents; }
    .topnav { grid-column: 1 / -1; grid-row: 2; gap: 20px; }
    .nav-link { padding: 9px 2px 7px; font-size: 0.84rem; }
    .topbar-right { grid-column: 2; grid-row: 1; gap: 0; margin-left: 0; flex-direction: column; align-items: flex-end; }
    .topbar-right .btn { padding: 4px 0; }
    .user-chip { max-width: 140px; }
    .history-row { grid-template-columns: minmax(0, 1fr) auto; gap: 4px 12px; padding-inline: 0; }
    .history-row time { grid-column: 1; grid-row: 2; }
    .history-row-arrow { grid-column: 2; grid-row: 1 / 3; }
    .container { padding: 18px 12px 32px; }
    .card { padding: 16px; }
    .history-list > .history-row,
    .integration-list > .integration-card,
    .profile-list > .profile-card,
    .tool-list > .tool-card { padding-inline: 0; }
    .tool-header { flex-direction: column; align-items: stretch; }
    .integration-actions,
    .profile-actions { justify-content: flex-end; }
    .policy-group { width: 100%; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .kv-row { grid-template-columns: 1fr; gap: 4px; }
    .summary-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
    .summary-stat { padding: 8px 10px; }
  }

  @media (max-width: 480px) {
    .integration-card:has(.integration-actions .btn-primary) .badge,
    .integration-card:has(.integration-actions .btn-primary) .integration-actions {
      grid-column: 1 / -1;
    }
    .integration-card:has(.integration-actions .btn-primary) .integration-actions {
      justify-content: flex-start;
    }
  }

  .memory-search { display: flex; gap: 12px; align-items: end; margin-bottom: 16px; }
  .memory-search .field { flex: 1; min-width: 0; }
  .memory-tags { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .memory-filters { margin-bottom: 20px; }
  .memory-tag-selected { border-color: var(--link); color: var(--link); }
  .memory-list { display: grid; gap: 12px; }
  .memory-heading { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; }
  .memory-heading h2 { margin: 0; }
  .memory-content { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
  .memory-meta { display: grid; grid-template-columns: auto 1fr; gap: 8px 16px; margin: 0; }
  .memory-meta dt { color: var(--text-muted); }
  .memory-meta dd { margin: 0; overflow-wrap: anywhere; }
  @media (max-width: 520px) {
    .memory-search { align-items: stretch; flex-direction: column; }
    .memory-heading { align-items: start; flex-direction: column; }
  }
`;
