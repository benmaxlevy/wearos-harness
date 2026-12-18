import type { Journal } from "./mcp";
import type { Env } from "./types/env";
import type { UndoResponse } from "./types/capture";
import type { DynamicMcpDispatchOptions } from "./types/integrations";
import type { UndoEntry } from "./types/sinks";
import { McpExecutionError } from "./integrations/dispatcher";
import { resolveUndoAdapterContext } from "./sinks/googleAdapter";
import { revertTaskEntry } from "./sinks/googleTasks";
import { revertEventEntry } from "./sinks/googleCalendar";

function isReversibleEntry(entry: UndoEntry): boolean {
  return entry.domain !== "keep" && entry.backend === "mcp" && !!entry.connection_id && entry.grant_id !== undefined;
}

async function summarizeUndo(env: Env, userId: string, captureId: string, entries: UndoEntry[]): Promise<Omit<UndoResponse, "reverted_count">> {
  const meta = await env.PIPELINE_KV.get<{ irreversible_count?: number }>(`undo-meta:${userId}:${captureId}`, "json");
  const reversible = entries.filter(isReversibleEntry);
  const irreversibleCount = (meta?.irreversible_count ?? 0) + entries.filter((entry) => !entry.undone && !isReversibleEntry(entry)).length;
  const totalReverted = reversible.filter((entry) => entry.undone).length;
  const remaining = reversible.length - totalReverted;
  const partial = totalReverted > 0 && (remaining > 0 || irreversibleCount > 0);
  return {
    capture_id: captureId,
    undone: reversible.length > 0 && remaining === 0 && irreversibleCount === 0,
    undo_available: remaining === 0 ? "unavailable" : irreversibleCount > 0 ? "partial" : "available",
    reversible_count: reversible.length,
    irreversible_count: irreversibleCount,
    remaining_count: remaining,
    total_reverted_count: totalReverted,
    partial,
    ...(partial ? { message: remaining ? "Some changes still need Undo" : "Some actions cannot be undone" } : {}),
  };
}

export async function getUndoProgress(env: Env, userId: string, captureId: string): Promise<Omit<UndoResponse, "reverted_count"> | null> {
  const entries = await env.PIPELINE_KV.get<UndoEntry[]>(`undo:${userId}:${captureId}`, "json");
  return entries ? summarizeUndo(env, userId, captureId, entries) : null;
}

export async function revertEntries(
  env: Env,
  userId: string,
  entries: UndoEntry[],
  journal?: Journal,
  captureId = "undo",
  dispatchOptions?: DynamicMcpDispatchOptions,
): Promise<void> {
  const refreshedGrants = new Map<string, string>();
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (!entry || entry.undone || !isReversibleEntry(entry)) continue;
    const context = await resolveUndoAdapterContext({
      env,
      userId,
      entry,
      captureId,
      index,
      refreshedGrants,
      decision: journal?.decision,
      dispatchOptions,
    });
    const onGrantRefreshed = context.onGrantRefreshed;
    context.onGrantRefreshed = (oldGrantId, newGrantId) => {
      onGrantRefreshed?.(oldGrantId, newGrantId);
      // Persist the refreshed identity with every remaining Undo entry for this
      // connection. A later approval may resume in another request.
      for (const pending of entries) {
        if (
          !pending.undone &&
          pending.domain !== "keep" &&
          pending.backend === "mcp" &&
          pending.connection_id === context.connectionId &&
          pending.grant_id === oldGrantId
        ) {
          pending.grant_id = newGrantId;
        }
      }
    };
    if (entry.domain === "tasks") {
      await revertTaskEntry(env, userId, entry, context);
    } else if (entry.domain === "calendar") {
      await revertEventEntry(env, userId, entry, context);
    }
    entry.undone = true;
  }
}

export async function executeUndo(
  env: Env,
  userId: string,
  captureId: string,
  journal?: Journal,
  dispatchOptions?: DynamicMcpDispatchOptions,
): Promise<UndoResponse | null> {
  const key = `undo:${userId}:${captureId}`;
  const entries = await env.PIPELINE_KV.get<UndoEntry[]>(key, "json");
  if (!entries) return null;
  // Preserve the explicit error for old records when none can be safely reverted.
  if (!entries.some(isReversibleEntry) && entries.some((entry) => !entry.undone)) {
    const legacy = entries.some((entry) => entry.domain === "keep" || entry.backend !== "mcp");
    throw new McpExecutionError(legacy ? "legacy_integration_removed" : "undo_unavailable", "Original integration or authorization is unavailable for Undo");
  }
  const before = entries.filter((entry) => entry.undone).length;
  const originalGrantIds = entries.map((entry) => entry.domain === "keep" ? undefined : entry.grant_id);
  let count = 0;
  let grantChanged = false;
  try {
    await revertEntries(env, userId, entries, journal, captureId, dispatchOptions);
  } finally {
    count = entries.filter((entry) => entry.undone).length - before;
    // Refresh lineage must survive a pending approval or partial Undo failure.
    grantChanged = entries.some((entry, index) =>
      entry.domain !== "keep" && entry.grant_id !== originalGrantIds[index]);
    if (count || grantChanged) {
      const metaKey = `undo-meta:${userId}:${captureId}`;
      const meta = await env.PIPELINE_KV.get(metaKey);
      if (meta) await env.PIPELINE_KV.put(metaKey, meta, { expirationTtl: 86400 });
      await env.PIPELINE_KV.put(key, JSON.stringify(entries), {
        expirationTtl: 86400,
      });
    }
  }
  const progress = await summarizeUndo(env, userId, captureId, entries);
  return { ...progress, reverted_count: count };
}
