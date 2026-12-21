import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { sha256Hex } from '../src/auth';
import { createSession } from '../src/db';
import { createAssistantMemory, getAssistantMemory, listAssistantMemories } from '../src/assistant-memory/repository';
import { renderMemorySourceBadge } from '../src/ui/assistantMemoryView';
import { SHARED_STYLES } from '../src/ui/styles';
import type { Env } from '../src/types/env';
import { createMockD1 } from './helpers/mockD1';
describe('assistant memory dashboard', () => {
  let db: D1Database, dispose: () => Promise<void>, env: Env;
  const orig = Object.getOwnPropertyDescriptor(crypto.subtle, 'timingSafeEqual');
  beforeAll(async () => {
    Object.defineProperty(crypto.subtle, 'timingSafeEqual', { configurable: true, value: (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]) });
    ({ db, dispose } = await createMockD1());
    env = { DB: db, GEMINI_API_KEY: 'test', GEMINI_MODEL: 'test', GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'test' };
    for(const u of ['alice', 'bob']) {
      await db.prepare('INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)').bind(u, u, '2026-01-01', '2026-01-01').run();
      await createSession(db, { id: u, user_id: u, token_hash: await sha256Hex(u), csrf_token: `csrf-${u}`, expires_at: '2099-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z' });
    }
  });
  afterAll(async () => {
    await dispose?.();
    if(orig)
      Object.defineProperty(crypto.subtle, 'timingSafeEqual', orig);
    else
      Reflect.deleteProperty(crypto.subtle, 'timingSafeEqual');
  });
  const request = (path: string, user?: string, fields?: Record<string, string>) => app.request(path, { method: fields ? 'POST' : 'GET', headers: { ...(user ? { Cookie: `setup_session=${user}` } : {}), ...(fields ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, ...(fields ? { body: new URLSearchParams(fields) } : {}) }, env);
  it('protects access, escapes content, preserves stale drafts, enforces capacity and deletes', async () => {
    const base = '/setup/memory';
    expect((await request(base)).status).toBe(302);
    expect((await request(`${base}/new`, undefined, { content: 'x' })).status).toBe(401);
    expect((await request(`${base}/new`, 'alice', { csrf_token: 'bad', content: 'x' })).status).toBe(403);
    expect((await request(`${base}/new`, 'alice', { csrf_token: 'csrf-alice', content: 'x', request_id: 'bad' })).status).toBe(400);
    expect((await request(`${base}/new`, 'alice', { csrf_token: 'csrf-alice', content: 'x', core: 'bad' })).status).toBe(400);
    expect((await request(`${base}/new`, 'alice', { csrf_token: 'csrf-alice', content: '<script>alert(1)</script> walnut' })).status).toBe(303);
    const m = (await listAssistantMemories(db, 'alice'))[0]!;
    expect(m.source).toBe('manual');
    const url = `${base}/${m.memoryId}`;
    expect((await request(url, 'alice', { csrf_token: 'csrf-alice', content: 'x', version: 'bad' })).status).toBe(400);
    const listHtml = await (await request(base, 'alice')).text();
    expect(listHtml).toContain('&lt;script&gt;');
    expect(listHtml).toContain('memory-source-manual');
    expect(listHtml).toContain('>Manual</span>');
    expect(await (await request(base, 'bob')).text()).not.toContain('walnut');
    expect((await request(url, 'bob')).status).toBe(404);
    expect((await request(url, 'bob', { csrf_token: 'csrf-bob', version: '1', content: 'stolen' })).status).toBe(404);
    expect((await request(`${url}/pin`, 'alice', { csrf_token: 'csrf-alice', version: '1', core: '1' })).status).toBe(303);
    expect((await getAssistantMemory(db, 'alice', m.memoryId))?.core).toBe(true);
    expect((await getAssistantMemory(db, 'alice', m.memoryId))?.source).toBe('manual');
    const stale = await request(url, 'alice', { csrf_token: 'csrf-alice', version: '1', content: 'preserved draft' });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain('preserved draft');
    const capacity = await request(`${base}/new`, 'alice', { csrf_token: 'csrf-alice', content: 'a'.repeat(1500), core: '1' });
    expect(capacity.status).toBe(400);
    expect(await capacity.text()).toContain('shorten or unpin');
    expect(await (await request(`${base}?q=walnut`, 'alice')).text()).toContain('walnut');
    expect((await request(`${url}/delete`, 'alice', { csrf_token: 'csrf-alice', version: '1' })).status).toBe(409);
    const deletion = { csrf_token: 'csrf-alice', version: '2', request_id: crypto.randomUUID() };
    expect((await request(`${url}/delete`, 'alice', deletion)).status).toBe(303);
    expect((await request(`${url}/delete`, 'alice', deletion)).status).toBe(303);
    expect(await getAssistantMemory(db, 'alice', m.memoryId)).toBeNull();
  });
  it('renders source provenance badges on cards, search results, and detail views while omitting null legacy rows', async () => {
    const base = '/setup/memory';
    const emptyHtml = await (await request(base, 'bob')).text();
    expect(emptyHtml).toContain('saved automatically in the background');

    const seeds: { id: string; content: string; source?: 'manual' | 'import' | 'explicit' | 'auto' }[] = [
      { id: 'src-auto', content: 'quartz auto fact', source: 'auto' },
      { id: 'src-explicit', content: 'quartz explicit fact', source: 'explicit' },
      { id: 'src-import', content: 'quartz import fact', source: 'import' },
      { id: 'src-manual', content: 'quartz manual fact', source: 'manual' },
      { id: 'src-legacy', content: 'quartz legacy fact' },
    ];
    for (const s of seeds) {
      await createAssistantMemory(
        db,
        'bob',
        s.id,
        { content: s.content, core: false, ...(s.source ? { source: s.source } : {}) },
        { clientCaptureId: `cap-${s.id}`, stepKey: 's1', fingerprint: `fp-${s.id}` },
      );
    }

    const expectedBadges = [
      ['src-auto', 'memory-source-auto', 'Auto'],
      ['src-explicit', 'memory-source-explicit', 'Explicit'],
      ['src-import', 'memory-source-import', 'Imported'],
      ['src-manual', 'memory-source-manual', 'Manual'],
    ] as const;

    for (const pageUrl of [base, `${base}?q=quartz`]) {
      const html = await (await request(pageUrl, 'bob')).text();
      for (const [, cls, label] of expectedBadges) {
        expect(html).toContain(`<span class="badge`);
        expect(html).toContain(`${cls}">${label}</span>`);
      }
      const legacyCard = html.split('<article').find((chunk) => chunk.includes('quartz legacy fact')) ?? '';
      expect(legacyCard).toContain('quartz legacy fact');
      expect(legacyCard).not.toContain('memory-source-badge');
    }

    for (const [id, cls, label] of expectedBadges) {
      const detail = await (await request(`${base}/${id}`, 'bob')).text();
      expect(detail).toContain(`${cls}">${label}</span>`);
    }
    const legacyDetail = await (await request(`${base}/src-legacy`, 'bob')).text();
    const legacyDetailMain = legacyDetail.split('<main')[1] ?? '';
    expect(legacyDetailMain).toContain('quartz legacy fact');
    expect(legacyDetailMain).not.toContain('memory-source-badge');

    expect((await request(`${base}/src-auto/pin`, 'bob', { csrf_token: 'csrf-bob', version: '1', core: '1' })).status).toBe(303);
    expect((await getAssistantMemory(db, 'bob', 'src-auto'))?.source).toBe('auto');

    expect(renderMemorySourceBadge(undefined)).toBe('');
    expect(renderMemorySourceBadge(null)).toBe('');
    expect(renderMemorySourceBadge('<script>' as never)).toBe('');
    expect(SHARED_STYLES).toContain('.memory-source-badge');
    expect(SHARED_STYLES).toContain('.assistant-memory-card-footer');
    expect(SHARED_STYLES).toContain('.assistant-memory-meta');
    expect(SHARED_STYLES).toMatch(/@media \(max-width: 680px\)[\s\S]*\.assistant-memory-card-footer/);
  });
});
