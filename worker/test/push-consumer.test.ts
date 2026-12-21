import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createMockD1 } from './helpers/mockD1';
import { processMemoryNotification } from '../src/push/consumer';
import { createAssistantMemory } from '../src/assistant-memory/repository';
import { getOutboxJob, redriveOutboxJob } from '../src/outbox';
import type { Env } from '../src/types/env';
vi.mock('../src/push/fcm', () => ({ sendFcm: vi.fn() }));
import { sendFcm } from '../src/push/fcm';
let db:D1Database, dispose:()=>Promise<void>, env:Env;
beforeAll(async()=>{
 ({db,dispose}=await createMockD1());
 env={DB:db,FCM_SERVICE_ACCOUNT_JSON:'configured',GEMINI_MODEL:'test',GEMINI_API_KEY:'test',GOOGLE_CLIENT_ID:'test',GOOGLE_CLIENT_SECRET:'test'};
 const now=Date.now(), date=new Date(now-1000).toISOString();
 await db.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('u','u','t','t')").run();
 for(const id of ['a','b']) {
  await db.prepare('INSERT INTO devices(id,user_id,label,token_hash,created_at) VALUES(?,?,?,?,?)').bind(id,'u',id,id,date).run();
  await db.prepare('INSERT INTO push_devices(device_id,user_id,token,generation,registered_at,updated_at) VALUES(?,?,?,?,?,?)').bind(id,'u',`token-${id}`,`gen-${id}`,date,date).run();
 }
 await createAssistantMemory(db,'u','m',{content:'fact',core:false},{clientCaptureId:'x',stepKey:'x',fingerprint:'x'});
 await db.prepare("INSERT INTO memory_notification_events(event_id,user_id,capture_id,created_at,expires_at) VALUES('event','u','capture',?,?)").bind(now,now+100000).run();
 await db.prepare("INSERT INTO memory_notification_items(event_id,memory_id) VALUES('event','m')").run();
 await db.prepare("INSERT INTO outbox(job_id,user_id,job_type,dedupe_key,payload_json,status,lease_token,lease_expires_at,created_at,updated_at) VALUES('notify','u','memory.notify','event',?,'processing','lease',?,?,?)").bind(JSON.stringify({eventId:'event'}),now+100000,now,now).run();
});
afterAll(async()=>{if(dispose) await dispose();});
it('delivers other devices when one fails and persists outcomes',async()=>{
 vi.mocked(sendFcm).mockResolvedValueOnce({status:'retry',retryAfterSeconds:60}).mockResolvedValueOnce({status:'sent'});
 const job=(await getOutboxJob(db,'notify'))!;
 expect(await processMemoryNotification(env,job,'lease')).toMatchObject({status:'retry',progress:true});
 const rows=(await db.prepare('SELECT generation,status,attempts,next_attempt_at FROM memory_notification_targets ORDER BY generation').all<{generation:string;status:string;attempts:number;next_attempt_at:number}>()).results;
 expect(rows.map(r=>[r.generation,r.status,r.attempts])).toEqual([['gen-a','pending',1],['gen-b','sent',1]]);
 expect(rows[0]!.next_attempt_at).toBeGreaterThanOrEqual(Date.now()+59000);
 expect(vi.mocked(sendFcm).mock.calls[0]![2]).toBe('event');
 expect(vi.mocked(sendFcm).mock.calls[0]![4]).toBeLessThanOrEqual(100);
});
it('fences stale lease and cancels without configuration',async()=>{
 const job=(await getOutboxJob(db,'notify'))!;
 expect(await processMemoryNotification({...env,FCM_SERVICE_ACCOUNT_JSON:undefined},job,'lease')).toEqual({status:'cancelled'});
 await db.prepare("UPDATE memory_notification_targets SET next_attempt_at=0 WHERE generation='gen-a'").run();
 vi.mocked(sendFcm).mockClear();
 await processMemoryNotification(env,job,'stale');
 expect(sendFcm).not.toHaveBeenCalled();
});
it('redrives failed targets without resending completed ones',async()=>{
 await db.prepare("UPDATE memory_notification_targets SET status='failed',attempts=10 WHERE generation='gen-a'").run();
 await db.prepare("UPDATE outbox SET status='failed',lease_token=NULL,lease_expires_at=NULL WHERE job_id='notify'").run();
 expect(await redriveOutboxJob(env,'u','notify')).toBe(true);
 const rows=(await db.prepare('SELECT generation,status,attempts FROM memory_notification_targets ORDER BY generation').all()).results;
 expect(rows).toEqual([{generation:'gen-a',status:'pending',attempts:0},{generation:'gen-b',status:'sent',attempts:1}]);
});
it('stops at the retry budget and removes invalid tokens',async()=>{
 await db.prepare("UPDATE outbox SET status='processing',lease_token='lease',lease_expires_at=? WHERE job_id='notify'").bind(Date.now()+100000).run();
 await db.prepare("UPDATE memory_notification_targets SET status='pending',attempts=9,next_attempt_at=0 WHERE generation='gen-a'").run();
 vi.mocked(sendFcm).mockReset().mockResolvedValueOnce({status:'retry'});
 const job=(await getOutboxJob(db,'notify'))!;
 expect(await processMemoryNotification(env,job,'lease')).toMatchObject({status:'retry',terminal:true});
 expect(await db.prepare("SELECT status,attempts FROM memory_notification_targets WHERE generation='gen-a'").first()).toEqual({status:'failed',attempts:10});
 await db.prepare("UPDATE memory_notification_targets SET status='pending',attempts=0,next_attempt_at=0 WHERE generation='gen-a'").run();
 vi.mocked(sendFcm).mockResolvedValueOnce({status:'invalid_token'});
 expect(await processMemoryNotification(env,job,'lease')).toEqual({status:'completed'});
 expect(await db.prepare("SELECT * FROM push_devices WHERE generation='gen-a'").first()).toBeNull();
});
it('cancels expired events without contacting FCM',async()=>{
 await db.prepare("UPDATE memory_notification_events SET expires_at=0 WHERE event_id='event'").run();
 vi.mocked(sendFcm).mockClear();
 expect(await processMemoryNotification(env,(await getOutboxJob(db,'notify'))!,'lease')).toEqual({status:'cancelled'});
 expect(sendFcm).not.toHaveBeenCalled();
});
it('continues in bounded batches beyond twenty devices',async()=>{
 const now=Date.now(), date=new Date(now-1000).toISOString();
 await db.prepare("UPDATE memory_notification_events SET created_at=?,expires_at=? WHERE event_id='event'").bind(now,now+600000).run();
 for(let i=0;i<25;i++) {
  const id=`z${i}`;
  await db.prepare('INSERT INTO devices(id,user_id,label,token_hash,created_at) VALUES(?,?,?,?,?)').bind(id,'u',id,id,date).run();
  await db.prepare('INSERT INTO push_devices(device_id,user_id,token,generation,registered_at,updated_at) VALUES(?,?,?,?,?,?)').bind(id,'u',id,`gen-${id}`,date,date).run();
 }
 vi.mocked(sendFcm).mockReset().mockResolvedValue({status:'sent'});
 const job=(await getOutboxJob(db,'notify'))!;
 expect(await processMemoryNotification(env,job,'lease')).toMatchObject({status:'retry',progress:true});
 expect(sendFcm).toHaveBeenCalledTimes(20);
 expect(await processMemoryNotification(env,job,'lease')).toEqual({status:'completed'});
 expect(sendFcm).toHaveBeenCalledTimes(25);
});
