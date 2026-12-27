import { readFileSync, readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { expect, it } from 'vitest';
import { claimCaptureState } from '../src/db';

it('upgrades 0020 guarded captures without losing actions or permitting retries', async () => {
  const mf = new Miniflare({ workers: [{ config: {
    name: 'grounding-migration', compatibilityDate: '2025-01-01',
    manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: "export default { fetch() { return new Response('ok'); } }" } } },
    env: { DB: { type: 'd1', id: `migration-${crypto.randomUUID()}` } },
  } }] });
  try {
    const db = await mf.getD1Database('DB') as unknown as D1Database;
    const dir = new URL('../migrations/', import.meta.url);
    const files = readdirSync(dir).filter(x => x.endsWith('.sql')).sort();
    const apply = async (file: string) => {
      const sql = readFileSync(new URL(file, dir), 'utf8')
        .replace(/(CREATE TRIGGER[\s\S]*?BEGIN[\s\S]*?);([\s\S]*?END);/gi, '$1__SEMI__$2;');
      const statements = sql.split(';').map(x => x.replaceAll('__SEMI__', ';').trim()).filter(Boolean);
      await db.batch(statements.map(x => db.prepare(x)));
    };
    for (const file of files.filter(x => x < '0021')) await apply(file);
    await db.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES('u','sub','2026','2026')").run();
    const oldBlock = JSON.stringify({ capture_id: 'blocked', actions: [{ domain: 'notes', op: 'create', title: 'saved' }], mcp_actions: [{ summary: 'done' }], error: 'injected', answer: 'secret', unrelated: 'discard' });
    const oldResponse = JSON.stringify({ answer: 'retained', search_used: true, search_source_count: 2, search_suggestions_html: '<div>old</div>' });
    const insert = db.prepare(`INSERT INTO capture_state(user_id,client_capture_id,capture_id,fingerprint,search_nonreplayable,search_block_json,response_json,response_status,created_at,expires_at,stop_requested_at,prompt_tokens,output_tokens) VALUES('u',?,?, 'fp',?,?,?,?, '2026','2027',?,?,?)`);
    await insert.bind('blocked','blocked',1,oldBlock,null,null,null,12,4).run();
    await insert.bind('incomplete','incomplete',1,null,null,null,null,3,1).run();
    await insert.bind('complete','complete',1,null,oldResponse,200,null,5,2).run();
    await insert.bind('history-only','history-only',1,oldBlock,null,null,null,8,4).run();
    await insert.bind('pending-stop','pending-stop',1,null,null,null,'2026',6,3).run();
    await insert.bind('state-success','state-success',1,null,JSON.stringify({ answer: 'private success', actions: [{ title: 'saved' }] }),200,null,1,1).run();
    await insert.bind('deleted','deleted',1,oldBlock,null,null,null,1,1).run();
    for (const [index, blob] of ['{', '{}', '[]', '"text"', 'null'].entries()) {
      const id = `invalid-${index}`;
      await insert.bind(id,id,1,oldBlock,null,null,null,1,1).run();
      await db.prepare('INSERT INTO conversations VALUES(?,?,?, ?, ?, NULL)').bind(id,'u','title','2026','2026').run();
      await db.prepare("INSERT INTO conversation_turns(user_id,client_capture_id,conversation_id,question,created_at,actions_json,response_json) VALUES('u',?,?, 'q','2026','[]',?)").bind(id,id,blob).run();
    }
    await db.prepare("INSERT INTO conversations VALUES('deleted','u','','2026','2026','2026')").run();
    await db.prepare("INSERT INTO conversation_turns(user_id,client_capture_id,conversation_id,question,created_at,actions_json,response_json) VALUES('u','deleted','deleted','q','2026','[]',?)").bind(oldResponse).run();
    await insert.bind('stopped','stopped',0,null,JSON.stringify({outcome:'stopped'}),200,'2026',6,3).run();
    await db.prepare("INSERT INTO capture_journal_steps VALUES('u','blocked','step','{}','2031')").run();
    await db.prepare("INSERT INTO conversations VALUES('complete','u','title','2026','2026',NULL)").run();
    await db.prepare("INSERT INTO conversation_turns(user_id,client_capture_id,conversation_id,question,answer,created_at,actions_json,search_used,search_source_count,fingerprint,response_json,prompt_tokens,output_tokens) VALUES('u','complete','complete','question','answer','2026','[]',1,2,'fp',?,5,2)").bind(oldResponse).run();
    await db.prepare("INSERT INTO conversations VALUES('history-only','u','title','2026','2026',NULL)").run();
    await db.prepare("INSERT INTO conversation_turns(user_id,client_capture_id,conversation_id,question,answer,created_at,actions_json,response_json) VALUES('u','history-only','history-only','q','answer','2026','[]',?)").bind(oldResponse).run();
    await apply('0021_remove_gemini_grounding.sql');
    expect(await db.prepare("SELECT response_json,expires_at FROM capture_state WHERE client_capture_id='history-only'").first()).toEqual({ response_json: null, expires_at: '2027' });
    for (let i = 0; i < 5; i++) {
      const id = `invalid-${i}`;
      const state = await db.prepare('SELECT response_json FROM capture_state WHERE client_capture_id=?').bind(id).first<{response_json:string}>();
      const history = await db.prepare('SELECT response_json FROM conversation_turns WHERE client_capture_id=?').bind(id).first<{response_json:string}>();
      expect(JSON.parse(state!.response_json)).toMatchObject({ error: 'capture_retired' });
      expect(JSON.parse(history!.response_json)).toMatchObject({ error: 'capture_retired' });
    }
    const pending = await db.prepare("SELECT response_json,stop_requested_at,expires_at FROM capture_state WHERE client_capture_id='pending-stop'").first();
    expect(pending).toMatchObject({ response_json: null, stop_requested_at: '2026' });

    const pendingRetry = await claimCaptureState(db, { userId: 'u', clientCaptureId: 'pending-stop', captureId: 'new', fingerprint: 'fp', leaseToken: 'retry', leaseUntil: '2031', nowIso: '2030', expiresAt: '2031' });
    expect(pendingRetry.claimed).toBe(false);
    const retiredSuccess = await claimCaptureState(db, {
      userId: 'u', clientCaptureId: 'state-success', captureId: 'new', fingerprint: 'fp',
      leaseToken: 'retry', leaseUntil: '2031', nowIso: '2030', expiresAt: '2031',
    });
    expect(retiredSuccess.claimed).toBe(false);
    expect(JSON.parse(retiredSuccess.row.response_json!)).toMatchObject({
      error: 'capture_retired', actions: [{ title: 'saved' }],
    });
    expect(retiredSuccess.row.response_json).not.toContain('private success');
    expect((await db.prepare("SELECT response_json FROM capture_state WHERE client_capture_id='deleted'").first<{response_json:string}>())?.response_json).toContain('capture_retired');
    const blocked = await db.prepare("SELECT * FROM capture_state WHERE client_capture_id='blocked'").first<Record<string, unknown>>();
    expect(JSON.parse(blocked!.response_json as string)).toMatchObject({ error: 'capture_retired', actions: [{ title: 'saved' }], mcp_actions: [{ summary: 'done' }] });
    expect(JSON.parse(blocked!.response_json as string)).not.toHaveProperty('answer');
    expect(JSON.parse(blocked!.response_json as string)).not.toHaveProperty('unrelated');
    expect(blocked).toMatchObject({ response_status: 409, expires_at: '9999-12-31T23:59:59.999Z', prompt_tokens: 12, output_tokens: 4 });
    expect(blocked).not.toHaveProperty('search_nonreplayable');
    const retry = await claimCaptureState(db, { userId: 'u', clientCaptureId: 'blocked', captureId: 'new', fingerprint: 'fp', leaseToken: 'retry', leaseUntil: '2030', nowIso: '2028', expiresAt: '2030' });
    expect(retry.claimed).toBe(false);
    expect(JSON.parse(retry.row.response_json!)).toMatchObject({ error: 'capture_retired' });
    expect((await db.prepare("SELECT response_json FROM capture_state WHERE client_capture_id='incomplete'").first<{response_json:string}>())?.response_json).toContain('capture_retired');
    const turn = await db.prepare("SELECT * FROM conversation_turns WHERE client_capture_id='complete'").first<Record<string, unknown>>();
    expect(turn).toMatchObject({ question: 'question', answer: 'answer', prompt_tokens: 5, output_tokens: 2 });
    expect(JSON.parse(turn!.response_json as string)).toEqual({ answer: 'retained' });
    expect(turn).not.toHaveProperty('search_used');
    expect((await db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
    expect((await db.prepare('SELECT * FROM capture_journal_steps').all()).results).toHaveLength(1);
  } finally { await mf.dispose(); }
});
