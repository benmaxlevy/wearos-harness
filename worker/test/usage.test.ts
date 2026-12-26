import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { sha256Hex } from '../src/auth';
import { deleteConversation, getConversation, saveHistoryTurn } from '../src/history';
import {
  addDaysToDateKey,
  decodeRecentCursor,
  decodeTokensCursor,
  encodeRecentCursor,
  encodeTokensCursor,
  localDateStartUtcMs,
} from '../src/usage';
import type {
  ConversationDetail,
  ConversationSummaryRow,
  TokenUsageSummary,
  UsageResponse,
} from '../src/types/history';
import type { Env } from '../src/types/env';
import { createMockD1, resetMockD1 } from './helpers/mockD1';

async function insertUserAndDevice(db: D1Database, userId: string, token: string): Promise<void> {
  await db
    .prepare(`INSERT INTO users(user_id, google_sub, created_at, updated_at) VALUES(?, ?, ?, ?)`)
    .bind(userId, userId, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    .run();
  await db
    .prepare(`INSERT INTO devices(id, user_id, label, token_hash, created_at) VALUES(?, ?, ?, ?, ?)`)
    .bind(`dev-${userId}`, userId, 'watch', await sha256Hex(token), '2026-01-01T00:00:00.000Z')
    .run();
}

async function seedTurn(
  db: D1Database,
  opts: {
    userId: string;
    captureId: string;
    previousCaptureId?: string;
    createdAt: string;
    promptTokens: number | null;
    outputTokens: number | null;
    question?: string;
    answer?: string | null;
    searchUsed?: boolean;
    searchSourceCount?: number;
  },
): Promise<void> {
  const conversationId = await saveHistoryTurn(db, {
    userId: opts.userId,
    clientCaptureId: opts.captureId,
    previousClientCaptureId: opts.previousCaptureId,
    question: opts.question ?? `Q ${opts.captureId}`,
    answer: opts.answer === undefined ? `A ${opts.captureId}` : opts.answer ?? undefined,
    createdAt: opts.createdAt,
    actions: [],
    searchUsed: opts.searchUsed,
    searchSourceCount: opts.searchSourceCount,
  });
  if (!conversationId) {
    throw new Error(`Failed to seed turn ${opts.captureId}`);
  }
  await db
    .prepare(
      `UPDATE conversation_turns SET prompt_tokens = ?, output_tokens = ? WHERE user_id = ? AND client_capture_id = ?`,
    )
    .bind(opts.promptTokens, opts.outputTokens, opts.userId, opts.captureId)
    .run();
}

function authReq(path: string, token = 'tok-alice'): Request {
  return new Request(`https://example.test${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

function wrapDbSpy(db: D1Database): { db: D1Database; queries: { sql: string; binds: unknown[] }[] } {
  const queries: { sql: string; binds: unknown[] }[] = [];
  const wrapPrepareTarget = <T extends { prepare: D1Database['prepare'] }>(target: T): T =>
    new Proxy(target, {
      get(obj, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const stmt = obj.prepare(sql);
            return new Proxy(stmt, {
              get(sTarget, sProp) {
                if (sProp === 'bind') {
                  return (...args: unknown[]) => {
                    queries.push({ sql, binds: args });
                    return sTarget.bind(...args);
                  };
                }
                const val = Reflect.get(sTarget, sProp, sTarget);
                return typeof val === 'function' ? val.bind(sTarget) : val;
              },
            });
          };
        }
        if (prop === 'withSession') {
          return (constraint?: string) => {
            const session = (obj as unknown as D1Database).withSession(constraint);
            return wrapPrepareTarget(session);
          };
        }
        const val = Reflect.get(obj, prop, obj);
        return typeof val === 'function' ? val.bind(obj) : val;
      },
    });
  return { db: wrapPrepareTarget(db), queries };
}

describe('WKR-075 conversation and daily usage APIs', () => {
  let db: D1Database;
  let dispose: () => Promise<void>;
  let env: Env;

  beforeAll(async () => {
    ({ db, dispose } = await createMockD1());
    env = {
      DB: db,
      GEMINI_MODEL: 'test',
      GEMINI_API_KEY: 'key',
      GOOGLE_CLIENT_ID: 'cid',
      GOOGLE_CLIENT_SECRET: 'csecret',
    };
  });

  afterAll(async () => {
    await dispose?.();
  });

  beforeEach(async () => {
    await resetMockD1(db);
    await insertUserAndDevice(db, 'alice', 'tok-alice');
    await insertUserAndDevice(db, 'bob', 'tok-bob');
  });

  describe('summary contract & detail endpoint', () => {
    it('computes flat summaries accurately for legacy nulls, explicit zeros, and mixed coverage', async () => {
      // Legacy unknown conversation
      await seedTurn(db, {
        userId: 'alice',
        captureId: 'c-null',
        createdAt: '2026-03-01T10:00:00.000Z',
        promptTokens: null,
        outputTokens: null,
      });
      await seedTurn(db, {
        userId: 'alice',
        captureId: 'c-null-2',
        previousCaptureId: 'c-null',
        createdAt: '2026-03-01T10:05:00.000Z',
        promptTokens: null,
        outputTokens: null,
      });

      // Explicit zero conversation (0 is known!)
      await seedTurn(db, {
        userId: 'alice',
        captureId: 'c-zero',
        createdAt: '2026-03-02T10:00:00.000Z',
        promptTokens: 0,
        outputTokens: 0,
      });

      // Input-only conversation (post-WKR-008 legacy)
      await seedTurn(db, {
        userId: 'alice',
        captureId: 'c-in-only',
        createdAt: '2026-03-03T10:00:00.000Z',
        promptTokens: 120,
        outputTokens: null,
      });
      await seedTurn(db, {
        userId: 'alice',
        captureId: 'c-in-only-2',
        previousCaptureId: 'c-in-only',
        createdAt: '2026-03-03T10:01:00.000Z',
        promptTokens: 30,
        outputTokens: null,
      });

      // Output-only conversation
      await seedTurn(db, {
        userId: 'alice',
        captureId: 'c-out-only',
        createdAt: '2026-03-04T10:00:00.000Z',
        promptTokens: null,
        outputTokens: 45,
      });

      // Mixed coverage conversation
      await seedTurn(db, {
        userId: 'alice',
        captureId: 'c-mixed',
        createdAt: '2026-03-05T10:00:00.000Z',
        promptTokens: null,
        outputTokens: null,
        searchUsed: true,
        searchSourceCount: 2,
      });
      await seedTurn(db, {
        userId: 'alice',
        captureId: 'c-mixed-2',
        previousCaptureId: 'c-mixed',
        createdAt: '2026-03-05T10:01:00.000Z',
        promptTokens: 100,
        outputTokens: null,
      });
      await seedTurn(db, {
        userId: 'alice',
        captureId: 'c-mixed-3',
        previousCaptureId: 'c-mixed-2',
        createdAt: '2026-03-05T10:02:00.000Z',
        promptTokens: 0,
        outputTokens: 50,
      });

      // Zero-turn live conversation row
      await db
        .prepare(
          `INSERT INTO conversations(conversation_id, user_id, title, created_at, updated_at) VALUES(?, ?, ?, ?, ?)`,
        )
        .bind('c-empty', 'alice', 'Empty', '2026-03-06T10:00:00.000Z', '2026-03-06T10:00:00.000Z')
        .run();

      const listRes = await app.request(authReq('/v1/conversations'), {}, env);
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        conversations: ConversationSummaryRow[];
        next_cursor: string | null;
      };
      expect(listBody.next_cursor).toBeNull();
      const byId = new Map(listBody.conversations.map((c) => [c.conversation_id, c]));

      expect(byId.get('c-null')).toMatchObject({
        input_tokens: null,
        output_tokens: null,
        total_tokens: null,
        turn_count: 2,
        input_turn_count: 0,
        output_turn_count: 0,
      });
      expect(byId.get('c-zero')).toMatchObject({
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        turn_count: 1,
        input_turn_count: 1,
        output_turn_count: 1,
      });
      expect(byId.get('c-in-only')).toMatchObject({
        input_tokens: 150,
        output_tokens: null,
        total_tokens: 150,
        turn_count: 2,
        input_turn_count: 2,
        output_turn_count: 0,
      });
      expect(byId.get('c-out-only')).toMatchObject({
        input_tokens: null,
        output_tokens: 45,
        total_tokens: 45,
        turn_count: 1,
        input_turn_count: 0,
        output_turn_count: 1,
      });
      expect(byId.get('c-mixed')).toMatchObject({
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: 150,
        turn_count: 3,
        input_turn_count: 2,
        output_turn_count: 1,
      });
      expect(byId.get('c-empty')).toMatchObject({
        input_tokens: null,
        output_tokens: null,
        total_tokens: null,
        turn_count: 0,
        input_turn_count: 0,
        output_turn_count: 0,
      });

      // Verify detail matches list flat fields and maps prompt_tokens -> input_tokens on turns
      const detailRes = await app.request(authReq('/v1/conversations/c-mixed'), {}, env);
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as ConversationDetail;
      expect(detail).toMatchObject(byId.get('c-mixed')!);
      expect(detail.turns.map((t) => ({ id: t.client_capture_id, i: t.input_tokens, o: t.output_tokens }))).toEqual([
        { id: 'c-mixed', i: null, o: null },
        { id: 'c-mixed-2', i: 100, o: null },
        { id: 'c-mixed-3', i: 0, o: 50 },
      ]);
      expect(detail.turns[0]).toMatchObject({ search_used: true, search_source_count: 2 });
      expect('prompt_tokens' in detail.turns[0]!).toBe(false);
    });

    it('keeps list and detail totals in agreement after background extraction adds tokens', async () => {
      await seedTurn(db, {
        userId: 'alice',
        captureId: 'bg-conv',
        createdAt: '2026-04-01T12:00:00.000Z',
        promptTokens: 100,
        outputTokens: 25,
      });
      // Simulate guarded background extraction token update
      await db
        .prepare(
          `UPDATE conversation_turns
           SET prompt_tokens = COALESCE(prompt_tokens, 0) + 40,
               output_tokens = COALESCE(output_tokens, 0) + 15
           WHERE user_id = ? AND client_capture_id = ?`,
        )
        .bind('alice', 'bg-conv')
        .run();

      const listBody = (await (await app.request(authReq('/v1/conversations'), {}, env)).json()) as {
        conversations: ConversationSummaryRow[];
      };
      const detail = (await (await app.request(authReq('/v1/conversations/bg-conv'), {}, env)).json()) as ConversationDetail;
      expect(listBody.conversations[0]).toMatchObject({
        conversation_id: 'bg-conv',
        input_tokens: 140,
        output_tokens: 40,
        total_tokens: 180,
        turn_count: 1,
        input_turn_count: 1,
        output_turn_count: 1,
      });
      expect(detail).toMatchObject(listBody.conversations[0]!);
      expect(detail.turns[0]).toMatchObject({ input_tokens: 140, output_tokens: 40 });
    });
  });

  describe('conversation list sorting, pagination, and cursor validation', () => {
    it('preserves recent cursor format and aggregates only the requested page', async () => {
      for (let i = 1; i <= 5; i++) {
        await seedTurn(db, {
          userId: 'alice',
          captureId: `rec-${i}`,
          createdAt: `2026-05-0${i}T10:00:00.000Z`,
          promptTokens: i * 10,
          outputTokens: i,
        });
      }

      const spy = wrapDbSpy(db);
      const spyEnv = { ...env, DB: spy.db };
      const res1 = await app.request(authReq('/v1/conversations?limit=2'), {}, spyEnv);
      expect(res1.status).toBe(200);
      const page1 = (await res1.json()) as {
        conversations: ConversationSummaryRow[];
        next_cursor: string | null;
      };
      expect(page1.conversations.map((c) => c.conversation_id)).toEqual(['rec-5', 'rec-4']);
      expect(page1.next_cursor).toBeTruthy();

      // Exact legacy recent cursor format: base64url(JSON([updated_at, conversation_id]))
      expect(page1.next_cursor).toBe(
        encodeRecentCursor({
          updated_at: '2026-05-04T10:00:00.000Z',
          conversation_id: 'rec-4',
        }),
      );
      expect(decodeRecentCursor(page1.next_cursor!)).toEqual({
        sort: 'recent',
        updated_at: '2026-05-04T10:00:00.000Z',
        conversation_id: 'rec-4',
      });

      // Exactly 2 history SQL queries (page + single batched GROUP BY), aggregating only page IDs
      const historyQueries = spy.queries.filter(
        (q) => q.sql.includes('conversations') || q.sql.includes('conversation_turns'),
      );
      expect(historyQueries).toHaveLength(2);
      expect(historyQueries[1]!.sql).toContain('GROUP BY t.conversation_id');
      expect(JSON.parse(String(historyQueries[1]!.binds[2]))).toEqual(['rec-5', 'rec-4']);

      const res2 = await app.request(
        authReq(`/v1/conversations?limit=2&cursor=${encodeURIComponent(page1.next_cursor!)}`),
        {},
        env,
      );
      expect(res2.status).toBe(200);
      const page2 = (await res2.json()) as {
        conversations: ConversationSummaryRow[];
        next_cursor: string | null;
      };
      expect(page2.conversations.map((c) => c.conversation_id)).toEqual(['rec-3', 'rec-2']);
      expect(page2.next_cursor).toBeTruthy();

      const res3 = await app.request(
        authReq(`/v1/conversations?sort=recent&limit=2&cursor=${encodeURIComponent(page2.next_cursor!)}`),
        {},
        env,
      );
      const page3 = (await res3.json()) as {
        conversations: ConversationSummaryRow[];
        next_cursor: string | null;
      };
      expect(page3.conversations.map((c) => c.conversation_id)).toEqual(['rec-1']);
      expect(page3.next_cursor).toBeNull();
    });

    it('ranks sort=tokens by total desc, nulls last, with updated_at and conversation_id tie breaks across pages', async () => {
      // Ranks expected:
      // 1. hi (300)
      // 2. tie-b (100, 2026-05-05)
      // 3. tie-a-2 (100, 2026-05-04, id 'tie-a-2')
      // 4. tie-a-1 (100, 2026-05-04, id 'tie-a-1')
      // 5. zero-new (0, 2026-05-03)
      // 6. zero-old (0, 2026-05-01)
      // 7. null-new (null, 2026-05-06)
      // 8. null-old-2 (null, 2026-05-02, id 'null-old-2')
      // 9. null-old-1 (null, 2026-05-02, id 'null-old-1')
      // 10. empty-zero-turn (null, 2026-05-01T12:00, 0 turns)
      const rows: { id: string; at: string; p: number | null; o: number | null }[] = [
        { id: 'hi', at: '2026-05-01T00:00:00.000Z', p: 250, o: 50 },
        { id: 'tie-b', at: '2026-05-05T00:00:00.000Z', p: 100, o: null },
        { id: 'tie-a-1', at: '2026-05-04T00:00:00.000Z', p: 60, o: 40 },
        { id: 'tie-a-2', at: '2026-05-04T00:00:00.000Z', p: null, o: 100 },
        { id: 'zero-new', at: '2026-05-03T00:00:00.000Z', p: 0, o: 0 },
        { id: 'zero-old', at: '2026-05-01T00:00:00.000Z', p: 0, o: null },
        { id: 'null-new', at: '2026-05-06T00:00:00.000Z', p: null, o: null },
        { id: 'null-old-1', at: '2026-05-02T00:00:00.000Z', p: null, o: null },
        { id: 'null-old-2', at: '2026-05-02T00:00:00.000Z', p: null, o: null },
      ];
      for (const row of rows) {
        await seedTurn(db, {
          userId: 'alice',
          captureId: row.id,
          createdAt: row.at,
          promptTokens: row.p,
          outputTokens: row.o,
        });
      }
      // 0-turn live conversation must land in the null group ordered by updated_at desc
      await db
        .prepare(
          `INSERT INTO conversations(conversation_id, user_id, title, created_at, updated_at) VALUES(?, ?, ?, ?, ?)`,
        )
        .bind('empty-zero-turn', 'alice', 'Empty', '2026-05-01T12:00:00.000Z', '2026-05-01T12:00:00.000Z')
        .run();
      // Bob's giant conversation must not leak
      await seedTurn(db, {
        userId: 'bob',
        captureId: 'bob-huge',
        createdAt: '2026-05-10T00:00:00.000Z',
        promptTokens: 99999,
        outputTokens: 99999,
      });
      // Alice's deleted conversation must not appear
      await seedTurn(db, {
        userId: 'alice',
        captureId: 'alice-deleted',
        createdAt: '2026-05-10T00:00:00.000Z',
        promptTokens: 88888,
        outputTokens: 88888,
      });
      await deleteConversation(db, 'alice', 'alice-deleted', '2026-05-11T00:00:00.000Z');

      // Paginate through with limit=2 across ties, 0, and null boundary
      const collected: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const qs = new URLSearchParams({ sort: 'tokens', limit: '2' });
        if (cursor) qs.set('cursor', cursor);
        const res = await app.request(authReq(`/v1/conversations?${qs}`), {}, env);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          conversations: ConversationSummaryRow[];
          next_cursor: string | null;
        };
        collected.push(...body.conversations.map((c) => c.conversation_id));
        cursor = body.next_cursor;
        pages += 1;
      } while (cursor && pages < 10);

      expect(collected).toEqual([
        'hi',
        'tie-b',
        'tie-a-2',
        'tie-a-1',
        'zero-new',
        'zero-old',
        'null-new',
        'null-old-2',
        'null-old-1',
        'empty-zero-turn',
      ]);
      expect(pages).toBe(5);
    });

    it('rejects invalid sort, limit, malformed cursors, and cross-sort cursors with 400', async () => {
      const recentCursor = encodeRecentCursor({
        updated_at: '2026-05-01T00:00:00.000Z',
        conversation_id: 'c1',
      });
      const tokensCursor = encodeTokensCursor({
        total_tokens: 100,
        updated_at: '2026-05-01T00:00:00.000Z',
        conversation_id: 'c1',
      });

      const badUrls = [
        '/v1/conversations?sort=invalid',
        '/v1/conversations?limit=0',
        '/v1/conversations?limit=101',
        '/v1/conversations?limit=1.5',
        '/v1/conversations?cursor=not-valid-base64!!!',
        `/v1/conversations?sort=recent&cursor=${encodeURIComponent(tokensCursor)}`,
        `/v1/conversations?cursor=${encodeURIComponent(tokensCursor)}`,
        `/v1/conversations?sort=tokens&cursor=${encodeURIComponent(recentCursor)}`,
      ];
      for (const url of badUrls) {
        const res = await app.request(authReq(url), {}, env);
        expect(res.status, `Expected 400 for ${url}`).toBe(400);
      }

      // Invalid token cursor payloads
      expect(decodeTokensCursor(btoa(JSON.stringify(['tokens', -1, '2026-05-01T00:00:00.000Z', 'c1'])))).toBeNull();
      expect(decodeTokensCursor(btoa(JSON.stringify(['tokens', 1.5, '2026-05-01T00:00:00.000Z', 'c1'])))).toBeNull();
      expect(decodeTokensCursor(btoa(JSON.stringify(['tokens', '10', '2026-05-01T00:00:00.000Z', 'c1'])))).toBeNull();
      expect(decodeTokensCursor(btoa(JSON.stringify(['other', 10, '2026-05-01T00:00:00.000Z', 'c1'])))).toBeNull();
      expect(decodeTokensCursor(btoa(JSON.stringify(['tokens', null, 'bad-date', 'c1'])))).toBeNull();
      expect(decodeTokensCursor(btoa(JSON.stringify(['tokens', null, '2026-05-01T00:00:00.000Z', ''])))).toBeNull();
    });

    it('supports limit=100 without hitting D1 parameter limits', async () => {
      await db.batch(
        Array.from({ length: 100 }, (_, i) =>
          db
            .prepare(
              `INSERT INTO conversations(conversation_id, user_id, title, created_at, updated_at) VALUES(?, ?, ?, ?, ?)`,
            )
            .bind(
              `bulk-${String(i).padStart(3, '0')}`,
              'alice',
              `Bulk ${i}`,
              `2026-06-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
              `2026-06-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
            ),
        ),
      );
      await db
        .prepare(
          `INSERT INTO conversation_turns(user_id, client_capture_id, conversation_id, question, answer, created_at, actions_json, prompt_tokens, output_tokens)
           VALUES('alice', 'bulk-t-000', 'bulk-000', 'q', 'a', '2026-06-01T00:00:00.000Z', '[]', 7, 3)`,
        )
        .run();

      const res = await app.request(authReq('/v1/conversations?limit=100'), {}, env);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        conversations: ConversationSummaryRow[];
        next_cursor: string | null;
      };
      expect(body.conversations).toHaveLength(100);
      expect(body.next_cursor).toBeNull();
      const target = body.conversations.find((c) => c.conversation_id === 'bulk-000');
      expect(target).toMatchObject({ input_tokens: 7, output_tokens: 3, total_tokens: 10, turn_count: 1 });
    });
  });

  describe('GET /v1/usage validation & DST boundaries', () => {
    it('requires authentication and validates date ranges, time_zone, group_by, bucket_start, limit, and cursor', async () => {
      // Unauthenticated
      expect((await app.request('https://example.test/v1/usage?start=2026-03-01&end=2026-03-01', {}, env)).status).toBe(
        401,
      );

      const recentCursor = encodeRecentCursor({
        updated_at: '2026-03-01T00:00:00.000Z',
        conversation_id: 'c1',
      });
      const badUrls = [
        '/v1/usage',
        '/v1/usage?start=2026-03-01',
        '/v1/usage?end=2026-03-01',
        '/v1/usage?start=2026-02-30&end=2026-03-01',
        '/v1/usage?start=2026-02-29&end=2026-03-01',
        '/v1/usage?start=2026-13-01&end=2026-13-02',
        '/v1/usage?start=2026-3-1&end=2026-03-02',
        '/v1/usage?start=2026-03-01%20&end=2026-03-02',
        '/v1/usage?start=2026-03-01&end=2026-03-02%20',
        '/v1/usage?start=9999-12-30&end=9999-12-31',
        '/v1/usage?start=2026-03-05&end=2026-03-04',
        '/v1/usage?start=2024-01-01&end=2025-01-01', // 367 days
        '/v1/usage?start=2026-03-01&end=2026-03-02&time_zone=Mars/Olympus',
        '/v1/usage?start=2026-03-01&end=2026-03-02&time_zone=%2B05:30',
        '/v1/usage?start=2026-03-01&end=2026-03-02&time_zone=-04:00',
        '/v1/usage?start=2026-03-01&end=2026-03-02&time_zone=UTC%20',
        '/v1/usage?start=2026-03-01&end=2026-03-02&time_zone=',
        '/v1/usage?start=2026-03-01&end=2026-03-02&group_by=month',
        '/v1/usage?start=2026-03-01&end=2026-03-02&bucket_start=2026-03-03',
        '/v1/usage?start=2026-03-04&end=2026-03-17&group_by=week&bucket_start=2026-03-05', // inside bucket, not start
        '/v1/usage?start=2026-03-04&end=2026-03-17&group_by=week&bucket_start=2026-03-02', // unclipped Monday
        '/v1/usage?start=2026-03-01&end=2026-03-02&limit=0',
        '/v1/usage?start=2026-03-01&end=2026-03-02&limit=101',
        '/v1/usage?start=2026-03-01&end=2026-03-02&limit=abc',
        '/v1/usage?start=2026-03-01&end=2026-03-02&limit=10abc',
        '/v1/usage?start=2026-03-01&end=2026-03-02&cursor=abc', // cursor without bucket_start
        `/v1/usage?start=2026-03-01&end=2026-03-02&bucket_start=2026-03-01&cursor=${encodeURIComponent(recentCursor)}`,
      ];
      for (const url of badUrls) {
        const res = await app.request(authReq(url), {}, env);
        expect(res.status, `Expected 400 for ${url}`).toBe(400);
      }

      // Exact 366-day leap-year range is allowed
      const leapRes = await app.request(authReq('/v1/usage?start=2024-01-01&end=2024-12-31'), {}, env);
      expect(leapRes.status).toBe(200);
      const leapBody = (await leapRes.json()) as UsageResponse;
      expect(leapBody.time_zone).toBe('UTC');
      expect(leapBody.group_by).toBe('day');
      expect(leapBody.buckets).toHaveLength(366);
      expect(leapBody.summary).toEqual({
        input_tokens: null,
        output_tokens: null,
        total_tokens: null,
        turn_count: 0,
        input_turn_count: 0,
        output_turn_count: 0,
      });
      expect('conversations' in leapBody).toBe(false);
      expect('next_cursor' in leapBody).toBe(false);

      // Canonicalizes IANA time_zone casing in effective filters
      const tzRes = await app.request(
        authReq('/v1/usage?start=2026-03-01&end=2026-03-01&time_zone=america/new_york'),
        {},
        env,
      );
      expect(tzRes.status).toBe(200);
      expect(((await tzRes.json()) as UsageResponse).time_zone).toBe('America/New_York');
    });

    it('resolves exact local midnight boundaries across DST transitions in multiple time zones', () => {
      // America/New_York spring-forward: 2026-03-08 is 23 hours long (EST -> EDT)
      const nySpringStart = localDateStartUtcMs('2026-03-08', 'America/New_York');
      const nySpringEnd = localDateStartUtcMs('2026-03-09', 'America/New_York');
      expect(new Date(nySpringStart).toISOString()).toBe('2026-03-08T05:00:00.000Z');
      expect(new Date(nySpringEnd).toISOString()).toBe('2026-03-09T04:00:00.000Z');
      expect((nySpringEnd - nySpringStart) / 3_600_000).toBe(23);

      // America/New_York fall-back: 2026-11-01 is 25 hours long (EDT -> EST)
      const nyFallStart = localDateStartUtcMs('2026-11-01', 'America/New_York');
      const nyFallEnd = localDateStartUtcMs('2026-11-02', 'America/New_York');
      expect(new Date(nyFallStart).toISOString()).toBe('2026-11-01T04:00:00.000Z');
      expect(new Date(nyFallEnd).toISOString()).toBe('2026-11-02T05:00:00.000Z');
      expect((nyFallEnd - nyFallStart) / 3_600_000).toBe(25);

      // America/Havana spring-forward AT midnight (00:00 does not exist; day begins at 01:00 CDT = 05:00Z)
      const havanaSpring = localDateStartUtcMs('2026-03-08', 'America/Havana');
      expect(new Date(havanaSpring).toISOString()).toBe('2026-03-08T05:00:00.000Z');
      // America/Havana fall-back AT midnight (first 00:00 CDT = 04:00Z)
      const havanaFall = localDateStartUtcMs('2026-11-01', 'America/Havana');
      expect(new Date(havanaFall).toISOString()).toBe('2026-11-01T04:00:00.000Z');

      // Europe/Berlin spring-forward: 2026-03-29 (23h day)
      expect((localDateStartUtcMs('2026-03-30', 'Europe/Berlin') - localDateStartUtcMs('2026-03-29', 'Europe/Berlin')) / 3_600_000).toBe(23);

      // Pacific/Auckland fall-back: 2026-04-05 (25h day)
      expect((localDateStartUtcMs('2026-04-06', 'Pacific/Auckland') - localDateStartUtcMs('2026-04-05', 'Pacific/Auckland')) / 3_600_000).toBe(25);

      // Asia/Tokyo (no DST, UTC+9)
      expect(new Date(localDateStartUtcMs('2026-03-08', 'Asia/Tokyo')).toISOString()).toBe('2026-03-07T15:00:00.000Z');
    });

    it('buckets turns accurately at local midnight across DST spring-forward and fall-back', async () => {
      // Spring-forward 2026-03-08 in America/New_York:
      // 2026-03-08T04:59:59.999Z -> 2026-03-07 23:59:59.999 EST
      // 2026-03-08T05:00:00.000Z -> 2026-03-08 00:00:00.000 EST
      // 2026-03-09T03:59:59.999Z -> 2026-03-08 23:59:59.999 EDT
      // 2026-03-09T04:00:00.000Z -> 2026-03-09 00:00:00.000 EDT
      await seedTurn(db, { userId: 'alice', captureId: 'sf-prev', createdAt: '2026-03-08T04:59:59.999Z', promptTokens: 1, outputTokens: 2 });
      await seedTurn(db, { userId: 'alice', captureId: 'sf-start', createdAt: '2026-03-08T05:00:00Z', promptTokens: 10, outputTokens: 20 });
      await seedTurn(db, { userId: 'alice', captureId: 'sf-end', createdAt: '2026-03-09T03:59:59.999Z', promptTokens: 30, outputTokens: 40 });
      await seedTurn(db, { userId: 'alice', captureId: 'sf-next', createdAt: '2026-03-09T04:00:00.000Z', promptTokens: 100, outputTokens: 200 });
      // Non-UTC offset timestamp that lands on 2026-03-08 in America/New_York (2026-03-08 22:00 EST = 2026-03-09T03:00Z = 2026-03-08 23:00 EDT)
      await seedTurn(db, { userId: 'alice', captureId: 'sf-offset', createdAt: '2026-03-08T22:00:00-05:00', promptTokens: 0, outputTokens: null });

      const springRes = await app.request(
        authReq('/v1/usage?start=2026-03-07&end=2026-03-09&time_zone=America/New_York'),
        {},
        env,
      );
      expect(springRes.status).toBe(200);
      const spring = (await springRes.json()) as UsageResponse;
      expect(spring.buckets).toEqual([
        { start: '2026-03-07', end: '2026-03-07', input_tokens: 1, output_tokens: 2, total_tokens: 3, turn_count: 1, input_turn_count: 1, output_turn_count: 1 },
        { start: '2026-03-08', end: '2026-03-08', input_tokens: 40, output_tokens: 60, total_tokens: 100, turn_count: 3, input_turn_count: 3, output_turn_count: 2 },
        { start: '2026-03-09', end: '2026-03-09', input_tokens: 100, output_tokens: 200, total_tokens: 300, turn_count: 1, input_turn_count: 1, output_turn_count: 1 },
      ]);
      expect(spring.summary).toEqual({
        input_tokens: 141,
        output_tokens: 262,
        total_tokens: 403,
        turn_count: 5,
        input_turn_count: 5,
        output_turn_count: 4,
      });

      // Fall-back 2026-11-01 in America/New_York:
      // 2026-11-01T03:59:59.999Z -> 2026-10-31 23:59:59.999 EDT
      // 2026-11-01T04:00:00.000Z -> 2026-11-01 00:00:00.000 EDT
      // 2026-11-02T04:59:59.999Z -> 2026-11-01 23:59:59.999 EST
      // 2026-11-02T05:00:00.000Z -> 2026-11-02 00:00:00.000 EST
      await seedTurn(db, { userId: 'alice', captureId: 'fb-prev', createdAt: '2026-11-01T03:59:59.999Z', promptTokens: 5, outputTokens: 0 });
      await seedTurn(db, { userId: 'alice', captureId: 'fb-start', createdAt: '2026-11-01T04:00:00.000Z', promptTokens: 50, outputTokens: 10 });
      await seedTurn(db, { userId: 'alice', captureId: 'fb-end', createdAt: '2026-11-02T04:59:59.999Z', promptTokens: 20, outputTokens: 5 });
      await seedTurn(db, { userId: 'alice', captureId: 'fb-next', createdAt: '2026-11-02T05:00:00.000Z', promptTokens: 9, outputTokens: 1 });

      const fallRes = await app.request(
        authReq('/v1/usage?start=2026-10-31&end=2026-11-02&time_zone=America/New_York'),
        {},
        env,
      );
      expect(fallRes.status).toBe(200);
      const fall = (await fallRes.json()) as UsageResponse;
      expect(fall.buckets.map((b) => ({ s: b.start, t: b.total_tokens, n: b.turn_count }))).toEqual([
        { s: '2026-10-31', t: 5, n: 1 },
        { s: '2026-11-01', t: 85, n: 2 },
        { s: '2026-11-02', t: 10, n: 1 },
      ]);
    });

    it('groups Monday-start weeks clipped at both ends and reconciles bucket_start drill-down pagination', async () => {
      // Range: Wed 2026-03-04 through Tue 2026-03-17
      // Expected buckets:
      // 1) 2026-03-04..2026-03-08 (Wed..Sun)
      // 2) 2026-03-09..2026-03-15 (Mon..Sun) - empty
      // 3) 2026-03-16..2026-03-17 (Mon..Tue)
      await seedTurn(db, { userId: 'alice', captureId: 'outside-before', createdAt: '2026-03-03T12:00:00.000Z', promptTokens: 999, outputTokens: 999 });
      await seedTurn(db, { userId: 'alice', captureId: 'outside-after', createdAt: '2026-03-18T12:00:00.000Z', promptTokens: 888, outputTokens: 888 });

      // Multi-turn conversation spanning bucket 1 and bucket 3 (bucket 1 summary must ONLY include bucket 1 turns!)
      await seedTurn(db, { userId: 'alice', captureId: 'span-1', createdAt: '2026-03-04T10:00:00.000Z', promptTokens: 100, outputTokens: 20 });
      await seedTurn(db, { userId: 'alice', captureId: 'span-2', previousCaptureId: 'span-1', createdAt: '2026-03-08T10:00:00.000Z', promptTokens: 30, outputTokens: null });
      await seedTurn(db, { userId: 'alice', captureId: 'span-3', previousCaptureId: 'span-2', createdAt: '2026-03-16T10:00:00.000Z', promptTokens: 500, outputTokens: 500 });

      // Ties in bucket 1: total=150 for span-1 (150), tie-z (150, 2026-03-07), tie-a (150, 2026-03-07), zero-c (0), null-c2 (null, 2026-03-05T10:00), null-c1 (null, 2026-03-05T10:00)
      await seedTurn(db, { userId: 'alice', captureId: 'tie-a', createdAt: '2026-03-07T10:00:00.000Z', promptTokens: 100, outputTokens: 50 });
      await seedTurn(db, { userId: 'alice', captureId: 'tie-z', createdAt: '2026-03-07T10:00:00.000Z', promptTokens: 150, outputTokens: null });
      await seedTurn(db, { userId: 'alice', captureId: 'zero-c', createdAt: '2026-03-06T10:00:00.000Z', promptTokens: 0, outputTokens: 0 });
      await seedTurn(db, { userId: 'alice', captureId: 'null-c1', createdAt: '2026-03-05T10:00:00.000Z', promptTokens: null, outputTokens: null });
      await seedTurn(db, { userId: 'alice', captureId: 'null-c2', createdAt: '2026-03-05T10:00:00.000Z', promptTokens: null, outputTokens: null });
      // Extra null conversation ensures limit=2 crosses a null -> null cursor boundary
      await seedTurn(db, { userId: 'alice', captureId: 'null-c0', createdAt: '2026-03-04T09:00:00.000Z', promptTokens: null, outputTokens: null });

      // Bob's turn & Alice's deleted turn inside bucket 1 must be excluded
      await seedTurn(db, { userId: 'bob', captureId: 'bob-in-bucket', createdAt: '2026-03-05T10:00:00.000Z', promptTokens: 7777, outputTokens: 7777 });
      await seedTurn(db, { userId: 'alice', captureId: 'del-in-bucket', createdAt: '2026-03-05T10:00:00.000Z', promptTokens: 6666, outputTokens: 6666 });
      await deleteConversation(db, 'alice', 'del-in-bucket', '2026-03-05T11:00:00.000Z');

      // Paginate bucket 1 with limit=2
      const collected: ConversationSummaryRow[] = [];
      let cursor: string | null = null;
      let firstReport: UsageResponse | null = null;
      let pages = 0;
      do {
        const qs = new URLSearchParams({
          start: '2026-03-04',
          end: '2026-03-17',
          group_by: 'week',
          bucket_start: '2026-03-04',
          limit: '2',
        });
        if (cursor) qs.set('cursor', cursor);
        const res = await app.request(authReq(`/v1/usage?${qs}`), {}, env);
        expect(res.status).toBe(200);
        const body = (await res.json()) as UsageResponse;
        if (!firstReport) firstReport = body;
        collected.push(...(body.conversations ?? []));
        cursor = body.next_cursor ?? null;
        pages += 1;
      } while (cursor && pages < 10);

      expect(firstReport!.buckets.map((b) => [b.start, b.end])).toEqual([
        ['2026-03-04', '2026-03-08'],
        ['2026-03-09', '2026-03-15'],
        ['2026-03-16', '2026-03-17'],
      ]);
      // Middle week is empty
      expect(firstReport!.buckets[1]).toEqual({
        start: '2026-03-09',
        end: '2026-03-15',
        input_tokens: null,
        output_tokens: null,
        total_tokens: null,
        turn_count: 0,
        input_turn_count: 0,
        output_turn_count: 0,
      });

      // Bucket 1 ordering:
      // 1. span-1 (bucket total = 150, conversation updated_at = 2026-03-16!)
      // 2. tie-z (bucket total = 150, updated_at = 2026-03-07, id 'tie-z')
      // 3. tie-a (bucket total = 150, updated_at = 2026-03-07, id 'tie-a')
      // 4. zero-c (bucket total = 0)
      // 5. null-c2 (bucket total = null, 2026-03-05, id 'null-c2')
      // 6. null-c1 (bucket total = null, 2026-03-05, id 'null-c1')
      // 7. null-c0 (bucket total = null, 2026-03-04) -- crossed via null -> null cursor!
      expect(collected.map((c) => c.conversation_id)).toEqual([
        'span-1',
        'tie-z',
        'tie-a',
        'zero-c',
        'null-c2',
        'null-c1',
        'null-c0',
      ]);
      expect(pages).toBe(4);

      // span-1 summary inside bucket 1 is scoped ONLY to bucket 1 turns (excludes 2026-03-16 turn!)
      expect(collected[0]).toMatchObject({
        conversation_id: 'span-1',
        input_tokens: 130,
        output_tokens: 20,
        total_tokens: 150,
        turn_count: 2,
        input_turn_count: 2,
        output_turn_count: 1,
      });

      // Reconcile bucket 1 totals against sum of contributing conversations
      const reconciled: TokenUsageSummary = collected.reduce<TokenUsageSummary>(
        (acc, conv) => ({
          turn_count: acc.turn_count + conv.turn_count,
          input_turn_count: acc.input_turn_count + conv.input_turn_count,
          output_turn_count: acc.output_turn_count + conv.output_turn_count,
          input_tokens:
            acc.input_tokens === null && conv.input_tokens === null
              ? null
              : (acc.input_tokens ?? 0) + (conv.input_tokens ?? 0),
          output_tokens:
            acc.output_tokens === null && conv.output_tokens === null
              ? null
              : (acc.output_tokens ?? 0) + (conv.output_tokens ?? 0),
          total_tokens:
            acc.total_tokens === null && conv.total_tokens === null
              ? null
              : (acc.total_tokens ?? 0) + (conv.total_tokens ?? 0),
        }),
        {
          input_tokens: null,
          output_tokens: null,
          total_tokens: null,
          turn_count: 0,
          input_turn_count: 0,
          output_turn_count: 0,
        },
      );
      const bucket1 = firstReport!.buckets[0]!;
      expect(reconciled).toEqual({
        input_tokens: bucket1.input_tokens,
        output_tokens: bucket1.output_tokens,
        total_tokens: bucket1.total_tokens,
        turn_count: bucket1.turn_count,
        input_turn_count: bucket1.input_turn_count,
        output_turn_count: bucket1.output_turn_count,
      });

      // Reconcile period summary against buckets (preserving null-vs-zero semantics)
      const bucketSum: TokenUsageSummary = firstReport!.buckets.reduce<TokenUsageSummary>(
        (acc, b) => ({
          turn_count: acc.turn_count + b.turn_count,
          input_turn_count: acc.input_turn_count + b.input_turn_count,
          output_turn_count: acc.output_turn_count + b.output_turn_count,
          input_tokens:
            acc.input_tokens === null && b.input_tokens === null
              ? null
              : (acc.input_tokens ?? 0) + (b.input_tokens ?? 0),
          output_tokens:
            acc.output_tokens === null && b.output_tokens === null
              ? null
              : (acc.output_tokens ?? 0) + (b.output_tokens ?? 0),
          total_tokens:
            acc.total_tokens === null && b.total_tokens === null
              ? null
              : (acc.total_tokens ?? 0) + (b.total_tokens ?? 0),
        }),
        {
          turn_count: 0,
          input_turn_count: 0,
          output_turn_count: 0,
          input_tokens: null,
          output_tokens: null,
          total_tokens: null,
        },
      );
      expect(firstReport!.summary).toEqual(bucketSum);

      // Detail for span-1 still includes ALL turns across buckets
      const spanDetail = await getConversation(db, 'alice', 'span-1');
      expect(spanDetail).toMatchObject({
        input_tokens: 630,
        output_tokens: 520,
        total_tokens: 1150,
        turn_count: 3,
        input_turn_count: 3,
        output_turn_count: 2,
      });

      // Empty week bucket drill-down returns [] and next_cursor: null
      const emptyBucketRes = await app.request(
        authReq('/v1/usage?start=2026-03-04&end=2026-03-17&group_by=week&bucket_start=2026-03-09'),
        {},
        env,
      );
      expect(emptyBucketRes.status).toBe(200);
      const emptyBucketBody = (await emptyBucketRes.json()) as UsageResponse;
      expect(emptyBucketBody.conversations).toEqual([]);
      expect(emptyBucketBody.next_cursor).toBeNull();
    });

    it('date helper handles month/year rollover cleanly', () => {
      expect(addDaysToDateKey('2024-02-28', 1)).toBe('2024-02-29');
      expect(addDaysToDateKey('2024-02-29', 1)).toBe('2024-03-01');
      expect(addDaysToDateKey('2026-12-31', 1)).toBe('2027-01-01');
    });
  });
});
