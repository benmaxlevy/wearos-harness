import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { runCaptureAgent } from '../src/agent';
import { sha256Hex } from '../src/auth';
import { deleteConversation } from '../src/history';
import { createMockD1 } from './helpers/mockD1';
import type { Env } from '../src/types/env';
vi.mock('../src/agent', () => ({ runCaptureAgent: vi.fn() }));
let db: D1Database; let dispose: () => Promise<void>; let env: Env;
const first = '550e8400-e29b-41d4-a716-446655440000';
const second = '550e8400-e29b-41d4-a716-446655440001';
const third = '550e8400-e29b-41d4-a716-446655440002';
beforeAll(async () => {
  ({ db, dispose } = await createMockD1());
  await db.prepare(`INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('alice','alice','2026','2026')`).run();
  await db.prepare(`INSERT INTO devices(id,user_id,label,token_hash,created_at) VALUES('d','alice','watch',?,'2026')`).bind(await sha256Hex('token')).run();
  env = {
    DB: db,
    GEMINI_MODEL: 'test',
    GEMINI_API_KEY: 'key',
    GOOGLE_CLIENT_ID: 'cid',
    GOOGLE_CLIENT_SECRET: 'csecret',
  };
});
afterAll(async () => { await dispose?.(); });
function capture(id: string, previous?: string) {
  return app.request('/v1/capture', { method: 'POST', headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json', 'Idempotency-Key': id }, body: JSON.stringify({ transcript: 'A question', recorded_at: '2026-12-15T17:33:00-05:00', timezone: 'America/New_York', client_capture_id: id, ...(previous ? { previous_client_capture_id: previous } : {}) }) }, env);
}
it('persists answers in D1, replays idempotently and refuses deleted context', async () => {
  vi.mocked(runCaptureAgent).mockResolvedValue({ status: 'ok', transcript: 'A question', answer: 'An answer', actions: [], display_summary: 'Answer', display_subtitle: '' });
  const response = await capture(first);
  expect(response.status).toBe(201);
  expect((await response.json() as { conversation_id: string }).conversation_id).toBe(first);
  const original = await (await capture(first)).json();
  expect(await (await capture(first)).json()).toEqual(original);
  expect(runCaptureAgent).toHaveBeenCalledTimes(1);
  const mismatch = await app.request('/v1/capture', { method: 'POST', headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json', 'Idempotency-Key': first }, body: JSON.stringify({ transcript: 'Changed', recorded_at: '2026-12-15T17:33:00-05:00', timezone: 'America/New_York', client_capture_id: first }) }, env);
  expect(mismatch.status).toBe(400);
  expect((await capture(second, first)).status).toBe(201);
  expect(vi.mocked(runCaptureAgent).mock.calls[1]?.[2].context).toHaveLength(2);
  const detail = await app.request(`/v1/conversations/${first}`, { headers: { Authorization: 'Bearer token' } }, env);
  expect((await detail.json() as { turns: unknown[] }).turns).toHaveLength(2);
  expect(await deleteConversation(db, 'alice', first, new Date().toISOString())).toBe(true);
  expect((await capture(third, second)).status).toBe(404);
});
it('retries cleanly when saving durable history fails', async () => {
  const id = '550e8400-e29b-41d4-a716-446655440010';
  vi.mocked(runCaptureAgent).mockResolvedValue({ status: 'ok', transcript: 'A question', answer: 'An answer', actions: [], display_summary: 'Answer', display_subtitle: '' });
  const originalDb = env.DB;
  let failOnce = true;
  env.DB = new Proxy(originalDb, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          if (failOnce && sql.includes('INSERT OR IGNORE INTO conversation_turns')) {
            failOnce = false;
            throw new Error('D1 write failed');
          }
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    expect((await capture(id)).status).toBe(502);
    expect((await app.request(`/v1/conversations/${id}`, { headers: { Authorization: 'Bearer token' } }, env)).status).toBe(404);
    expect((await capture(id)).status).toBe(201);
    expect((await app.request(`/v1/conversations/${id}`, { headers: { Authorization: 'Bearer token' } }, env)).status).toBe(200);
  } finally {
    env.DB = originalDb;
  }
});
it('reports and caches completed actions in D1 if the thread is deleted during execution', async () => {
  const root = '550e8400-e29b-41d4-a716-446655440004';
  const followup = '550e8400-e29b-41d4-a716-446655440005';
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({ status: 'ok', transcript: 'Question', answer: 'Answer', actions: [], display_summary: 'Answer', display_subtitle: '' });
  expect((await capture(root)).status).toBe(201);
  vi.mocked(runCaptureAgent).mockImplementationOnce(async () => {
    await deleteConversation(db, 'alice', root, new Date().toISOString());
    return {
      status: 'ok',
      transcript: 'Add task',
      actions: [],
      mcpActions: [{
        invocationId: 'inv-del',
        connectionId: 'conn-1',
        connectionName: 'Google Tasks',
        toolName: 'create_task',
        isReadOnly: false,
        isError: false,
        summary: 'Created',
        truncated: false,
        undoAvailable: false,
      }],
      display_summary: 'Created',
      display_subtitle: '',
    };
  });
  const result = await capture(followup, root);
  expect(result.status).toBe(201);
  const body = await result.json() as { conversation_id?: string; mcp_actions: unknown[] };
  expect(body.conversation_id).toBeUndefined();
  expect(body.mcp_actions).toHaveLength(1);
  expect(await (await capture(followup, root)).json()).toEqual(body);

  // Grounded follow-up whose thread is deleted during execution replays 409 search_replay_unavailable
  const gRoot = '550e8400-e29b-41d4-a716-446655440020';
  const gFollowup = '550e8400-e29b-41d4-a716-446655440021';
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({ status: 'ok', transcript: 'Q', answer: 'A', actions: [], display_summary: 'A', display_subtitle: '' });
  expect((await capture(gRoot)).status).toBe(201);
  vi.mocked(runCaptureAgent).mockImplementationOnce(async () => {
    await deleteConversation(db, 'alice', gRoot, new Date().toISOString());
    return {
      status: 'ok',
      transcript: 'Add task and search',
      answer: 'Done.',
      actions: [],
      mcpActions: [{
        invocationId: 'inv-gdel',
        connectionId: 'conn-1',
        connectionName: 'Google Tasks',
        toolName: 'create_task',
        isReadOnly: false,
        isError: false,
        summary: 'Created',
        truncated: false,
        undoAvailable: false,
      }],
      search_used: true,
      search_source_count: 1,
      search_suggestions_html: '<div>ephemeral</div>',
      display_summary: 'Created',
      display_subtitle: '',
    };
  });
  expect((await capture(gFollowup, gRoot)).status).toBe(201);
  const gRetry = await capture(gFollowup, gRoot);
  expect(gRetry.status).toBe(409);
  expect(await gRetry.json()).toMatchObject({
    error: 'search_replay_unavailable',
    actions: [],
    mcp_actions: [{ invocationId: 'inv-gdel' }],
  });
});
it('persists permissible grounded answer metadata in durable history and omits ephemeral suggestions on replay', async () => {
  const groundedId = '550e8400-e29b-41d4-a716-446655440006';
  const followupId = '550e8400-e29b-41d4-a716-446655440007';
  vi.mocked(runCaptureAgent).mockReset().mockResolvedValueOnce({
    status: 'ok', transcript: 'Weather today?', answer: 'Sunny and mild.', actions: [],
    display_summary: 'Sunny and mild', display_subtitle: '',
    search_used: true, search_source_count: 3, search_suggestions_html: '<div>google suggestions</div>',
  });
  const live = await capture(groundedId);
  expect(live.status).toBe(201);
  const liveBody = await live.json() as Record<string, unknown>;
  expect(liveBody).toMatchObject({
    conversation_id: groundedId,
    answer: 'Sunny and mild.',
    search_used: true,
    search_source_count: 3,
    search_suggestions_html: '<div>google suggestions</div>',
  });
  const replay = await capture(groundedId);
  expect(replay.status).toBe(200);
  const replayBody = await replay.json() as Record<string, unknown>;
  expect(replayBody).toMatchObject({
    conversation_id: groundedId,
    answer: 'Sunny and mild.',
    search_used: true,
    search_source_count: 3,
  });
  expect(replayBody.search_suggestions_html).toBeUndefined();
  expect(runCaptureAgent).toHaveBeenCalledTimes(1);
  const mismatch = await app.request('/v1/capture', {
    method: 'POST',
    headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json', 'Idempotency-Key': groundedId },
    body: JSON.stringify({ transcript: 'Different', recorded_at: '2026-12-15T17:33:00-05:00', timezone: 'America/New_York', client_capture_id: groundedId }),
  }, env);
  expect(mismatch.status).toBe(400);
  const detail = await app.request(`/v1/conversations/${groundedId}`, { headers: { Authorization: 'Bearer token' } }, env);
  expect(detail.status).toBe(200);
  const detailBody = await detail.json() as { turns: Record<string, unknown>[] };
  expect(detailBody.turns[0]).toMatchObject({ answer: 'Sunny and mild.', search_used: true, search_source_count: 3 });
  expect(JSON.stringify(detailBody)).not.toContain('google suggestions');
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: 'ok', transcript: 'And tonight?', answer: 'Clear skies.', actions: [],
    display_summary: 'Clear skies', display_subtitle: '',
  });
  expect((await capture(followupId, groundedId)).status).toBe(201);
  expect(vi.mocked(runCaptureAgent).mock.calls[1]?.[2].context).toEqual([
    { role: 'user', parts: [{ text: 'Weather today?' }] },
    { role: 'model', parts: [{ text: JSON.stringify({ answer: 'Sunny and mild.', actions: [] }) }] },
  ]);
});

it('persists and replays memory_recall_count in capture responses and durable history', async () => {
  const recallId = '550e8400-e29b-41d4-a716-446655440030';
  const bothId = '550e8400-e29b-41d4-a716-446655440031';
  const noneId = '550e8400-e29b-41d4-a716-446655440032';
  const stateOnlyId = '550e8400-e29b-41d4-a716-446655440033';

  vi.mocked(runCaptureAgent).mockReset().mockResolvedValueOnce({
    status: 'ok', transcript: 'What tea do they like?', answer: 'Green tea.', actions: [],
    memory_recall_count: 2,
    display_summary: 'Green tea', display_subtitle: '',
  });
  const live = await capture(recallId);
  expect(live.status).toBe(201);
  expect(await live.json()).toMatchObject({ conversation_id: recallId, memory_recall_count: 2 });
  const replay = await capture(recallId);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({ conversation_id: recallId, memory_recall_count: 2 });
  const detail = await app.request(`/v1/conversations/${recallId}`, { headers: { Authorization: 'Bearer token' } }, env);
  expect(detail.status).toBe(200);
  expect((await detail.json() as { turns: Record<string, unknown>[] }).turns[0]).toMatchObject({ memory_recall_count: 2 });

  // Recall + search together
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: 'ok', transcript: 'Tea news?', answer: 'Fresh info.', actions: [],
    memory_recall_count: 2, search_used: true, search_source_count: 3,
    search_suggestions_html: '<div>suggestions</div>',
    display_summary: 'Fresh info', display_subtitle: '',
  });
  const bothLive = await capture(bothId);
  expect(bothLive.status).toBe(201);
  expect(await bothLive.json()).toMatchObject({
    memory_recall_count: 2,
    search_used: true,
    search_source_count: 3,
  });
  const bothReplay = await capture(bothId);
  expect(bothReplay.status).toBe(200);
  expect(await bothReplay.json()).toMatchObject({
    memory_recall_count: 2,
    search_used: true,
    search_source_count: 3,
  });
  const bothDetail = await app.request(`/v1/conversations/${bothId}`, { headers: { Authorization: 'Bearer token' } }, env);
  expect((await bothDetail.json() as { turns: Record<string, unknown>[] }).turns[0]).toMatchObject({
    memory_recall_count: 2,
    search_used: true,
    search_source_count: 3,
  });

  // Omitted when absent
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: 'ok', transcript: 'Hello', answer: 'Hi.', actions: [],
    display_summary: 'Hi', display_subtitle: '',
  });
  const noneLive = await (await capture(noneId)).json() as Record<string, unknown>;
  expect(noneLive.memory_recall_count).toBeUndefined();
  const noneDetail = await (await app.request(`/v1/conversations/${noneId}`, { headers: { Authorization: 'Bearer token' } }, env)).json() as { turns: Record<string, unknown>[] };
  expect(noneDetail.turns[0]?.memory_recall_count).toBeUndefined();

  // Capture-state-only replay (no answer/actions) also preserves memory_recall_count
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({
    status: 'ok', transcript: 'Check memory', actions: [],
    memory_recall_count: 1,
    display_summary: 'Checked', display_subtitle: '',
  });
  const stateLive = await (await capture(stateOnlyId)).json() as Record<string, unknown>;
  expect(stateLive.memory_recall_count).toBe(1);
  const stateReplay = await (await capture(stateOnlyId)).json() as Record<string, unknown>;
  expect(stateReplay.memory_recall_count).toBe(1);
});
