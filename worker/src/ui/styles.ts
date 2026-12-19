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
  .badge-error { background: var(--danger-notice-bg); color: var(--danger-notice-text); }
  .badge-info { background: rgba(37, 99, 235, 0.22); color: var(--search-text); }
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
    border-radius: 8px;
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
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .field input:not([type="radio"]):not([type="checkbox"]):focus,
  .field select:focus,
  .field textarea:focus {
    outline: none;
    border-color: var(--link);
    box-shadow: 0 0 0 2px rgba(147, 197, 253, 0.2);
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
  .notice-info {
    background: rgba(37, 99, 235, 0.14);
    color: var(--search-text);
    border: 1px solid rgba(147, 197, 253, 0.28);
  }
  .notice-warn {
    background: rgba(120, 53, 15, 0.72);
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
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 12px;
    display: grid;
    gap: 2px;
  }
  .summary-value {
    font-size: 1.25rem;
    font-weight: 700;
    line-height: 1.2;
    color: var(--text);
  }
  .summary-label {
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .integration-list,
  .profile-list,
  .tool-list {
    display: grid;
    gap: 12px;
  }

  .integration-card,
  .profile-card {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
    padding: 18px 20px;
  }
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
    font-size: 1.05rem;
    font-weight: 700;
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
    flex-shrink: 0;
  }
  .integration-error-line {
    font-size: 0.84rem;
    color: var(--danger-notice-text);
    margin: 2px 0 0;
  }

  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.86em;
  }
  .code-box {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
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
    border-radius: 6px;
    background: var(--bg);
    border: 1px solid var(--border);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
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
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--bg);
    cursor: pointer;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }
  .radio-card:hover { border-color: var(--border-input); }
  .radio-card:has(input:checked) {
    border-color: var(--link);
    background: rgba(37, 99, 235, 0.12);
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
    border-radius: 10px;
    background: rgba(15, 23, 42, 0.55);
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
    font-weight: 700;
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
    border-radius: 10px;
    background: var(--bg);
    overflow: hidden;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }
  .choice-panel:hover { border-color: var(--border-input); }
  .choice-panel:has(> .choice-panel-header input:checked) {
    border-color: var(--link);
    background: rgba(37, 99, 235, 0.08);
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
    background: rgba(15, 23, 42, 0.45);
  }
  .choice-panel:not(:has(> .choice-panel-header input:checked)) > .choice-panel-body {
    display: none;
  }

  /* Compact metadata disclosure bar */
  .meta-details {
    border: 1px solid var(--border);
    border-radius: 10px;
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
    padding: 16px 18px;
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
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.96rem;
    font-weight: 700;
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
    border-radius: 999px;
    font-size: 0.74rem;
    font-weight: 600;
    background: var(--border);
    color: var(--text-secondary);
  }
  .hint-readonly {
    background: rgba(20, 83, 45, 0.7);
    color: var(--ok-text);
  }
  .hint-destructive {
    background: rgba(127, 29, 29, 0.78);
    color: var(--danger-notice-text);
  }
  .hint-warning {
    background: rgba(120, 53, 15, 0.78);
    color: var(--warn-text);
  }

  .policy-group {
    display: inline-grid;
    grid-template-columns: repeat(3, minmax(72px, 1fr));
    border: 1px solid var(--border-input);
    border-radius: 8px;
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
  .policy-btn:hover { background: rgba(51, 65, 85, 0.55); color: var(--text); }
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
    text-align: center;
    padding: 32px 20px;
    display: grid;
    gap: 12px;
    justify-items: center;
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
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 1.35rem;
    font-weight: 700;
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
    border-radius: 10px;
    padding: 16px;
    background: var(--bg);
    display: grid;
    gap: 10px;
  }
  .option-card-primary {
    border-color: rgba(147, 197, 253, 0.45);
    background: rgba(37, 99, 235, 0.1);
  }
  .option-card h3 {
    margin: 0;
    font-size: 0.98rem;
  }

  @media (max-width: 680px) {
    .setup-grid,
    .auth-mode-grid { grid-template-columns: 1fr; }
    .topbar-inner { padding: 10px 12px; gap: 8px; }
    .topbar-left { gap: 10px; width: 100%; justify-content: space-between; }
    .topnav { gap: 4px; width: 100%; }
    .nav-link { padding: 6px 10px; font-size: 0.84rem; flex: 1; justify-content: center; }
    .topbar-right { width: 100%; justify-content: space-between; margin-left: 0; }
    .user-chip { max-width: 210px; }
    .container { padding: 18px 12px 32px; }
    .card { padding: 16px; }
    .integration-card,
    .profile-card,
    .tool-header { flex-direction: column; align-items: stretch; }
    .integration-actions,
    .profile-actions { width: 100%; }
    .policy-group { width: 100%; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .kv-row { grid-template-columns: 1fr; gap: 4px; }
    .summary-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
    .summary-stat { padding: 8px 10px; }
  }
`;
