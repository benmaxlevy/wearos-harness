import type { Env } from '../types/env';
import type { CaptureAction } from '../types/capture';
import { admitCaptureWork } from '../db';
import { CaptureStoppedError } from '../utils/http';
import { createMemory, updateMemory, deleteMemory } from './repository';
import { searchMemories } from './search';

const fields: Record<string, string[]> = { memory_add:['title','content','tags'], memory_search:['query','tags','from','to','limit'], memory_edit:['memory_id','version','title','content','tags'], memory_delete:['memory_id','version'] };
export async function dispatchMemory(
  env: Env,
  userId: string,
  captureId: string,
  stepKey: string,
  recordedAt: string,
  name: string,
  args: Record<string, unknown>,
  options?: { checkAdmission?: () => Promise<boolean>; leaseToken?: string },
): Promise<{ response: Record<string, unknown>; action?: CaptureAction }> {
  const ensureAdmitted = async () => {
    if (options?.checkAdmission) {
      if (!(await options.checkAdmission())) throw new CaptureStoppedError();
    } else if (options?.leaseToken) {
      if (!(await admitCaptureWork(env.DB, userId, captureId, options.leaseToken))) {
        throw new CaptureStoppedError();
      }
    }
  };
  await ensureAdmitted();
  // Canonicalize before fingerprinting so old retries identify the same mutation.
  name = name.replace(/^note_/, "memory_");
  const allowed=fields[name];
  if(!allowed || Object.keys(args).some(k=>!allowed.includes(k))) throw new Error('Invalid memory arguments');
  const string = (key:string, required=false, max=20000) => { const v=args[key]; if(v===undefined&&!required)return undefined; if(typeof v!=='string'||v.length>max||(required&&!v.trim()))throw new Error('Invalid memory arguments'); return v.trim(); };
  const tagValue=args.tags;
  if(tagValue!==undefined && (!Array.isArray(tagValue)||tagValue.length>30||tagValue.some(t=>typeof t!=='string'||!t.trim()||t.length>80))) throw new Error('Invalid memory tags');
  const tags=tagValue as string[]|undefined;
  if(name==='memory_search') {
    const query=string('query',true,1000)!; const from=string('from',false,40),to=string('to',false,40);
    if((from&&!Number.isFinite(Date.parse(from)))||(to&&!Number.isFinite(Date.parse(to)))||(args.limit!==undefined&&(!Number.isInteger(args.limit)||Number(args.limit)<1||Number(args.limit)>10))) throw new Error('Invalid memory search');
    await ensureAdmitted();
    const found=await searchMemories(env,userId,query,{tags,from:from ? new Date(from).toISOString() : undefined,to:to ? new Date(to).toISOString() : undefined,limit:args.limit as number|undefined ?? 5});
    return {response:{...found,memories:found.memories.map(({userId:_,...memory})=>memory)}};
  }
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify({name,args})));
  const fingerprint = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
  const identity={clientCaptureId:captureId,stepKey,fingerprint,...(options?.leaseToken !== undefined ? { captureLeaseToken: options.leaseToken } : {})};
  let id:string, title:string, op:'create'|'update'|'delete', result;
  if(name==='memory_add') {
    title=string('title',true,200)!; const content=string('content',true)!; if(!tags)throw new Error('Invalid memory tags');
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([userId,captureId,stepKey])));
    id=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join(''); op='create';
    await ensureAdmitted();
    result=await createMemory(env.DB,userId,id,{title,content,tags,recordedAt,sourceCaptureId:captureId},identity);
  } else {
    id=string('memory_id',true,128)!; const version=args.version;
    if(!Number.isSafeInteger(version)||Number(version)<1)throw new Error('Invalid memory version');
    if(name==='memory_edit') {
      title=string('title',false,200)??'Note'; const content=string('content');
      if(args.title===undefined&&content===undefined&&tags===undefined)throw new Error('Empty memory edit');
      await ensureAdmitted();
      result=await updateMemory(env.DB,userId,id,Number(version),{...(args.title!==undefined?{title}:{}),...(content!==undefined?{content}:{}),...(tags!==undefined?{tags}:{})},identity); op='update';
    } else {
      title='Note';
      await ensureAdmitted();
      result=await deleteMemory(env.DB,userId,id,Number(version),identity); op='delete';
    }
  }
  if (!result.changed) return {response:{success:true,changed:false,memory_id:result.memoryId,version:result.version}};
  return {response:{success:true,changed:true,memory_id:result.memoryId,version:result.version},action:{domain:'memory',op,title,external_id:result.memoryId,detail:'',reversible:false}};
}
