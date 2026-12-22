import { Hono } from 'hono';
import { primaryD1 } from '../db';
import { sha256Hex } from '../auth';
import { deleteAssistantMemory, MemoryMutationConflict } from '../assistant-memory/repository';
import { publishOutbox } from '../outbox';
import type { Env, AppVariables } from '../types/env';

export const memoryNotificationRoutes = new Hono<{Bindings: Env; Variables: AppVariables}>();
const missing = {error: 'not_found', display_summary: 'Notification not found'};
const invalid = {error: 'invalid_request', display_summary: 'Invalid request'};
const conflict = {error: 'version_conflict', display_summary: 'Memory changed or is unavailable'};

memoryNotificationRoutes.get('/memory-notifications/:eventId', async c => {
  const db = primaryD1(c.env.DB);
  const rows = await db.prepare(`SELECT e.event_id,e.created_at,e.expires_at,m.memory_id,m.content,m.version
    FROM memory_notification_events e LEFT JOIN memory_notification_items i ON i.event_id=e.event_id
    LEFT JOIN assistant_memories m ON m.memory_id=i.memory_id AND m.user_id=e.user_id
    WHERE e.event_id=? AND e.user_id=? AND e.expires_at>? AND NOT EXISTS
    (SELECT 1 FROM deleted_conversation_captures d WHERE d.user_id=e.user_id AND d.client_capture_id=e.capture_id)
    ORDER BY m.memory_id`).bind(c.req.param('eventId'),c.get('userId'),Date.now()).all<{event_id:string;created_at:number;expires_at:number;memory_id:string|null;content:string|null;version:number|null}>();
  const event = rows.results[0];
  if (!event) return c.json(missing,404);
  return c.json({eventId:event.event_id,createdAt:event.created_at,expiresAt:event.expires_at,memories:rows.results.filter(r => r.memory_id !== null).map(r => ({memory_id:r.memory_id,content:r.content,version:r.version}))});
});
memoryNotificationRoutes.delete('/memory-notifications/:eventId/memories/:memoryId', async c => {
  let data: unknown;
  try { const body = await c.req.text(); if (body.length > 2048) return c.json(invalid,400); data=JSON.parse(body); } catch { return c.json(invalid,400); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return c.json(invalid,400);
  const v = data as Record<string,unknown>;
  if (Object.keys(v).length !== 2 || !Number.isSafeInteger(v.version) || Number(v.version)<1 || typeof v.mutation_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.mutation_id)) return c.json(invalid,400);
  const eventId=c.req.param('eventId'), memoryId=c.req.param('memoryId'), userId=c.get('userId');
  const member = await primaryD1(c.env.DB).prepare(`SELECT 1 FROM memory_notification_events e JOIN memory_notification_items i ON i.event_id=e.event_id WHERE e.event_id=? AND e.user_id=? AND i.memory_id=? AND e.expires_at>? AND NOT EXISTS (SELECT 1 FROM deleted_conversation_captures d WHERE d.user_id=e.user_id AND d.client_capture_id=e.capture_id)`).bind(eventId,userId,memoryId,Date.now()).first();
  if (!member) return c.json(missing,404);
  try {
    const fingerprint=await sha256Hex(JSON.stringify([eventId,memoryId,v.version]));
    await deleteAssistantMemory(c.env.DB,userId,memoryId,Number(v.version),{clientCaptureId:`notification:${eventId}`,stepKey:v.mutation_id,fingerprint,notificationEventId:eventId});
    await publishOutbox(c.env,{userId,jobTypes:['memory.index']}).catch(() => {});
    return c.body(null,204);
  } catch (error) {
    if (error instanceof MemoryMutationConflict) return c.json(conflict,409);
    throw error;
  }
});
