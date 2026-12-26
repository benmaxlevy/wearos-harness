import { primaryD1 } from './db';
import type {
  ConversationRow,
  ConversationSort,
  ConversationSummaryRow,
  RecentConversationCursor,
  TokenUsageSummary,
  TokensConversationCursor,
  UsageBucket,
  UsageConversationRow,
  UsageGroupBy,
  UsageResponse,
} from './types/history';

export const MAX_USAGE_RANGE_DAYS = 366;
const MS_PER_DAY = 86_400_000;
const RANGE_PADDING_MS = 2 * MS_PER_DAY;
const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const BASE64URL_RE = /^[A-Za-z0-9\-_]+={0,2}$/;

/** SQL aggregate projection matching the shared TokenUsageSummary contract. */
export const TOKEN_SUMMARY_SQL_COLUMNS = `COUNT(t.client_capture_id) AS turn_count,
  COUNT(t.prompt_tokens) AS input_turn_count,
  COUNT(t.output_tokens) AS output_turn_count,
  CASE WHEN COUNT(t.prompt_tokens) = 0 THEN NULL ELSE SUM(t.prompt_tokens) END AS input_tokens,
  CASE WHEN COUNT(t.output_tokens) = 0 THEN NULL ELSE SUM(t.output_tokens) END AS output_tokens,
  CASE WHEN COUNT(t.prompt_tokens) = 0 AND COUNT(t.output_tokens) = 0 THEN NULL
       ELSE COALESCE(SUM(t.prompt_tokens), 0) + COALESCE(SUM(t.output_tokens), 0) END AS total_tokens`;

export function emptyTokenUsageSummary(): TokenUsageSummary {
  return {
    input_tokens: null,
    output_tokens: null,
    total_tokens: null,
    turn_count: 0,
    input_turn_count: 0,
    output_turn_count: 0,
  };
}

/** Mutates `target` to fold a single turn's token counts into a summary accumulator. */
export function addTurnToTokenUsageSummary(
  target: TokenUsageSummary,
  promptTokens: number | null | undefined,
  outputTokens: number | null | undefined,
): void {
  target.turn_count += 1;
  if (promptTokens !== null && promptTokens !== undefined) {
    target.input_turn_count += 1;
    target.input_tokens = (target.input_tokens ?? 0) + promptTokens;
  }
  if (outputTokens !== null && outputTokens !== undefined) {
    target.output_turn_count += 1;
    target.output_tokens = (target.output_tokens ?? 0) + outputTokens;
  }
  if (target.input_tokens === null && target.output_tokens === null) {
    target.total_tokens = null;
  } else {
    target.total_tokens = (target.input_tokens ?? 0) + (target.output_tokens ?? 0);
  }
}

export function summarizeTokenUsage(
  rows: readonly { prompt_tokens: number | null | undefined; output_tokens: number | null | undefined }[],
): TokenUsageSummary {
  const summary = emptyTokenUsageSummary();
  for (const row of rows) {
    addTurnToTokenUsageSummary(summary, row.prompt_tokens, row.output_tokens);
  }
  return summary;
}

type RawSummarySqlRow = {
  conversation_id: string;
  turn_count: number | null;
  input_turn_count: number | null;
  output_turn_count: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
};

type RawRankedConversationRow = ConversationRow & RawSummarySqlRow;

function mapSummaryFields(row: RawSummarySqlRow): TokenUsageSummary {
  const inputTurnCount = row.input_turn_count ?? 0;
  const outputTurnCount = row.output_turn_count ?? 0;
  const inputTokens = inputTurnCount === 0 ? null : (row.input_tokens ?? 0);
  const outputTokens = outputTurnCount === 0 ? null : (row.output_tokens ?? 0);
  const totalTokens =
    inputTokens === null && outputTokens === null
      ? null
      : (inputTokens ?? 0) + (outputTokens ?? 0);
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    turn_count: row.turn_count ?? 0,
    input_turn_count: inputTurnCount,
    output_turn_count: outputTurnCount,
  };
}

function encodeBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(raw: string): string | null {
  if (!raw || !BASE64URL_RE.test(raw)) return null;
  try {
    const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(normalized);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function encodeRecentCursor(cursor: { updated_at: string; conversation_id: string }): string {
  return encodeBase64Url(JSON.stringify([cursor.updated_at, cursor.conversation_id]));
}

export function decodeRecentCursor(raw: string): RecentConversationCursor | null {
  const decoded = decodeBase64Url(raw);
  if (decoded === null) return null;
  try {
    const parsed: unknown = JSON.parse(decoded);
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      typeof parsed[0] !== 'string' ||
      typeof parsed[1] !== 'string' ||
      !Number.isFinite(Date.parse(parsed[0])) ||
      !parsed[1]
    ) {
      return null;
    }
    return { sort: 'recent', updated_at: parsed[0], conversation_id: parsed[1] };
  } catch {
    return null;
  }
}

export function encodeTokensCursor(cursor: {
  total_tokens: number | null;
  updated_at: string;
  conversation_id: string;
}): string {
  return encodeBase64Url(
    JSON.stringify(['tokens', cursor.total_tokens, cursor.updated_at, cursor.conversation_id]),
  );
}

export function decodeTokensCursor(raw: string): TokensConversationCursor | null {
  const decoded = decodeBase64Url(raw);
  if (decoded === null) return null;
  try {
    const parsed: unknown = JSON.parse(decoded);
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 4 ||
      parsed[0] !== 'tokens' ||
      !(
        parsed[1] === null ||
        (typeof parsed[1] === 'number' && Number.isSafeInteger(parsed[1]) && parsed[1] >= 0)
      ) ||
      typeof parsed[2] !== 'string' ||
      !Number.isFinite(Date.parse(parsed[2])) ||
      typeof parsed[3] !== 'string' ||
      !parsed[3]
    ) {
      return null;
    }
    return {
      sort: 'tokens',
      total_tokens: parsed[1],
      updated_at: parsed[2],
      conversation_id: parsed[3],
    };
  } catch {
    return null;
  }
}

/** Shared comparator matching SQL ordering: total_tokens DESC (nulls last), updated_at DESC, conversation_id DESC. */
export function compareConversationsByTokens(
  a: Pick<ConversationSummaryRow, 'total_tokens' | 'updated_at' | 'conversation_id'>,
  b: Pick<ConversationSummaryRow, 'total_tokens' | 'updated_at' | 'conversation_id'>,
): number {
  const aIsNull = a.total_tokens === null;
  const bIsNull = b.total_tokens === null;
  if (aIsNull !== bIsNull) return aIsNull ? 1 : -1;
  if (a.total_tokens !== b.total_tokens) {
    return (b.total_tokens ?? 0) - (a.total_tokens ?? 0);
  }
  if (a.updated_at !== b.updated_at) return a.updated_at > b.updated_at ? -1 : 1;
  if (a.conversation_id !== b.conversation_id) {
    return a.conversation_id > b.conversation_id ? -1 : 1;
  }
  return 0;
}

function isAfterTokensCursor(
  row: Pick<ConversationSummaryRow, 'total_tokens' | 'updated_at' | 'conversation_id'>,
  cursor: TokensConversationCursor,
): boolean {
  return compareConversationsByTokens(row, cursor) > 0;
}

/**
 * Fetches flat token usage summaries for the given page of live conversations
 * in a single batched GROUP BY query (using json_each to stay well under D1's
 * 100-parameter bound limit even at limit=100).
 */
export async function attachConversationSummaries(
  db: D1Database,
  userId: string,
  rows: readonly ConversationRow[],
): Promise<ConversationSummaryRow[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.conversation_id);
  const summaryRows = await primaryD1(db)
    .prepare(
      `SELECT t.conversation_id, ${TOKEN_SUMMARY_SQL_COLUMNS}
       FROM conversation_turns t
       JOIN conversations c
         ON c.conversation_id = t.conversation_id
        AND c.user_id = t.user_id
       WHERE c.user_id = ?
         AND c.deleted_at IS NULL
         AND t.user_id = ?
         AND t.conversation_id IN (SELECT value FROM json_each(?))
       GROUP BY t.conversation_id`,
    )
    .bind(userId, userId, JSON.stringify(ids))
    .all<RawSummarySqlRow>();

  const byId = new Map<string, TokenUsageSummary>();
  for (const summaryRow of summaryRows.results) {
    byId.set(summaryRow.conversation_id, mapSummaryFields(summaryRow));
  }
  return rows.map((row) => ({
    ...row,
    ...(byId.get(row.conversation_id) ?? emptyTokenUsageSummary()),
  }));
}

export async function listConversationsPage(
  db: D1Database,
  userId: string,
  options: {
    sort: ConversationSort;
    limit: number;
    cursor?: RecentConversationCursor | TokensConversationCursor;
  },
): Promise<{ conversations: ConversationSummaryRow[]; next_cursor: string | null }> {
  const { sort, limit, cursor } = options;

  if (sort === 'recent') {
    const recentCursor = cursor?.sort === 'recent' ? cursor : undefined;
    const rows = (
      await primaryD1(db)
        .prepare(
          `SELECT conversation_id, title, updated_at
           FROM conversations
           WHERE user_id = ?
             AND deleted_at IS NULL
             AND (? IS NULL OR updated_at < ? OR (updated_at = ? AND conversation_id < ?))
           ORDER BY updated_at DESC, conversation_id DESC
           LIMIT ?`,
        )
        .bind(
          userId,
          recentCursor?.updated_at ?? null,
          recentCursor?.updated_at ?? null,
          recentCursor?.updated_at ?? null,
          recentCursor?.conversation_id ?? null,
          limit + 1,
        )
        .all<ConversationRow>()
    ).results;
    const pageRows = rows.slice(0, limit);
    const conversations = await attachConversationSummaries(db, userId, pageRows);
    const last = conversations[conversations.length - 1];
    const next_cursor = rows.length > limit && last ? encodeRecentCursor(last) : null;
    return { conversations, next_cursor };
  }

  const tokensCursor = cursor?.sort === 'tokens' ? cursor : undefined;
  let cursorWhere = '';
  const cursorBinds: (string | number)[] = [];
  if (tokensCursor) {
    if (tokensCursor.total_tokens === null) {
      cursorWhere = `WHERE total_tokens IS NULL
        AND (updated_at < ? OR (updated_at = ? AND conversation_id < ?))`;
      cursorBinds.push(
        tokensCursor.updated_at,
        tokensCursor.updated_at,
        tokensCursor.conversation_id,
      );
    } else {
      cursorWhere = `WHERE total_tokens IS NULL
        OR total_tokens < ?
        OR (total_tokens = ? AND updated_at < ?)
        OR (total_tokens = ? AND updated_at = ? AND conversation_id < ?)`;
      cursorBinds.push(
        tokensCursor.total_tokens,
        tokensCursor.total_tokens,
        tokensCursor.updated_at,
        tokensCursor.total_tokens,
        tokensCursor.updated_at,
        tokensCursor.conversation_id,
      );
    }
  }

  const rows = (
    await primaryD1(db)
      .prepare(
        `WITH ranked AS (
           SELECT
             c.conversation_id,
             c.title,
             c.updated_at,
             ${TOKEN_SUMMARY_SQL_COLUMNS}
           FROM conversations c
           LEFT JOIN conversation_turns t
             ON t.conversation_id = c.conversation_id
            AND t.user_id = c.user_id
           WHERE c.user_id = ?
             AND c.deleted_at IS NULL
           GROUP BY c.conversation_id, c.title, c.updated_at
         )
         SELECT
           conversation_id,
           title,
           updated_at,
           turn_count,
           input_turn_count,
           output_turn_count,
           input_tokens,
           output_tokens,
           total_tokens
         FROM ranked
         ${cursorWhere}
         ORDER BY
           CASE WHEN total_tokens IS NULL THEN 1 ELSE 0 END ASC,
           total_tokens DESC,
           updated_at DESC,
           conversation_id DESC
         LIMIT ?`,
      )
      .bind(userId, ...cursorBinds, limit + 1)
      .all<RawRankedConversationRow>()
  ).results;

  const pageRows = rows.slice(0, limit);
  const conversations: ConversationSummaryRow[] = pageRows.map((row) => ({
    conversation_id: row.conversation_id,
    title: row.title,
    updated_at: row.updated_at,
    ...mapSummaryFields(row),
  }));
  const last = conversations[conversations.length - 1];
  const next_cursor = rows.length > limit && last ? encodeTokensCursor(last) : null;
  return { conversations, next_cursor };
}

/** Parses a strict YYYY-MM-DD calendar date (0100..9998) into UTC midnight ms; returns NaN for invalid or out-of-bounds dates. */
export function parseDateKeyToUtcMs(dateStr: string): number {
  const match = DATE_KEY_RE.exec(dateStr);
  if (!match) return Number.NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // Restrict to 0100..9998 so JS Date.UTC never maps 00..99 to 1900..1999 and +/-2d ISO padding never overflows year 9999.
  if (year < 100 || year > 9998 || month < 1 || month > 12 || day < 1 || day > 31) return Number.NaN;
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return Number.NaN;
  }
  return ms;
}

export function formatUtcDateKey(utcMs: number): string {
  const date = new Date(utcMs);
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function addDaysToDateKey(dateStr: string, days: number): string {
  return formatUtcDateKey(parseDateKeyToUtcMs(dateStr) + days * MS_PER_DAY);
}

export function diffDaysInclusive(start: string, end: string): number {
  return Math.round((parseDateKeyToUtcMs(end) - parseDateKeyToUtcMs(start)) / MS_PER_DAY) + 1;
}

export function validateTimeZone(raw: string | undefined): string | null {
  if (raw === undefined) return 'UTC';
  if (!raw || raw.trim() !== raw || /^[+-]/.test(raw)) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: raw }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

export function createLocalDateFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

export function formatLocalDate(ms: number, formatter: Intl.DateTimeFormat): string {
  const parts = formatter.formatToParts(new Date(ms));
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/**
 * Finds the exact first UTC epoch millisecond whose local calendar date in
 * `timeZone` is >= `dateStr` (YYYY-MM-DD). Handles spring-forward (including
 * nonexistent local midnight), fall-back (including ambiguous local midnight),
 * and all IANA offsets safely via binary search.
 */
export function localDateStartUtcMs(
  dateStr: string,
  timeZone: string,
  formatter?: Intl.DateTimeFormat,
): number {
  const fmt = formatter ?? createLocalDateFormatter(timeZone);
  const utcMidnight = parseDateKeyToUtcMs(dateStr);
  let lo = utcMidnight - MS_PER_DAY;
  let hi = utcMidnight + MS_PER_DAY;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (formatLocalDate(mid, fmt) >= dateStr) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

/** Returns the Monday-start UTC date key (YYYY-MM-DD) for the given date key. */
export function mondayOfDateKey(dateStr: string): string {
  const ms = parseDateKeyToUtcMs(dateStr);
  const daysSinceMonday = (new Date(ms).getUTCDay() + 6) % 7;
  return formatUtcDateKey(ms - daysSinceMonday * MS_PER_DAY);
}

/** Generates chronological day or Monday-start clipped week buckets covering [start, end]. */
export function buildUsageBuckets(start: string, end: string, groupBy: UsageGroupBy): UsageBucket[] {
  const startMs = parseDateKeyToUtcMs(start);
  const endMs = parseDateKeyToUtcMs(end);
  const buckets: UsageBucket[] = [];
  if (groupBy === 'day') {
    for (let ms = startMs; ms <= endMs; ms += MS_PER_DAY) {
      const dayKey = formatUtcDateKey(ms);
      buckets.push({ start: dayKey, end: dayKey, ...emptyTokenUsageSummary() });
    }
    return buckets;
  }
  let curStart = startMs;
  while (curStart <= endMs) {
    const daysSinceMonday = (new Date(curStart).getUTCDay() + 6) % 7;
    const daysToSunday = 6 - daysSinceMonday;
    const curEnd = Math.min(curStart + daysToSunday * MS_PER_DAY, endMs);
    buckets.push({
      start: formatUtcDateKey(curStart),
      end: formatUtcDateKey(curEnd),
      ...emptyTokenUsageSummary(),
    });
    curStart = curEnd + MS_PER_DAY;
  }
  return buckets;
}

type UsageTurnJoinRow = {
  conversation_id: string;
  title: string;
  updated_at: string;
  created_at: string;
  prompt_tokens: number | null;
  output_tokens: number | null;
};

export type UsageReportParams = {
  start: string;
  end: string;
  time_zone: string;
  group_by: UsageGroupBy;
  bucket_start?: string;
  limit?: number;
  cursor?: TokensConversationCursor;
};

/**
 * Shared usage query and aggregation helper for both `/v1/usage` and the
 * dashboard usage view. Executes a single range-bounded D1 query with strict
 * user and live-conversation predicates and reconciles summary, buckets, and
 * optional bucket drill-down conversations over the exact same turn set.
 */
export async function getUsageReport(
  db: D1Database,
  userId: string,
  params: UsageReportParams,
): Promise<UsageResponse | null> {
  const { start, end, time_zone, group_by, bucket_start } = params;
  const limit = params.limit ?? 20;
  const buckets = buildUsageBuckets(start, end, group_by);
  const bucketMap = new Map<string, UsageBucket>();
  for (const bucket of buckets) {
    bucketMap.set(bucket.start, bucket);
  }
  if (bucket_start !== undefined && !bucketMap.has(bucket_start)) {
    return null;
  }

  const formatter = createLocalDateFormatter(time_zone);
  const rangeStartMs = localDateStartUtcMs(start, time_zone, formatter);
  const rangeEndExclusiveMs = localDateStartUtcMs(addDaysToDateKey(end, 1), time_zone, formatter);
  const paddedStartIso = new Date(rangeStartMs - RANGE_PADDING_MS).toISOString();
  const paddedEndIso = new Date(rangeEndExclusiveMs + RANGE_PADDING_MS).toISOString();

  const rows = (
    await primaryD1(db)
      .prepare(
        `SELECT
           t.conversation_id,
           c.title,
           c.updated_at,
           t.created_at,
           t.prompt_tokens,
           t.output_tokens
         FROM conversation_turns t
         JOIN conversations c
           ON c.conversation_id = t.conversation_id
          AND c.user_id = t.user_id
         WHERE c.user_id = ?
           AND c.deleted_at IS NULL
           AND t.user_id = ?
           AND t.created_at >= ?
           AND t.created_at < ?`,
      )
      .bind(userId, userId, paddedStartIso, paddedEndIso)
      .all<UsageTurnJoinRow>()
  ).results;

  const summary = emptyTokenUsageSummary();
  const bucketConversations =
    bucket_start !== undefined ? new Map<string, UsageConversationRow>() : null;

  for (const row of rows) {
    const ms = Date.parse(row.created_at);
    if (!Number.isFinite(ms)) continue;
    if (ms < rangeStartMs || ms >= rangeEndExclusiveMs) continue;
    const localDate = formatLocalDate(ms, formatter);
    if (localDate < start || localDate > end) continue;

    const bucketKey =
      group_by === 'day'
        ? localDate
        : (() => {
            const monday = mondayOfDateKey(localDate);
            return monday < start ? start : monday;
          })();
    const bucket = bucketMap.get(bucketKey);
    if (!bucket) continue;

    addTurnToTokenUsageSummary(summary, row.prompt_tokens, row.output_tokens);
    addTurnToTokenUsageSummary(bucket, row.prompt_tokens, row.output_tokens);

    if (bucketConversations && bucketKey === bucket_start) {
      let conv = bucketConversations.get(row.conversation_id);
      if (!conv) {
        conv = {
          conversation_id: row.conversation_id,
          title: row.title,
          updated_at: row.updated_at,
          ...emptyTokenUsageSummary(),
        };
        bucketConversations.set(row.conversation_id, conv);
      }
      addTurnToTokenUsageSummary(conv, row.prompt_tokens, row.output_tokens);
    }
  }

  const response: UsageResponse = {
    start,
    end,
    time_zone,
    group_by,
    summary,
    buckets,
  };

  if (bucketConversations) {
    const sorted = Array.from(bucketConversations.values()).sort(compareConversationsByTokens);
    const filtered = params.cursor
      ? sorted.filter((row) => isAfterTokensCursor(row, params.cursor!))
      : sorted;
    const page = filtered.slice(0, limit);
    const last = page[page.length - 1];
    response.conversations = page;
    response.next_cursor = filtered.length > limit && last ? encodeTokensCursor(last) : null;
  }

  return response;
}
