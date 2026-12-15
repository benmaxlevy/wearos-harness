import type { Env } from "./types/env";
import type { UndoResponse } from "./types/capture";
import type { UndoEntry } from "./types/sinks";
import { revertTaskEntry } from "./sinks/googleTasks";
import { revertEventEntry } from "./sinks/googleCalendar";
import { revertNoteEntry } from "./sinks/googleKeep";

export async function revertEntries(
  env: Env,
  userId: string,
  entries: UndoEntry[],
): Promise<void> {
  for (const entry of [...entries].reverse()) {
    if (entry.undone) continue;
    if (entry.domain === "tasks") await revertTaskEntry(env, userId, entry);
    else if (entry.domain === "calendar")
      await revertEventEntry(env, userId, entry);
    else await revertNoteEntry(env, userId, entry);
    entry.undone = true;
  }
}

export async function executeUndo(
  env: Env,
  userId: string,
  captureId: string,
): Promise<UndoResponse | null> {
  const key = `undo:${userId}:${captureId}`;
  const entries = await env.PIPELINE_KV.get<UndoEntry[]>(key, "json");
  if (!entries) return null;
  const before = entries.filter((entry) => entry.undone).length;
  let count = 0;
  try {
    await revertEntries(env, userId, entries);
  } finally {
    count = entries.filter((entry) => entry.undone).length - before;
    if (count)
      await env.PIPELINE_KV.put(key, JSON.stringify(entries), {
        expirationTtl: 86400,
      });
  }
  return { capture_id: captureId, undone: true, reverted_count: count };
}
