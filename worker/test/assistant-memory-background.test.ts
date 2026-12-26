import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { processExtractionOutboxJob } from '../src/assistant-memory/background';
import { claimOutboxJob, getOutboxJob, prepareOutboxInsert } from '../src/outbox';
import { claimCaptureState, saveCaptureResponse } from '../src/db';
import type { Env } from '../src/types/env';
import { createMockD1, resetMockD1 } from './helpers/mockD1';
import * as tools from '../src/assistant-memory/tools';
import { updateAssistantMemory } from '../src/assistant-memory/repository';

const captureId = 'capture-one';
describe('durable background extraction', () => {
  let db: D1Database;
  let dispose: (() => Promise<void>) | undefined;
  let env: Env;
  beforeAll(async () => { ({db, dispose} = await createMockD1()); });
  afterAll(async () => { await dispose?.(); });
  beforeEach(async () => {
    await resetMockD1(db);
    await db.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('alice','sub','2026','2026')").run();
    const now = Date.now();
    await claimCaptureState(db, {userId:'alice',clientCaptureId:captureId,captureId:'cap',fingerprint:'fp',leaseToken:'capture',leaseUntil:new Date(now+60000).toISOString(),nowIso:new Date(now).toISOString(),expiresAt:new Date(now+86400000).toISOString()});
    await prepareOutboxInsert(db, {jobId:'job',userId:'alice',jobType:'memory.extract',dedupeKey:captureId,payload:{captureId,transcript:'My sister is Maya.'},now}).run();
    expect(await claimOutboxJob(db,'job','lease',now,now+60000)).toBe(true);
    env = {DB:db,GEMINI_MODEL:'test',GEMINI_API_KEY:'key',GOOGLE_CLIENT_ID:'cid',GOOGLE_CLIENT_SECRET:'secret'};
  });
  afterEach(() => {vi.unstubAllGlobals(); vi.restoreAllMocks();});
  const response = (
    usageMetadata: Record<string, unknown> | undefined = { promptTokenCount: 17, candidatesTokenCount: 9 },
    includeUsageMetadata = usageMetadata !== undefined,
  ) =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    candidates: [{ content: 'User has a sister named Maya.', core: false }],
                  }),
                },
              ],
            },
          },
        ],
        ...(includeUsageMetadata && usageMetadata !== undefined ? { usageMetadata } : {}),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  const seedTurn = async (promptTokens: number | null = null, outputTokens: number | null = null) => {
    await db
      .prepare("INSERT INTO conversations(conversation_id,user_id,title,created_at,updated_at) VALUES('conv','alice','Test','2026','2026')")
      .run();
    await db
      .prepare("INSERT INTO conversation_turns(user_id,client_capture_id,conversation_id,question,answer,created_at,actions_json,prompt_tokens,output_tokens) VALUES('alice',?,'conv','My sister is Maya.','Got it.','2026','[]',?,?)")
      .bind(captureId, promptTokens, outputTokens)
      .run();
  };
  const readUsage = async (table: 'capture_state' | 'conversation_turns') =>
    db
      .prepare(`SELECT prompt_tokens, output_tokens FROM ${table} WHERE user_id=? AND client_capture_id=?`)
      .bind('alice', captureId)
      .first<{ prompt_tokens: number | null; output_tokens: number | null }>();
  it('checkpoints candidates and input/output usage once on capture and turn, then replays deterministic mutations', async () => {
    await seedTurn(100, 20);
    await db
      .prepare('UPDATE capture_state SET prompt_tokens=?, output_tokens=? WHERE user_id=? AND client_capture_id=?')
      .bind(100, 20, 'alice', captureId)
      .run();
    const fetchMock = vi.fn().mockResolvedValue(response({ promptTokenCount: 17, candidatesTokenCount: 9 }));
    vi.stubGlobal('fetch', fetchMock);
    const job = (await getOutboxJob(db, 'job'))!;
    expect(await processExtractionOutboxJob(env, job, 'lease')).toEqual({ status: 'completed' });
    const checkpointed = (await getOutboxJob(db, 'job'))!;
    expect(checkpointed.checkpoint_json).toBeTruthy();
    expect(await processExtractionOutboxJob(env, checkpointed, 'lease')).toEqual({ status: 'completed' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await readUsage('capture_state')).toEqual({ prompt_tokens: 117, output_tokens: 29 });
    expect(await readUsage('conversation_turns')).toEqual({ prompt_tokens: 117, output_tokens: 29 });
    expect((await db.prepare('SELECT count(*) AS n FROM assistant_memories WHERE user_id=?').bind('alice').first<{ n: number }>())?.n).toBe(1);
  });
  it('preserves explicit zero and keeps missing or invalid background usage NULL', async () => {
    await seedTurn(null, null);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ promptTokenCount: 0, candidatesTokenCount: 'bad' })));
    expect(await processExtractionOutboxJob(env, (await getOutboxJob(db, 'job'))!, 'lease')).toEqual({ status: 'completed' });
    expect(await readUsage('capture_state')).toEqual({ prompt_tokens: 0, output_tokens: null });
    expect(await readUsage('conversation_turns')).toEqual({ prompt_tokens: 0, output_tokens: null });
  });
  it('handles missing usage metadata without converting NULL counts to zero', async () => {
    await seedTurn(null, null);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(undefined, false)));
    expect(await processExtractionOutboxJob(env, (await getOutboxJob(db, 'job'))!, 'lease')).toEqual({ status: 'completed' });
    expect(await readUsage('capture_state')).toEqual({ prompt_tokens: null, output_tokens: null });
    expect(await readUsage('conversation_turns')).toEqual({ prompt_tokens: null, output_tokens: null });
  });
  it('replays old checkpoints without outputTokens and without double counting or overwriting NULLs', async () => {
    await seedTurn(50, null);
    await db
      .prepare('UPDATE capture_state SET prompt_tokens=50, output_tokens=NULL WHERE user_id=? AND client_capture_id=?')
      .bind('alice', captureId)
      .run();
    const oldCheckpoint = JSON.stringify({
      candidates: [{ content: 'User has a sister named Maya.', core: false }],
      promptTokenCount: 17,
    });
    await db.prepare("UPDATE outbox SET checkpoint_json=? WHERE job_id='job'").bind(oldCheckpoint).run();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await processExtractionOutboxJob(env, (await getOutboxJob(db, 'job'))!, 'lease')).toEqual({ status: 'completed' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readUsage('capture_state')).toEqual({ prompt_tokens: 50, output_tokens: null });
    expect(await readUsage('conversation_turns')).toEqual({ prompt_tokens: 50, output_tokens: null });
    expect((await db.prepare('SELECT count(*) AS n FROM assistant_memories WHERE user_id=?').bind('alice').first<{ n: number }>())?.n).toBe(1);
  });
  it('updates live conversation turn once even when capture_state was already pruned', async () => {
    await seedTurn(30, 10);
    await db.prepare('DELETE FROM capture_state WHERE user_id=? AND client_capture_id=?').bind('alice', captureId).run();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ promptTokenCount: 12, candidatesTokenCount: 4 })));
    expect(await processExtractionOutboxJob(env, (await getOutboxJob(db, 'job'))!, 'lease')).toEqual({ status: 'completed' });
    expect(await readUsage('capture_state')).toBeNull();
    expect(await readUsage('conversation_turns')).toEqual({ prompt_tokens: 42, output_tokens: 14 });
  });
  it('retries model failures without saving a checkpoint', async () => {
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('',{status:503})));
    expect(await processExtractionOutboxJob(env,(await getOutboxJob(db,'job'))!,'lease')).toMatchObject({status:'retry',reason:'provider_error'});
    expect((await getOutboxJob(db,'job'))?.checkpoint_json).toBeNull();
  });
  it('cancels before extraction for a deleted capture', async () => {
    await db.prepare('INSERT INTO deleted_conversation_captures(user_id,client_capture_id) VALUES (?,?)').bind('alice',captureId).run();
    const fetchMock=vi.fn(); vi.stubGlobal('fetch',fetchMock);
    expect(await processExtractionOutboxJob(env,(await getOutboxJob(db,'job'))!,'lease')).toEqual({status:'cancelled'});
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('retains expired capture state and journal while extraction is resumable', async () => {
    await db.prepare("UPDATE capture_state SET expires_at='2000' WHERE user_id=? AND client_capture_id=?").bind('alice',captureId).run();
    await db.prepare("INSERT INTO capture_journal_steps(user_id,client_capture_id,step_key,value_json,expires_at) VALUES(?,?,?,?,?)").bind('alice',captureId,'step','{}','2000').run();
    const now=Date.now();
    await claimCaptureState(db, {userId:'alice',clientCaptureId:'other',captureId:'other',fingerprint:'other',leaseToken:'other',leaseUntil:new Date(now+60000).toISOString(),nowIso:new Date(now).toISOString(),expiresAt:new Date(now+86400000).toISOString()});
    expect(await db.prepare('SELECT 1 FROM capture_state WHERE user_id=? AND client_capture_id=?').bind('alice',captureId).first()).toBeTruthy();
    expect(await db.prepare('SELECT 1 FROM capture_journal_steps WHERE user_id=? AND client_capture_id=?').bind('alice',captureId).first()).toBeTruthy();
  });
  it('rejects a stale claim before saving a checkpoint, usage, or memory', async () => {
    await seedTurn(10, 5);
    await db
      .prepare('UPDATE capture_state SET prompt_tokens=10, output_tokens=5 WHERE user_id=? AND client_capture_id=?')
      .bind('alice', captureId)
      .run();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()));
    const job = (await getOutboxJob(db, 'job'))!;
    await db.prepare("UPDATE outbox SET lease_token='other' WHERE job_id='job'").run();
    expect(await processExtractionOutboxJob(env, job, 'lease')).toMatchObject({ status: 'retry' });
    expect((await getOutboxJob(db, 'job'))?.checkpoint_json).toBeNull();
    expect(await readUsage('capture_state')).toEqual({ prompt_tokens: 10, output_tokens: 5 });
    expect(await readUsage('conversation_turns')).toEqual({ prompt_tokens: 10, output_tokens: 5 });
    expect((await db.prepare('SELECT count(*) AS n FROM assistant_memories').first<{ n: number }>())?.n).toBe(0);
  });
  it.each([429, 500, 503])('retries upstream status %s without persisting output', async status => {
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('',{status})));
    expect(await processExtractionOutboxJob(env,(await getOutboxJob(db,'job'))!,'lease')).toMatchObject({status:'retry'});
    expect((await getOutboxJob(db,'job'))?.checkpoint_json).toBeNull();
  });
  it.each([
    Array.from({length:6},(_,i)=>({content:`Fact ${i}`,core:false})),
    [{content:'a'.repeat(501),core:false}],
  ])('rejects candidates outside bounds', async candidates => {
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(JSON.stringify({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({candidates})}]}}]}),{status:200})));
    expect(await processExtractionOutboxJob(env,(await getOutboxJob(db,'job'))!,'lease')).toMatchObject({status:'retry'});
    expect((await getOutboxJob(db,'job'))?.checkpoint_json).toBeNull();
  });
  it('retries a candidate failure with the checkpoint and preserves earlier writes', async () => {
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(JSON.stringify({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({candidates:[{content:'User has a sister named Maya.',core:false},{content:'User enjoys winter hiking.',core:false}]})}]}}]}),{status:200})));
    const original=tools.dispatchAssistantMemory;
    let calls=0;
    vi.spyOn(tools,'dispatchAssistantMemory').mockImplementation(async (...args) => { if (++calls===2) throw new Error('private error'); return original(...args); });
    expect(await processExtractionOutboxJob(env,(await getOutboxJob(db,'job'))!,'lease')).toMatchObject({status:'retry',reason:'provider_error'});
    expect(await processExtractionOutboxJob(env,(await getOutboxJob(db,'job'))!,'lease')).toEqual({status:'completed'});
    expect((await db.prepare('SELECT count(*) AS n FROM assistant_memories').first<{n:number}>())?.n).toBe(2);
    expect((await db.prepare("SELECT count(*) AS n FROM assistant_memories WHERE source='auto' AND is_core=0").first<{n:number}>())?.n).toBe(2);
  });
  it('rejects mismatched capture identity in a job payload', async () => {
    await db.prepare("UPDATE outbox SET payload_json=? WHERE job_id='job'").bind(JSON.stringify({captureId:'other'})).run();
    expect(await processExtractionOutboxJob(env,(await getOutboxJob(db,'job'))!,'lease')).toMatchObject({status:'retry',reason:'invalid_payload'});
  });
  it('does not save a memory or update usage if deletion occurs during model execution', async () => {
    await seedTurn(10, 5);
    await db
      .prepare('UPDATE capture_state SET prompt_tokens=10, output_tokens=5 WHERE user_id=? AND client_capture_id=?')
      .bind('alice', captureId)
      .run();
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => {
      await db.prepare('INSERT INTO deleted_conversation_captures(user_id,client_capture_id) VALUES (?,?)').bind('alice', captureId).run();
      await db.prepare("UPDATE conversations SET deleted_at='2026-12-26T00:00:00.000Z', title='' WHERE user_id='alice' AND conversation_id='conv'").run();
      await db.prepare('DELETE FROM conversation_turns WHERE user_id=? AND client_capture_id=?').bind('alice', captureId).run();
      return response();
    }));
    expect(await processExtractionOutboxJob(env, (await getOutboxJob(db, 'job'))!, 'lease')).toEqual({ status: 'cancelled' });
    expect((await db.prepare('SELECT count(*) AS n FROM assistant_memories').first<{ n: number }>())?.n).toBe(0);
    expect(await readUsage('capture_state')).toEqual({ prompt_tokens: 10, output_tokens: 5 });
    expect(await readUsage('conversation_turns')).toBeNull();
  });
  it('stores large no-history transcripts outside the outbox payload', async () => {
    const now=Date.now(); const id='large';
    await claimCaptureState(db, {userId:'alice',clientCaptureId:id,captureId:id,fingerprint:id,leaseToken:id,leaseUntil:new Date(now+60000).toISOString(),nowIso:new Date(now).toISOString(),expiresAt:new Date(now+86400000).toISOString()});
    const transcript='personal fact '.repeat(2000);
    await saveCaptureResponse(db,{userId:'alice',clientCaptureId:id,responseJson:'{}',responseStatus:200,expiresAt:new Date(now+86400000).toISOString(),extractionTranscript:transcript});
    const row=await db.prepare("SELECT payload_json FROM outbox WHERE user_id='alice' AND dedupe_key=? AND job_type='memory.extract'").bind(id).first<{payload_json:string}>();
    expect(JSON.parse(row!.payload_json)).toEqual({captureId:id});
    expect((await db.prepare('SELECT extraction_transcript FROM capture_state WHERE user_id=? AND client_capture_id=?').bind('alice',id).first<{extraction_transcript:string}>())?.extraction_transcript).toBe(transcript);
  });
  it('treats ambiguous candidates as a durable outcome', async () => {
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(response()));
    vi.spyOn(tools,'dispatchAssistantMemory').mockResolvedValue({response:{success:false,status:'ambiguous_target'}});
    expect(await processExtractionOutboxJob(env,(await getOutboxJob(db,'job'))!,'lease')).toEqual({status:'completed'});
  });
  it('does not overwrite an explicit correction when replaying a saved candidate', async () => {
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(response()));
    expect(await processExtractionOutboxJob(env,(await getOutboxJob(db,'job'))!,'lease')).toEqual({status:'completed'});
    const saved=(await db.prepare('SELECT memory_id,version FROM assistant_memories WHERE user_id=?').bind('alice').first<{memory_id:string;version:number}>())!;
    await updateAssistantMemory(db,'alice',saved.memory_id,saved.version,{content:'My sister is actually named Mia.'},{clientCaptureId:'correction',stepKey:'explicit',fingerprint:'correction'});
    expect(await processExtractionOutboxJob(env,(await getOutboxJob(db,'job'))!,'lease')).toEqual({status:'completed'});
    expect((await db.prepare('SELECT content FROM assistant_memories WHERE memory_id=?').bind(saved.memory_id).first<{content:string}>())?.content).toBe('My sister is actually named Mia.');
  });
  it('does not read a transcript belonging to another user', async () => {
    await db.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('bob','sub-bob','2026','2026')").run();
    await db.prepare("UPDATE outbox SET user_id='bob',payload_json=? WHERE job_id='job'").bind(JSON.stringify({captureId})).run();
    const fetchMock=vi.fn(); vi.stubGlobal('fetch',fetchMock);
    expect(await processExtractionOutboxJob(env,(await getOutboxJob(db,'job'))!,'lease')).toEqual({status:'cancelled'});
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('does not retain a mutation plan after a worker loses its claim', async () => {
    await db.prepare("UPDATE outbox SET lease_token='new-owner' WHERE job_id='job'").run();
    await expect(tools.dispatchAssistantMemory(env,'alice',captureId,'bg-memory-0','remember',{content:'User likes tea.',core:false},{source:'auto',extractionClaim:{jobId:'job',leaseToken:'lease'}})).rejects.toThrow();
    expect((await db.prepare('SELECT count(*) AS n FROM assistant_memory_plans').first<{n:number}>())?.n).toBe(0);
  });
  it('allows expiry of retained capture data after failed job input is scrubbed', async () => {
    await db.prepare("UPDATE outbox SET status='failed',payload_json='{}' WHERE job_id='job'").run();
    await db.prepare("UPDATE capture_state SET expires_at='2000' WHERE user_id='alice' AND client_capture_id=?").bind(captureId).run();
    const now=Date.now();
    await claimCaptureState(db,{userId:'alice',clientCaptureId:'new',captureId:'new',fingerprint:'new',leaseToken:'new',leaseUntil:new Date(now+60000).toISOString(),nowIso:new Date(now).toISOString(),expiresAt:new Date(now+86400000).toISOString()});
    expect(await db.prepare('SELECT 1 FROM capture_state WHERE user_id=? AND client_capture_id=?').bind('alice',captureId).first()).toBeNull();
  });
});
