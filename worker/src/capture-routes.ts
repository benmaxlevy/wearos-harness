import { Hono, type Context } from "hono";
import type { ApiErrorResponse, Env, AppVariables } from "./types/env";
import type { AgentInput } from "./types/gemini";
import type {
  CaptureAgentJournal,
  CaptureApprovalRequiredPayload,
  CaptureResponse,
  CaptureStreamEvent,
} from "./types/capture";
import { sha256Hex } from "./auth";
import {
  claimCaptureState,
  addCapturePromptTokens,
  getCaptureJournalStep,
  getCaptureState,
  markCaptureSearchNonreplayable,
  putCaptureJournalStep,
  releaseCaptureLease,
  saveCaptureResponse,
} from "./db";
import {
  getHistoryContext,
  getSavedHistoryResponse,
  isDeletedHistoryCapture,
  saveHistoryTurn,
} from "./history";
import { McpApprovalRequired } from "./integrations/dispatcher";
import { hasApprovalForCapture } from "./integrations/journal";
import { runCaptureAgent } from "./agent";
import type { ApprovalDecision } from "./types/mcp";
import { formatDisplaySummary, formatDisplaySubtitle } from "./utils/format";
import { publishOutbox } from "./outbox";
import { errorResponse, failureStatus } from "./capture-errors";
import { formatSseEvent, UpstreamError } from "./utils/http";
import { parseCaptureRequest } from "./capture-request";

const CAPTURE_STATE_TTL_MS = 86_400_000;
const CAPTURE_LEASE_MS = 60_000;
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
  let groundedDuringRun = false;
  let canRetryGroundedCompletion = false;
  let handedOff = false;

  const finalizeCaptureLease = async () => {
    if (!leaseAcquired) return;
    if (groundedDuringRun && !canRetryGroundedCompletion) {
      await markCaptureSearchNonreplayable(db, {
        userId,
        clientCaptureId: client_capture_id,
        blockJson: null,
        expiresAt: nextExpiry(),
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
      ? durable.turns.flatMap((turn) => [
          { role: "user" as const, parts: [{ text: turn.question.slice(0, 4000) }] },
          {
            role: "model" as const,
            parts: [
              {
                text: JSON.stringify({
                  answer: turn.answer?.slice(0, 2000),
                  actions: turn.actions.slice(0, 8).map((a) => ({
                    domain: String(a.domain).slice(0, 40),
                    op: String(a.op).slice(0, 24),
                    title: a.title.slice(0, 160),
                    provider: a.provider?.slice(0, 80),
                  })),
                  integrations: turn.mcp_actions?.slice(0, 6).map((a) => ({
                    provider: a.connectionName.slice(0, 80),
                    tool: a.toolName.slice(0, 100),
                    result: a.isError ? "failed" : a.isReadOnly ? "read" : "write confirmed",
                  })),
                }),
              },
            ],
          },
        ])
      : [];
    const { row: saved, claimed } = await claimCaptureState(db, {
      userId,
      clientCaptureId: client_capture_id,
      captureId: `cap_${crypto.randomUUID()}`,
      fingerprint,
      leaseToken,
      leaseUntil,
      nowIso,
      expiresAt,
    });
    if (saved.fingerprint !== fingerprint) return invalid();
    if (saved.response_json) {
      return respondWithOutcome(c, wantsSse, savedCaptureOutcome(saved));
    }
    if (!claimed) {
      return conflictResponse(c, wantsSse);
    }
    leaseAcquired = true;
    if (saved.search_nonreplayable === 1) {
      return respondWithOutcome(c, wantsSse, searchReplayOutcome(saved));
    }

    const resolvedInput = input;
    const executeCaptureAttempt = async (
      onStreamEvent?: (event: CaptureStreamEvent) => void,
    ): Promise<CaptureOutcomeResult> => {
      const journal: CaptureAgentJournal = {
        decision,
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
        addPromptTokens: async (count: number) => {
          await addCapturePromptTokens(db, userId, client_capture_id, count);
        },
      };
      const agentInput: AgentInput = {
        ...resolvedInput,
        context,
        clientCaptureId: client_capture_id,
        ...(onStreamEvent ? { onStreamEvent } : {}),
      };
      let result;
      try {
        result = await runCaptureAgent(env, userId, agentInput, journal);
      } catch (error) {
        if (error instanceof McpApprovalRequired) {
          return { kind: "approval", status: 409, body: approvalResponse(error) };
        }
        throw error;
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
        });
        if (durable && !storedId) {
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
      if (!shouldSave || threadDeleted) {
        await saveCaptureResponse(db, {
          userId,
          clientCaptureId: client_capture_id,
          responseJson: result.search_used ? null : JSON.stringify(persistedResponse),
          responseStatus: result.search_used ? null : failure ? failureStatus(failure.error) : 200,
          expiresAt: nextExpiry(),
          searchBlockJson,
          ...(extract && !threadDeleted ? { extractionTranscript: result.transcript } : {}),
        });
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
      inFlight.delete(lockKey);
    }
  }
});
