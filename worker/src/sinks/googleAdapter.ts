import {
  McpExecutionError,
  diagnoseBindingFailure,
  executeAdapterMcpTool,
  metaFromRow,
  throwForTerminalRow,
} from "../integrations/dispatcher";
import {
  claimDirectInvocation,
  completeInvocation,
  getInvocationByStep,
} from "../integrations/journal";
import {
  getConnection,
  getToolExecutionState,
  isGrantRotation,
  listConnections,
  listEnabledCatalogToolsForUser,
} from "../integrations/registry";
import { TOOL_DECLARATIONS } from "../tools";
import type { Env } from "../types/env";
import type {
  DynamicMcpDispatchOptions,
  GoogleAdapterContext,
  McpConnectionView,
  McpEnabledCatalogToolView,
  ResolvedGoogleAdapterConnection,
  ResolvedGoogleAdapterConnections,
} from "../types/integrations";
import type { ApprovalDecision, McpService } from "../types/mcp";
import type { SinkMutationResult, UndoEntry } from "../types/sinks";

export const DEFAULT_TASKS_LIST = "My Tasks";
export const DEFAULT_CALENDAR_ID = "primary";

export const REMOVED_KEEP_TOOLS = new Set([
  "search_notes",
  "create_note",
  "update_note",
  "delete_note",
]);

export const GOOGLE_ADAPTER_CONFIG: Record<
  McpService,
  {
    host: string;
    path: string;
    adapterTools: readonly string[];
    suppressedRemoteTools: ReadonlySet<string>;
  }
> = {
  tasks: {
    host: "tasksmcp.googleapis.com",
    path: "/mcp/v1",
    adapterTools: ["list_tasks", "create_task", "update_task", "delete_task"],
    suppressedRemoteTools: new Set([
      "list_task_lists",
      "list_tasks",
      "get_task",
      "create_task",
      "update_task",
      "delete_task",
      "complete_task",
      "uncomplete_task",
      "undelete_task",
    ]),
  },
  calendar: {
    host: "calendarmcp.googleapis.com",
    path: "/mcp/v1",
    adapterTools: ["list_events", "create_event", "update_event", "delete_event"],
    suppressedRemoteTools: new Set([
      "list_events",
      "get_event",
      "create_event",
      "update_event",
      "delete_event",
    ]),
  },
};

export const ADAPTER_TOOL_SERVICE = new Map<string, McpService>([
  ["list_tasks", "tasks"],
  ["create_task", "tasks"],
  ["update_task", "tasks"],
  ["delete_task", "tasks"],
  ["list_events", "calendar"],
  ["create_event", "calendar"],
  ["update_event", "calendar"],
  ["delete_event", "calendar"],
]);

const READ_ONLY_ADAPTER_TOOLS = new Set(["list_tasks", "list_events"]);

export class TaskUpdateInterrupted extends Error {
  constructor(
    public readonly mutation: SinkMutationResult,
    cause: unknown,
  ) {
    super("The task fields changed before the status update completed", { cause });
    this.name = "TaskUpdateInterrupted";
  }
}

export function isCanonicalGoogleMcpUrl(service: McpService, endpointUrl: string): boolean {
  try {
    const url = new URL(endpointUrl);
    const host = url.hostname.toLowerCase().replace(/\.+$/, "");
    const cfg = GOOGLE_ADAPTER_CONFIG[service];
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.search &&
      !url.hash &&
      host === cfg.host &&
      (url.pathname === cfg.path || url.pathname === `${cfg.path}/`)
    );
  } catch {
    return false;
  }
}

function selectPrimaryConnection(
  service: McpService,
  connections: McpConnectionView[],
): McpConnectionView | null {
  const matches = connections.filter(
    (conn) =>
      conn.enabled &&
      conn.status !== "disabled" &&
      isCanonicalGoogleMcpUrl(service, conn.endpointUrl),
  );
  if (!matches.length) return null;
  return matches.find((conn) => conn.status === "connected") ?? matches[0]!;
}

/**
 * Resolves the active user's Google Tasks / Calendar adapter connections,
 * filters adapter declarations to present non-denied tools, and suppresses
 * duplicate raw declarations only for mapped tools on each active adapter connection.
 */
export async function resolveGoogleAdapterConnections(
  db: D1Database,
  userId: string,
): Promise<ResolvedGoogleAdapterConnections> {
  const [connections, enabledTools] = await Promise.all([
    listConnections(db, userId),
    listEnabledCatalogToolsForUser(db, userId),
  ]);

  const buildResolved = (service: McpService): ResolvedGoogleAdapterConnection | null => {
    const connection = selectPrimaryConnection(service, connections);
    if (!connection) return null;
    const enabledToolsByName = new Map<string, McpEnabledCatalogToolView>();
    for (const tool of enabledTools) {
      if (tool.connectionId === connection.id) {
        enabledToolsByName.set(tool.toolName, tool);
      }
    }
    return { connection, enabledToolsByName };
  };

  const tasks = buildResolved("tasks");
  const calendar = buildResolved("calendar");

  const activeAdapterToolNames = new Set<string>();
  const addAdapterTools = (service: McpService, resolved: ResolvedGoogleAdapterConnection | null) => {
    if (!resolved) return;
    for (const name of GOOGLE_ADAPTER_CONFIG[service].adapterTools) {
      if (resolved.enabledToolsByName.has(name)) {
        activeAdapterToolNames.add(name);
      }
    }
  };
  addAdapterTools("tasks", tasks);
  addAdapterTools("calendar", calendar);

  const adapterDeclarations = TOOL_DECLARATIONS.filter((decl) =>
    activeAdapterToolNames.has(decl.name),
  );

  const filteredRawTools = enabledTools.filter((tool) => {
    if (tasks && tool.connectionId === tasks.connection.id) {
      return !GOOGLE_ADAPTER_CONFIG.tasks.suppressedRemoteTools.has(tool.toolName);
    }
    if (calendar && tool.connectionId === calendar.connection.id) {
      return !GOOGLE_ADAPTER_CONFIG.calendar.suppressedRemoteTools.has(tool.toolName);
    }
    return true;
  });

  return {
    tasks,
    calendar,
    activeAdapterToolNames,
    adapterDeclarations,
    filteredRawTools,
  };
}

/** Builds a remote MCP caller bound to a specific user connection and execution journal prefix. */
export function createAdapterCaller(
  env: Env,
  userId: string,
  context: GoogleAdapterContext,
) {
  return async <T>(
    toolName: string,
    args: Record<string, unknown>,
    write = false,
    slot = toolName,
  ): Promise<T> => {
    const result = await executeAdapterMcpTool<T>({
      env,
      userId,
      connectionId: context.connectionId,
      clientCaptureId: context.clientCaptureId,
      stepKey: `${context.stepPrefix}:${slot}`,
      toolName,
      args,
      isReadOnly: !write,
      decision: context.decision,
      expectedGrantId: context.grantId,
      onGrantRefreshed: (oldGrantId, newGrantId) => {
        context.grantId = newGrantId;
        context.onGrantRefreshed?.(oldGrantId, newGrantId);
      },
      options: context.dispatchOptions,
    });
    if (result.grantId !== context.grantId) {
      context.grantId = result.grantId;
    }
    return result.value;
  };
}

/**
 * Enforces the user's primary tool permission (Deny / Ask / Allow) for an adapter call
 * inside `mcp_execution_invocations`, keeping local approval and Google server-side
 * elicitation independent while preserving idempotent replay.
 */
export async function runWithAdapterGate<T>(input: {
  env: Env;
  userId: string;
  context: GoogleAdapterContext;
  primaryToolName: string;
  adapterArgs: Record<string, unknown>;
  execute: (ctx: GoogleAdapterContext) => Promise<T>;
}): Promise<T> {
  const { env, userId, context, primaryToolName, adapterArgs, execute } = input;
  const db = env.DB;
  const options = context.dispatchOptions ?? {};
  if (!db) {
    throw new McpExecutionError(
      "connection_unavailable",
      "Integration database is not configured",
      { connectionId: context.connectionId, connectionName: context.connectionName, toolName: primaryToolName },
    );
  }

  const stepKey = context.stepPrefix;
  const isReadOnly = READ_ONLY_ADAPTER_TOOLS.has(primaryToolName);
  const existing = await getInvocationByStep(db, userId, context.clientCaptureId, stepKey);
  let gateInvocationId: string;

  if (existing) {
    const requestedArgs = JSON.stringify(adapterArgs);
    if (
      existing.connection_id !== context.connectionId ||
      existing.tool_name !== primaryToolName ||
      existing.arguments_json !== requestedArgs
    ) {
      throw new McpExecutionError("approval_invalidated", "Saved adapter call does not match this request", metaFromRow(existing));
    }
    if (existing.status === "completed" && existing.result_json) {
      return JSON.parse(existing.result_json) as T;
    }
    if (existing.status === "claimed") {
      const liveState = await getToolExecutionState(
        db,
        userId,
        existing.connection_id,
        existing.tool_name,
      );
      if (!liveState || !liveState.enabled || liveState.connectionStatus === "disabled") {
        throw new McpExecutionError("connection_disabled", `${existing.connection_name} is disabled`, metaFromRow(existing));
      }
      if (!liveState.presentInCatalog) {
        throw new McpExecutionError("tool_unavailable", `${existing.tool_name} is no longer available`, metaFromRow(existing));
      }
      if (liveState.permission === "deny") {
        throw new McpExecutionError("tool_denied", `${existing.connection_name}: ${existing.tool_name} is denied`, metaFromRow(existing));
      }
      if (liveState.materialHash !== existing.material_hash) {
        throw new McpExecutionError("approval_invalidated", `${existing.connection_name}: ${existing.tool_name} changed`, metaFromRow(existing));
      }
      if (liveState.activeGrantId !== existing.grant_id &&
          !(existing.grant_id && liveState.activeGrantId && await isGrantRotation(db, userId, context.connectionId, existing.grant_id, liveState.activeGrantId))) {
        throw new McpExecutionError("authorization_changed", `${existing.connection_name} authorization changed`, metaFromRow(existing));
      }
      context.grantId = liveState.activeGrantId;
      gateInvocationId = existing.invocation_id;
    } else {
      throwForTerminalRow(existing);
      throw new McpExecutionError("connection_unavailable", "Invalid terminal gate state", metaFromRow(existing));
    }
  } else {
    const liveState = await getToolExecutionState(db, userId, context.connectionId, primaryToolName);
    const meta = { connectionId: context.connectionId, connectionName: context.connectionName, toolName: primaryToolName };
    if (!liveState || !liveState.enabled || liveState.connectionStatus === "disabled") {
      throw new McpExecutionError("connection_disabled", `${context.connectionName} is disabled`, meta);
    }
    if (!liveState.presentInCatalog) {
      throw new McpExecutionError("tool_unavailable", `${primaryToolName} is not available on ${context.connectionName}`, meta);
    }
    if (liveState.permission === "deny") {
      throw new McpExecutionError("tool_denied", `${context.connectionName}: ${primaryToolName} is denied`, meta);
    }
    if (liveState.authMode !== "none" && !liveState.activeGrantId) {
      throw new McpExecutionError(
        "connection_authorization_required",
        `Reconnect ${context.connectionName} to continue`,
        { ...meta, displaySummary: `Reconnect ${context.connectionName}` },
      );
    }
    if (liveState.activeGrantId !== context.grantId &&
        !(context.grantId && liveState.activeGrantId && await isGrantRotation(db, userId, context.connectionId, context.grantId, liveState.activeGrantId))) {
      throw new McpExecutionError("authorization_changed", `${context.connectionName} authorization changed`, meta);
    }
    context.grantId = liveState.activeGrantId;
    const argumentsJson = JSON.stringify(adapterArgs);
    const claim = await claimDirectInvocation(db, {
      invocationId: crypto.randomUUID(),
      userId,
      clientCaptureId: context.clientCaptureId,
      stepKey,
      connectionId: liveState.connectionId,
      connectionName: liveState.connectionName,
      grantId: liveState.activeGrantId,
      catalogRevision: liveState.catalogRevision,
      toolName: liveState.toolName,
      materialHash: liveState.materialHash,
      argumentsJson,
      isReadOnly,
      allowAskPermission: true,
      nowIso: options.nowIso,
    });
    if (!claim.claimed) {
      if (claim.existing) return runWithAdapterGate(input);
      const refreshedLive = await getToolExecutionState(db, userId, context.connectionId, primaryToolName);
      const failure = diagnoseBindingFailure(refreshedLive, {
        connection_id: context.connectionId,
        connection_name: context.connectionName,
        tool_name: primaryToolName,
        grant_id: liveState.activeGrantId,
        material_hash: liveState.materialHash,
      });
      throw new McpExecutionError(
        failure?.code ?? "connection_unavailable",
        failure?.message ?? `${context.connectionName}: ${primaryToolName} is no longer permitted`,
        meta,
      );
    }
    gateInvocationId = claim.invocation.invocation_id;
  }

  // The gate binds the composite adapter call. Each remote step owns its
  // terminal outcome and approval, so an interrupted composite can reconstruct
  // confirmed partial changes without issuing a remote write twice.
  const value = await execute(context);
  await completeInvocation(db, {
    userId,
    invocationId: gateInvocationId,
    resultJson: JSON.stringify(value),
    nowIso: options.nowIso,
  });
  return value;
}

/** Replays an already-recorded adapter gate step (even if the tool was later denied or removed). */
export async function replayExistingAdapterInvocation<T>(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
  stepKey: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ found: true; value: T } | { found: false }> {
  const existing = await getInvocationByStep(db, userId, clientCaptureId, stepKey);
  if (!existing) return { found: false };
  if (existing.tool_name !== toolName || existing.arguments_json !== JSON.stringify(args)) {
    throw new McpExecutionError("approval_invalidated", "Saved adapter call does not match this request", metaFromRow(existing));
  }
  if (existing.status === "completed" && existing.result_json) {
    return { found: true, value: JSON.parse(existing.result_json) as T };
  }
  const liveState = await getToolExecutionState(db, userId, existing.connection_id, existing.tool_name);
  const failure = diagnoseBindingFailure(liveState, existing);
  if (failure) throw new McpExecutionError(failure.code, failure.message, metaFromRow(existing));
  throwForTerminalRow(existing);
  throw new McpExecutionError("connection_unavailable", "Invalid terminal adapter state", metaFromRow(existing));
}

/**
 * Validates and constructs the Undo execution context bound strictly to the
 * original `(userId, connection_id, grant_id)` recorded on the Undo entry.
 * Fails explicitly when a record belongs to a removed integration or its
 * original connection was deleted, disabled, disconnected, or changed.
 */
export async function resolveUndoAdapterContext(input: {
  env: Env;
  userId: string;
  entry: UndoEntry;
  captureId: string;
  index: number;
  refreshedGrants: Map<string, string>;
  decision?: ApprovalDecision;
  dispatchOptions?: DynamicMcpDispatchOptions;
}): Promise<GoogleAdapterContext> {
  const { env, userId, entry, captureId, index, refreshedGrants, decision, dispatchOptions } = input;
  if (entry.domain === "keep") {
    throw new McpExecutionError(
      "legacy_integration_removed",
      "Google Keep integration has been removed and this action cannot be undone",
    );
  }
  if (entry.backend !== "mcp") {
    throw new McpExecutionError(
      "legacy_integration_removed",
      "Legacy Google REST integration has been removed and this action cannot be undone",
    );
  }
  if (!entry.connection_id) {
    throw new McpExecutionError(
      "undo_unavailable",
      "This action does not record a connection ID and cannot be undone safely",
    );
  }
  if (!env.DB) {
    throw new McpExecutionError("undo_unavailable", "Integration database is not configured");
  }

  const connection = await getConnection(env.DB, userId, entry.connection_id);
  if (!connection) {
    throw new McpExecutionError(
      "undo_unavailable",
      "Original Google connection no longer exists; Undo is unavailable",
      { connectionId: entry.connection_id },
    );
  }
  const meta = { connectionId: connection.id, connectionName: connection.name };
  if (!connection.enabled || connection.status === "disabled") {
    throw new McpExecutionError(
      "connection_disabled",
      `${connection.name} is disabled; enable it before undoing`,
      meta,
    );
  }
  if (!isCanonicalGoogleMcpUrl(entry.domain, connection.endpointUrl)) {
    throw new McpExecutionError(
      "undo_unavailable",
      `${connection.name} endpoint changed; cannot undo safely`,
      meta,
    );
  }
  if (connection.authMode !== "none" && !connection.activeGrantId) {
    throw new McpExecutionError(
      "connection_authorization_required",
      `Reconnect ${connection.name} before undoing`,
      { ...meta, displaySummary: `Reconnect ${connection.name}` },
    );
  }

  if (entry.grant_id !== undefined) {
    const mappedGrantId =
      entry.grant_id !== null
        ? (refreshedGrants.get(`${connection.id}:${entry.grant_id}`) ?? entry.grant_id)
        : null;
    if (connection.activeGrantId !== mappedGrantId &&
        !(mappedGrantId && connection.activeGrantId && await isGrantRotation(env.DB, userId, connection.id, mappedGrantId, connection.activeGrantId))) {
      throw new McpExecutionError(
        "undo_unavailable",
        `${connection.name} authorization changed; cannot undo against a different grant`,
        meta,
      );
    }
  }

  return {
    connectionId: connection.id,
    connectionName: connection.name,
    endpointUrl: connection.endpointUrl,
    endpointHost: connection.endpointHost,
    grantId: connection.activeGrantId,
    clientCaptureId: `undo:${captureId}`,
    stepPrefix: `undo:${captureId}:${index}`,
    decision,
    dispatchOptions,
    onGrantRefreshed: (oldGrantId, newGrantId) => {
      refreshedGrants.set(`${connection.id}:${oldGrantId}`, newGrantId);
    },
  };
}
