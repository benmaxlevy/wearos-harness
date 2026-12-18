import type { Journal } from "./mcp";
import type { Env } from "./types/env";
import type { UndoResponse } from "./types/capture";
import type { DynamicMcpDispatchOptions } from "./types/integrations";
import type { UndoEntry } from "./types/sinks";
import { resolveUndoAdapterContext } from "./sinks/googleAdapter";
import { revertTaskEntry } from "./sinks/googleTasks";
import { revertEventEntry } from "./sinks/googleCalendar";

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
    if (!entry || entry.undone) continue;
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
    if (count || grantChanged)
      await env.PIPELINE_KV.put(key, JSON.stringify(entries), {
        expirationTtl: 86400,
      });
  }
  return { capture_id: captureId, undone: true, reverted_count: count };
}
