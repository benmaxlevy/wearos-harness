import { PAIRING_INPUT_SCRIPT } from "./pairingInput";
import type { IntegrationSummaryCounts } from "../types/integrations";
import type { SetupDeviceView, SetupPageViewModel } from "../types/setup";
import {
  escapeHtml,
  formatTimestampHtml,
  renderPageShell,
  type ActiveNavTab,
  type PageNavContext,
} from "./layout";

function renderIntegrationsSummaryBadge(summary: IntegrationSummaryCounts): string {
  if (summary.total === 0) {
    return '<span class="badge badge-muted">None configured</span>';
  }
  if (summary.attention > 0) {
    return `<span class="badge badge-warn">${summary.attention} ${summary.attention === 1 ? "needs" : "need"} attention</span>`;
  }
  if (summary.connected > 0) {
    return `<span class="badge badge-ok">${summary.connected} connected</span>`;
  }
  return `<span class="badge badge-muted">${summary.disabled} disabled</span>`;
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

function renderDeviceRow(device: SetupDeviceView, csrfToken: string): string {
  const timestamp = device.revokedAt
    ? `Removed ${formatTimestampHtml(device.revokedAt)}`
    : device.linkedAt
      ? `Linked ${formatTimestampHtml(device.linkedAt)}`
      : `Approved ${formatTimestampHtml(device.createdAt)}`;

  const removeForm = device.active
    ? `<details class="confirm-remove">
        <summary class="btn btn-danger-outline btn-sm">Remove</summary>
        <div class="confirm-remove-box">
          <span>Revoke access?</span>
          <form method="post" action="/setup/devices/${encodeURIComponent(device.id)}/remove" class="inline-form">
            <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
            <button type="submit" class="btn btn-danger">Confirm remove</button>
          </form>
        </div>
      </details>`
    : "";

  return `
    <li class="device-row">
      <div class="device-title">${escapeHtml(device.label)}</div>
      ${renderDeviceBadge(device)}
      <div class="meta device-time">${timestamp}</div>
      ${removeForm}
    </li>`;
}

function renderDevicesCard(devices: SetupDeviceView[], csrfToken: string): string {
  const activeDevices = devices.filter((device) => device.active);
  const removedDevices = devices.filter((device) => !device.active);

  const activeListHtml =
    activeDevices.length === 0
      ? '<p class="muted">No watches linked yet. Use the pairing form above to connect your first watch.</p>'
      : `<ul class="device-list">${activeDevices.map((d) => renderDeviceRow(d, csrfToken)).join("")}</ul>`;

  const removedHtml =
    removedDevices.length > 0
      ? `<details class="removed-details">
          <summary>Removed watches (${removedDevices.length})</summary>
          <ul class="device-list">${removedDevices.map((d) => renderDeviceRow(d, csrfToken)).join("")}</ul>
        </details>`
      : "";

  return `
    <section class="card card-full">
      <div class="card-header">
        <h2>Watches</h2>
        <span class="badge ${activeDevices.length > 0 ? "badge-ok" : "badge-muted"}">${activeDevices.length} active</span>
      </div>
      ${activeListHtml}
      ${removedHtml}
    </section>
  `;
}

/** Builds the navbar user context from a signed-in `/setup` view model. */
export function buildSetupNavContext(
  model: Extract<SetupPageViewModel, { signedIn: true }>,
  activeTab: ActiveNavTab,
): PageNavContext {
  const userLabel = model.user.email ?? `Google (${model.user.maskedSub})`;
  const userTitle = model.user.email ?? model.user.maskedSub;

  return {
    signedIn: true,
    userLabel,
    userTitle,
    csrfToken: model.csrfToken,
    activeTab,
  };
}

/** Renders the `/setup` portal HTML for signed-in or signed-out users. */
export function renderSetupViewHtml(model: SetupPageViewModel): string {
  const noticeHtml = model.notice
    ? `<div class="notice ${model.notice.kind === "error" ? "notice-error" : "notice-success"}">${escapeHtml(model.notice.message)}</div>`
    : "";

  if (!model.signedIn) {
    return renderPageShell({
      title: "Wear OS Capture Setup",
      nav: { signedIn: false },
      narrow: true,
      body: `
        <div class="page-header">
          <div>
            <h1>Wear OS Capture Setup</h1>
            <p class="subtitle">Sign in with Google, connect your MCP integrations, and pair your watch.</p>
          </div>
        </div>
        ${noticeHtml}
        <section class="card">
          <h2>Get started</h2>
          <p class="muted">Sign in with your Google account to manage integrations and watch pairing.</p>
          <ol class="step-list">
            <li><span class="step-num">1</span><span>Sign in with your authorized Google account</span></li>
            <li><span class="step-num">2</span><span>Add remote MCP integrations and set tool permissions</span></li>
            <li><span class="step-num">3</span><span>Enter the pairing code shown on your watch</span></li>
          </ol>
          <a href="/setup/signin" class="btn btn-primary">Sign in with Google</a>
        </section>
      `,
    });
  }

  const summary = model.integrationSummary;
  const serverLabel = summary.total === 1 ? "1 server configured" : `${summary.total} servers configured`;
  const toolsLabel =
    summary.enabledTools === 1 ? "1 tool enabled" : `${summary.enabledTools} tools enabled`;

  const body = `
    <div class="page-header">
      <div>
        <h1>Setup</h1>
        <p class="subtitle">Manage your integrations and linked Wear OS watches.</p>
      </div>
    </div>
    ${noticeHtml}
    <div class="setup-grid">
      <section class="card card-stack">
        <div class="card-header">
          <h2>Integrations</h2>
          ${renderIntegrationsSummaryBadge(summary)}
        </div>
        <p class="muted">Connect remote HTTPS MCP servers, manage OAuth profiles, and choose Deny, Ask, or Allow for each tool.</p>
        <div class="summary-grid" role="list" aria-label="Integration status summary">
          <div class="summary-stat" role="listitem">
            <span class="summary-value">${summary.connected}</span>
            <span class="summary-label">Connected</span>
          </div>
          <div class="summary-stat" role="listitem">
            <span class="summary-value">${summary.attention}</span>
            <span class="summary-label">Attention</span>
          </div>
          <div class="summary-stat" role="listitem">
            <span class="summary-value">${summary.disabled}</span>
            <span class="summary-label">Disabled</span>
          </div>
        </div>
        <p class="meta">${escapeHtml(serverLabel)} · ${escapeHtml(toolsLabel)}</p>
        <div class="button-row">
          <a href="/setup/integrations" class="btn btn-primary">Manage integrations</a>
          <a href="/setup/integrations/new" class="btn btn-secondary">+ Add server</a>
        </div>
      </section>
      <section class="card card-stack">
        <div>
          <h2>Link watch</h2>
          <p class="muted">Enter the pairing code displayed on your watch.</p>
        </div>
        <form method="post" action="/setup/devices/link" class="stack-form">
          <input type="hidden" name="csrf_token" value="${escapeHtml(model.csrfToken)}" />
          <fieldset class="field">
            <legend>Pairing code</legend>
            <input type="text" name="code" class="code-input" data-pairing-code aria-label="Pairing code" placeholder="ABCD-2345" maxlength="9" autocapitalize="characters" autocomplete="off" spellcheck="false" required />
          </fieldset>
          <label class="field">
            <span>Watch name (optional)</span>
            <input type="text" name="label" placeholder="Galaxy Watch Ultra" maxlength="64" />
          </label>
          <button type="submit" class="btn btn-primary">Link watch</button>
        </form>
      </section>
    </div>
    ${renderDevicesCard(model.devices, model.csrfToken)}
    <script>${PAIRING_INPUT_SCRIPT}</script>
  `;

  return renderPageShell({
    title: "Wear OS Capture Setup",
    nav: buildSetupNavContext(model, "setup"),
    body,
  });
}
