import { Hono } from 'hono';
import type { Env, AppVariables } from './types/env';
import type { ConversationSort, UsageGroupBy } from './types/history';
import { getConversation } from './history';
import {
  decodeRecentCursor,
  decodeTokensCursor,
  diffDaysInclusive,
  getUsageReport,
  listConversationsPage,
  MAX_USAGE_RANGE_DAYS,
  parseDateKeyToUtcMs,
  validateTimeZone,
} from './usage';

type App = { Bindings: Env; Variables: AppVariables };
export const historyRoutes = new Hono<App>();

function parseLimit(rawLimit: string | undefined): number | null {
  if (rawLimit === undefined) return 20;
  if (!/^\d+$/.test(rawLimit)) return null;
  const limit = Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return null;
  return limit;
}

historyRoutes.get('/conversations', async (c) => {
  if (!c.env.DB) return c.json({ error: 'upstream_error', display_summary: 'History unavailable' }, 503);
  const rawSort = c.req.query('sort');
  const sort: ConversationSort | null =
    rawSort === undefined || rawSort === 'recent'
      ? 'recent'
      : rawSort === 'tokens'
        ? 'tokens'
        : null;
  if (!sort) return c.json({ error: 'invalid_request', display_summary: 'Invalid request' }, 400);

  const limit = parseLimit(c.req.query('limit'));
  if (limit === null) return c.json({ error: 'invalid_request', display_summary: 'Invalid request' }, 400);

  const rawCursor = c.req.query('cursor');
  const cursor =
    rawCursor === undefined
      ? undefined
      : sort === 'recent'
        ? decodeRecentCursor(rawCursor)
        : decodeTokensCursor(rawCursor);
  if (rawCursor !== undefined && !cursor) {
    return c.json({ error: 'invalid_request', display_summary: 'Invalid request' }, 400);
  }

  const page = await listConversationsPage(c.env.DB, c.get('userId'), { sort, limit, cursor: cursor ?? undefined });
  return c.json(page);
});

historyRoutes.get('/conversations/:conversation_id', async (c) => {
  if (!c.env.DB) return c.json({ error: 'upstream_error', display_summary: 'History unavailable' }, 503);
  const result = await getConversation(c.env.DB, c.get('userId'), c.req.param('conversation_id'));
  if (!result) return c.json({ error: 'not_found', display_summary: 'Conversation not found' }, 404);
  return c.json(result);
});

historyRoutes.get('/usage', async (c) => {
  if (!c.env.DB) return c.json({ error: 'upstream_error', display_summary: 'History unavailable' }, 503);
  const start = c.req.query('start');
  const end = c.req.query('end');
  if (
    start === undefined ||
    end === undefined ||
    !Number.isFinite(parseDateKeyToUtcMs(start)) ||
    !Number.isFinite(parseDateKeyToUtcMs(end))
  ) {
    return c.json({ error: 'invalid_request', display_summary: 'Invalid request' }, 400);
  }
  const rangeDays = diffDaysInclusive(start, end);
  if (rangeDays < 1 || rangeDays > MAX_USAGE_RANGE_DAYS) {
    return c.json({ error: 'invalid_request', display_summary: 'Invalid request' }, 400);
  }

  const timeZone = validateTimeZone(c.req.query('time_zone'));
  if (!timeZone) return c.json({ error: 'invalid_request', display_summary: 'Invalid request' }, 400);

  const rawGroupBy = c.req.query('group_by');
  const groupBy: UsageGroupBy | null =
    rawGroupBy === undefined || rawGroupBy === 'day'
      ? 'day'
      : rawGroupBy === 'week'
        ? 'week'
        : null;
  if (!groupBy) return c.json({ error: 'invalid_request', display_summary: 'Invalid request' }, 400);

  const limit = parseLimit(c.req.query('limit'));
  if (limit === null) return c.json({ error: 'invalid_request', display_summary: 'Invalid request' }, 400);

  const bucketStart = c.req.query('bucket_start');
  const rawCursor = c.req.query('cursor');
  if (rawCursor !== undefined && bucketStart === undefined) {
    return c.json({ error: 'invalid_request', display_summary: 'Invalid request' }, 400);
  }
  const cursor = rawCursor === undefined ? undefined : decodeTokensCursor(rawCursor);
  if (rawCursor !== undefined && !cursor) {
    return c.json({ error: 'invalid_request', display_summary: 'Invalid request' }, 400);
  }

  const report = await getUsageReport(c.env.DB, c.get('userId'), {
    start,
    end,
    time_zone: timeZone,
    group_by: groupBy,
    ...(bucketStart !== undefined ? { bucket_start: bucketStart } : {}),
    limit,
    ...(cursor ? { cursor } : {}),
  });
  if (!report) return c.json({ error: 'invalid_request', display_summary: 'Invalid request' }, 400);
  return c.json(report);
});
