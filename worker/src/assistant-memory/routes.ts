import { Hono, type Context } from 'hono';
import { sha256Hex, timingSafeEqual } from '../auth';
import { primaryD1 } from '../db';
import { applySecurityHeaders, buildSessionNav, clearCookie, readCsrfToken, readFormFields, renderErrorHtml, resolveSession, SESSION_COOKIE } from '../setup';
import type { AssistantMemorySource } from '../types/assistant-memory';
import type { ImportRow } from '../types/assistant-memory-import';
import type { AppVariables, Env } from '../types/env';
import { escapeHtml as e, formatTimestampHtml, renderPageShell, type PageNavContext } from '../ui/layout';
import { CORE_PROFILE_TOKEN_LIMIT, createAssistantMemory, deleteAssistantMemory, getAssistantMemory, updateAssistantMemory } from './repository';
import { form, deletion, renderMemorySourceBadge } from '../ui/assistantMemoryView';
import { publishOutbox } from '../outbox';
import { searchAssistantMemories } from './search';
import { extractMemoryImport, loadMemoryImport, confirmMemoryImport } from './import';
import { MemoryImportError } from './importRules';
import { importPaste, importReview, importComplete } from '../ui/memoryImportView';

type App = {
  Bindings: Env;
  Variables: AppVariables;
};
type Nav = Extract<PageNavContext, {
  signedIn: true;
}>;
const base = '/setup/memory', path = (id: string) => `${base}/${encodeURIComponent(id)}`;
const formatSavedSummary = (count: number) => `${count} ${count === 1 ? 'fact' : 'facts'} saved.`;
export const assistantMemoryRoutes = new Hono<App>();
assistantMemoryRoutes.use('*', async (c, next) => {
  await next();
  if(c.req.method === 'POST' && c.res.status === 303) {
    try {
      c.executionCtx.waitUntil(publishOutbox(c.env, { userId: c.get("userId"), jobTypes: ["memory.index"], limit: 4 }).catch(() => 0));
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
  c.set("userId", session.user_id);
  return { session, db: c.env.DB, nav: buildSessionNav(session, 'assistant-memory') as Nav } as const;
}
async function fields(c: Context<App>, token: string) {
  const f = await readFormFields(c), t = await readCsrfToken(c, f);
  return t && timingSafeEqual(t, token) ? f : null;
}
async function identity(f: Record<string, string>) {
  return { clientCaptureId: /^[a-f0-9-]{36}$/i.test(f.request_id ?? '') ? f.request_id! : crypto.randomUUID(), stepKey: 'dashboard', fingerprint: await sha256Hex(JSON.stringify(f)) };
}
async function coreUsage(db: D1Database, user: string) {
  const row = await primaryD1(db).prepare('SELECT COALESCE(SUM((length(CAST(content AS BLOB))+2)/3+4),0) AS used FROM assistant_memories WHERE user_id=? AND is_core=1').bind(user).first<{ used: number }>();
  return row?.used ?? 0;
}
function isOptionalFlag(value: string | undefined): boolean {
  return value === undefined || value === '0' || value === '1';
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
    const usedTokens = await coreUsage(a.db, user);
    const result = q ? await searchAssistantMemories(c.env, user, q, 100) : null;
    const rows = result ? { results: result.memories.slice((page - 1) * 20, page * 20 + 1).map(m => ({ memory_id: m.memoryId, content: m.content, is_core: Number(m.core), updated_at: m.updatedAt, version: m.version, source: m.source ?? null })) } : await db.prepare('SELECT memory_id,content,is_core,updated_at,version,source FROM assistant_memories WHERE user_id=? ORDER BY created_at DESC,memory_id DESC LIMIT 21 OFFSET ?').bind(user, (page - 1) * 20).all<{
      memory_id: string;
      content: string;
      is_core: number;
      updated_at: string;
      version: number;
      source: AssistantMemorySource | null;
    }>();
    const url = (p: number) => `${base}?${new URLSearchParams({ q, page: String(p) })}`;
    const items = rows.results.slice(0, 20).map(m => `<article class="card card-stack memory-card"><p class="memory-content">${e(m.content)}</p><form method="post" action="${path(m.memory_id)}/pin" class="inline-form"><input type="hidden" name="csrf_token" value="${e(a.nav.csrfToken)}"><input type="hidden" name="version" value="${m.version}"><input type="hidden" name="request_id" value="${crypto.randomUUID()}"><input type="hidden" name="core" value="${m.is_core ? '0' : '1'}"><button class="btn btn-ghost btn-sm">${m.is_core ? 'Pinned to core · Unpin' : 'Pin to core'}</button></form><div class="assistant-memory-card-footer"><p class="muted">Updated ${formatTimestampHtml(m.updated_at)}</p>${renderMemorySourceBadge(m.source)}</div><a href="${path(m.memory_id)}">View details / Edit</a></article>`).join('');
    return c.html(renderPageShell({ title: 'Memory · Wear OS Capture', nav: a.nav, body: `<div class="assistant-memory-page"><div class="page-header"><div><h1>Memory</h1><p class="subtitle">Pinned core facts enter assistant context automatically. Core capacity: ~${CORE_PROFILE_TOKEN_LIMIT} tokens.</p></div></div><form method="get" action="${base}" class="card assistant-memory-search"><div class="assistant-memory-search-row"><label class="field"><input aria-label="Search facts in your own words" name="q" type="search" maxlength="500" placeholder="Search facts in your own words" value="${e(q)}"></label><button class="btn btn-secondary">Search</button></div><p>Core profile: ~${usedTokens} of ~${CORE_PROFILE_TOKEN_LIMIT} tokens used</p></form><div class="assistant-memory-actions"><a class="btn btn-primary" href="${base}/new">+ Add fact</a><a class="btn btn-secondary" href="${base}/import">Import memories</a></div>${result?.degraded ? '<p class="notice notice-warn">Semantic search is temporarily unavailable. Showing keyword matches.</p>' : ''}${result && result.memories.length === 100 ? '<p class="muted">Showing up to 100 matching facts. Refine your search for more.</p>' : ''}<div class="memory-list">${items || `<section class="card card-stack"><h2>${q ? 'No matching memories' : 'No memories yet'}</h2><p>${q ? 'Try a different search.' : 'Add a fact here, ask your assistant to remember it, or share facts in conversations—they are saved automatically in the background.'}</p></section>`}</div><div class="pagination pagination-split"><span>Page ${page}</span>${page > 1 ? `<a href="${e(url(page - 1))}">← Previous</a>` : ''}${rows.results.length > 20 ? `<a href="${e(url(page + 1))}">Next →</a>` : ''}</div></div>` }));
  }
  catch {
    return renderErrorHtml(c, 503, 'Memory is unavailable. Please try again.', a.nav);
  }
});
assistantMemoryRoutes.get('/import', async c => {
  const a = await auth(c);
  return 'response' in a ? a.response : c.html(importPaste(a.nav));
});
assistantMemoryRoutes.post('/import', async c => {
  const a = await auth(c);
  if ('response' in a) return a.response;
  const f = await fields(c, a.session.csrf_token);
  if (!f) return renderErrorHtml(c, 403, 'Invalid CSRF token.', a.nav);
  try {
    const review = await extractMemoryImport(c.env, a.session.user_id, f.text ?? '');
    return c.redirect(`${base}/import/${encodeURIComponent(review.reviewId)}`, 303);
  } catch (err) {
    if (err instanceof MemoryImportError) {
      return c.html(importPaste(a.nav, f.text ?? '', err.message), err.status);
    }
    return c.html(
      importPaste(a.nav, f.text ?? '', 'Memory import is temporarily unavailable. Please try again.'),
      503,
    );
  }
});
assistantMemoryRoutes.get('/import/:reviewId', async c => {
  const a = await auth(c);
  if ('response' in a) return a.response;
  try {
    const review = await loadMemoryImport(a.db, a.session.user_id, c.req.param('reviewId'));
    if (!review) return renderErrorHtml(c, 404, 'Import review not found.', a.nav);
    if (review.completedCount !== undefined) {
      return c.html(importComplete(a.nav, formatSavedSummary(review.completedCount)));
    }
    return c.html(
      importReview(
        a.nav,
        review.reviewId,
        review.candidates.map((candidate) => ({ ...candidate, discard: false })),
        review.existing,
        await coreUsage(a.db, a.session.user_id),
      ),
    );
  } catch {
    return renderErrorHtml(c, 503, 'Memory import is temporarily unavailable. Please try again.', a.nav);
  }
});
assistantMemoryRoutes.post('/import/:reviewId', async c => {
  const a = await auth(c);
  if ('response' in a) return a.response;
  const f = await fields(c, a.session.csrf_token);
  if (!f) return renderErrorHtml(c, 403, 'Invalid CSRF token.', a.nav);
  let review;
  try {
    review = await loadMemoryImport(a.db, a.session.user_id, c.req.param('reviewId'));
  } catch {
    return renderErrorHtml(c, 503, 'Memory import is temporarily unavailable. Please try again.', a.nav);
  }
  if (!review) return renderErrorHtml(c, 404, 'Import review not found.', a.nav);

  let formError: string | undefined;
  const rows: ImportRow[] = review.candidates.map((candidate, index) => {
    const rawCore = f[`core_${index}`];
    const rawDiscard = f[`discard_${index}`];
    if (!isOptionalFlag(rawCore) || !isOptionalFlag(rawDiscard)) {
      formError ??= 'Invalid form fields. Review your choices and try again.';
    }
    const core = rawCore === '1';
    const discard = rawDiscard === '1';
    const rawReplace = f[`replace_${index}`] ?? '';
    const target = rawReplace
      ? review.existing.find((memory) => memory.memoryId === rawReplace)
      : undefined;

    if (!discard && rawReplace !== '' && !target) {
      formError ??= 'Invalid replacement selection. Choose an existing memory from this review.';
    }

    return {
      id: candidate.id,
      content: f[`content_${index}`] ?? '',
      core,
      discard,
      ...(target ? { replace: { memoryId: target.memoryId, version: target.version } } : {}),
    };
  });

  if (formError) {
    try {
      return c.html(
        importReview(a.nav, review.reviewId, rows, review.existing, await coreUsage(a.db, a.session.user_id), formError),
        400,
      );
    } catch {
      return renderErrorHtml(c, 503, 'Memory import is temporarily unavailable. Please try again.', a.nav);
    }
  }

  try {
    const result = await confirmMemoryImport(c.env, a.session.user_id, review.reviewId, rows);
    if (result.saved.length > 0) {
      try {
        c.executionCtx.waitUntil(publishOutbox(c.env, { userId: a.session.user_id, jobTypes: ["memory.index"], limit: 20 }).catch(() => 0));
      } catch { }
    }
    return c.html(importComplete(a.nav, formatSavedSummary(result.saved.length)));
  } catch (err) {
    let usage = 0;
    try {
      usage = await coreUsage(a.db, a.session.user_id);
    } catch {
      return renderErrorHtml(c, 503, 'Memory import is temporarily unavailable. Please try again.', a.nav);
    }
    if (err instanceof MemoryImportError) {
      if (err.code === 'not_found') {
        return renderErrorHtml(c, 404, err.message, a.nav);
      }
      return c.html(importReview(a.nav, review.reviewId, rows, review.existing, usage, err.message), err.status);
    }
    return c.html(
      importReview(
        a.nav,
        review.reviewId,
        rows,
        review.existing,
        usage,
        'Memory import is temporarily unavailable. Please try again.',
      ),
      503,
    );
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
    await createAssistantMemory(a.db, a.session.user_id, (/^[a-f0-9-]{36}$/i.test(f.request_id ?? '') ? f.request_id! : crypto.randomUUID()), { ...draft, source: 'manual' }, await identity(f));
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
