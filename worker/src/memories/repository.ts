import { prepareOutboxInsert } from '../outbox';
import { admitCaptureWork, primaryD1 } from "../db";
import { CaptureStoppedError } from "../utils/http";
import type { Memory, MemoryInput, MemoryMutationIdentity, MemoryMutationResult } from "../types/memories";

type Row = {
  user_id: string;
  memory_id: string;
  title: string;
  content: string;
  tags_json: string;
  created_at: string;
  updated_at: string;
  recorded_at: string;
  source_capture_id: string | null;
  version: number;
};

function map(row: Row): Memory {
  return {
    userId: row.user_id,
    memoryId: row.memory_id,
    title: row.title,
    content: row.content,
    tags: JSON.parse(row.tags_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    recordedAt: row.recorded_at,
    sourceCaptureId: row.source_capture_id,
    version: row.version,
  };
}

const normalizeTag = (value: string) => value.trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");

export async function getMemory(db: D1Database, userId: string, id: string): Promise<Memory | null> {
  const row = await primaryD1(db).prepare("SELECT * FROM memories WHERE user_id=? AND memory_id=?")
    .bind(userId, id).first<Row>();
  return row ? map(row) : null;
}

export async function listMemories(
  db: D1Database,
  userId: string,
  limit = 50,
  cursor?: { recordedAt: string; memoryId: string },
  options: { tag?: string; offset?: number } = {},
): Promise<Memory[]> {
  const tag = options.tag ? normalizeTag(options.tag) : null;
  const rows = await primaryD1(db).prepare(
    `SELECT * FROM memories WHERE user_id=?
      AND (? IS NULL OR recorded_at < ? OR (recorded_at = ? AND memory_id < ?))
      AND (? IS NULL OR EXISTS(SELECT 1 FROM memory_tags t
        WHERE t.user_id=memories.user_id AND t.memory_id=memories.memory_id AND t.normalized=?))
      ORDER BY recorded_at DESC,memory_id DESC LIMIT ? OFFSET ?`
  ).bind(
    userId, cursor?.recordedAt ?? null, cursor?.recordedAt ?? null, cursor?.recordedAt ?? null,
    cursor?.memoryId ?? null, tag, tag, Math.min(Math.max(limit, 1), 100), Math.max(0, options.offset ?? 0),
  ).all<Row>();
  return rows.results.map(map);
}

function validate(input: MemoryInput): MemoryInput {
  if (typeof input.title !== "string" || typeof input.content !== "string" ||
      !Array.isArray(input.tags) || input.tags.length > 30 ||
      !Number.isFinite(Date.parse(input.recordedAt))) {
    throw new Error("Invalid memory");
  }
  const title = input.title.trim();
  const content = input.content.trim();
  if (!title || title.length > 200 || !content || content.length > 20000) throw new Error("Invalid memory");
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of input.tags) {
    if (typeof raw !== "string") throw new Error("Invalid tag");
    const tag = raw.trim().replace(/\s+/g, " ");
    if (!tag || tag.length > 80) throw new Error("Invalid tag");
    const key = normalizeTag(tag);
    if (!seen.has(key)) {
      seen.add(key);
      tags.push(tag);
    }
  }
  return { ...input, title, content, tags, recordedAt: new Date(input.recordedAt).toISOString() };
}

type Operation = "create" | "update" | "delete";
type ReplayRow = {
  operation: Operation;
  fingerprint: string;
  memory_id: string;
  version: number;
  claim_token: string;
};

async function getReplay(db: D1Database, userId: string, identity: MemoryMutationIdentity) {
  return primaryD1(db).prepare(
    `SELECT operation,fingerprint,memory_id,version,claim_token FROM memory_mutation_replay
     WHERE user_id=? AND client_capture_id=? AND step_key=?`
  ).bind(userId, identity.clientCaptureId, identity.stepKey).first<ReplayRow>();
}

function verifyReplay(
  row: ReplayRow, identity: MemoryMutationIdentity, operation: Operation, id: string, expected: number, token?: string,
): MemoryMutationResult {
  if (row.operation !== operation || row.fingerprint !== identity.fingerprint || row.memory_id !== id) {
    throw new Error("Mutation identity conflict");
  }
  return { memoryId: row.memory_id, version: row.version, replayed: row.claim_token !== token, changed: operation !== "update" || row.version !== expected };
}

/** Every statement is guarded by the same unique claim. D1 batch commits the mutation,
 * lexical index, tag rows, replay result and vector work atomically. */
async function mutate(
  db: D1Database,
  userId: string,
  id: string,
  operation: Operation,
  expected: number,
  input: MemoryInput | null,
  identity: MemoryMutationIdentity,
  now: string,
  unchanged = false,
): Promise<MemoryMutationResult> {
  if (!userId || !id || !identity.clientCaptureId || !identity.stepKey || !identity.fingerprint ||
      !Number.isSafeInteger(expected) || expected < 0 || (operation !== "create" && expected < 1)) {
    throw new Error("Invalid mutation identity");
  }

  const previous = await getReplay(db, userId, identity);
  if (previous) return verifyReplay(previous, identity, operation, id, expected);
  const data = input && validate(input);
  const version = unchanged ? expected : expected + 1;
  const token = crypto.randomUUID();
  const claim = `SELECT 1 FROM memory_mutation_replay
    WHERE user_id=? AND client_capture_id=? AND step_key=? AND claim_token=?`;
  const claimArgs = [userId, identity.clientCaptureId, identity.stepKey, token];
  const condition = operation === "create"
    ? `NOT EXISTS(SELECT 1 FROM memories WHERE user_id=? AND memory_id=?)
       AND NOT EXISTS(SELECT 1 FROM memory_mutation_replay WHERE user_id=? AND memory_id=?)`
    : "EXISTS(SELECT 1 FROM memories WHERE user_id=? AND memory_id=? AND version=?)";

  const captureGuard = identity.captureLeaseToken !== undefined
    ? `AND EXISTS(SELECT 1 FROM capture_state cs WHERE cs.user_id=? AND cs.client_capture_id=? AND cs.lease_token=? AND cs.stop_requested_at IS NULL AND cs.response_json IS NULL)`
    : "";
  const statements: D1PreparedStatement[] = [
    db.prepare(`INSERT OR IGNORE INTO memory_mutation_replay
      (user_id,client_capture_id,step_key,operation,fingerprint,memory_id,version,claim_token)
      SELECT ?,?,?,?,?,?,?,? WHERE ${condition} ${captureGuard}`).bind(
      userId, identity.clientCaptureId, identity.stepKey, operation, identity.fingerprint, id,
      version, token, userId, id, ...(operation === "create" ? [userId, id] : [expected]),
      ...(identity.captureLeaseToken !== undefined ? [userId, identity.clientCaptureId, identity.captureLeaseToken] : []),
    ),
  ];

  if (!unchanged) {
    if (operation === "create" && data) {
      statements.push(db.prepare(`INSERT INTO memories
        (user_id,memory_id,title,content,tags_json,created_at,updated_at,recorded_at,source_capture_id,version)
        SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(${claim})`).bind(
        userId, id, data.title, data.content, JSON.stringify(data.tags), now, now,
        data.recordedAt, data.sourceCaptureId ?? null, version, ...claimArgs,
      ));
    } else if (operation === "update" && data) {
      statements.push(db.prepare(`UPDATE memories SET title=?,content=?,tags_json=?,updated_at=?,
        recorded_at=?,source_capture_id=?,version=?
        WHERE user_id=? AND memory_id=? AND version=? AND EXISTS(${claim})`).bind(
        data.title, data.content, JSON.stringify(data.tags), now, data.recordedAt,
        data.sourceCaptureId ?? null, version, userId, id, expected, ...claimArgs,
      ));
    } else if (operation === "delete") {
      statements.push(db.prepare(`DELETE FROM memories WHERE user_id=? AND memory_id=?
        AND version=? AND EXISTS(${claim})`).bind(userId, id, expected, ...claimArgs));
    }

    statements.push(db.prepare(`DELETE FROM memory_fts WHERE user_id=? AND memory_id=? AND EXISTS(${claim})`)
      .bind(userId, id, ...claimArgs));

    if (data && operation !== "delete") {
      statements.push(db.prepare(`INSERT INTO memory_fts(user_id,memory_id,title,content,tags)
        SELECT ?,?,?,?,? WHERE EXISTS(${claim})`).bind(userId, id, data.title, data.content, data.tags.join(" "), ...claimArgs));
      statements.push(db.prepare(`DELETE FROM memory_tags WHERE user_id=? AND memory_id=? AND EXISTS(${claim})`)
        .bind(userId, id, ...claimArgs));
      for (const tag of data.tags) {
        statements.push(db.prepare(`INSERT INTO memory_tags(user_id,memory_id,normalized,label)
          SELECT ?,?,?,? WHERE EXISTS(${claim})`).bind(userId, id, normalizeTag(tag), tag, ...claimArgs));
      }
    }
    statements.push(prepareOutboxInsert(db, { jobId: crypto.randomUUID(), userId, jobType: 'notes.index',
      dedupeKey: JSON.stringify([id, version, operation === "delete" ? "delete" : "upsert"]),
      payload: { memoryId: id, version, operation: operation === "delete" ? "delete" : "upsert" }, now: Date.parse(now),
    }, `EXISTS(${claim})`, claimArgs));
  }
  await db.batch(statements);
  const row = await getReplay(db, userId, identity);
  if (!row) {
    if (
      identity.captureLeaseToken !== undefined &&
      !(await admitCaptureWork(db, userId, identity.clientCaptureId, identity.captureLeaseToken))
    ) {
      throw new CaptureStoppedError();
    }
    throw new Error("Memory not found or version conflict");
  }
  return verifyReplay(row, identity, operation, id, expected, token);
}

export async function createMemory(
  db: D1Database, userId: string, id: string, input: MemoryInput,
  identity: MemoryMutationIdentity, now = new Date().toISOString(),
) {
  return mutate(db, userId, id, "create", 0, input, identity, now);
}

export async function updateMemory(
  db: D1Database, userId: string, id: string, expectedVersion: number,
  patch: Partial<Pick<MemoryInput, "title" | "content" | "tags">>,
  identity: MemoryMutationIdentity, now = new Date().toISOString(),
) {
  const replay = await getReplay(db, userId, identity);
  if (replay) return verifyReplay(replay, identity, "update", id, expectedVersion);
  const current = await getMemory(db, userId, id);
  if (!current) {
    const concurrentReplay = await getReplay(db, userId, identity);
    if (concurrentReplay) return verifyReplay(concurrentReplay, identity, "update", id, expectedVersion);
    throw new Error("Memory not found or version conflict");
  }
  const data = validate({
    title: current.title, content: current.content, tags: current.tags,
    recordedAt: current.recordedAt, sourceCaptureId: current.sourceCaptureId, ...patch,
  });
  const unchanged = current.version === expectedVersion &&
    current.title === data.title && current.content === data.content &&
    JSON.stringify(current.tags) === JSON.stringify(data.tags);
  return mutate(db, userId, id, "update", expectedVersion, data, identity, now, unchanged);
}

export async function deleteMemory(
  db: D1Database, userId: string, id: string, expectedVersion: number,
  identity: MemoryMutationIdentity, now = new Date().toISOString(),
) {
  return mutate(db, userId, id, "delete", expectedVersion, null, identity, now);
}

export async function listMemoryTags(db: D1Database, userId: string) {
  return (await primaryD1(db).prepare(
    `SELECT normalized,MIN(label) AS label,COUNT(*) AS count FROM memory_tags
     WHERE user_id=? GROUP BY normalized ORDER BY normalized LIMIT 50`
  ).bind(userId).all<{ normalized: string; label: string; count: number }>()).results;
}

/** Bounded case-insensitive lexical candidate retrieval. Apply all filters before ranking/limit. */
export async function searchMemoryKeywords(
  db: D1Database, userId: string, query: string, limit = 100,
  filters: { tag?: string; tags?: string[]; from?: string; to?: string } = {},
): Promise<Memory[]> {
  const tokens = [...new Set(query.toLocaleLowerCase("en-US").match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 12);
  const tags = [...new Set((filters.tags ?? (filters.tag ? [filters.tag] : [])).map(normalizeTag))];
  const tagConditions = tags.map(() => `AND EXISTS(SELECT 1 FROM memory_tags t
    WHERE t.user_id=m.user_id AND t.memory_id=m.memory_id AND t.normalized=?)`).join(" ");
  if (!tokens.length) return [];
  const match = tokens.map(token => `"${token}"`).join(" OR ");
  const rows = await primaryD1(db).prepare(`SELECT m.* FROM memory_fts f
    JOIN memories m ON m.user_id=f.user_id AND m.memory_id=f.memory_id
    WHERE f.user_id=? AND memory_fts MATCH ?
    AND (? IS NULL OR m.recorded_at>=?) AND (? IS NULL OR m.recorded_at<=?)
    ${tagConditions}
    ORDER BY bm25(memory_fts,0,0,5,1,2),m.recorded_at DESC,m.memory_id DESC LIMIT ?`).bind(
    userId, match, filters.from ?? null, filters.from ?? null, filters.to ?? null,
    filters.to ?? null, ...tags, Math.min(Math.max(limit, 1), 200),
  ).all<Row>();
  return rows.results.map(map);
}
