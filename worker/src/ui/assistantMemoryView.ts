import type { AssistantMemory, AssistantMemorySource } from '../types/assistant-memory';
import { escapeHtml as e, formatTimestampHtml, renderPageShell, type PageNavContext } from './layout';
type Nav = Extract<PageNavContext, { signedIn: true }>;
const base = '/setup/memory';
const path = (id: string) => `${base}/${encodeURIComponent(id)}`;

const SOURCE_BADGE_META: Record<AssistantMemorySource, { label: string; tone: string }> = {
  auto: { label: 'Auto', tone: 'badge-info' },
  explicit: { label: 'Explicit', tone: 'badge-ok' },
  import: { label: 'Imported', tone: 'badge-warn' },
  manual: { label: 'Manual', tone: 'badge-muted' },
};

export function renderMemorySourceBadge(source?: AssistantMemorySource | null): string {
  if (!source || !Object.prototype.hasOwnProperty.call(SOURCE_BADGE_META, source)) return '';
  const { label, tone } = SOURCE_BADGE_META[source];
  return `<span class="badge ${tone} memory-source-badge memory-source-${e(source)}">${e(label)}</span>`;
}

export function form(nav: Nav, m?: AssistantMemory, draft?: { content: string; core: boolean }, error?: string, conflict = false) {
  const url = m ? path(m.memoryId) : `${base}/new`;
  return renderPageShell({ title: 'Memory · Wear OS Capture', nav, body: `<div class="assistant-memory-page">
    <h1>${m ? 'Edit fact' : 'New fact'}</h1>
    <p class="subtitle">${m ? 'Update this personal fact or preference.' : 'Add a durable personal fact or preference.'}</p>
    ${error ? `<div class="notice notice-error" role="alert">${e(error)}${conflict ? '<p>Your draft is preserved below. Review the latest version before saving again.</p>' : ''}</div>` : ''}
    ${conflict && m ? `<section class="card"><h2>Latest version</h2><p class="memory-content">${e(m.content)}</p><p>${m.core ? 'Pinned to core' : 'Not pinned'}</p></section>` : ''}
    <form method="post" action="${url}" class="assistant-memory-form">
      <input type="hidden" name="csrf_token" value="${e(nav.csrfToken)}">
      <input type="hidden" name="request_id" value="${crypto.randomUUID()}">
      ${m ? `<input type="hidden" name="version" value="${m.version}">` : ''}
      <div class="card card-stack">
        <label class="field">Fact<textarea name="content" rows="3" required maxlength="20000">${e(draft?.content ?? m?.content ?? '')}</textarea></label>
        <label><input type="checkbox" name="core" value="1" ${(draft?.core ?? m?.core) ? 'checked' : ''}> Pin to core for automatic assistant context</label>
        <p class="muted">About 500 tokens maximum in core</p>
      </div>
      ${m ? `<div class="card muted assistant-memory-meta">${renderMemorySourceBadge(m.source)}<span>Recorded ${formatTimestampHtml(m.createdAt)} · Updated ${formatTimestampHtml(m.updatedAt)}</span></div>` : ''}
      <div class="assistant-memory-actions">
        <button class="btn btn-primary">${conflict ? 'Save draft to latest version' : m ? 'Save changes' : 'Save fact'}</button>
        <a href="${base}">Cancel</a>
        ${m ? `<a class="assistant-memory-delete" href="${url}/delete">Delete fact</a>` : ''}
      </div>
    </form>
  </div>` });
}

export function deletion(nav: Nav, m: AssistantMemory, error?: string) {
  return renderPageShell({ title: 'Delete memory · Wear OS Capture', nav, body: `<div class="assistant-memory-page">
    <h1>Delete fact?</h1>
    <p class="subtitle assistant-memory-warning">This memory will be permanently deleted. This action cannot be undone.</p>
    ${error ? `<p class="notice notice-error" role="alert">${e(error)}</p>` : ''}
    <div class="card"><p class="memory-content">${e(m.content)}</p></div>
    <form method="post" action="${path(m.memoryId)}/delete" class="assistant-memory-actions">
      <input type="hidden" name="csrf_token" value="${e(nav.csrfToken)}">
      <input type="hidden" name="version" value="${m.version}">
      <input type="hidden" name="request_id" value="${crypto.randomUUID()}">
      <button class="btn btn-danger">Permanently delete</button>
      <a href="${path(m.memoryId)}">Cancel</a>
    </form>
  </div>` });
}
