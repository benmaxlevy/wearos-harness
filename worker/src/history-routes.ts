import { Hono } from 'hono';
import type { Env, AppVariables } from './types/env';
import { getConversation, listConversations } from './history';
import { getUndoProgress } from './undo';

type App = { Bindings: Env; Variables: AppVariables };
export const historyRoutes = new Hono<App>();
historyRoutes.get('/conversations', async c => {
  if (!c.env.DB) return c.json({error:'upstream_error',display_summary:'History unavailable'},503);
  const rawLimit = c.req.query('limit');
  const limit = rawLimit === undefined ? 20 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (rawLimit !== undefined && !/^\d+$/.test(rawLimit))) return c.json({error:'invalid_request',display_summary:'Invalid request'},400);
  let cursor: {updated_at:string;conversation_id:string} | undefined;
  const rawCursor = c.req.query('cursor');
  if (rawCursor !== undefined) {
    try {
      const parsed: unknown = JSON.parse(atob(rawCursor.replace(/-/g,'+').replace(/_/g,'/')));
      if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string' || !Number.isFinite(Date.parse(parsed[0])) || !parsed[1]) throw new Error();
      cursor = {updated_at:parsed[0],conversation_id:parsed[1]};
    } catch { return c.json({error:'invalid_request',display_summary:'Invalid request'},400); }
  }
  const rows = await listConversations(c.env.DB,c.get('userId'),limit,cursor);
  const conversations = rows.slice(0,limit);
  const last = conversations[conversations.length-1];
  const next_cursor = rows.length > limit && last ? btoa(JSON.stringify([last.updated_at,last.conversation_id])).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'') : null;
  return c.json({conversations,next_cursor});
});
historyRoutes.get('/conversations/:conversation_id', async c => {
  if (!c.env.DB) return c.json({error:'upstream_error',display_summary:'History unavailable'},503);
  const result = await getConversation(c.env.DB,c.get('userId'),c.req.param('conversation_id'));
  if (!result) return c.json({error:'not_found',display_summary:'Conversation not found'},404);
  const userId = c.get('userId');
  const turns = await Promise.all(result.turns.map(async (turn) => {
    if (!turn.capture_id) return turn;
    const progress = await getUndoProgress(c.env, userId, turn.capture_id);
    return progress
      ? { ...turn, ...progress }
      : { ...turn, undo_available: "unavailable" as const, remaining_count: 0 };
  }));
  return c.json({ ...result, turns });
});
