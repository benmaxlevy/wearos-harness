import type { SetupDeviceView, SetupPageViewModel } from "../types/setup";
import { escapeHtml, formatTimestampHtml, renderPageShell, type PageNavContext } from "./layout";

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
      <div>
        <div class="device-title">${escapeHtml(device.label)} ${renderDeviceBadge(device)}</div>
        <div class="meta">${timestamp}</div>
      </div>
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
  activeTab: "setup" | "history" | "none",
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
            <p class="subtitle">Connect your Google account and pair your Wear OS watch.</p>
          </div>
        </div>
        ${noticeHtml}
        <section class="card">
          <h2>Get started</h2>
          <p class="muted">Sign in with your Google account to manage integrations and watch pairing.</p>
          <ol class="step-list">
            <li><span class="step-num">1</span><span>Sign in with your authorized Google account</span></li>
            <li><span class="step-num">2</span><span>Connect Google Tasks and Google Calendar</span></li>
            <li><span class="step-num">3</span><span>Enter the pairing code shown on your watch</span></li>
          </ol>
          <a href="/setup/signin" class="btn btn-primary">Sign in with Google</a>
        </section>
      `,
    });
  }

  const activeCount = model.devices.filter((device) => device.active).length;
  const bothConnected = model.status.tasksConnected && model.status.calendarConnected;
  const servicesBadge = bothConnected
    ? '<span class="badge badge-ok">Ready</span>'
    : model.status.needsReconnect
      ? '<span class="badge badge-warn">Reconnect needed</span>'
      : '<span class="badge badge-muted">Not connected</span>';
  const watchBadge =
    activeCount > 0
      ? `<span class="badge badge-ok">${activeCount} ${activeCount === 1 ? "watch" : "watches"}</span>`
      : '<span class="badge badge-muted">None linked</span>';

  const accountSummary = model.user.email
    ? escapeHtml(model.user.email)
    : `Google account <span class="muted">(${escapeHtml(model.user.maskedSub)})</span>`;

  const connectLabel = model.status.needsReconnect ? "Reconnect Google" : "Connect Google";
  const connectedAtHtml = model.status.connectedAt
    ? `<p class="meta">Last connected: ${formatTimestampHtml(model.status.connectedAt)}</p>`
    : "";

  const body = `
    <div class="page-header">
      <div>
        <h1>Wear OS Capture Setup</h1>
        <p class="subtitle">Manage your Google account, Tasks/Calendar access, and linked watches.</p>
      </div>
    </div>
    ${noticeHtml}
    <section class="readiness-strip" aria-label="Setup summary">
      <div class="readiness-item">
        <span class="readiness-label">Account</span>
        <span class="readiness-value">${accountSummary}</span>
      </div>
      <div class="readiness-item">
        <span class="readiness-label">Google Services</span>
        <span class="readiness-value">${servicesBadge}</span>
      </div>
      <div class="readiness-item">
        <span class="readiness-label">Linked Watches</span>
        <span class="readiness-value">${watchBadge}</span>
      </div>
    </section>
    <div class="setup-grid">
      <section class="card card-stack">
        <div>
          <h2>Google Connections</h2>
          <p class="muted">Authorize access so voice captures can create tasks and events.</p>
        </div>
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
      <section class="card card-stack">
        <div>
          <h2>Link watch</h2>
          <p class="muted">Enter the pairing code displayed on your watch.</p>
        </div>
        <form method="post" action="/setup/devices/link" class="stack-form">
          <input type="hidden" name="csrf_token" value="${escapeHtml(model.csrfToken)}" />
          <label class="field">
            <span>Pairing code</span>
            <input type="text" name="code" class="code-input" placeholder="ABCD-2345" maxlength="9" autocapitalize="characters" autocomplete="off" required />
          </label>
          <label class="field">
            <span>Watch name (optional)</span>
            <input type="text" name="label" placeholder="Galaxy Watch Ultra" maxlength="64" />
          </label>
          <button type="submit" class="btn btn-primary">Link watch</button>
        </form>
      </section>
    </div>
    ${renderDevicesCard(model.devices, model.csrfToken)}
  `;

  return renderPageShell({
    title: "Wear OS Capture Setup",
    nav: buildSetupNavContext(model, "setup"),
    body,
  });
}
