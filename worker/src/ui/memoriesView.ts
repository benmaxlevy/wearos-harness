import type { Memory } from "../types/memories";
import { escapeHtml as e, formatTimestampHtml, renderPageShell, type PageNavContext } from "./layout";

const base = "/setup/memories";
type SignedInNav = Extract<PageNavContext, { signedIn: true }>;

export function memoryListUrl(query = "", tag = "", page = 1): string {
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (tag) params.set("tag", tag);
  if (page > 1) params.set("page", String(page));
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

function memoryPath(id: string): string {
  return `${base}/${encodeURIComponent(id)}`;
}

function tagsHtml(tags: string[], query: string): string {
  return tags.length ? `<div class="memory-tags">${tags.map(tag =>
    `<a class="scope-chip" href="${e(memoryListUrl(query, tag))}">${e(tag)}</a>`
  ).join("")}</div>` : "";
}

export function renderMemoriesList(input: {
  nav: SignedInNav;
  memories: Memory[];
  tags: string[];
  query: string;
  tag: string;
  page: number;
  hasNext: boolean;
  degraded?: boolean;
  notice?: string;
}): string {
  const { nav, memories, tags, query, tag, page, hasNext, degraded, notice } = input;
  const filters = tags.map(value =>
    `<a class="scope-chip${value.toLowerCase() === tag.toLowerCase() ? " memory-tag-selected" : ""}" href="${e(memoryListUrl(query, value))}">${e(value)}</a>`
  ).join("");
  const list = memories.map(memory => `
    <article class="card card-stack memory-card">
      <div class="memory-heading">
        <h2><a href="${memoryPath(memory.memoryId)}">${e(memory.title)}</a></h2>
        ${formatTimestampHtml(memory.recordedAt)}
      </div>
      <p class="memory-content">${e(memory.content)}</p>
      ${tagsHtml(memory.tags, query)}
      <div class="button-row">
        <a class="btn btn-secondary btn-sm" href="${memoryPath(memory.memoryId)}">View details / Edit</a>
      </div>
    </article>`).join("");
  const empty = query || tag
    ? `<section class="card card-stack"><h2>No matching memories</h2><p class="muted">Try a different search or clear your filters.</p><div><a href="${base}" class="btn btn-secondary">Clear search</a></div></section>`
    : `<section class="card card-stack"><h2>No memories yet</h2><p class="muted">Tell your watch something to remember, or create a memory here.</p><div><a href="${base}/new" class="btn btn-primary">New memory</a></div></section>`;
  return renderPageShell({
    title: "Memories · Wear OS Capture", nav,
    body: `<div class="page-header"><div><h1>Memories</h1><p class="subtitle">Your personal knowledge, captured on your watch or here.</p></div><a class="btn btn-primary" href="${base}/new">+ New memory</a></div>
      ${notice ? `<p class="notice notice-success">${e(notice)}</p>` : ""}
      <form method="get" action="${base}" class="memory-search">
        <label class="field">Search memories<input name="q" type="search" value="${e(query)}" placeholder="What are you trying to remember?" maxlength="500"></label>
        ${tag ? `<input type="hidden" name="tag" value="${e(tag)}">` : ""}
        <button type="submit" class="btn btn-primary">Search</button>
      </form>
      ${tags.length || tag ? `<div class="memory-tags memory-filters"><span class="muted">Tags</span>${filters}${tag ? `<a href="${e(memoryListUrl(query))}">Clear filter</a>` : ""}</div>` : ""}
      ${degraded ? `<p class="notice notice-warn">Semantic search is temporarily unavailable. Showing keyword matches. <a href="${e(memoryListUrl(query, tag, page))}">Retry search</a></p>` : ""}
      <div class="memory-list">${list || empty}</div>
      ${page > 1 || hasNext ? `<div class="pagination pagination-split">${page > 1 ? `<a class="btn btn-secondary" href="${e(memoryListUrl(query, tag, page - 1))}">← Previous</a>` : ""}${hasNext ? `<a class="btn btn-secondary" href="${e(memoryListUrl(query, tag, page + 1))}">Next →</a>` : ""}</div>` : ""}`,
  });
}

export function renderMemoryForm(input: {
  nav: SignedInNav;
  memory?: Memory;
  sourceUrl?: string | null;
  draft?: { title: string; content: string; tags: string; version?: string; requestId?: string };
  error?: string;
  conflict?: boolean;
}): string {
  const { nav, memory, sourceUrl, draft, error, conflict } = input;
  const title = draft?.title ?? memory?.title ?? "";
  const content = draft?.content ?? memory?.content ?? "";
  const tags = draft?.tags ?? memory?.tags.join(", ") ?? "";
  const url = memory ? memoryPath(memory.memoryId) : `${base}/new`;
  const version = conflict ? String(memory?.version ?? "") : draft?.version ?? String(memory?.version ?? "");
  const provenance = memory ? `<dl class="memory-meta">
    <dt>Recorded</dt><dd>${formatTimestampHtml(memory.recordedAt)}</dd>
    <dt>Updated</dt><dd>${formatTimestampHtml(memory.updatedAt)}</dd>
    <dt>Source</dt><dd>${sourceUrl ? `<a href="${e(sourceUrl)}">Original voice capture</a>` : memory.sourceCaptureId ? "Voice capture unavailable" : "Dashboard"}</dd>
  </dl>` : "";
  return renderPageShell({
    title: `${memory ? "Edit memory" : "New memory"} · Wear OS Capture`, nav, narrow: true,
    body: `<div class="toolbar"><a class="btn btn-ghost" href="${base}">← All memories</a></div>
      <div class="page-header"><h1>${memory ? "Edit memory" : "New memory"}</h1></div>
      ${error ? `<div class="notice notice-error" role="alert">${e(error)}${conflict ? "<p>Your draft is preserved below. Review the latest version in a new tab before saving again.</p>" : ""}</div>` : ""}
      <form method="post" action="${url}" class="card card-stack">
        <input type="hidden" name="csrf_token" value="${e(nav.csrfToken)}">
        <input type="hidden" name="request_id" value="${e(draft?.requestId || crypto.randomUUID())}">
        ${memory ? `<input type="hidden" name="version" value="${e(version)}">` : ""}
        <label class="field">Title<input name="title" value="${e(title)}" required maxlength="200"></label>
        <label class="field">Content<textarea name="content" rows="8" required maxlength="20000">${e(content)}</textarea></label>
        <label class="field">Tags<input name="tags" value="${e(tags)}" placeholder="Avery, food, preferences"><span class="field-hint">Separate tags with commas.</span></label>
        ${provenance}
        <div class="button-row">
          ${conflict && memory ? `<a href="${url}" target="_blank" rel="noopener" class="btn btn-secondary">Reload latest version</a><button type="submit" class="btn btn-primary">Save draft to latest version</button>` : `<button type="submit" class="btn btn-primary">Save memory</button>`}
          <a href="${base}" class="btn btn-secondary">Cancel</a>
          ${memory ? `<a href="${url}/delete" class="btn btn-danger-outline">Delete memory</a>` : ""}
        </div>
      </form>`,
  });
}

export function renderMemoryDelete(input: { nav: SignedInNav; memory: Memory; error?: string }): string {
  const {nav, memory, error} = input;
  const url = memoryPath(memory.memoryId);
  return renderPageShell({
    title: "Delete memory · Wear OS Capture", nav, narrow: true,
    body: `<section class="card card-stack"><h1>Delete memory?</h1>
      ${error ? `<p class="notice notice-error">${e(error)}</p>` : ""}
      <p>“${e(memory.title)}” will be permanently deleted. This action cannot be undone.</p>
      <form method="post" action="${url}/delete" class="button-row">
        <input type="hidden" name="csrf_token" value="${e(nav.csrfToken)}">
        <input type="hidden" name="version" value="${memory.version}">
        <button type="submit" class="btn btn-danger">Permanently delete</button>
        <a class="btn btn-secondary" href="${url}">Cancel</a>
      </form></section>`,
  });
}
