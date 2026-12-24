import { Hono, type Context } from "hono";
import type { Env, AppVariables } from "./types/env";
import type { AgentInput } from "./types/gemini";
import type { CaptureAgentJournal, CaptureResponse } from "./types/capture";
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
import { UpstreamError } from "./utils/http";
import { parseCaptureRequest } from "./capture-request";

const CAPTURE_STATE_TTL_MS = 86_400_000;
const CAPTURE_LEASE_MS = 60_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const inFlight = new Set<string>();
type App = { Bindings: Env; Variables: AppVariables };
export const captureRoutes = new Hono<App>();

function nextExpiry(): string {
  return new Date(Date.now() + CAPTURE_STATE_TTL_MS).toISOString();
}

function approvalDecision(c: Context<App>): ApprovalDecision | null | undefined {
  const id = c.req.header("X-Approval-Id");
  const choice = c.req.header("X-Approval-Decision");
  if (!id && !choice) return undefined;
  if (id && UUID_PATTERN.test(id) && (choice === "allow_once" || choice === "deny"))
    return { id, choice };
  return null;
}

function approvalResponse(error: McpApprovalRequired, fields: Record<string, unknown> = {}) {
  const summary = formatDisplaySummary(`${error.prompt.connection_name} approval needed`);
  return { error: "approval_required", display_summary: summary, approval: error.prompt, ...fields };
}

function savedCaptureResponse(
  c: Context<App>,
  row: { response_json: string | null; response_status: number | null },
) {
  const prior = JSON.parse(row.response_json!) as CaptureResponse;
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
  return c.json(prior, status);
}

function searchReplayResponse(
  c: Context<App>,
  row: { search_block_json: string | null },
) {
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
  return c.json(
    { error: "search_replay_unavailable", display_summary: "Search result expired", ...blocked },
    409,
  );
}

function approvalNotFound(c: Context<App>) {
  return c.json({ error: "not_found", display_summary: "Approval not found" }, 404);
}

captureRoutes.post("/capture", async (c) => {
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
  if (inFlight.has(lockKey))
    return c.json(
      { error: "upstream_error", display_summary: "Upstream error" },
      502,
    );
  inFlight.add(lockKey);
  const db = c.env.DB;
  const leaseToken = crypto.randomUUID();
  let leaseAcquired = false;
  let groundedDuringRun = false;
  let canRetryGroundedCompletion = false;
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
      const prior = JSON.parse(priorResponse.response_json) as CaptureResponse;
      return c.json(prior, prior.error ? failureStatus(prior.error) : 200);
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + CAPTURE_STATE_TTL_MS).toISOString();
    const leaseUntil = new Date(nowMs + CAPTURE_LEASE_MS).toISOString();
    const existingState = await getCaptureState(db, userId, client_capture_id, nowIso);
    if (existingState?.response_json) {
      if (existingState.fingerprint !== fingerprint) return invalid();
      return savedCaptureResponse(c, existingState);
    }
    if (existingState?.search_nonreplayable === 1 && existingState.search_block_json) {
      if (existingState.fingerprint !== fingerprint) return invalid();
      return searchReplayResponse(c, existingState);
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
      return savedCaptureResponse(c, saved);
    }
    if (!claimed) {
      return c.json({ error: "upstream_error", display_summary: "Upstream error" }, 502);
    }
    leaseAcquired = true;
    if (saved.search_nonreplayable === 1) {
      return searchReplayResponse(c, saved);
    }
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
    const agentInput = { ...input, context, clientCaptureId: client_capture_id };
    const run = async () => {
      try {
        return await runCaptureAgent(c.env, userId, agentInput, journal);
      } catch (error) {
        if (error instanceof McpApprovalRequired) {
          return error;
        }
        throw error;
      }
    };
    const result = await run();
    if (result instanceof McpApprovalRequired) return c.json(approvalResponse(result), 409);
    if (result.status === "empty_transcript")
      return c.json(
        { error: result.status, display_summary: "No speech detected" },
        400,
      );
    if (result.status === "no_integrations")
      return c.json({ error: "no_integrations", display_summary: "No integrations" }, 409);
    if (result.status === "target_not_found")
      return c.json(
        { error: result.status, display_summary: "Item not found" },
        404,
      );
    if (result.status === "ambiguous_target")
      return c.json(
        { error: result.status, display_summary: "Multiple matches found" },
        409,
      );
    if (result.failure instanceof McpApprovalRequired) {
      return c.json(
        approvalResponse(result.failure, {
          capture_id: saved.capture_id,
          actions: result.actions,
          ...(result.mcpActions?.length ? { mcp_actions: result.mcpActions } : {}),
          undo_available: "unavailable",
        }),
        409,
      );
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
      return c.json(response, 403);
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
          return c.json({ error: "context_not_found", display_summary: "Conversation unavailable" }, 404);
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
    return c.json(response, failure ? failureStatus(failure.error) : 201);
  } finally {
    if (leaseAcquired) {
      if (groundedDuringRun && !canRetryGroundedCompletion) {
        await markCaptureSearchNonreplayable(db, { userId, clientCaptureId: client_capture_id, blockJson: null, expiresAt: new Date(Date.now() + CAPTURE_STATE_TTL_MS).toISOString() }).catch(() => {});
      }
      if (c.env.MEMORY_INDEX_QUEUE || c.env.MEMORY_EXTRACT_QUEUE) {
        try { c.executionCtx.waitUntil(publishOutbox(c.env, { userId }).catch(() => {})); } catch { /* Recovery publishes committed jobs. */ }
      }
      await releaseCaptureLease(db, userId, client_capture_id, leaseToken).catch(() => {});
    }
    inFlight.delete(lockKey);
  }
});
