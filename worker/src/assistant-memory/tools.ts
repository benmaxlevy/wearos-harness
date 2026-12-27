import type { GeminiParametersFunctionDeclaration } from '../types/gemini';
import { admitCaptureWork, primaryD1 } from '../db';
import { CaptureStoppedError } from '../utils/http';
import type { Env } from '../types/env';
import type { AssistantMemorySource } from '../types/assistant-memory';
import type { CaptureAction } from '../types/capture';
import { searchAssistantMemories } from './search';
import { createAssistantMemory, updateAssistantMemory, deleteAssistantMemory, getAssistantMemory } from './repository';
import { normalizeMemoryText, tokenizeMemoryText } from './importRules';

const text = { type: 'STRING' };
export const ASSISTANT_MEMORY_TOOLS: GeminiParametersFunctionDeclaration[] = [
  { name: 'remember', description: 'Save a durable personal fact only when the user explicitly asks to remember or save it, or correct an existing memory after calling recall to obtain memory_id and version. Do not call this for passing or incidental facts, and never delay answering or web search to save them. Never save passwords, secrets, or credentials. Set core=true only for explicit, broadly applicable profile facts or preferences. Set distinct only when the current utterance establishes a separate fact despite similar memories.', parameters: { type: 'OBJECT', properties: { content: text, core: { type: 'BOOLEAN' }, distinct: { type: 'BOOLEAN' }, memory_id: text, version: { type: 'INTEGER' } }, required: ['content'] } },
  { name: 'recall', description: 'Search personal memories for relevant context.', parameters: { type: 'OBJECT', properties: { query: text }, required: ['query'] } },
  { name: 'forget', description: 'Permanently delete an identified personal memory.', parameters: { type: 'OBJECT', properties: { memory_id: text, version: { type: 'INTEGER' } }, required: ['memory_id', 'version'] } },
];
export const isAssistantMemoryTool = (name: string) => ['remember', 'recall', 'forget'].includes(name);
export async function dispatchAssistantMemory(
  env: Env,
  userId: string,
  captureId: string,
  stepKey: string,
  name: string,
  args: Record<string, unknown>,
  options?: {
    source?: AssistantMemorySource;
    extractionClaim?: { jobId: string; leaseToken: string };
    checkAdmission?: () => Promise<boolean>;
    leaseToken?: string;
  },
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
  const allowed: Record<string, string[]> = { remember: ['content', 'core', 'distinct', 'memory_id', 'version'], recall: ['query'], forget: ['memory_id', 'version'] };
  if (!allowed[name] || Object.keys(args).some(k => !allowed[name]!.includes(k))) throw new Error('Invalid memory arguments');
  const str = (key: string, required = false, max = 20000) => { const v = args[key]; if (v === undefined && !required) return undefined; if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Error('Invalid memory arguments'); return v.trim(); };
  if (name === 'recall') {
    const result = await searchAssistantMemories(env, userId, str('query', true, 1000)!, 10);
    if (result.memories.length) {
      await ensureAdmitted();
      await env.DB.batch(result.memories.map(m => env.DB.prepare(
        'INSERT OR IGNORE INTO assistant_memory_target_evidence VALUES (?,?,?,?)',
      ).bind(userId, captureId, m.memoryId, m.version)));
    }
    return { response: { ...result, memories: result.memories.map(({ userId: _, ...m }) => m) } };
  }
  const content = name === 'remember' ? str('content', true) : undefined;
  if ((args.core !== undefined && typeof args.core !== 'boolean') || (args.distinct !== undefined && typeof args.distinct !== 'boolean')) throw new Error('Invalid memory arguments');
  const idArg = str('memory_id', name === 'forget', 128); const version = args.version;
  if ((idArg === undefined) !== (version === undefined) || (version !== undefined && (!Number.isSafeInteger(version) || Number(version) < 1))) throw new Error('Invalid memory target');
  const digest = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), b => b.toString(16).padStart(2, '0')).join('');
  const fingerprint = await digest(JSON.stringify({ name, args }));
  const db = primaryD1(env.DB);
  type Plan = { op: 'create' | 'update' | 'delete' | 'ambiguous' | 'duplicate'; id: string; version: number; detail?: string };
  let row = await db.prepare('SELECT fingerprint,plan FROM assistant_memory_plans WHERE user_id=? AND client_capture_id=? AND step_key=?').bind(userId, captureId, stepKey).first<{ fingerprint: string; plan: string }>();
  if (!row) {
    let plan: Plan;
    if (idArg) {
      const evidence = await db.prepare(
        'SELECT 1 FROM assistant_memory_target_evidence WHERE user_id=? AND client_capture_id=? AND memory_id=? AND version=?',
      ).bind(userId, captureId, idArg, Number(version)).first();
      if (!evidence) throw new Error('Recall the target memory and its current version first');
      const target = await getAssistantMemory(env.DB, userId, idArg);
      plan = { op: name === 'forget' ? 'delete' : 'update', id: idArg, version: Number(version), detail: name === 'forget' ? target?.content : content };
    }
    else {
      const found = await searchAssistantMemories(env, userId, content!, 20);
      const normalizedContent = normalizeMemoryText(content!);
      const exact = found.memories.filter(m => normalizeMemoryText(m.content) === normalizedContent);
      const requested = new Set(tokenizeMemoryText(content!));
      const similar = found.memories.filter(m => { const candidate = new Set(tokenizeMemoryText(m.content)); const shared = [...requested].filter(t => candidate.has(t)).length; return shared >= 2 && shared / Math.max(requested.size, candidate.size) >= 0.7; });
      plan = exact.length > 1 ? { op: 'ambiguous', id: '', version: 0 } : exact.length === 1 ? { op: 'duplicate', id: exact[0]!.memoryId, version: exact[0]!.version } : (similar.length || found.semanticCandidateIds.length) && args.distinct !== true ? { op: 'ambiguous', id: '', version: 0 } : { op: 'create', id: await digest(JSON.stringify([userId, captureId, stepKey])), version: 0, detail: content };
    }
    await ensureAdmitted();
    if (options?.extractionClaim) {
      await db.prepare(`INSERT OR IGNORE INTO assistant_memory_plans SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM outbox WHERE job_id=? AND user_id=? AND job_type='memory.extract' AND dedupe_key=? AND status='processing' AND lease_token=? AND lease_expires_at>?) AND NOT EXISTS(SELECT 1 FROM deleted_conversation_captures WHERE user_id=? AND client_capture_id=?)`).bind(userId,captureId,stepKey,fingerprint,JSON.stringify(plan),options.extractionClaim.jobId,userId,captureId,options.extractionClaim.leaseToken,Date.now(),userId,captureId).run();
    } else if (options?.leaseToken !== undefined) {
      await db.prepare(`INSERT OR IGNORE INTO assistant_memory_plans SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM capture_state cs WHERE cs.user_id=? AND cs.client_capture_id=? AND cs.lease_token=? AND cs.stop_requested_at IS NULL AND cs.response_json IS NULL)`).bind(userId, captureId, stepKey, fingerprint, JSON.stringify(plan), userId, captureId, options.leaseToken).run();
    } else {
      await db.prepare('INSERT OR IGNORE INTO assistant_memory_plans VALUES (?,?,?,?,?)').bind(userId, captureId, stepKey, fingerprint, JSON.stringify(plan)).run();
    }
    row = await db.prepare('SELECT fingerprint,plan FROM assistant_memory_plans WHERE user_id=? AND client_capture_id=? AND step_key=?').bind(userId, captureId, stepKey).first<{ fingerprint: string; plan: string }>();
    if (!row && options?.leaseToken !== undefined && !(await admitCaptureWork(env.DB, userId, captureId, options.leaseToken))) {
      throw new CaptureStoppedError();
    }
  }
  if (!row || row.fingerprint !== fingerprint) throw new Error('Mutation identity conflict');
  const plan = JSON.parse(row.plan) as Plan;
  if (plan.op === 'ambiguous') return { response: { success: false, status: 'ambiguous_target', message: 'Clarify which memory to update or whether to save a new memory.' } };
  if (plan.op === 'duplicate') return { response: { success: true, changed: false, memory_id: plan.id, version: plan.version, ...(args.core === true ? { message: 'Memory already exists; recall it and update its core flag if it needs to be pinned.' } : {}) } };
  await ensureAdmitted();
  const identity = {
    clientCaptureId: captureId,
    stepKey,
    fingerprint,
    ...(options?.extractionClaim ? { extractionClaim: options.extractionClaim } : {}),
    ...(options?.leaseToken !== undefined ? { captureLeaseToken: options.leaseToken } : {}),
  };
  const result = plan.op === 'create' ? await createAssistantMemory(env.DB, userId, plan.id, { content: content!, core: args.core === true, source: options?.source ?? 'explicit' }, identity) : plan.op === 'update' ? await updateAssistantMemory(env.DB, userId, plan.id, plan.version, { content: content!, ...(args.core === undefined ? {} : { core: args.core as boolean }) }, identity) : await deleteAssistantMemory(env.DB, userId, plan.id, plan.version, identity);
  return { response: { success: true, changed: result.changed, memory_id: result.memoryId, version: result.version }, ...(result.changed ? { action: { domain: 'assistant-memory' as const, op: plan.op, title: 'Memory', external_id: result.memoryId, detail: plan.detail ?? '', reversible: false } } : {}) };
}
