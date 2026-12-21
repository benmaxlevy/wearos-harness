import { Hono, type Context } from 'hono';
import { sha256Hex, timingSafeEqual } from '../auth';
import { primaryD1 } from '../db';
import { applySecurityHeaders, buildSessionNav, clearCookie, readCsrfToken, readFormFields, renderErrorHtml, resolveSession, SESSION_COOKIE } from '../setup';
import type { AppVariables, Env } from '../types/env';
import { escapeHtml as e, formatTimestampHtml, renderPageShell, type PageNavContext } from '../ui/layout';
import { createAssistantMemory, deleteAssistantMemory, getAssistantMemory, updateAssistantMemory } from './repository';
import { form, deletion } from '../ui/assistantMemoryView';
import { processAssistantMemoryIndexWork } from './indexing';
import { searchAssistantMemories } from './search';
type App = {
  Bindings: Env;
  Variables: AppVariables;
};
type Nav = Extract<PageNavContext, {
  signedIn: true;
}>;
const base = '/setup/memory', path = (id: string) => `${base}/${encodeURIComponent(id)}`;
export const assistantMemoryRoutes = new Hono<App>();
assistantMemoryRoutes.use('*', async (c, next) => {
  await next();
  if(c.req.method === 'POST' && c.res.status === 303 && c.env.MEMORY_VECTORS) {
    try {
      c.executionCtx.waitUntil(processAssistantMemoryIndexWork(c.env, 4));
    }
    catch { }
  }
});
async function auth(c: Context<App>) {
  applySecurityHeaders(c);
  if(!c.env.DB)
    return { response: renderErrorHtml(c, 503, 'Memory is unavailable.') } as const;
  const { session, hadSessionCookie } = await resolveSession(c);
  if(!session) {
    if(hadSessionCookie)
      clearCookie(c, SESSION_COOKIE);
    return { response: c.req.method === 'GET' ? c.redirect('/setup', 302) : renderErrorHtml(c, 401, 'Sign in to manage memory.') } as const;
  }
  return { session, db: c.env.DB, nav: buildSessionNav(session, 'assistant-memory') as Nav } as const;
}
async function fields(c: Context<App>, token: string) {
  const f = await readFormFields(c), t = await readCsrfToken(c, f);
  return t && timingSafeEqual(t, token) ? f : null;
}
async function identity(f: Record<string, string>) {
  return { clientCaptureId: /^[a-f0-9-]{36}$/i.test(f.request_id ?? '') ? f.request_id! : crypto.randomUUID(), stepKey: 'dashboard', fingerprint: await sha256Hex(JSON.stringify(f)) };
}
assistantMemoryRoutes.get('/', async (c) => {
  const a = await auth(c);
  if('response' in a)
    return a.response;
  const q = (c.req.query('q') ?? '').trim(), page = Number(c.req.query('page') ?? '1');
  if(q.length > 500 || !Number.isSafeInteger(page) || page < 1 || page > 5000)
    return renderErrorHtml(c, 400, 'Invalid search or page.', a.nav);
  try {
    const db = primaryD1(a.db), user = a.session.user_id;
    const usage = await db.prepare('SELECT COALESCE(SUM((length(CAST(content AS BLOB))+2)/3+4),0) AS used FROM assistant_memories WHERE user_id=? AND is_core=1').bind(user).first<{
      used: number;
    }>();
    const result = q ? await searchAssistantMemories(c.env, user, q, 100) : null;
    const rows = result ? { results: result.memories.slice((page - 1) * 20, page * 20 + 1).map(m => ({ memory_id: m.memoryId, content: m.content, is_core: Number(m.core), updated_at: m.updatedAt, version: m.version })) } : await db.prepare('SELECT memory_id,content,is_core,updated_at,version FROM assistant_memories WHERE user_id=? ORDER BY created_at DESC,memory_id DESC LIMIT 21 OFFSET ?').bind(user, (page - 1) * 20).all<{
      memory_id: string;
      content: string;
      is_core: number;
      updated_at: string;
      version: number;
    }>();
    const url = (p: number) => `${base}?${new URLSearchParams({ q, page: String(p) })}`;
    const items = rows.results.slice(0, 20).map(m => `<article class="card card-stack memory-card"><p class="memory-content">${e(m.content)}</p><form method="post" action="${path(m.memory_id)}/pin" class="inline-form"><input type="hidden" name="csrf_token" value="${e(a.nav.csrfToken)}"><input type="hidden" name="version" value="${m.version}"><input type="hidden" name="request_id" value="${crypto.randomUUID()}"><input type="hidden" name="core" value="${m.is_core ? '0' : '1'}"><button class="btn btn-ghost btn-sm">${m.is_core ? 'Pinned to core · Unpin' : 'Pin to core'}</button></form><p class="muted">Updated ${formatTimestampHtml(m.updated_at)}</p><a href="${path(m.memory_id)}">View details / Edit</a></article>`).join('');
    return c.html(renderPageShell({ title: 'Memory · Wear OS Capture', nav: a.nav, body: `<div class="assistant-memory-page"><div class="page-header"><div><h1>Memory</h1><p class="subtitle">Pinned core facts enter assistant context automatically. Core capacity: ~500 tokens.</p></div></div><form method="get" action="${base}" class="card assistant-memory-search"><div class="assistant-memory-search-row"><label class="field"><input aria-label="Search facts in your own words" name="q" type="search" maxlength="500" placeholder="Search facts in your own words" value="${e(q)}"></label><button class="btn btn-secondary">Search</button></div><p>Core profile: ~${usage?.used ?? 0} of ~500 tokens used</p></form><div class="assistant-memory-actions"><a class="btn btn-primary" href="${base}/new">+ Add fact</a></div>${result?.degraded ? '<p class="notice notice-warn">Semantic search is temporarily unavailable. Showing keyword matches.</p>' : ''}${result && result.memories.length === 100 ? '<p class="muted">Showing up to 100 matching facts. Refine your search for more.</p>' : ''}<div class="memory-list">${items || `<section class="card card-stack"><h2>${q ? 'No matching memories' : 'No memories yet'}</h2><p>${q ? 'Try a different search.' : 'Add a fact here or ask your assistant to remember it.'}</p></section>`}</div><div class="pagination pagination-split"><span>Page ${page}</span>${page > 1 ? `<a href="${e(url(page - 1))}">← Previous</a>` : ''}${rows.results.length > 20 ? `<a href="${e(url(page + 1))}">Next →</a>` : ''}</div></div>` }));
  }
  catch {
    return renderErrorHtml(c, 503, 'Memory is unavailable. Please try again.', a.nav);
  }
});
assistantMemoryRoutes.get('/new', async (c) => {
  const a = await auth(c);
  return 'response' in a ? a.response : c.html(form(a.nav));
});
assistantMemoryRoutes.post('/new', async (c) => {
  const a = await auth(c);
  if('response' in a)
    return a.response;
  const f = await fields(c, a.session.csrf_token);
  if(!f)
    return renderErrorHtml(c, 403, 'Invalid CSRF token.', a.nav);
  if((f.request_id && !/^[a-f0-9-]{36}$/i.test(f.request_id)) || (f.core !== undefined && f.core !== '1')) return renderErrorHtml(c, 400, 'Invalid form fields.', a.nav);
  const draft = { content: f.content ?? '', core: f.core === '1' };
  try {
    await createAssistantMemory(a.db, a.session.user_id, (/^[a-f0-9-]{36}$/i.test(f.request_id ?? '') ? f.request_id! : crypto.randomUUID()), draft, await identity(f));
    return c.redirect(base, 303);
  }
  catch(err) {
    return c.html(form(a.nav, undefined, draft, err instanceof Error && err.message.startsWith('Core profile') ? err.message : 'Enter a fact of up to 20,000 characters.'), 400);
  }
});
assistantMemoryRoutes.get('/:id/delete', async (c) => {
  const a = await auth(c);
  if('response' in a)
    return a.response;
  const m = await getAssistantMemory(a.db, a.session.user_id, c.req.param('id'));
  return m ? c.html(deletion(a.nav, m)) : renderErrorHtml(c, 404, 'Memory not found.', a.nav);
});
assistantMemoryRoutes.get('/:id', async (c) => {
  const a = await auth(c);
  if('response' in a)
    return a.response;
  const m = await getAssistantMemory(a.db, a.session.user_id, c.req.param('id'));
  return m ? c.html(form(a.nav, m)) : renderErrorHtml(c, 404, 'Memory not found.', a.nav);
});
assistantMemoryRoutes.post('/:id/:action?', async (c) => {
  const a = await auth(c);
  if('response' in a)
    return a.response;
  const f = await fields(c, a.session.csrf_token);
  if(!f)
    return renderErrorHtml(c, 403, 'Invalid CSRF token.', a.nav);
  const id = c.req.param('id'), action = c.req.param('action'), m = await getAssistantMemory(a.db, a.session.user_id, id);
  if(action && action !== 'delete' && action !== 'pin') return renderErrorHtml(c, 404, 'Not found.', a.nav);
  if((f.request_id && !/^[a-f0-9-]{36}$/i.test(f.request_id)) || !/^[1-9][0-9]*$/.test(f.version ?? '') || !Number.isSafeInteger(Number(f.version)) || (f.core !== undefined && f.core !== '0' && f.core !== '1')) return renderErrorHtml(c, 400, 'Invalid form fields.', a.nav);
  if(!m) {
    if(action === 'delete' && f.request_id) {
      try {
        await deleteAssistantMemory(a.db, a.session.user_id, id, Number(f.version), await identity(f));
        return c.redirect(base, 303);
      } catch { }
    }
    return renderErrorHtml(c, 404, 'Memory not found.', a.nav);
  }
  if(action && action !== 'delete' && action !== 'pin')
    return renderErrorHtml(c, 404, 'Not found.', a.nav);
  const version = Number(f.version), draft = { content: action === 'pin' ? m.content : f.content ?? '', core: f.core === '1' };
  try {
    if(action === 'delete')
      await deleteAssistantMemory(a.db, a.session.user_id, id, version, await identity(f));
    else
      await updateAssistantMemory(a.db, a.session.user_id, id, version, draft, await identity(f));
    return c.redirect(base, 303);
  }
  catch(err) {
    const latest = await getAssistantMemory(a.db, a.session.user_id, id);
    if(!latest)
      return renderErrorHtml(c, 404, 'Memory not found.', a.nav);
    const conflict = latest.version !== version;
    if(action === 'delete')
      return c.html(deletion(a.nav, latest, 'This memory changed. Review the latest version before deleting.'), 409);
    const message = conflict ? 'This memory changed since you opened it.' : err instanceof Error && err.message.startsWith('Core profile') ? err.message : 'Could not save memory. Check your changes.';
    return c.html(form(a.nav, latest, draft, message, conflict), conflict ? 409 : 400);
  }
});
