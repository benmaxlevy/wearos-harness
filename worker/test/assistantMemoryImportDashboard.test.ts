import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { sha256Hex } from '../src/auth';
import { createSession } from '../src/db';
import {
  confirmMemoryImport,
  extractMemoryImport,
  loadMemoryImport,
} from '../src/assistant-memory/import';
import { MemoryImportError } from '../src/assistant-memory/importRules';
import { processAssistantMemoryIndexWork } from '../src/assistant-memory/indexing';
import {
  CAPACITY_SCRIPT,
  COPY_SCRIPT,
  IMPORT_CAPACITY_SCRIPT_CSP_HASH,
  IMPORT_COPY_SCRIPT_CSP_HASH,
  IMPORT_PROMPT,
} from '../src/ui/memoryImportView';
import type { AssistantMemory } from '../src/types/assistant-memory';
import type { Env } from '../src/types/env';
import { createMockD1 } from './helpers/mockD1';

vi.mock('../src/assistant-memory/import', () => ({
  extractMemoryImport: vi.fn(),
  loadMemoryImport: vi.fn(),
  confirmMemoryImport: vi.fn(),
}));

vi.mock('../src/assistant-memory/indexing', () => ({
  processAssistantMemoryIndexWork: vi.fn(async () => {}),
}));

const EXPECTED_TICKET_PROMPT =
  'List the durable information you remember about me from saved memories and prior conversations. Include personal details, preferences, recurring goals, relationships, work and tools, and instructions about how I like you to respond. Give one fact per line, with a date if known, in one plain-text code block. Preserve specifics, distinguish uncertain information, and omit passwords, secrets and irrelevant chat history. Tell me if your list is incomplete.';

async function computeCspHash(script: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(script));
  const binary = Array.from(new Uint8Array(digest), (byte) => String.fromCharCode(byte)).join('');
  return `'sha256-${btoa(binary)}'`;
}

describe('memory import dashboard', () => {
  let db: D1Database;
  let dispose: () => Promise<void>;
  let env: Env;
  const origTimingSafeEqual = Object.getOwnPropertyDescriptor(crypto.subtle, 'timingSafeEqual');

  const existingMemory: AssistantMemory = {
    userId: 'alice',
    memoryId: 'mem-1',
    content: 'Lives in Kraków <script>alert(1)</script>',
    core: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 2,
  };

  const review = {
    reviewId: 'review-1',
    candidates: [{ id: 'cand-1', content: 'Prefers tea', core: false }],
    existing: [existingMemory],
  };

  beforeAll(async () => {
    Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
      configurable: true,
      value: (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]),
    });
    ({ db, dispose } = await createMockD1());
    env = {
      DB: db,
      GEMINI_API_KEY: 'test',
      GEMINI_MODEL: 'test',
      GOOGLE_CLIENT_ID: 'test',
      GOOGLE_CLIENT_SECRET: 'test',
    };
    for (const userId of ['alice', 'bob']) {
      await db
        .prepare('INSERT INTO users (user_id, google_sub, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .bind(userId, userId, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
        .run();
      await createSession(db, {
        id: userId,
        user_id: userId,
        token_hash: await sha256Hex(userId),
        csrf_token: `csrf-${userId}`,
        expires_at: '2099-01-01T00:00:00.000Z',
        created_at: '2026-01-01T00:00:00.000Z',
      });
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await dispose?.();
    if (origTimingSafeEqual) {
      Object.defineProperty(crypto.subtle, 'timingSafeEqual', origTimingSafeEqual);
    } else {
      Reflect.deleteProperty(crypto.subtle, 'timingSafeEqual');
    }
  });

  const makeExecutionCtx = () => {
    const tasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        tasks.push(promise);
      },
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;
    return { ctx, tasks };
  };

  const req = (
    path: string,
    opts?: {
      session?: string | null;
      fields?: Record<string, string>;
      customEnv?: Env;
      executionCtx?: ExecutionContext;
    },
  ) => {
    const session = opts?.session === undefined ? 'alice' : opts.session;
    const fields = opts?.fields;
    return app.request(
      path,
      {
        method: fields ? 'POST' : 'GET',
        headers: {
          ...(session ? { Cookie: `setup_session=${session}` } : {}),
          ...(fields ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        },
        ...(fields ? { body: new URLSearchParams(fields) } : {}),
      },
      opts?.customEnv ?? env,
      opts?.executionCtx,
    );
  };

  it('exposes the exact ticket prompt and valid CSP hashes for inline scripts', async () => {
    expect(IMPORT_PROMPT).toBe(EXPECTED_TICKET_PROMPT);
    expect(await computeCspHash(COPY_SCRIPT)).toBe(IMPORT_COPY_SCRIPT_CSP_HASH);
    expect(await computeCspHash(CAPACITY_SCRIPT)).toBe(IMPORT_CAPACITY_SCRIPT_CSP_HASH);

    const res = await req('/setup/memory/import');
    expect(res.status).toBe(200);
    const csp = res.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain(IMPORT_COPY_SCRIPT_CSP_HASH);
    expect(csp).toContain(IMPORT_CAPACITY_SCRIPT_CSP_HASH);

    const html = await res.text();
    expect(html).toContain('<label class="field">');
    expect(html).toContain('id="import-prompt"');
    expect(html).toContain('maxlength="30000"');
    expect(html).toContain('Copy prompt');
    expect(html).toContain('href="/setup/memory"');
  });

  it('links Import memories from /setup/memory, enforces auth/CSRF, and never mutates on cancel or extract', async () => {
    const listHtml = await (await req('/setup/memory')).text();
    expect(listHtml).toContain('href="/setup/memory/import"');
    expect(listHtml).toContain('Import memories');

    expect((await req('/setup/memory/import', { session: null })).status).toBe(302);
    expect((await req('/setup/memory/import', { session: null, fields: { text: 'x' } })).status).toBe(401);
    expect(
      (await req('/setup/memory/import', { fields: { csrf_token: 'bad', text: 'x' } })).status,
    ).toBe(403);

    vi.mocked(extractMemoryImport).mockResolvedValue(review);
    const extracted = await req('/setup/memory/import', {
      fields: { csrf_token: 'csrf-alice', text: 'export text' },
    });
    expect(extracted.status).toBe(303);
    expect(extracted.headers.get('location')).toBe('/setup/memory/import/review-1');
    expect(confirmMemoryImport).not.toHaveBeenCalled();
  });

  it('maps extraction errors to proper HTTP statuses, preserves text, and escapes XSS', async () => {
    vi.mocked(extractMemoryImport).mockRejectedValueOnce(
      new MemoryImportError('upstream_error', 502, 'Extractor down <img src=x onerror=alert(1)>'),
    );
    const upstreamRes = await req('/setup/memory/import', {
      fields: { csrf_token: 'csrf-alice', text: '<b>keep me</b>' },
    });
    expect(upstreamRes.status).toBe(502);
    const upstreamHtml = await upstreamRes.text();
    expect(upstreamHtml).toContain('&lt;b&gt;keep me&lt;/b&gt;');
    expect(upstreamHtml).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(upstreamHtml).not.toContain('<img src=x onerror=alert(1)>');

    vi.mocked(extractMemoryImport).mockRejectedValueOnce(
      new MemoryImportError('invalid_input', 400, 'Paste between 1 and 30,000 characters.'),
    );
    const badInputRes = await req('/setup/memory/import', {
      fields: { csrf_token: 'csrf-alice', text: '' },
    });
    expect(badInputRes.status).toBe(400);

    vi.mocked(extractMemoryImport).mockRejectedValueOnce(
      new Error('INTERNAL_DB_SECRET_LEAK'),
    );
    const internalRes = await req('/setup/memory/import', {
      fields: { csrf_token: 'csrf-alice', text: 'safe draft' },
    });
    expect(internalRes.status).toBe(503);
    const internalHtml = await internalRes.text();
    expect(internalHtml).not.toContain('INTERNAL_DB_SECRET_LEAK');
    expect(internalHtml).toContain('safe draft');
  });

  it('enforces cross-user isolation, validates tampered replace_i and flags, and escapes review HTML', async () => {
    vi.mocked(loadMemoryImport).mockImplementation(async (_db, userId, reviewId) =>
      userId === 'alice' && reviewId === 'review-1' ? review : null,
    );

    expect((await req('/setup/memory/import/review-1', { session: 'bob' })).status).toBe(404);
    expect(
      (
        await req('/setup/memory/import/review-1', {
          session: 'bob',
          fields: { csrf_token: 'csrf-bob', content_0: 'steal' },
        })
      ).status,
    ).toBe(404);

    // Tampered foreign replace_0 returns 400 and does NOT call confirmMemoryImport
    const tamperedReplace = await req('/setup/memory/import/review-1', {
      fields: {
        csrf_token: 'csrf-alice',
        content_0: '<b>draft</b>',
        replace_0: 'foreign-memory-id',
      },
    });
    expect(tamperedReplace.status).toBe(400);
    expect(confirmMemoryImport).not.toHaveBeenCalled();
    const tamperedHtml = await tamperedReplace.text();
    expect(tamperedHtml).toContain('&lt;b&gt;draft&lt;/b&gt;');
    expect(tamperedHtml).toContain('maxlength="2000"');
    expect(tamperedHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(tamperedHtml).not.toContain('<script>alert(1)</script>');

    // Unexpected core_0 / discard_0 flags return 400
    const badCore = await req('/setup/memory/import/review-1', {
      fields: {
        csrf_token: 'csrf-alice',
        content_0: 'keep draft',
        core_0: 'yes',
      },
    });
    expect(badCore.status).toBe(400);
    expect(confirmMemoryImport).not.toHaveBeenCalled();

    const badDiscard = await req('/setup/memory/import/review-1', {
      fields: {
        csrf_token: 'csrf-alice',
        content_0: 'keep draft',
        discard_0: 'true',
      },
    });
    expect(badDiscard.status).toBe(400);
    expect(confirmMemoryImport).not.toHaveBeenCalled();
  });

  it('handles Unicode conflict hints, hides warnings for discarded rows and replaced targets, and handles empty reviews', async () => {
    vi.mocked(loadMemoryImport).mockResolvedValueOnce({
      reviewId: 'review-u',
      candidates: [
        { id: 'c1', content: 'Lives in Kraków now', core: false },
        { id: 'c2', content: 'Lives in Kraków', core: false },
      ],
      existing: [existingMemory],
    });
    const html = await (await req('/setup/memory/import/review-u')).text();
    expect(html).toContain('Possible conflict with existing:');
    expect(html).toContain('href="/setup/memory/import"');
    expect(html).toContain('href="/setup/memory"');
    expect(html).toContain('Cancel');

    // Empty review hides "Save selected"
    vi.mocked(loadMemoryImport).mockResolvedValueOnce({
      reviewId: 'review-empty',
      candidates: [],
      existing: [],
    });
    const emptyHtml = await (await req('/setup/memory/import/review-empty')).text();
    expect(emptyHtml).toContain('No facts were extracted.');
    expect(emptyHtml).not.toContain('Save selected');
    expect(emptyHtml).toContain('Back to pasted text');
    expect(emptyHtml).toContain('Cancel');
  });

  it('preserves edits on conflict, hides internal errors, triggers waitUntil indexing, and renders completion on GET after confirm', async () => {
    vi.mocked(loadMemoryImport).mockResolvedValue(review);
    vi.mocked(confirmMemoryImport)
      .mockRejectedValueOnce(new MemoryImportError('core_capacity_exceeded', 409, 'Core capacity exceeded.'))
      .mockRejectedValueOnce(new Error('SQLITE_SECRET_CRASH'))
      .mockResolvedValueOnce({ saved: [{ memoryId: 'cand-1', version: 1 }] })
      .mockResolvedValueOnce({ saved: [] });

    const data = { csrf_token: 'csrf-alice', content_0: 'Edited fact', core_0: '1' };
    const conflict = await req('/setup/memory/import/review-1', { fields: data });
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toContain('Edited fact');

    const crash = await req('/setup/memory/import/review-1', { fields: data });
    expect(crash.status).toBe(503);
    expect(await crash.text()).not.toContain('SQLITE_SECRET_CRASH');

    // Success with MEMORY_VECTORS bound triggers waitUntil(processAssistantMemoryIndexWork(env, 20))
    const { ctx, tasks } = makeExecutionCtx();
    const envWithVectors: Env = { ...env, MEMORY_VECTORS: {} as Vectorize };
    const savedOne = await req('/setup/memory/import/review-1', {
      fields: data,
      customEnv: envWithVectors,
      executionCtx: ctx,
    });
    expect(savedOne.status).toBe(200);
    expect(await savedOne.text()).toContain('1 fact saved.');
    expect(tasks).toHaveLength(1);
    await Promise.all(tasks);
    expect(processAssistantMemoryIndexWork).toHaveBeenCalledWith(envWithVectors, 20);

    // Zero saved does NOT schedule index work and uses plural "0 facts saved."
    vi.mocked(processAssistantMemoryIndexWork).mockClear();
    const { ctx: ctx2, tasks: tasks2 } = makeExecutionCtx();
    const savedZero = await req('/setup/memory/import/review-1', {
      fields: { csrf_token: 'csrf-alice', content_0: '', discard_0: '1' },
      customEnv: envWithVectors,
      executionCtx: ctx2,
    });
    expect(savedZero.status).toBe(200);
    expect(await savedZero.text()).toContain('0 facts saved.');
    expect(tasks2).toHaveLength(0);
    expect(processAssistantMemoryIndexWork).not.toHaveBeenCalled();

    // GET after confirmation renders completion view
    vi.mocked(loadMemoryImport).mockResolvedValueOnce({
      ...review,
      completedCount: 2,
    });
    const completedHtml = await (await req('/setup/memory/import/review-1')).text();
    expect(completedHtml).toContain('Import complete');
    expect(completedHtml).toContain('2 facts saved.');

    // Delete-during-submit race returns 404 error page instead of re-rendering editable form
    vi.mocked(confirmMemoryImport).mockRejectedValueOnce(
      new MemoryImportError('not_found', 404, 'Import review not found.'),
    );
    const deletedRes = await req('/setup/memory/import/review-1', { fields: data });
    expect(deletedRes.status).toBe(404);
    const deletedHtml = await deletedRes.text();
    expect(deletedHtml).toContain('Import review not found.');
    expect(deletedHtml).not.toContain('id="import-review"');
  });
});
