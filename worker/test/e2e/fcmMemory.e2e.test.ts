import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import worker, { app } from '../../src/index';
import { createMockQueue } from '../helpers/mockQueue';
import { sha256Hex } from '../../src/auth';
import { claimOutboxJob, getOutboxJob, prepareOutboxInsert } from '../../src/outbox';
import { createMockD1 } from '../helpers/mockD1';
import { installTimingSafeEqualShim } from '../helpers/timingSafeEqual';
import type { Env } from '../../src/types/env';
let db: D1Database;
let dispose: (() => Promise<void>) | undefined;
let env: Env;
let restoreTimingSafeEqual: (() => void) | undefined;
const req = (path: string, init: RequestInit = {}) =>
  app.request(`https://harness.example${path}`, init, env);
const json=(v:unknown) => ({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(v)});
const auth=(t:string)=>({Authorization:`Bearer ${t}`,'Content-Type':'application/json'});
async function pair(user:string) {
 const now=new Date().toISOString(), expiry=new Date(Date.now()+3600000).toISOString();
 await db.prepare('INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)').bind(user,user,now,now).run();
 await db.prepare('INSERT INTO sessions(id,token_hash,user_id,csrf_token,expires_at,created_at) VALUES(?,?,?,?,?,?)').bind(user,await sha256Hex(user),user,'csrf',expiry,now).run();
 const start=await req('/pairing/start',json({label:'Test watch'})); expect(start.status).toBe(201);
 const a=await start.json() as {attempt_id:string;poll_secret:string;user_code:string};
 expect((await req('/setup/devices/link',{method:'POST',headers:{Cookie:`setup_session=${user}`,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({csrf_token:'csrf',code:a.user_code,label:'Test watch'}).toString()})).status).toBe(302);
 const poll=await req('/pairing/poll',json({attempt_id:a.attempt_id,poll_secret:a.poll_secret})); expect(poll.status).toBe(200);
 return (await poll.json() as {device_token:string}).device_token;
}
beforeAll(async () => {
  restoreTimingSafeEqual = installTimingSafeEqualShim();
  try {
    ({ db, dispose } = await createMockD1());
    env = {
      DB: db,
      GEMINI_MODEL: 'test',
      GEMINI_API_KEY: 'test',
      GOOGLE_CLIENT_ID: 'test',
      GOOGLE_CLIENT_SECRET: 'test',
    };
  } catch (error) {
    restoreTimingSafeEqual();
    restoreTimingSafeEqual = undefined;
    throw error;
  }
});

afterAll(async () => {
  try {
    await dispose?.();
  } finally {
    restoreTimingSafeEqual?.();
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it('pairs, captures, publishes and delivers one grouped notification, and protects review and forget',async()=>{
 const watch=await pair('alice'), other=await pair('bob');
 const registration=await req('/v1/device/push-token',{method:'PUT',headers:auth(watch),body:JSON.stringify({token:'synthetic-device-token'})});expect(registration.status).toBe(200);const generation=(await registration.json() as {generation:string}).generation;expect(generation).toBeTruthy();
 const keys=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
 const keyBytes=new Uint8Array(await crypto.subtle.exportKey('pkcs8',keys.privateKey));
 const privateKey=`-----BEGIN PRIVATE KEY-----\n${Buffer.from(keyBytes).toString('base64')}\n-----END PRIVATE KEY-----`;
 const queue=createMockQueue('wearos-memory-notify');
 env={...env,FCM_QUEUE:queue.queue,FCM_SERVICE_ACCOUNT_JSON:JSON.stringify({project_id:'test-project',client_email:'test@example.com',private_key:privateKey})};
 const extractQueue=createMockQueue('wearos-memory-extract');
 env={...env,MEMORY_EXTRACT_QUEUE:extractQueue.queue,GEMINI_SEARCH_ENABLED:'true'};
 const captureId='22222222-3333-4444-8555-666666666666';
 const responses=[Response.json({candidates:[{finishReason:'STOP',content:{role:'model',parts:[{text:JSON.stringify({status:'ok',transcript:'I prefer green tea and enjoy long hikes. What is the weather?',display_summary:'Weather',display_subtitle:'',answer:'Synthetic weather answer.'})}]},groundingMetadata:{webSearchQueries:['weather'],groundingChunks:[{web:{uri:'https://example.com/weather'}}],searchEntryPoint:{renderedContent:'<div>Search</div>'}}}]}),Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({candidates:[{content:'User prefers green tea.',core:false},{content:'User enjoys long hikes.',core:false}]})}]}}]})];
 const mock=vi.fn(async()=>{const next=responses.shift();if(!next)throw new Error('Unexpected provider call');return next;});vi.stubGlobal('fetch',mock);
 const tasks:Promise<unknown>[]=[];const ctx={waitUntil:(p:Promise<unknown>)=>{tasks.push(p);},passThroughOnException:()=>{},props:{}} as unknown as ExecutionContext;
 const capture=()=>{const form=new FormData();form.append('audio',new File([new Uint8Array([9,8,7,6])],'clip.m4a',{type:'audio/mp4'}));form.append('recorded_at','2026-06-15T14:30:00Z');form.append('timezone','America/Los_Angeles');form.append('client_capture_id',captureId);return app.request('/v1/capture',{method:'POST',headers:{Authorization:`Bearer ${watch}`,'Idempotency-Key':captureId},body:form},env,ctx);};
 const response=await capture();expect(response.status).toBe(201);expect((await response.json() as {answer:string}).answer).toBe('Synthetic weather answer.');
 expect(await db.prepare("SELECT 1 FROM assistant_memories WHERE user_id='alice'").first()).toBeNull();
 await Promise.all(tasks);expect(extractQueue.pending).toHaveLength(1);
 const extracted=extractQueue.batch();await worker.queue(extracted.batch,env);expect(extracted.acknowledged).toHaveLength(1);expect(mock).toHaveBeenCalledTimes(2);
 expect((await capture()).status).toBe(200);expect(mock).toHaveBeenCalledTimes(2);
 expect(extractQueue.pending).toHaveLength(0);expect(queue.pending).toHaveLength(1);
 const events=await db.prepare("SELECT event_id FROM memory_notification_events WHERE user_id='alice'").all<{event_id:string}>();expect(events.results).toHaveLength(1);const eventId=events.results[0]!.event_id;
 const jobs=await db.prepare("SELECT payload_json FROM outbox WHERE job_type='memory.notify'").all<{payload_json:string}>();expect(jobs.results).toHaveLength(1);expect(JSON.parse(jobs.results[0]!.payload_json)).toEqual({eventId});
 const requests: {url:string;init:RequestInit}[]=[];
 vi.stubGlobal('fetch',vi.fn(async (url:string,init:RequestInit)=>{ requests.push({url:String(url),init}); return String(url).includes('oauth2.googleapis.com') ? Response.json({access_token:'synthetic-access',expires_in:3600}) : Response.json({name:'accepted'}); }));
 const delivery=queue.batch(); expect(delivery.batch.messages).toHaveLength(1);
 await worker.queue(delivery.batch,env);expect(delivery.acknowledged).toHaveLength(1);expect(delivery.retried).toHaveLength(0);
 const sent=requests.filter(r=>r.url.includes('fcm.googleapis.com'));expect(sent).toHaveLength(1);
 const message=JSON.parse(sent[0]!.init.body as string).message;
 expect(message.data).toEqual({type:'memory_notification',event_id:eventId,generation});
 expect(message.token).toBe('synthetic-device-token');
 const duplicate=queue.batch([{jobId:delivery.acknowledged[0]!}]);await worker.queue(duplicate.batch,env);expect(duplicate.acknowledged).toHaveLength(1);
 expect(requests.filter(r=>r.url.includes('fcm.googleapis.com'))).toHaveLength(1);

 const path=`/v1/memory-notifications/${eventId}`;expect((await req(path)).status).toBe(401);expect((await req(path,{headers:auth(other)})).status).toBe(404);
 const review=await req(path,{headers:auth(watch)});expect(review.status).toBe(200);const data=await review.json() as {memories:{memory_id:string;version:number}[]};expect(data.memories).toHaveLength(2);
 const memory=data.memories[0]!;const remove=()=>req(`${path}/memories/${memory.memory_id}`,{method:'DELETE',headers:auth(watch),body:JSON.stringify({version:memory.version,mutation_id:'forget-1'})});
 expect((await remove()).status).toBe(204);expect((await remove()).status).toBe(204);
 expect(await db.prepare('SELECT 1 FROM assistant_memories WHERE user_id=? AND memory_id=?').bind('alice',memory.memory_id).first()).toBeNull();
 expect(await db.prepare("SELECT 1 FROM outbox WHERE user_id=? AND job_type='memory.index' AND json_extract(payload_json,'$.operation')='delete' AND json_extract(payload_json,'$.memoryId')=?").bind('alice',memory.memory_id).first()).toBeTruthy();expect(mock).toHaveBeenCalledTimes(2);
});
it('keeps a committed partial save recoverable if terminal notification finalization rolls back',async()=>{
 const {createAssistantMemory}=await import('../../src/assistant-memory/repository');
 const {retryOutboxJob}=await import('../../src/outbox');
 const now=Date.now();
 await prepareOutboxInsert(db,{jobId:'partial',userId:'alice',jobType:'memory.extract',dedupeKey:'partial-capture',payload:{captureId:'partial-capture',transcript:'synthetic'},now}).run();
 expect(await claimOutboxJob(db,'partial','partial-lease',now,now+60000)).toBe(true);
 await createAssistantMemory(db,'alice','partial-memory',{content:'A synthetic durable fact',core:false,source:'auto'},{clientCaptureId:'partial-capture',stepKey:'candidate',fingerprint:'synthetic',extractionClaim:{jobId:'partial',leaseToken:'partial-lease'}});
 await db.prepare("CREATE TRIGGER fail_notify_test BEFORE INSERT ON outbox WHEN NEW.job_type='memory.notify' BEGIN SELECT RAISE(ABORT,'injected'); END").run();
 await expect(retryOutboxJob(db,'partial','partial-lease',now,now,'processing_error',true)).rejects.toThrow();
 expect((await getOutboxJob(db,'partial'))?.status).toBe('processing');
 expect(await db.prepare("SELECT 1 FROM memory_notification_events WHERE capture_id='partial-capture'").first()).toBeNull();
 expect(await db.prepare("SELECT 1 FROM assistant_memories WHERE memory_id='partial-memory'").first()).toBeTruthy();
 await db.prepare('DROP TRIGGER fail_notify_test').run();
 expect(await retryOutboxJob(db,'partial','partial-lease',now,now,'processing_error',true)).toBe(true);
 expect(await db.prepare("SELECT 1 FROM memory_notification_events WHERE capture_id='partial-capture'").first()).toBeTruthy();
});

it('cancels undelivered jobs during scheduled recovery without FCM configuration',async()=>{
 const now=Date.now();
 await prepareOutboxInsert(db,{jobId:'no-config',userId:'alice',jobType:'memory.notify',dedupeKey:'no-config-event',payload:{eventId:'no-config-event'},now}).run();
 const pending:Promise<unknown>[]=[];const context={waitUntil:(p:Promise<unknown>)=>pending.push(p),passThroughOnException:()=>{}} as unknown as ExecutionContext;
 worker.scheduled({} as ScheduledController,{...env,FCM_SERVICE_ACCOUNT_JSON:undefined},context);await Promise.all(pending);
 expect((await getOutboxJob(db,'no-config'))?.status).toBe('cancelled');
});
it('applies migrations incrementally to a seeded prior local D1 database',async()=>{
 const {Miniflare}=await import('miniflare'); const {readdirSync,readFileSync}=await import('node:fs');
 const mf=new Miniflare({workers:[{config:{name:'fcm-migration-test',compatibilityDate:'2025-01-01',manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:"export default { fetch() { return new Response('ok'); } }"}}},env:{DB:{type:'d1',id:`fcm-migrate-${crypto.randomUUID()}`}}}}]});
 try {
  const local=await mf.getD1Database('DB') as unknown as D1Database;
  const dir=new URL('../../migrations/',import.meta.url);
  const files=readdirSync(dir).filter(n=>n.endsWith('.sql')).sort();
  expect(files).toContain('0018_notification_targets.sql');
  for(const name of files){
   if(name.startsWith('0016_')){
    await local.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('legacy','legacy-sub','t','t')").run();
    await local.prepare("INSERT INTO devices(id,user_id,label,created_at) VALUES('legacy-device','legacy','watch','t')").run();
    await local.prepare("INSERT INTO assistant_memories(user_id,memory_id,content,is_core,created_at,updated_at,version,source) VALUES('legacy','legacy-memory','synthetic',0,'t','t',1,'explicit')").run();
    await local.prepare("INSERT INTO outbox(job_id,user_id,job_type,dedupe_key,payload_json,status,lease_token,lease_expires_at,checkpoint_json,created_at,updated_at) VALUES('legacy-job','legacy','memory.extract','legacy-capture','{}','processing','lease',123,'checkpoint',1,2)").run();
   }
   const statements=readFileSync(new URL(name,dir),'utf8').replace(/(CREATE TRIGGER[\s\S]*?BEGIN[\s\S]*?);([\s\S]*?END);/gi,'$1__TRIGGER_SEMICOLON__$2;').split(';').map(s=>s.replaceAll('__TRIGGER_SEMICOLON__',';').trim()).filter(Boolean);
   await local.batch(statements.map(s=>local.prepare(s)));
  }
  expect(await local.prepare("SELECT id FROM devices WHERE id='legacy-device'").first()).toBeTruthy();
  expect(await local.prepare("SELECT memory_id FROM assistant_memories WHERE memory_id='legacy-memory'").first()).toBeTruthy();
  expect(await local.prepare("SELECT status,lease_token,lease_expires_at,checkpoint_json FROM outbox WHERE job_id='legacy-job'").first()).toEqual({status:'processing',lease_token:'lease',lease_expires_at:123,checkpoint_json:'checkpoint'});
  expect(await local.prepare("SELECT name FROM sqlite_master WHERE name='memory_notification_targets'").first()).toBeTruthy();
 } finally {await mf.dispose();}
});
