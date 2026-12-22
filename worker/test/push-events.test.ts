import { beforeAll, afterAll, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createMockD1 } from './helpers/mockD1';
import { createAssistantMemory } from '../src/assistant-memory/repository';
import { finishOutboxJob, retryOutboxJob } from '../src/outbox';
import { memoryNotificationRoutes } from '../src/push/routes';
import type { Env, AppVariables } from '../src/types/env';
let db: D1Database, dispose: () => Promise<void>, env: Env;
const app = new Hono<{Bindings: Env; Variables: AppVariables}>();
app.use('/v1/*', async(c,next) => { c.set('userId',c.req.header('X-User') ?? 'u'); c.set('deviceId','d'); await next(); });
app.route('/v1', memoryNotificationRoutes);
const req = (path:string, method='GET', body?:unknown, user='u') => app.request(path,{ method, headers:{'X-User':user,'Content-Type':'application/json'}, ...(body ? {body:JSON.stringify(body)} : {}) },env);
beforeAll(async () => {
 ({db,dispose}=await createMockD1());
 env={DB:db,GEMINI_MODEL:'test',GEMINI_API_KEY:'test',GOOGLE_CLIENT_ID:'test',GOOGLE_CLIENT_SECRET:'test'};
 for (const u of ['u','other']) await db.prepare('INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)').bind(u,u,'t','t').run();
});
afterAll(async()=>{if(dispose) await dispose();});
it('atomically groups committed candidates and supports owned, versioned review and retry',async()=>{
 const now=Date.now();
 await db.prepare("INSERT INTO outbox(job_id,user_id,job_type,dedupe_key,payload_json,status,lease_token,lease_expires_at,created_at,updated_at) VALUES('job','u','memory.extract','capture','{}','processing','lease',?,?,?)").bind(now+100000,now,now).run();
 for(const id of ['a','b']) await createAssistantMemory(db,'u',id,{content:`fact ${id}`,core:false,source:'auto'},{clientCaptureId:'capture',stepKey:id,fingerprint:id,extractionClaim:{jobId:'job',leaseToken:'lease'}});
 expect(await finishOutboxJob(db,'job','lease',now,'completed')).toBe(true);
 const event=await db.prepare('SELECT * FROM memory_notification_events').first<{event_id:string}>();
 expect(event).toBeTruthy();
 expect((await db.prepare("SELECT * FROM outbox WHERE job_type='memory.notify'").all()).results).toHaveLength(1);
 const path=`/v1/memory-notifications/${event!.event_id}`;
 expect((await req(path,'GET',undefined,'other')).status).toBe(404);
 const res=await req(path); expect(res.status).toBe(200); expect((await res.json() as {memories:unknown[]}).memories).toHaveLength(2);
 expect((await req(`${path}/memories/missing`,'DELETE',{version:1,mutation_id:'m'})).status).toBe(404);
 expect((await req(`${path}/memories/a`,'DELETE',{version:2,mutation_id:'m'})).status).toBe(409);
 await db.prepare("CREATE TRIGGER fail_memory_delete BEFORE DELETE ON assistant_memories BEGIN SELECT RAISE(ABORT,'storage failure'); END").run();
 try {
  expect((await req(`${path}/memories/b`,'DELETE',{version:1,mutation_id:'storage-failure'})).status).toBe(500);
  expect(await db.prepare("SELECT memory_id FROM assistant_memories WHERE memory_id='b'").first()).toBeTruthy();
 } finally {
  await db.prepare('DROP TRIGGER fail_memory_delete').run();
 }
 expect((await req(`${path}/memories/a`,'DELETE',{version:1,mutation_id:'m'})).status).toBe(204);
 expect((await req(`${path}/memories/a`,'DELETE',{version:1,mutation_id:'m'})).status).toBe(204);
 expect((await (await req(path)).json() as {memories:unknown[]}).memories).toHaveLength(1);
});
it('finalizes committed candidates on terminal failure',async()=>{
 const now=Date.now();
 await db.prepare("INSERT INTO outbox(job_id,user_id,job_type,dedupe_key,payload_json,status,lease_token,lease_expires_at,created_at,updated_at) VALUES('job2','u','memory.extract','capture2','{}','processing','lease',?,?,?)").bind(now+100000,now,now).run();
 await createAssistantMemory(db,'u','c',{content:'fact c',core:false,source:'auto'},{clientCaptureId:'capture2',stepKey:'c',fingerprint:'c',extractionClaim:{jobId:'job2',leaseToken:'lease'}});
 expect(await retryOutboxJob(db,'job2','lease',now,now,'processing_error',true)).toBe(true);
 expect(await db.prepare("SELECT event_id FROM memory_notification_events WHERE capture_id='capture2'").first()).toBeTruthy();
});
it('does not produce an event without newly created candidates',async()=>{
 const now=Date.now();
 await db.prepare("INSERT INTO outbox(job_id,user_id,job_type,dedupe_key,payload_json,status,lease_token,lease_expires_at,created_at,updated_at) VALUES('empty','u','memory.extract','empty','{}','processing','lease',?,?,?)").bind(now+100000,now,now).run();
 expect(await finishOutboxJob(db,'empty','lease',now,'completed')).toBe(true);
 expect(await db.prepare("SELECT * FROM memory_notification_events WHERE capture_id='empty'").first()).toBeNull();
});
it('retains one event and job when failed extraction resumes',async()=>{
 const now=Date.now();
 await db.prepare("UPDATE outbox SET status='processing',lease_token='new-lease',lease_expires_at=? WHERE job_id='job2'").bind(now+100000).run();
 await createAssistantMemory(db,'u','d',{content:'fact d',core:false,source:'auto'},{clientCaptureId:'capture2',stepKey:'d',fingerprint:'d',extractionClaim:{jobId:'job2',leaseToken:'new-lease'}});
 expect(await finishOutboxJob(db,'job2','new-lease',now,'completed')).toBe(true);
 const events=await db.prepare("SELECT event_id FROM memory_notification_events WHERE capture_id='capture2'").all<{event_id:string}>();
 expect(events.results).toHaveLength(1);
 expect((await db.prepare('SELECT * FROM memory_notification_items WHERE event_id=?').bind(events.results[0]!.event_id).all()).results).toHaveLength(2);
 expect((await db.prepare("SELECT * FROM outbox WHERE job_type='memory.notify' AND dedupe_key=?").bind(events.results[0]!.event_id).all()).results).toHaveLength(1);
});
it('finalizes committed candidates when an abandoned claim exhausts recovery',async()=>{
 const now=Date.now();
 await db.prepare("INSERT INTO outbox(job_id,user_id,job_type,dedupe_key,payload_json,status,lease_token,lease_expires_at,recovery_attempts,created_at,updated_at) VALUES('abandoned','u','memory.extract','abandoned','{}','processing','lease',?,20,?,?)").bind(now+100000,now,now).run();
 await createAssistantMemory(db,'u','e',{content:'fact e',core:false,source:'auto'},{clientCaptureId:'abandoned',stepKey:'e',fingerprint:'e',extractionClaim:{jobId:'abandoned',leaseToken:'lease'}});
 const {claimOutboxJob}=await import('../src/outbox');
 expect(await claimOutboxJob(db,'abandoned','new',now+100001,now+200000)).toBe(false);
 expect(await db.prepare("SELECT event_id FROM memory_notification_events WHERE capture_id='abandoned'").first()).toBeTruthy();
});
it('does not delete a memory if event expires before the mutation transaction',async()=>{
 const e=await db.prepare("SELECT event_id FROM memory_notification_events WHERE capture_id='capture2'").first<{event_id:string}>();
 const {deleteAssistantMemory}=await import('../src/assistant-memory/repository');
 await db.prepare('UPDATE memory_notification_events SET expires_at=0 WHERE event_id=?').bind(e!.event_id).run();
 await expect(deleteAssistantMemory(db,'u','d',1,{clientCaptureId:'notification-race',stepKey:'delete',fingerprint:'f',notificationEventId:e!.event_id})).rejects.toThrow();
 expect(await db.prepare("SELECT memory_id FROM assistant_memories WHERE memory_id='d'").first()).toBeTruthy();
});
it('rolls back finalization if the notification job cannot be inserted',async()=>{
 const now=Date.now();
 await db.prepare("INSERT INTO outbox(job_id,user_id,job_type,dedupe_key,payload_json,status,lease_token,lease_expires_at,created_at,updated_at) VALUES('rollback','u','memory.extract','rollback','{}','processing','lease',?,?,?)").bind(now+100000,now,now).run();
 await createAssistantMemory(db,'u','rollback-memory',{content:'rollback fact',core:false,source:'auto'},{clientCaptureId:'rollback',stepKey:'step',fingerprint:'step',extractionClaim:{jobId:'rollback',leaseToken:'lease'}});
 await db.prepare("CREATE TRIGGER fail_notification BEFORE INSERT ON outbox WHEN NEW.job_type='memory.notify' BEGIN SELECT RAISE(ABORT,'test'); END").run();
 await expect(finishOutboxJob(db,'rollback','lease',now,'completed')).rejects.toThrow();
 expect(await db.prepare("SELECT * FROM memory_notification_events WHERE capture_id='rollback'").first()).toBeNull();
 expect((await db.prepare("SELECT status FROM outbox WHERE job_id='rollback'").first<{status:string}>())?.status).toBe('processing');
 await db.prepare('DROP TRIGGER fail_notification').run();
 expect(await finishOutboxJob(db,'rollback','lease',now,'completed')).toBe(true);
});
