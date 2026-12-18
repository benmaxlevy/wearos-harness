import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { runCaptureAgent } from '../src/agent';
import { sha256Hex } from '../src/auth';
import { deleteConversation } from '../src/history';
import { createMockD1 } from './helpers/mockD1';
import { mockKv } from './helpers/mockKv';
import type { Env } from '../src/types/env';
vi.mock('../src/agent', () => ({runCaptureAgent:vi.fn()}));
let db: D1Database; let dispose: () => Promise<void>; let env: Env;
const first = '550e8400-e29b-41d4-a716-446655440000';
const second = '550e8400-e29b-41d4-a716-446655440001';
const third = '550e8400-e29b-41d4-a716-446655440002';
beforeAll(async () => {
  ({db,dispose}=await createMockD1());
  await db.prepare(`INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('alice','alice','2026','2026')`).run();
  await db.prepare(`INSERT INTO devices(id,user_id,label,token_hash,created_at) VALUES('d','alice','watch',?,'2026')`).bind(await sha256Hex('token')).run();
  env = {DB:db,PIPELINE_KV:mockKv()} as Env;
});
afterAll(async () => { await dispose?.(); });
function capture(id:string,previous?:string) {
  return app.request('/v1/capture',{method:'POST',headers:{Authorization:'Bearer token','Content-Type':'application/json','Idempotency-Key':id},body:JSON.stringify({transcript:'A question',recorded_at:'2026-12-15T17:33:00-05:00',timezone:'America/New_York',client_capture_id:id,...(previous ? {previous_client_capture_id:previous} : {})})},env);
}
it('persists answers, resumes after KV expiry and refuses deleted context', async () => {
  vi.mocked(runCaptureAgent).mockResolvedValue({status:'ok',transcript:'A question',answer:'An answer',actions:[],undoEntries:[],display_summary:'Answer',display_subtitle:''});
  const response = await capture(first);
  expect(response.status).toBe(201);
  expect((await response.json() as {conversation_id:string}).conversation_id).toBe(first);
  const original = await (await capture(first)).json();
  env.PIPELINE_KV = mockKv();
  expect(await (await capture(first)).json()).toEqual(original);
  expect(runCaptureAgent).toHaveBeenCalledTimes(1);
  const mismatch = await app.request('/v1/capture',{method:'POST',headers:{Authorization:'Bearer token','Content-Type':'application/json','Idempotency-Key':first},body:JSON.stringify({transcript:'Changed',recorded_at:'2026-12-15T17:33:00-05:00',timezone:'America/New_York',client_capture_id:first})},env);
  expect(mismatch.status).toBe(400);
  await env.PIPELINE_KV.delete(`idem:alice:${first}`);
  await env.PIPELINE_KV.delete(`context:alice:${first}`);
  expect((await capture(second,first)).status).toBe(201);
  expect(vi.mocked(runCaptureAgent).mock.calls[1]?.[2].context).toHaveLength(2);
  const detail = await app.request(`/v1/conversations/${first}`,{headers:{Authorization:'Bearer token'}},env);
  expect((await detail.json() as {turns:unknown[]}).turns).toHaveLength(2);
  expect(await deleteConversation(db,'alice',first,new Date().toISOString())).toBe(true);
  expect((await capture(third,second)).status).toBe(404);
});
it('does not publish durable success until Undo is saved', async () => {
  const id = '550e8400-e29b-41d4-a716-446655440003';
  const put = env.PIPELINE_KV.put.bind(env.PIPELINE_KV);
  let fail = true;
  vi.spyOn(env.PIPELINE_KV, 'put').mockImplementation(async (key, value, options) => {
    if (fail && key.startsWith('undo:')) { fail = false; throw new Error('KV unavailable'); }
    return put(key, value, options);
  });
  expect((await capture(id)).status).toBe(502);
  expect((await app.request(`/v1/conversations/${id}`,{headers:{Authorization:'Bearer token'}},env)).status).toBe(404);
  expect((await capture(id)).status).toBe(201);
  expect((await app.request(`/v1/conversations/${id}`,{headers:{Authorization:'Bearer token'}},env)).status).toBe(200);
  vi.restoreAllMocks();
});
it('reports and caches completed actions if the thread is deleted during execution', async () => {
  const root = '550e8400-e29b-41d4-a716-446655440004';
  const followup = '550e8400-e29b-41d4-a716-446655440005';
  vi.mocked(runCaptureAgent).mockResolvedValueOnce({status:'ok',transcript:'Question',answer:'Answer',actions:[],undoEntries:[],display_summary:'Answer',display_subtitle:''});
  expect((await capture(root)).status).toBe(201);
  vi.mocked(runCaptureAgent).mockImplementationOnce(async () => {
    await deleteConversation(db,'alice',root,new Date().toISOString());
    return {status:'ok',transcript:'Add task',actions:[{domain:'tasks',op:'create',title:'Task',external_id:'task',detail:'Created'}],undoEntries:[],display_summary:'Created',display_subtitle:''};
  });
  const result = await capture(followup,root);
  expect(result.status).toBe(201);
  const body = await result.json() as {conversation_id?:string;actions:unknown[]};
  expect(body.conversation_id).toBeUndefined();
  expect(body.actions).toHaveLength(1);
  expect(await (await capture(followup,root)).json()).toEqual(body);
});
it('persists permissible grounded answer metadata in durable history and omits ephemeral suggestions on replay', async () => {
  const groundedId = '550e8400-e29b-41d4-a716-446655440006';
  const followupId = '550e8400-e29b-41d4-a716-446655440007';
  vi.mocked(runCaptureAgent).mockReset().mockResolvedValueOnce({
    status: 'ok', transcript: 'Weather today?', answer: 'Sunny and mild.', actions: [], undoEntries: [],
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
  expect(await env.PIPELINE_KV.get(`idem:alice:${groundedId}`)).toBeNull();
  expect(await env.PIPELINE_KV.get(`context:alice:${groundedId}`)).toBeNull();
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
    status: 'ok', transcript: 'And tonight?', answer: 'Clear skies.', actions: [], undoEntries: [],
    display_summary: 'Clear skies', display_subtitle: '',
  });
  expect((await capture(followupId, groundedId)).status).toBe(201);
  expect(vi.mocked(runCaptureAgent).mock.calls[1]?.[2].context).toEqual([
    { role: 'user', parts: [{ text: 'Weather today?' }] },
    { role: 'model', parts: [{ text: JSON.stringify({ answer: 'Sunny and mild.', actions: [] }) }] },
  ]);
});
