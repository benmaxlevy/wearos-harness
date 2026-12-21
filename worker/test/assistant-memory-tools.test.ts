import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMockD1 } from './helpers/mockD1';
import { dispatchAssistantMemory as dispatch } from '../src/assistant-memory/tools';
import type { Env } from '../src/types/env';

describe('native assistant memory tools',()=>{
 let env:Env; let dispose:()=>Promise<void>;
 beforeAll(async()=>{const setup=await createMockD1(); dispose=setup.dispose; env={DB:setup.db} as Env; await env.DB.prepare('INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)').bind('user','sub','2026','2026').run();});
 afterAll(async()=>{await dispose?.();});
 const call=(capture:string,name:string,args:Record<string,unknown>,step='tool-0-0')=>dispatch(env,'user',capture,step,name,args);
 it('replays a planned create even after its candidate set changes, and skips exact duplicates',async()=>{
  const args={content:'Avery likes jasmine tea',core:true};
  const first=await call('create','remember',args);
  expect(first.action).toMatchObject({domain:'assistant-memory',op:'create'});
  expect(await call('create','remember',args)).toEqual(first);
  expect((await call('duplicate','remember',args)).response.changed).toBe(false);
  const recalled=await call('recall','recall',{query:'jasmine'});
  expect(recalled.response.memories).toMatchObject([{content:args.content,core:true}]);
  expect((await call('ambiguous','remember',{content:'Avery likes jasmine coffee'})).response.status).toBe('ambiguous_target');
  expect((await call('distinct','remember',{content:'Avery likes jasmine coffee',distinct:true})).action?.op).toBe('create');
 });
 it('corrects by version and permanently forgets with stable replay',async()=>{
  const found=await call('correct','recall',{query:'jasmine tea'});
  const memory=(found.response.memories as {memoryId:string;version:number;content:string}[]).find(m=>m.content==='Avery likes jasmine tea')!;
  const corrected=await call('correct','remember',{memory_id:memory.memoryId,version:1,content:'Avery likes green tea'},'tool-1-0');
  expect(corrected.action?.op).toBe('update');
  await expect(call('stale','forget',{memory_id:memory.memoryId,version:1})).rejects.toThrow('Recall the target');
  await call('delete','recall',{query:'green tea'});
  const removed=await call('delete','forget',{memory_id:memory.memoryId,version:2},'tool-1-0');
  expect(removed.action?.op).toBe('delete');
  expect(await call('delete','forget',{memory_id:memory.memoryId,version:2},'tool-1-0')).toEqual(removed);
 });
});
