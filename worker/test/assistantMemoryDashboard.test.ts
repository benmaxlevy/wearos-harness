import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { sha256Hex } from '../src/auth';
import { createSession } from '../src/db';
import { getAssistantMemory, listAssistantMemories } from '../src/assistant-memory/repository';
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
    const url = `${base}/${m.memoryId}`;
    expect((await request(url, 'alice', { csrf_token: 'csrf-alice', content: 'x', version: 'bad' })).status).toBe(400);
    expect(await (await request(base, 'alice')).text()).toContain('&lt;script&gt;');
    expect(await (await request(base, 'bob')).text()).not.toContain('walnut');
    expect((await request(url, 'bob')).status).toBe(404);
    expect((await request(url, 'bob', { csrf_token: 'csrf-bob', version: '1', content: 'stolen' })).status).toBe(404);
    expect((await request(`${url}/pin`, 'alice', { csrf_token: 'csrf-alice', version: '1', core: '1' })).status).toBe(303);
    expect((await getAssistantMemory(db, 'alice', m.memoryId))?.core).toBe(true);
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
});
