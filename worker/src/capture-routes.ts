import { Hono, type Context } from "hono";
import type { ApiErrorResponse, AppVariables, Env, ErrorCode } from "./types/env";
import type { AgentInput } from "./types/gemini";
import {
  STOPPED_DISPLAY_SUMMARY,
  type CaptureAction,
  type CaptureAgentJournal,
  type CaptureApprovalRequiredPayload,
  type CaptureOp,
  type CaptureResponse,
  type CaptureStateRow,
  type CaptureStopPendingResponse,
  type CaptureStreamEvent,
} from "./types/capture";
import type {
  DynamicMcpDispatchResult,
  DynamicMcpExecutionSummary,
} from "./types/integrations";
import { sha256Hex } from "./auth";
import {
  admitCaptureWork,
  claimCaptureState,
  claimStopFinalizationLease,
  addCaptureTokenUsage,
  getCaptureJournalStep,
  getCaptureState,
  isCaptureStopRequested,
  markCaptureSearchNonreplayable,
  primaryD1,
  putCaptureJournalStep,
  releaseCaptureLease,

  saveCaptureResponse,
  saveCaptureStoppedTranscript,
} from "./db";
import {
  getHistoryContext,
  getSavedHistoryResponse,
  isDeletedHistoryCapture,
  saveHistoryTurn,
} from "./history";
import { McpApprovalRequired } from "./integrations/dispatcher";
import { hasApprovalForCapture, invalidatePendingApprovalsForCapture } from "./integrations/journal";
import { recordStop, captureFetch } from "./capture-coordinator";
import { runCaptureAgent } from "./agent";
import type { ApprovalDecision } from "./types/mcp";
import { formatDisplaySummary, formatDisplaySubtitle } from "./utils/format";
import { publishOutbox } from "./outbox";
import { errorResponse, failureStatus } from "./capture-errors";
import { CaptureStoppedError, formatSseEvent, UpstreamError } from "./utils/http";
import { parseCaptureRequest } from "./capture-request";

const CAPTURE_STATE_TTL_MS = 86_400_000;
const CAPTURE_LEASE_MS = 60_000;
const STOP_BODY_MAX_BYTES = 4_096;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const QVALUE_PATTERN = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;
const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
} as const;
const SSE_MAX_BUFFERED_EVENTS = 32;
const SSE_MAX_PENDING_WRITES = 32;
const SSE_MAX_PENDING_BYTES = 256 * 1024;
const SSE_WRITE_TIMEOUT_MS = 5_000;
const inFlight = new Set<string>();
const inFlightControllers = new Map<string, AbortController>();
type App = { Bindings: Env; Variables: AppVariables };
type CaptureHttpStatus = 200 | 201 | 400 | 403 | 404 | 409 | 410 | 429 | 502;
type CaptureOutcomeResult =
  | { kind: "json"; status: CaptureHttpStatus; body: ApiErrorResponse | CaptureResponse }
  | { kind: "approval"; status: 409; body: CaptureApprovalRequiredPayload };
type SseStream = {
  readable: ReadableStream<Uint8Array>;
  send: (event: CaptureStreamEvent) => void;
  close: () => void;
};
export const captureRoutes = new Hono<App>();

function nextExpiry(): string {
  return new Date(Date.now() + CAPTURE_STATE_TTL_MS).toISOString();
}

export function wantsEventStream(acceptHeader: string | undefined): boolean {
  if (!acceptHeader) return false;
  for (const part of acceptHeader.split(",")) {
    const segments = part.split(";");
    const mediaType = segments[0]?.trim().toLowerCase();
    if (mediaType !== "text/event-stream") continue;
    let q = 1;
    let valid = true;
    let seenQ = false;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i]?.trim();
      if (!param) continue;
      const eq = param.indexOf("=");
      if (eq === -1) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      if (key !== "q") continue;
      if (seenQ) {
        valid = false;
        break;
      }
      seenQ = true;
      const rawValue = param.slice(eq + 1).trim();
      if (!QVALUE_PATTERN.test(rawValue)) {
        valid = false;
        break;
      }
      q = Number(rawValue);
    }
    if (valid && q > 0 && q <= 1) return true;
  }
  return false;
}

function getExecutionCtx(c: Context<App>): Pick<ExecutionContext, "waitUntil"> | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

function isApprovalPayload(body: unknown): body is CaptureApprovalRequiredPayload {
  return (
    Boolean(body) &&
    typeof body === "object" &&
    (body as Record<string, unknown>).error === "approval_required" &&
    Boolean((body as Record<string, unknown>).approval)
  );
}

function outcomeToStreamEvent(outcome: CaptureOutcomeResult): CaptureStreamEvent {
  if (outcome.kind === "approval") {
    return { type: "approval_required", data: outcome.body };
  }
  if ("error" in outcome.body && outcome.body.error) {
    const status = outcome.status >= 400 ? outcome.status : failureStatus(outcome.body.error);
    return { type: "error", data: { status, body: outcome.body } };
  }
  if (outcome.status >= 400) {
    return { type: "error", data: { status: outcome.status, body: outcome.body } };
  }
  return { type: "result", data: outcome.body as CaptureResponse };
}

function sseSingleEventResponse(event: CaptureStreamEvent): Response {
  const bytes = new TextEncoder().encode(formatSseEvent(event));
  return new Response(bytes, { status: 200, headers: SSE_HEADERS });
}

function respondWithOutcome(c: Context<App>, wantsSse: boolean, outcome: CaptureOutcomeResult): Response {
  if (wantsSse) {
    return sseSingleEventResponse(outcomeToStreamEvent(outcome));
  }
  return c.json(outcome.body, outcome.status);
}

function conflictResponse(c: Context<App>, wantsSse: boolean): Response {
  if (wantsSse) {
    return c.json(
      { error: "capture_in_progress", display_summary: "Still working..." },
      409,
    );
  }
  return c.json(
    { error: "upstream_error", display_summary: "Upstream error" },
    502,
  );
}

function createSseStream(): SseStream {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(
    undefined,
    { highWaterMark: 1 },
    { highWaterMark: SSE_MAX_BUFFERED_EVENTS },
  );
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let detached = false;
  let closed = false;
  let terminalEmitted = false;
  let pendingWrites = 0;
  let pendingBytes = 0;

  const clearTimers = () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };

  const detach = () => {
    if (detached) return;
    detached = true;
    closed = true;
    clearTimers();
    try {
      void writer.abort().catch(() => {});
    } catch {
      /* ignore abort errors on detached stream */
    }
  };

  void writer.closed.then(
    () => {
      detached = true;
      closed = true;
      clearTimers();
    },
    () => {
      detach();
    },
  );

  const isTerminalEvent = (event: CaptureStreamEvent): boolean =>
    event.type === "result" || event.type === "approval_required" || event.type === "error";

  const send = (event: CaptureStreamEvent): void => {
    if (terminalEmitted) return;
    if (isTerminalEvent(event)) terminalEmitted = true;
    if (detached || closed) return;

    let bytes: Uint8Array;
    try {
      bytes = encoder.encode(formatSseEvent(event));
    } catch {
      return;
    }

    if (
      pendingWrites >= SSE_MAX_PENDING_WRITES ||
      pendingBytes + bytes.byteLength > SSE_MAX_PENDING_BYTES
    ) {
      detach();
      return;
    }

    pendingWrites += 1;
    pendingBytes += bytes.byteLength;
    const timer = setTimeout(() => {
      timers.delete(timer);
      detach();
    }, SSE_WRITE_TIMEOUT_MS);
    timers.add(timer);

    let writePromise: Promise<void>;
    try {
      writePromise = writer.write(bytes);
    } catch {
      clearTimeout(timer);
      timers.delete(timer);
      pendingWrites = Math.max(0, pendingWrites - 1);
      pendingBytes = Math.max(0, pendingBytes - bytes.byteLength);
      detach();
      return;
    }

    void writePromise.then(
      () => {
        clearTimeout(timer);
        timers.delete(timer);
        pendingWrites = Math.max(0, pendingWrites - 1);
        pendingBytes = Math.max(0, pendingBytes - bytes.byteLength);
      },
      () => {
        clearTimeout(timer);
        timers.delete(timer);
        pendingWrites = Math.max(0, pendingWrites - 1);
        pendingBytes = Math.max(0, pendingBytes - bytes.byteLength);
        detach();
      },
    );
  };

  const close = (): void => {
    if (closed || detached) return;
    closed = true;
    try {
      void writer.close().catch(() => {});
    } catch {
      detach();
    }
  };

  return { readable, send, close };
}

function approvalDecision(c: Context<App>): ApprovalDecision | null | undefined {
  const id = c.req.header("X-Approval-Id");
  const choice = c.req.header("X-Approval-Decision");
  if (!id && !choice) return undefined;
  if (id && UUID_PATTERN.test(id) && (choice === "allow_once" || choice === "deny"))
    return { id, choice };
  return null;
}

function approvalResponse(
  error: McpApprovalRequired,
  fields: Partial<CaptureResponse> = {},
): CaptureApprovalRequiredPayload {
  const summary = formatDisplaySummary(`${error.prompt.connection_name} approval needed`);
  return { ...fields, error: "approval_required", display_summary: summary, approval: error.prompt };
}

function savedCaptureOutcome(
  row: { response_json: string | null; response_status: number | null },
): CaptureOutcomeResult {
  const prior = JSON.parse(row.response_json!) as CaptureResponse;
  if (isApprovalPayload(prior)) {
    return { kind: "approval", status: 409, body: prior };
  }
  if (prior.outcome === "stopped") {
    return { kind: "json", status: 200, body: prior };
  }
  const status =
    row.response_status === 200 ||
    row.response_status === 400 ||
    row.response_status === 403 ||
    row.response_status === 409 ||
    row.response_status === 410 ||
    row.response_status === 429 ||
    row.response_status === 502
      ? row.response_status
      : prior.error
        ? failureStatus(prior.error)
        : 200;
  return { kind: "json", status, body: prior };
}

function searchReplayOutcome(
  row: { search_block_json: string | null },
): CaptureOutcomeResult {
  let blocked: Record<string, unknown> = {};
  if (row.search_block_json) {
    try {
      const parsed: unknown = JSON.parse(row.search_block_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        blocked = parsed as Record<string, unknown>;
      }
    } catch {
      /* ignore malformed block metadata */
    }
  }
  return {
    kind: "json",
    status: 409,
    body: { error: "search_replay_unavailable", display_summary: "Search result expired", ...blocked },
  };
}

function approvalNotFound(c: Context<App>) {
  return c.json({ error: "not_found", display_summary: "Approval not found" }, 404);
}

function isGroundedCompletedRow(row: CaptureStateRow | null): row is CaptureStateRow {
  return Boolean(row && row.search_nonreplayable === 1 && row.search_block_json);
}

async function readSettledOutcome(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
  nowIso: string,
): Promise<CaptureOutcomeResult | null> {
  if (await isDeletedHistoryCapture(db, userId, clientCaptureId)) {
    return {
      kind: "json",
      status: 404,
      body: { error: "context_not_found", display_summary: "Conversation unavailable" },
    };
  }
  const priorHistory = await getSavedHistoryResponse(db, userId, clientCaptureId);
  if (priorHistory?.response_json) {
    return savedCaptureOutcome({ response_json: priorHistory.response_json, response_status: null });
  }
  const row = await getCaptureState(db, userId, clientCaptureId, nowIso);
  if (row?.response_json) {
    return savedCaptureOutcome(row);
  }
  if (isGroundedCompletedRow(row)) {
    return searchReplayOutcome(row);
  }
  return null;
}

const UNKNOWN_OUTCOME_MESSAGE = "Outcome unknown; check the integration before retrying";
const KNOWN_MCP_ERROR_CODES = new Set<ErrorCode>([
  "approval_denied",
  "approval_unavailable",
  "approval_invalidated",
  "google_policy_block",
  "tool_denied",
  "tool_unavailable",
  "connection_disabled",
  "connection_authorization_required",
  "connection_unavailable",
  "authorization_changed",
  "invalid_arguments",
  "request_rejected",
  "write_outcome_unknown",
  "undo_unavailable",
  "legacy_integration_removed",
]);

function isCaptureOp(value: string): value is CaptureOp {
  return value === "create" || value === "update" || value === "delete";
}

function isValidMcpSummary(value: unknown): value is DynamicMcpExecutionSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s.invocationId === "string" &&
    typeof s.connectionId === "string" &&
    typeof s.connectionName === "string" &&
    typeof s.toolName === "string" &&
    typeof s.isReadOnly === "boolean" &&
    typeof s.isError === "boolean" &&
    typeof s.summary === "string" &&
    typeof s.truncated === "boolean" &&
    s.undoAvailable === false
  );
}

type ReconciledStoppedEffects = {
  actions: CaptureAction[];
  mcpActions: DynamicMcpExecutionSummary[];
  unknownFailure?: ApiErrorResponse;
  failedInvocation?: ApiErrorResponse;
};

/**
 * Reconstructs committed side effects and uncertain writes for a stopped capture
 * purely from durable D1 tables without invoking Gemini or any external tool.
 */
async function reconcileStoppedCaptureEffects(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
): Promise<ReconciledStoppedEffects> {
  const reader = primaryD1(db);
  const [mcpRows, noteRows, memoryRows] = await Promise.all([
    reader
      .prepare(
        `SELECT invocation_id, connection_id, connection_name, tool_name,
                is_read_only, status, result_json, error_code, error_message
         FROM mcp_execution_invocations
         WHERE user_id = ? AND client_capture_id = ?
         ORDER BY created_at, step_key`,
      )
      .bind(userId, clientCaptureId)
      .all<{
        invocation_id: string;
        connection_id: string;
        connection_name: string;
        tool_name: string;
        is_read_only: number;
        status: string;
        result_json: string | null;
        error_code: string | null;
        error_message: string | null;
      }>(),
    reader
      .prepare(
        `SELECT r.operation, r.memory_id, r.version, m.title
         FROM memory_mutation_replay r
         LEFT JOIN memories m
           ON m.user_id = r.user_id AND m.memory_id = r.memory_id
         WHERE r.user_id = ? AND r.client_capture_id = ?
         ORDER BY r.rowid`,
      )
      .bind(userId, clientCaptureId)
      .all<{
        operation: string;
        memory_id: string;
        version: number;
        title: string | null;
      }>(),
    reader
      .prepare(
        `SELECT r.operation, r.memory_id, r.version, p.plan, m.content
         FROM assistant_memory_mutation_replay r
         LEFT JOIN assistant_memory_plans p
           ON p.user_id = r.user_id
          AND p.client_capture_id = r.client_capture_id
          AND p.step_key = r.step_key
         LEFT JOIN assistant_memories m
           ON m.user_id = r.user_id AND m.memory_id = r.memory_id
         WHERE r.user_id = ? AND r.client_capture_id = ?
         ORDER BY r.rowid`,
      )
      .bind(userId, clientCaptureId)
      .all<{
        operation: string;
        memory_id: string;
        version: number;
        plan: string | null;
        content: string | null;
      }>(),
  ]);

  const mcpActions: DynamicMcpExecutionSummary[] = [];
  let unknownFailure: ApiErrorResponse | undefined;
  let failedInvocation: ApiErrorResponse | undefined;

  for (const row of mcpRows.results) {
    if (row.status === "completed") {
      let summary: DynamicMcpExecutionSummary | undefined;
      if (row.result_json) {
        try {
          const parsed = JSON.parse(row.result_json) as Partial<DynamicMcpDispatchResult>;
          if (isValidMcpSummary(parsed?.summary)) {
            summary = parsed.summary;
          }
        } catch {
          /* fall back to row metadata */
        }
      }
      mcpActions.push(
        summary ?? {
          invocationId: row.invocation_id,
          connectionId: row.connection_id,
          connectionName: row.connection_name,
          toolName: row.tool_name,
          isReadOnly: row.is_read_only === 1,
          isError: false,
          summary: "",
          truncated: false,
          undoAvailable: false,
        },
      );
    } else if (row.status === "claimed" || row.status === "unknown_outcome") {
      if (!unknownFailure) {
        unknownFailure = {
          error: "write_outcome_unknown",
          display_summary: "Check the integration",
          message: row.error_message?.trim() || UNKNOWN_OUTCOME_MESSAGE,
          connection_id: row.connection_id,
          connection_name: row.connection_name,
          tool_name: row.tool_name,
        };
      }
    } else if (row.status === "failed" && !failedInvocation) {
      const code =
        row.error_code && KNOWN_MCP_ERROR_CODES.has(row.error_code as ErrorCode)
          ? (row.error_code as ErrorCode)
          : "upstream_error";
      failedInvocation = {
        error: code,
        display_summary: code === "write_outcome_unknown" ? "Check the integration" : "Integration error",
        ...(row.error_message?.trim() ? { message: row.error_message.trim() } : {}),
        connection_id: row.connection_id,
        connection_name: row.connection_name,
        tool_name: row.tool_name,
      };
    }
  }

  const actions: CaptureAction[] = [];
  for (const row of noteRows.results) {
    if (!isCaptureOp(row.operation)) continue;
    // Updates that did not change fields keep version 1 on a newly created note.
    if (row.operation === "update" && row.version <= 1) continue;
    actions.push({
      domain: "memory",
      op: row.operation,
      title: row.operation === "delete" ? "Note" : (row.title ?? "Note"),
      external_id: row.memory_id,
      detail: "",
      reversible: false,
    });
  }

  for (const row of memoryRows.results) {
    if (!isCaptureOp(row.operation)) continue;
    let plan: { version?: unknown; detail?: unknown } | null = null;
    if (row.plan) {
      try {
        const parsed: unknown = JSON.parse(row.plan);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          plan = parsed as { version?: unknown; detail?: unknown };
        }
      } catch {
        plan = null;
      }
    }
    if (
      row.operation === "update" &&
      typeof plan?.version === "number" &&
      row.version === plan.version
    ) {
      continue;
    }
    const detail =
      typeof plan?.detail === "string"
        ? plan.detail
        : (row.content ?? "");
    actions.push({
      domain: "assistant-memory",
      op: row.operation,
      title: "Memory",
      external_id: row.memory_id,
      detail,
      reversible: false,
    });
  }

  return { actions, mcpActions, unknownFailure, failedInvocation };
}

function mergeMcpActions(
  reconciled: DynamicMcpExecutionSummary[],
  passed: DynamicMcpExecutionSummary[],
): DynamicMcpExecutionSummary[] {
  const seen = new Set<string>();
  const merged: DynamicMcpExecutionSummary[] = [];
  for (const action of reconciled) {
    if (seen.has(action.invocationId)) continue;
    seen.add(action.invocationId);
    merged.push(action);
  }
  for (const action of passed) {
    if (seen.has(action.invocationId)) continue;
    seen.add(action.invocationId);
    merged.push(action);
  }
  return merged;
}

function mergeActions(
  reconciled: CaptureAction[],
  passed: CaptureAction[],
): CaptureAction[] {
  const keyOf = (action: CaptureAction) => `${action.domain}:${action.op}:${action.external_id}`;
  const seen = new Set<string>();
  const merged: CaptureAction[] = [];
  for (const action of passed) {
    const key = keyOf(action);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(action);
  }
  for (const action of reconciled) {
    const key = keyOf(action);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(action);
  }
  return merged;
}

/**
 * Finalizes a stop-requested capture while holding `leaseToken`.
 * Preserves any known conversation link and guards against deleted conversations and lost races.
 */
export async function finalizeStoppedCapture(
  db: D1Database,
  input: {
    userId: string;
    clientCaptureId: string;
    row: CaptureStateRow;
    leaseToken: string;
    actions?: CaptureAction[];
    mcpActions?: DynamicMcpExecutionSummary[];
    transcript?: string;
    failure?: unknown;
    searchUsed?: boolean;
    searchSourceCount?: number;
    nowIso?: string;
    expiresAt?: string;
  },
): Promise<CaptureOutcomeResult | null> {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const expiresAt = input.expiresAt ?? nextExpiry();
  const settled = await readSettledOutcome(db, input.userId, input.clientCaptureId, nowIso);
  if (settled) return settled;

  await invalidatePendingApprovalsForCapture(db, input.userId, input.clientCaptureId, nowIso).catch(
    () => 0,
  );

  const [durable, reconciled] = await Promise.all([
    input.row.previous_client_capture_id
      ? getHistoryContext(db, input.userId, input.row.previous_client_capture_id, 1)
      : Promise.resolve(null),
    reconcileStoppedCaptureEffects(db, input.userId, input.clientCaptureId),
  ]);

  const transcript = input.transcript?.trim()
    ? input.transcript.trim()
    : (input.row.stopped_transcript?.trim() ?? "");
  const actions = mergeActions(reconciled.actions, input.actions ?? []);
  const mcpActions = mergeMcpActions(reconciled.mcpActions, input.mcpActions ?? []);
  const passedFailure = input.failure === undefined ? undefined : errorResponse(input.failure);
  const failure =
    reconciled.unknownFailure ??
    passedFailure ??
    reconciled.failedInvocation;
  const unknownOutcome = failure?.error === "write_outcome_unknown";
  const confirmedActionCount =
    mcpActions.filter((action) => !action.isReadOnly && !action.isError).length + actions.length;
  const searchUsed = input.searchUsed === true || input.row.search_nonreplayable === 1;
  const searchSourceCount = input.searchSourceCount ?? input.row.search_source_count ?? undefined;

  const parentDeleted = Boolean(input.row.previous_client_capture_id) && !durable;
  if (parentDeleted && !actions.length && !mcpActions.length && !unknownOutcome) {
    return {
      kind: "json",
      status: 404,
      body: { error: "context_not_found", display_summary: "Conversation unavailable" },
    };
  }

  const shouldSaveHistory =
    !parentDeleted &&
    Boolean(
      durable ||
        input.row.fingerprint !== "" ||
        transcript.length > 0 ||
        actions.length > 0 ||
        mcpActions.length > 0 ||
        searchUsed ||
        unknownOutcome,
    );
  const conversationId = shouldSaveHistory
    ? (durable?.conversation_id ?? input.clientCaptureId)
    : undefined;
  const subtitle = unknownOutcome
    ? "Check the integration"
    : failure
      ? failure.display_summary
      : confirmedActionCount > 0
        ? confirmedActionCount === 1
          ? "1 action completed"
          : `${confirmedActionCount} actions completed`
        : "";
  const persistedResponse: CaptureResponse = {
    capture_id: input.row.capture_id,
    client_capture_id: input.clientCaptureId,
    ...(conversationId ? { conversation_id: conversationId } : {}),
    transcript,
    actions,
    ...(mcpActions.length ? { mcp_actions: mcpActions } : {}),
    undo_available: "unavailable",
    confirmed_action_count: confirmedActionCount,
    outcome: "stopped",
    ...(searchUsed
      ? {
          search_used: true,
          ...(searchSourceCount ? { search_source_count: searchSourceCount } : {}),
        }
      : {}),
    ...(failure && {
      error: failure.error,
      ...(failure.message ? { message: failure.message } : {}),
      ...(failure.connection_id ? { connection_id: failure.connection_id } : {}),
      ...(failure.connection_name ? { connection_name: failure.connection_name } : {}),
      ...(failure.tool_name ? { tool_name: failure.tool_name } : {}),
    }),
    display_summary: formatDisplaySummary(STOPPED_DISPLAY_SUMMARY),
    display_subtitle: formatDisplaySubtitle(subtitle),
  };

  let fallbackToCaptureState = !shouldSaveHistory;
  if (shouldSaveHistory) {
    const storedId = await saveHistoryTurn(db, {
      userId: input.userId,
      clientCaptureId: input.clientCaptureId,
      ...(durable && input.row.previous_client_capture_id
        ? { previousClientCaptureId: input.row.previous_client_capture_id }
        : {}),
      ...(transcript ? {} : { title: "Stopped response" }),
      question: transcript,
      createdAt: nowIso,
      actions,
      searchUsed: searchUsed ? true : undefined,
      searchSourceCount,
      fingerprint: input.row.fingerprint || undefined,
      responseJson: JSON.stringify(persistedResponse),
      responseStatus: 200,
      extract: false,
      leaseToken: input.leaseToken,
      requireNotStopped: false,
      persistCaptureStateResponse: true,
      expiresAt,
    });
    if (storedId) {
      return { kind: "json", status: 200, body: persistedResponse };
    }
    const afterFailure = await readSettledOutcome(db, input.userId, input.clientCaptureId, nowIso);
    if (afterFailure) return afterFailure;
    const current = await getCaptureState(db, input.userId, input.clientCaptureId, nowIso);
    if (!current || current.lease_token !== input.leaseToken) {
      return null;
    }
    // Our lease is still active, so the parent conversation was deleted concurrently.
    if (!actions.length && !mcpActions.length && !unknownOutcome) {
      return {
        kind: "json",
        status: 404,
        body: { error: "context_not_found", display_summary: "Conversation unavailable" },
      };
    }
    delete persistedResponse.conversation_id;
    fallbackToCaptureState = true;
  }

  if (fallbackToCaptureState) {
    const saved = await saveCaptureResponse(db, {
      userId: input.userId,
      clientCaptureId: input.clientCaptureId,
      responseJson: JSON.stringify(persistedResponse),
      responseStatus: 200,
      expiresAt,
      searchNonreplayable: searchUsed ? true : undefined,
      searchSourceCount: searchSourceCount ?? null,
      leaseToken: input.leaseToken,
      requireNotStopped: false,
    });
    if (saved) {
      return { kind: "json", status: 200, body: persistedResponse };
    }
    return readSettledOutcome(db, input.userId, input.clientCaptureId, nowIso);
  }
  return null;
}

captureRoutes.post("/capture/stop", async (c) => {
  const invalid = () =>
    c.json({ error: "invalid_request", display_summary: "Invalid request" }, 400);
  const contentType = (c.req.header("Content-Type") ?? "")
    .split(";", 1)[0]!
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") return invalid();

  let rawBody: string;
  try {
    rawBody = await c.req.text();
  } catch {
    return invalid();
  }
  if (!rawBody || rawBody.length > STOP_BODY_MAX_BYTES) return invalid();

  let data: unknown;
  try {
    data = JSON.parse(rawBody);
  } catch {
    return invalid();
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return invalid();
  const clientCaptureId = (data as Record<string, unknown>).client_capture_id;
  if (typeof clientCaptureId !== "string" || !UUID_PATTERN.test(clientCaptureId)) {
    return invalid();
  }

  const userId = c.get("userId");
  const db = c.env.DB;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + CAPTURE_STATE_TTL_MS).toISOString();
  const pendingBody: CaptureStopPendingResponse = {
    status: "stopping",
    client_capture_id: clientCaptureId,
  };

  const preSettled = await readSettledOutcome(db, userId, clientCaptureId, nowIso);
  if (preSettled) return c.json(preSettled.body, preSettled.status);

  const row = await recordStop(c.env, {
    userId,
    clientCaptureId,
    captureId: `cap_${crypto.randomUUID()}`,
    nowIso,
    expiresAt,
  });

  if (row?.stop_requested_at) {
    inFlightControllers.get(`${userId}:${clientCaptureId}`)?.abort(new CaptureStoppedError());
    await invalidatePendingApprovalsForCapture(db, userId, clientCaptureId, nowIso).catch(() => 0);
  }

  const postStopSettled = await readSettledOutcome(db, userId, clientCaptureId, nowIso);
  if (postStopSettled) return c.json(postStopSettled.body, postStopSettled.status);

  if (!row || (row.in_flight_until && row.in_flight_until > nowIso)) {
    return c.json(pendingBody, 202);
  }

  const stopLeaseToken = crypto.randomUUID();
  const leaseUntil = new Date(Date.now() + CAPTURE_LEASE_MS).toISOString();
  const claimed = await claimStopFinalizationLease(db, {
    userId,
    clientCaptureId,
    leaseToken: stopLeaseToken,
    leaseUntil,
    nowIso,
    expiresAt,
  });
  if (!claimed) {
    const settled = await readSettledOutcome(db, userId, clientCaptureId, nowIso);
    if (settled) return c.json(settled.body, settled.status);
    return c.json(pendingBody, 202);
  }

  try {
    const finalized = await finalizeStoppedCapture(db, {
      userId,
      clientCaptureId,
      row: claimed,
      leaseToken: stopLeaseToken,
      nowIso,
      expiresAt,
    });
    if (finalized) return c.json(finalized.body, finalized.status);
    const settled = await readSettledOutcome(db, userId, clientCaptureId, nowIso);
    if (settled) return c.json(settled.body, settled.status);
    return c.json(pendingBody, 202);
  } finally {
    await releaseCaptureLease(db, userId, clientCaptureId, stopLeaseToken).catch(() => {});
  }
});

captureRoutes.post("/capture", async (c) => {
  const wantsSse = wantsEventStream(c.req.header("Accept"));
  const invalid = () =>
    c.json(
      { error: "invalid_request", display_summary: "Invalid request" },
      400,
    );
  const parsed = await parseCaptureRequest(c);
  if (!parsed.ok) return parsed.response;
  const { recordedAt: recorded_at, timezone, captureId: client_capture_id,
    previousCaptureId: previous_client_capture_id } = parsed;
  let input = parsed.input;
  const decision = approvalDecision(c);
  if (decision === null) return invalid();
  const userId = c.get("userId");
  const lockKey = `${userId}:${client_capture_id}`;
  // Fast isolate-local guard; D1 capture_state lease enforces cross-isolate mutual exclusion.
  if (inFlight.has(lockKey)) return conflictResponse(c, wantsSse);
  inFlight.add(lockKey);
  const env = c.env;
  const db = env.DB;
  const executionCtx = getExecutionCtx(c);
  const leaseToken = crypto.randomUUID();
  let leaseAcquired = false;
  let captureStopped = false;
  let groundedDuringRun = false;
  let canRetryGroundedCompletion = false;
  let handedOff = false;

  const finalizeCaptureLease = async () => {
    if (!leaseAcquired) return;
    if (!captureStopped && groundedDuringRun && !canRetryGroundedCompletion) {
      await markCaptureSearchNonreplayable(db, {
        userId,
        clientCaptureId: client_capture_id,
        blockJson: null,
        expiresAt: nextExpiry(),
        leaseToken,
      }).catch(() => {});
    }
    if (env.MEMORY_INDEX_QUEUE || env.MEMORY_EXTRACT_QUEUE) {
      try {
        executionCtx?.waitUntil(publishOutbox(env, { userId }).catch(() => {}));
      } catch {
        /* Recovery publishes committed jobs. */
      }
    }
    await releaseCaptureLease(db, userId, client_capture_id, leaseToken).catch(() => {});
  };

  const resolveStoppedCapture = async (
    stoppedRow: CaptureStateRow,
    requestFingerprint: string,
    nowIso: string,
    expiresAt: string,
    leaseUntil: string,
  ): Promise<Response> => {
    if (stoppedRow.fingerprint !== "" && stoppedRow.fingerprint !== requestFingerprint) {
      return invalid();
    }
    if (stoppedRow.response_json) {
      return respondWithOutcome(c, wantsSse, savedCaptureOutcome(stoppedRow));
    }
    if (stoppedRow.in_flight_until && stoppedRow.in_flight_until > nowIso) {
      return conflictResponse(c, wantsSse);
    }
    const claimedStop = await claimStopFinalizationLease(db, {
      userId,
      clientCaptureId: client_capture_id,
      leaseToken,
      leaseUntil,
      nowIso,
      expiresAt,
    });
    if (!claimedStop) {
      const settled = await readSettledOutcome(db, userId, client_capture_id, nowIso);
      if (settled) return respondWithOutcome(c, wantsSse, settled);
      return conflictResponse(c, wantsSse);
    }
    leaseAcquired = true;
    captureStopped = true;
    const finalized = await finalizeStoppedCapture(db, {
      userId,
      clientCaptureId: client_capture_id,
      row: claimedStop,
      leaseToken,
      nowIso,
      expiresAt,
    });
    if (finalized) return respondWithOutcome(c, wantsSse, finalized);
    return conflictResponse(c, wantsSse);
  };

  try {
    if (!input) {
      const audio = parsed.audio!;
      input = {
        kind: "audio",
        buffer: await audio.arrayBuffer(),
        mimeType: audio.type,
        recordedAt: recorded_at,
        timezone,
      };
    }
    const fingerprint = await sha256Hex(
      JSON.stringify([
        input.recordedAt,
        input.timezone,
        input.kind,
        input.kind === "text" ? input.transcript : await sha256Hex(input.buffer),
        input.kind === "audio" ? input.mimeType : "",
        ...(previous_client_capture_id ? [previous_client_capture_id] : []),
      ]),
    );
    if (await isDeletedHistoryCapture(db, userId, client_capture_id)) {
      return c.json({ error: "context_not_found", display_summary: "Conversation unavailable" }, 404);
    }
    const priorResponse = await getSavedHistoryResponse(db, userId, client_capture_id);
    if (priorResponse?.response_json) {
      if (priorResponse.fingerprint !== fingerprint) return invalid();
      return respondWithOutcome(
        c,
        wantsSse,
        savedCaptureOutcome({ response_json: priorResponse.response_json, response_status: null }),
      );
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + CAPTURE_STATE_TTL_MS).toISOString();
    const leaseUntil = new Date(nowMs + CAPTURE_LEASE_MS).toISOString();
    const existingState = await getCaptureState(db, userId, client_capture_id, nowIso);
    if (existingState?.stop_requested_at) {
      return await resolveStoppedCapture(existingState, fingerprint, nowIso, expiresAt, leaseUntil);
    }
    if (existingState?.response_json) {
      if (existingState.fingerprint !== fingerprint) return invalid();
      return respondWithOutcome(c, wantsSse, savedCaptureOutcome(existingState));
    }
    if (existingState?.search_nonreplayable === 1 && existingState.search_block_json) {
      if (existingState.fingerprint !== fingerprint) return invalid();
      return respondWithOutcome(c, wantsSse, searchReplayOutcome(existingState));
    }
    if (decision && !(await hasApprovalForCapture(db, userId, client_capture_id, decision.id))) {
      return approvalNotFound(c);
    }
    const durable = previous_client_capture_id
      ? await getHistoryContext(db, userId, previous_client_capture_id, 4)
      : null;
    if (previous_client_capture_id && !durable) {
      return c.json({ error: "context_not_found", display_summary: "Conversation unavailable" }, 404);
    }
    const context: NonNullable<AgentInput["context"]> = durable
      ? durable.turns.flatMap((turn) => {
          const actions = turn.actions.slice(0, 8).map((a) => ({
            domain: String(a.domain).slice(0, 40),
            op: String(a.op).slice(0, 24),
            title: a.title.slice(0, 160),
            provider: a.provider?.slice(0, 80),
          }));
          const integrations = turn.mcp_actions?.slice(0, 6).map((a) => ({
            provider: a.connectionName.slice(0, 80),
            tool: a.toolName.slice(0, 100),
            result: a.isError ? "failed" : a.isReadOnly ? "read" : "write confirmed",
          }));
          if (turn.outcome === "stopped") {
            const question = turn.question.trim().slice(0, 4000);
            const hasActions = actions.length > 0 || (integrations?.length ?? 0) > 0;
            if (!question && !hasActions) return [];
            const entries: NonNullable<AgentInput["context"]> = [];
            if (question) {
              entries.push({ role: "user" as const, parts: [{ text: question }] });
            }
            if (hasActions) {
              entries.push({
                role: "model" as const,
                parts: [
                  {
                    text: JSON.stringify({
                      actions,
                      ...(integrations?.length ? { integrations } : {}),
                    }),
                  },
                ],
              });
            }
            return entries;
          }
          return [
            { role: "user" as const, parts: [{ text: turn.question.slice(0, 4000) }] },
            {
              role: "model" as const,
              parts: [
                {
                  text: JSON.stringify({
                    answer: turn.answer?.slice(0, 2000),
                    actions,
                    integrations,
                  }),
                },
              ],
            },
          ];
        })
      : [];
    const { row: saved, claimed } = await claimCaptureState(db, {
      userId,
      clientCaptureId: client_capture_id,
      captureId: `cap_${crypto.randomUUID()}`,
      fingerprint,
      previousClientCaptureId: previous_client_capture_id ?? null,
      leaseToken,
      leaseUntil,
      nowIso,
      expiresAt,
    });
    if (saved.stop_requested_at) {
      return await resolveStoppedCapture(saved, fingerprint, nowIso, expiresAt, leaseUntil);
    }
    if (saved.fingerprint !== fingerprint) return invalid();
    if (saved.response_json) {
      return respondWithOutcome(c, wantsSse, savedCaptureOutcome(saved));
    }
    if (!claimed) {
      return conflictResponse(c, wantsSse);
    }
    leaseAcquired = true;
    const stopController = new AbortController();
    inFlightControllers.set(lockKey, stopController);
    if (saved.search_nonreplayable === 1) {
      return respondWithOutcome(c, wantsSse, searchReplayOutcome(saved));
    }

    const resolvedInput = input;
    const executeCaptureAttempt = async (
      onStreamEvent?: (event: CaptureStreamEvent) => void,
    ): Promise<CaptureOutcomeResult> => {
      let savedEarlyTranscript = false;
      let pendingTranscriptSave: Promise<boolean> | null = null;
      const wrappedStreamEvent = onStreamEvent
        ? (event: CaptureStreamEvent) => {
            if (stopController.signal.aborted || captureStopped) return;
            if (
              event.type === "transcript" &&
              !savedEarlyTranscript &&
              event.data.text.trim().length > 0
            ) {
              savedEarlyTranscript = true;
              pendingTranscriptSave = saveCaptureStoppedTranscript(
                db,
                userId,
                client_capture_id,
                event.data.text,
                leaseToken,
              ).catch(() => false);
            }
            onStreamEvent(event);
          }
        : undefined;
      const checkAdmission = () => admitCaptureWork(db, userId, client_capture_id, leaseToken);
      const journal: CaptureAgentJournal = {
        decision,
        leaseToken,
        checkAdmission,
        get: async <T>(stepKey: string) => {
          if (stepKey === "search-nonreplayable") {
            const row = await getCaptureState(db, userId, client_capture_id, new Date().toISOString());
            return (row?.search_nonreplayable === 1 ? true : null) as T | null;
          }
          return getCaptureJournalStep<T>(db, userId, client_capture_id, stepKey, new Date().toISOString());
        },
        put: async (stepKey: string, value: unknown) => {
          if (stepKey === "search-nonreplayable") {
            groundedDuringRun = true;
            await markCaptureSearchNonreplayable(db, {
              userId,
              clientCaptureId: client_capture_id,
              blockJson: null,
              expiresAt: nextExpiry(),
              leaseToken,
            }).catch(() => {});
            return;
          }
          await putCaptureJournalStep(db, {
            userId,
            clientCaptureId: client_capture_id,
            stepKey,
            value,
            expiresAt: nextExpiry(),
          });
        },
        addTokenUsage: async (usage) => {
          await addCaptureTokenUsage(db, userId, client_capture_id, usage, {
            leaseToken,
            requireNotStopped: true,
          });
        },
      };
      const agentInput: AgentInput = {
        ...resolvedInput,
        context,
        clientCaptureId: client_capture_id,
        stopSignal: stopController.signal,
        checkAdmission,
        ...(wrappedStreamEvent ? { onStreamEvent: wrappedStreamEvent } : {}),
      };
      const resolveContestedOutcome = async (stoppedData?: {
        transcript?: string;
        actions?: CaptureAction[];
        mcpActions?: DynamicMcpExecutionSummary[];
        failure?: unknown;
        searchUsed?: boolean;
        searchSourceCount?: number;
      }): Promise<CaptureOutcomeResult> => {
        captureStopped = true;
        if (pendingTranscriptSave) {
          await pendingTranscriptSave;
        }
        const checkIso = new Date().toISOString();
        const checkExpiresAt = nextExpiry();
        await invalidatePendingApprovalsForCapture(db, userId, client_capture_id, checkIso).catch(
          () => 0,
        );
        const current = await getCaptureState(db, userId, client_capture_id, checkIso);
        if (current?.stop_requested_at && current.lease_token === leaseToken && !current.response_json) {
          let stopRow = current;
          if (stoppedData?.transcript?.trim()) {
            const savedTranscript = await saveCaptureStoppedTranscript(
              db,
              userId,
              client_capture_id,
              stoppedData.transcript,
              leaseToken,
            );
            if (savedTranscript) {
              stopRow = { ...current, stopped_transcript: stoppedData.transcript };
            }
          }
          const finalized = await finalizeStoppedCapture(db, {
            userId,
            clientCaptureId: client_capture_id,
            row: stopRow,
            leaseToken,
            actions: stoppedData?.actions,
            mcpActions: stoppedData?.mcpActions,
            transcript: stoppedData?.transcript,
            failure: stoppedData?.failure,
            searchUsed: stoppedData?.searchUsed,
            searchSourceCount: stoppedData?.searchSourceCount,
            nowIso: checkIso,
            expiresAt: checkExpiresAt,
          });
          if (finalized) return finalized;
        }
        const settled = await readSettledOutcome(db, userId, client_capture_id, checkIso);
        if (settled) return settled;
        return {
          kind: "json",
          status: wantsSse ? 409 : 502,
          body: wantsSse
            ? { error: "capture_in_progress", display_summary: "Still working..." }
            : { error: "upstream_error", display_summary: "Upstream error" },
        };
      };

      let result;
      try {
        result = await runCaptureAgent({ ...env, captureFetch: captureFetch(env, { userId, clientCaptureId: client_capture_id }, leaseToken) }, userId, agentInput, journal);
      } catch (error) {
        if (error instanceof CaptureStoppedError) {
          return await resolveContestedOutcome();
        }
        if (error instanceof McpApprovalRequired) {
          if (
            stopController.signal.aborted ||
            (await isCaptureStopRequested(db, userId, client_capture_id))
          ) {
            return await resolveContestedOutcome();
          }
          return { kind: "approval", status: 409, body: approvalResponse(error) };
        }
        if (
          stopController.signal.aborted ||
          (await isCaptureStopRequested(db, userId, client_capture_id))
        ) {
          return await resolveContestedOutcome({ failure: error });
        }
        throw error;
      }

      if (
        result.status === "stopped" ||
        stopController.signal.aborted ||
        (await isCaptureStopRequested(db, userId, client_capture_id))
      ) {
        const failure =
          result.failure instanceof McpApprovalRequired ? undefined : result.failure;
        return await resolveContestedOutcome({
          transcript: result.transcript,
          actions: result.actions,
          mcpActions: result.mcpActions,
          failure,
          searchUsed: result.search_used,
          searchSourceCount: result.search_source_count,
        });
      }
      if (result.status === "empty_transcript")
        return {
          kind: "json",
          status: 400,
          body: { error: result.status, display_summary: "No speech detected" },
        };
      if (result.status === "no_integrations")
        return {
          kind: "json",
          status: 409,
          body: { error: "no_integrations", display_summary: "No integrations" },
        };
      if (result.status === "target_not_found")
        return {
          kind: "json",
          status: 404,
          body: { error: result.status, display_summary: "Item not found" },
        };
      if (result.status === "ambiguous_target")
        return {
          kind: "json",
          status: 409,
          body: { error: result.status, display_summary: "Multiple matches found" },
        };
      if (result.failure instanceof McpApprovalRequired) {
        return {
          kind: "approval",
          status: 409,
          body: approvalResponse(result.failure, {
            capture_id: saved.capture_id,
            actions: result.actions,
            ...(result.mcpActions?.length ? { mcp_actions: result.mcpActions } : {}),
            undo_available: "unavailable",
          }),
        };
      }
      const failure = result.failure === undefined ? undefined : errorResponse(result.failure);
      if (failure && result.failure !== undefined) {
        console.error("[capture] Agent returned failure", {
          clientCaptureId: client_capture_id,
          errorCode: failure.error,
          upstreamStatus: result.failure instanceof UpstreamError ? result.failure.status : undefined,
          upstreamService: result.failure instanceof UpstreamError ? result.failure.service : undefined,
          upstreamReason: result.failure instanceof UpstreamError ? result.failure.reason : undefined,
          message: result.failure instanceof Error ? result.failure.message : String(result.failure),
          connectionId: failure.connection_id,
          toolName: failure.tool_name,
        });
      }
      const confirmedActionCount =
        (result.mcpActions?.filter((action) => !action.isReadOnly && !action.isError).length ?? 0) + result.actions.length;
      const unknownOutcome = failure?.error === "write_outcome_unknown";
      const failedIntegration = result.mcpActions?.some((action) => action.isError) ?? false;
      const outcome = unknownOutcome
        ? "unknown"
        : failure || failedIntegration
          ? confirmedActionCount
            ? "partial"
            : "failed"
          : confirmedActionCount
            ? "completed"
            : result.answer
              ? "answer"
              : "no_changes";
      const displaySummary = unknownOutcome
        ? "Outcome unknown; check the integration before retrying"
        : (failure || failedIntegration) && confirmedActionCount
          ? "Some changes completed"
          : failure
            ? failure.display_summary
            : failedIntegration
              ? "Integration error"
              : result.display_summary;
      const awaitingAuthorization = failure?.error === "connection_authorization_required";
      const shouldSave =
        !awaitingAuthorization &&
        (!!result.answer || !!durable || !!result.mcpActions?.length || !!result.actions.length);
      const conversationId = shouldSave ? (durable?.conversation_id ?? client_capture_id) : undefined;
      const persistedResponse: CaptureResponse = {
        capture_id: saved.capture_id,
        client_capture_id,
        ...(conversationId ? { conversation_id: conversationId } : {}),
        transcript: result.transcript,
        actions: result.actions,
        ...(result.mcpActions?.length ? { mcp_actions: result.mcpActions } : {}),
        undo_available: "unavailable",
        confirmed_action_count: confirmedActionCount,
        outcome,
        ...(result.answer ? { answer: result.answer } : {}),
        ...(result.search_used
          ? {
              search_used: true,
              ...(result.search_source_count ? { search_source_count: result.search_source_count } : {}),
            }
          : {}),
        ...(result.memory_recall_count ? { memory_recall_count: result.memory_recall_count } : {}),
        ...(failure && {
          error: failure.error,
          ...(failure.message ? { message: failure.message } : {}),
          ...(failure.connection_id ? { connection_id: failure.connection_id } : {}),
          ...(failure.connection_name ? { connection_name: failure.connection_name } : {}),
          ...(failure.tool_name ? { tool_name: failure.tool_name } : {}),
        }),
        display_summary: formatDisplaySummary(displaySummary),
        display_subtitle: formatDisplaySubtitle(
          outcome === "partial" ? failure?.display_summary ?? "Integration error" : result.display_subtitle,
        ),
      };
      const response: CaptureResponse = {
        ...persistedResponse,
        ...(result.search_used && result.search_suggestions_html
          ? { search_suggestions_html: result.search_suggestions_html }
          : {}),
      };
      if (awaitingAuthorization) {
        return { kind: "json", status: 403, body: response };
      }
      const searchBlockJson = result.search_used ? JSON.stringify({
        capture_id: saved.capture_id,
        actions: result.actions,
        ...(result.mcpActions?.length ? { mcp_actions: result.mcpActions } : {}),
      }) : undefined;
      const extract = result.status === "ok" && result.failure === undefined &&
        result.transcript.trim().length > 0 &&
        !result.actions.some((action) => action.domain === "assistant-memory");
      canRetryGroundedCompletion = extract && Boolean(searchBlockJson);
      let threadDeleted = false;
      if (shouldSave) {
        const storedId = await saveHistoryTurn(db, {
          userId,
          clientCaptureId: client_capture_id,
          ...(durable && typeof previous_client_capture_id === "string"
            ? { previousClientCaptureId: previous_client_capture_id }
            : {}),
          question: result.transcript,
          answer: result.answer,
          createdAt: new Date().toISOString(),
          actions: result.actions,
          searchUsed: result.search_used,
          searchSourceCount: result.search_source_count,
          fingerprint,
          responseJson: JSON.stringify(persistedResponse),
          extract,
          searchBlockJson,
          leaseToken,
          requireNotStopped: true,
        });
        if (!storedId) {
          const current = await getCaptureState(db, userId, client_capture_id, new Date().toISOString());
          if (!current || current.lease_token !== leaseToken || current.stop_requested_at !== null) {
            return await resolveContestedOutcome({
              transcript: result.transcript,
              actions: result.actions,
              mcpActions: result.mcpActions,
              failure: result.failure,
              searchUsed: result.search_used,
              searchSourceCount: result.search_source_count,
            });
          }
          if (durable) {
            if (!result.mcpActions?.length && !result.actions.length) {
              return {
                kind: "json",
                status: 404,
                body: { error: "context_not_found", display_summary: "Conversation unavailable" },
              };
            }
            delete response.conversation_id;
            delete persistedResponse.conversation_id;
            threadDeleted = true;
          }
        }
      }
      if (!shouldSave || threadDeleted) {
        const savedOk = await saveCaptureResponse(db, {
          userId,
          clientCaptureId: client_capture_id,
          responseJson: result.search_used ? null : JSON.stringify(persistedResponse),
          responseStatus: result.search_used ? null : failure ? failureStatus(failure.error) : 200,
          expiresAt: nextExpiry(),
          searchBlockJson,
          searchSourceCount: result.search_source_count ?? null,
          ...(extract && !threadDeleted ? { extractionTranscript: result.transcript } : {}),
          leaseToken,
          requireNotStopped: true,
        });
        if (!savedOk) {
          return await resolveContestedOutcome({
            transcript: result.transcript,
            actions: result.actions,
            mcpActions: result.mcpActions,
            failure: result.failure,
            searchUsed: result.search_used,
            searchSourceCount: result.search_source_count,
          });
        }
      }
      return {
        kind: "json",
        status: failure ? failureStatus(failure.error) : 201,
        body: response,
      };
    };

    if (!wantsSse) {
      const outcome = await executeCaptureAttempt();
      return c.json(outcome.body, outcome.status);
    }

    const sse = createSseStream();
    handedOff = true;
    const workPromise = (async () => {
      let outcome: CaptureOutcomeResult;
      try {
        outcome = await executeCaptureAttempt(sse.send);
      } catch (error) {
        console.error("[capture] Unhandled streaming error", {
          clientCaptureId: client_capture_id,
          errorName: error instanceof Error ? error.name : typeof error,
          upstreamStatus: error instanceof UpstreamError ? error.status : undefined,
          upstreamService: error instanceof UpstreamError ? error.service : undefined,
          upstreamReason: error instanceof UpstreamError ? error.reason : undefined,
        });
        const body = errorResponse(error);
        const status = failureStatus(body.error);
        outcome = { kind: "json", status, body };
      } finally {
        await finalizeCaptureLease();
      }
      sse.send(outcomeToStreamEvent(outcome));
      sse.close();
    })()
      .catch((error) => {
        console.error("[capture] Streaming finalization failed", {
          clientCaptureId: client_capture_id,
          errorName: error instanceof Error ? error.name : typeof error,
        });
        sse.send({
          type: "error",
          data: {
            status: 502,
            body: { error: "upstream_error", display_summary: "Service unavailable" },
          },
        });
        sse.close();
      })
      .finally(() => {
        inFlightControllers.delete(lockKey);
        inFlight.delete(lockKey);
      });

    if (executionCtx) {
      executionCtx.waitUntil(workPromise);
    } else {
      void workPromise;
    }
    return new Response(sse.readable, { status: 200, headers: SSE_HEADERS });
  } finally {
    if (!handedOff) {
      await finalizeCaptureLease();
      inFlightControllers.delete(lockKey);
      inFlight.delete(lockKey);
    }
  }
});
