import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMockD1 } from './helpers/mockD1';
import { Hono } from 'hono';
import { historyRoutes } from '../src/history-routes';
import type { AppVariables, Env } from '../src/types/env';
import { deleteConversation, getConversation, getHistoryContext, listConversations, saveHistoryTurn } from '../src/history';

describe('durable history D1', () => {
  let db: D1Database;
  let dispose: () => Promise<void>;
  beforeAll(async () => {
    ({db,dispose} = await createMockD1());
    for (const id of ['one','two']) await db.prepare(`INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)`).bind(id,id,'2026-01-01','2026-01-01').run();
  });
  afterAll(async () => { await dispose?.(); });
  it('isolates equal IDs across owners, supports retry, bounded context, pagination and deletion', async () => {
    const turn = {clientCaptureId:'same',question:'First question',answer:'First answer',createdAt:'2026-01-01T00:00:00.000Z',actions:[]};
    expect(await Promise.all([saveHistoryTurn(db,{...turn,userId:'one'}),saveHistoryTurn(db,{...turn,userId:'one'}),saveHistoryTurn(db,{...turn,userId:'two'})])).toEqual(['same','same','same']);
    for (let i=1;i<=3;i++) await saveHistoryTurn(db,{...turn,userId:'one',clientCaptureId:`turn${i}`,previousClientCaptureId:i===1?'same':`turn${i-1}`,createdAt:`2026-01-0${i+1}T00:00:00.000Z`});
    expect((await getConversation(db,'one','same'))?.turns).toHaveLength(4);
    expect((await getConversation(db,'two','same'))?.turns).toHaveLength(1);
    expect((await getHistoryContext(db,'one','turn3',2))?.turns.map(t=>t.client_capture_id)).toEqual(['turn2','turn3']);
    await saveHistoryTurn(db,{...turn,userId:'one',clientCaptureId:'other',createdAt:'2026-02-01T00:00:00.000Z'});
    const first = await listConversations(db,'one',1);
    expect(first.map(c=>c.conversation_id)).toEqual(['other','same']);
    expect((await listConversations(db,'one',1,first[0])).map(c=>c.conversation_id)).toEqual(['same']);
    expect(await deleteConversation(db,'one','same','2026-03-01')).toBe(true);
    expect(await getConversation(db,'one','same')).toBeNull();
    expect(await getHistoryContext(db,'one','turn3')).toBeNull();
    expect(await saveHistoryTurn(db,{...turn,userId:'one'})).toBeNull();
    expect((await getConversation(db,'two','same'))?.turns).toHaveLength(1);
    expect((await db.prepare('SELECT question FROM conversation_turns WHERE user_id=? AND conversation_id=?').bind('one','same').all()).results).toEqual([]);
  });
  it('validates pagination and serves only the authenticated owner', async () => {
    const app = new Hono<{Bindings: Env; Variables: AppVariables}>();
    app.use('*', async (c, next) => { c.set('userId', 'two'); await next(); });
    app.route('/v1', historyRoutes);
    const env = { DB: db } as Env;
    const list = await app.request('/v1/conversations?limit=1', {}, env);
    expect(list.status).toBe(200);
    expect((await list.json() as {conversations: unknown[]}).conversations).toHaveLength(1);
    expect((await app.request('/v1/conversations/other', {}, env)).status).toBe(404);
    expect((await app.request('/v1/conversations?cursor=invalid', {}, env)).status).toBe(400);
    expect((await app.request('/v1/conversations?limit=0', {}, env)).status).toBe(400);
  });

  it('parses valid positive safe-integer memory_recall_count and ignores invalid or legacy values', async () => {
    const base = { userId: 'one', answer: 'ok', createdAt: '2026-04-01T00:00:00.000Z', actions: [] };
    await saveHistoryTurn(db, { ...base, clientCaptureId: 'mrc-valid', question: 'valid', responseJson: JSON.stringify({ memory_recall_count: 3 }) });
    await saveHistoryTurn(db, { ...base, clientCaptureId: 'mrc-followup', previousClientCaptureId: 'mrc-valid', question: 'followup', createdAt: '2026-04-01T00:01:00.000Z', responseJson: JSON.stringify({ memory_recall_count: 1 }) });
    expect((await getConversation(db, 'one', 'mrc-valid'))?.turns.map(t => t.memory_recall_count)).toEqual([3, 1]);
    expect((await getHistoryContext(db, 'one', 'mrc-followup', 2))?.turns.map(t => t.memory_recall_count)).toEqual([3, 1]);

    const invalidCases: Array<[string, string | undefined]> = [
      ['mrc-legacy', undefined],
      ['mrc-missing', JSON.stringify({ answer: 'ok' })],
      ['mrc-zero', JSON.stringify({ memory_recall_count: 0 })],
      ['mrc-neg', JSON.stringify({ memory_recall_count: -2 })],
      ['mrc-float', JSON.stringify({ memory_recall_count: 1.5 })],
      ['mrc-str', JSON.stringify({ memory_recall_count: '2' })],
      ['mrc-null', JSON.stringify({ memory_recall_count: null })],
      ['mrc-unsafe', JSON.stringify({ memory_recall_count: Number.MAX_SAFE_INTEGER + 1 })],
    ];
    for (const [id, responseJson] of invalidCases) {
      await saveHistoryTurn(db, { ...base, clientCaptureId: id, question: id, responseJson });
      const turn = (await getConversation(db, 'one', id))?.turns[0];
      expect(turn).toBeDefined();
      expect(turn!.memory_recall_count).toBeUndefined();
      expect('memory_recall_count' in turn!).toBe(false);
    }
  });

  it('projects valid source_count in 1..50 per turn for non-stopped nonblank answers and omits invalid/out-of-range values', async () => {
    const base = { userId: 'one', answer: 'Web answer', createdAt: '2026-05-01T00:00:00.000Z', actions: [] };
    await saveHistoryTurn(db, { ...base, clientCaptureId: 'sc-min', question: 'min', responseJson: JSON.stringify({ source_count: 1 }) });
    await saveHistoryTurn(db, { ...base, clientCaptureId: 'sc-max', previousClientCaptureId: 'sc-min', question: 'max', createdAt: '2026-05-01T00:01:00.000Z', responseJson: JSON.stringify({ source_count: 50 }) });
    await saveHistoryTurn(db, { ...base, clientCaptureId: 'sc-followup', previousClientCaptureId: 'sc-max', question: 'followup', createdAt: '2026-05-01T00:02:00.000Z', responseJson: JSON.stringify({ answer: 'No read' }) });
    expect((await getConversation(db, 'one', 'sc-min'))?.turns.map(t => t.source_count)).toEqual([1, 50, undefined]);
    expect((await getHistoryContext(db, 'one', 'sc-followup', 3))?.turns.map(t => t.source_count)).toEqual([1, 50, undefined]);

    const omittedCases: Array<{ id: string; answer?: string; responseJson?: string }> = [
      { id: 'sc-legacy', responseJson: undefined },
      { id: 'sc-missing', responseJson: JSON.stringify({ answer: 'ok' }) },
      { id: 'sc-zero', responseJson: JSON.stringify({ source_count: 0 }) },
      { id: 'sc-neg', responseJson: JSON.stringify({ source_count: -2 }) },
      { id: 'sc-over', responseJson: JSON.stringify({ source_count: 51 }) },
      { id: 'sc-float', responseJson: JSON.stringify({ source_count: 1.5 }) },
      { id: 'sc-str', responseJson: JSON.stringify({ source_count: '2' }) },
      { id: 'sc-bool', responseJson: JSON.stringify({ source_count: true }) },
      { id: 'sc-null', responseJson: JSON.stringify({ source_count: null }) },
      { id: 'sc-unsafe', responseJson: JSON.stringify({ source_count: Number.MAX_SAFE_INTEGER + 1 }) },
      { id: 'sc-stopped', answer: 'Stored answer', responseJson: JSON.stringify({ outcome: 'stopped', source_count: 3 }) },
      { id: 'sc-blank', answer: '   ', responseJson: JSON.stringify({ source_count: 3 }) },
      { id: 'sc-null-ans', answer: undefined, responseJson: JSON.stringify({ source_count: 3 }) },
    ];
    for (const tc of omittedCases) {
      await saveHistoryTurn(db, {
        userId: 'one',
        clientCaptureId: tc.id,
        question: tc.id,
        answer: tc.answer,
        createdAt: '2026-05-01T00:00:00.000Z',
        actions: [],
        responseJson: tc.responseJson,
      });
      const turn = (await getConversation(db, 'one', tc.id))?.turns[0];
      expect(turn, tc.id).toBeDefined();
      expect(turn!.source_count, tc.id).toBeUndefined();
      expect('source_count' in turn!, tc.id).toBe(false);
    }
  });

});
