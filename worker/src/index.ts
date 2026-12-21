import { processMemoryNotification } from "./push/consumer";
import { pruneMemoryNotificationItems } from './push/events';
import { memoryNotificationRoutes } from './push/routes';
import { prunePushDevices, pushDeviceRoutes } from "./push/devices";
import { assistantMemoryRoutes } from "./assistant-memory/routes";
import { processExtractionOutboxJob } from "./assistant-memory/background";
import { processTargetIndexJob as processAssistantIndexJob } from "./assistant-memory/indexing";
import { memoryRoutes } from "./memories/routes";
import { processTargetIndexJob as processNotesIndexJob } from "./memories/indexing";
import { publishOutbox, pruneOutbox } from "./outbox";
import { consumeOutboxBatch } from "./outbox-consumer";
import { reconcileLegacyIndexWork } from "./outbox-rollout";
import { historyRoutes } from "./history-routes";
import { getHistoryContext, getSavedHistoryResponse, isDeletedHistoryCapture, saveHistoryTurn } from "./history";
import { Hono, type Context } from "hono";
import type { Env, AppVariables, ApiErrorResponse } from "./types/env";
import type { AgentInput } from "./types/gemini";
import type { CaptureAgentJournal, CaptureResponse } from "./types/capture";
import {
  getHealthStatus,
  requireWatchAuth,
  sha256Hex,
} from "./auth";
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
import { handlePairingPoll, handlePairingStart } from "./pairing";
import {
  handleHistoryList,
  handleHistoryDetail,
  handleHistoryDeleteConfirm,
  handleHistoryDelete,
  handleNotFound,
  handleSetupLinkDevice,
  handleSetupLogout,
  handleSetupPage,
  handleSetupRemoveDevice,
  handleSetupSignIn,
  handleSetupSignInCallback,
} from "./setup";
import {
  handleClientMetadataDocument,
  handleIntegrationAuthStep,
  handleIntegrationConnectNone,
  handleIntegrationDeleteConfirm,
  handleIntegrationDeleteSubmit,
  handleIntegrationDetail,
  handleIntegrationDisableConfirm,
  handleIntegrationDisableSubmit,
  handleIntegrationEditForm,
  handleIntegrationEditSubmit,
  handleIntegrationEnableSubmit,
  handleIntegrationNewForm,
  handleIntegrationNewSubmit,
  handleIntegrationOAuthCallback,
  handleIntegrationOAuthForm,
  handleIntegrationOAuthSubmit,
  handleIntegrationReconnectConfirm,
  handleIntegrationReconnectSubmit,
  handleIntegrationRefresh,
  handleIntegrationsList,
  handleIntegrationTokenForm,
  handleIntegrationTokenSubmit,
  handleIntegrationToolPermission,
  handleIntegrationTools,
  handleOAuthProfileDelete,
  handleOAuthProfileEditForm,
  handleOAuthProfileEditSubmit,
  handleOAuthProfileNewForm,
  handleOAuthProfileNewSubmit,
  handleOAuthProfilesList,
} from "./integrations/routes";
import { McpApprovalRequired, McpExecutionError } from "./integrations/dispatcher";
import { hasApprovalForCapture } from "./integrations/journal";
import { runCaptureAgent } from "./agent";
import type { ApprovalDecision } from "./types/mcp";
import { UpstreamError } from "./utils/http";
import { formatDisplaySummary, formatDisplaySubtitle } from "./utils/format";

const CAPTURE_STATE_TTL_MS = 86_400_000;
const CAPTURE_LEASE_MS = 60_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const inFlight = new Set<string>();
type App = { Bindings: Env; Variables: AppVariables };
const app = new Hono<App>();
const displayErrors = {
  approval_denied: "Action declined",
  approval_unavailable: "Confirmation needed",
  google_policy_block: "Blocked by provider policy",
  write_outcome_unknown: "Check integration before retrying",
  upstream_error: "Service unavailable",
  ai_rate_limited: "AI rate limit reached",
  answer_unavailable: "Could not finish answer",
  search_replay_unavailable: "Search result expired",
  search_mixed_unavailable: "Try search and action separately",
  search_attribution_unavailable: "Search unavailable",
  tool_denied: "Tool is disabled",
  approval_invalidated: "Approval expired",
  connection_authorization_required: "Reconnect integration",
  connection_unavailable: "Integration unavailable",
  connection_disabled: "Integration is disabled",
  authorization_changed: "Reconnect integration",
  tool_unavailable: "Tool unavailable",
  invalid_arguments: "Invalid tool arguments",
  request_rejected: "Integration rejected action",
  undo_unavailable: "Undo unavailable",
  legacy_integration_removed: "Integration removed",
};

function nextExpiry(): string {
  return new Date(Date.now() + CAPTURE_STATE_TTL_MS).toISOString();
}

function errorResponse(error: unknown): ApiErrorResponse {
  if (error instanceof McpExecutionError) {
    return {
      error: error.code,
      display_summary: formatDisplaySummary(error.displaySummary ?? displayErrors[error.code]),
      message: error.message,
      ...(error.connectionId ? { connection_id: error.connectionId } : {}),
      ...(error.connectionName ? { connection_name: error.connectionName } : {}),
      ...(error.toolName ? { tool_name: error.toolName } : {}),
    };
  }
  if (error instanceof UpstreamError && error.service === "gemini" && error.status === 429) {
    return { error: "ai_rate_limited", display_summary: displayErrors.ai_rate_limited };
  }
  const code =
    error instanceof UpstreamError &&
    (error.service === "search_replay_unavailable" ||
      error.service === "search_attribution_unavailable" ||
      error.service === "search_mixed_unavailable" ||
      error.service === "answer_unavailable")
      ? error.service
      : "upstream_error";
  return { error: code, display_summary: displayErrors[code] };
}

function failureStatus(code: ApiErrorResponse["error"]): 400 | 403 | 409 | 410 | 429 | 502 {
  if (code === "ai_rate_limited") return 429;
  if (code === "invalid_arguments") return 400;
  if (code === "legacy_integration_removed") return 410;
  if (
    code === "approval_denied" ||
    code === "google_policy_block" ||
    code === "tool_denied" ||
    code === "connection_authorization_required" ||
    code === "connection_disabled" ||
    code === "authorization_changed"
  )
    return 403;
  if (
    code === "search_mixed_unavailable" ||
    code === "search_replay_unavailable" ||
    code === "approval_unavailable" ||
    code === "write_outcome_unknown" ||
    code === "approval_invalidated" ||
    code === "no_integrations" ||
    code === "undo_unavailable"
  )
    return 409;
  return 502;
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

app.onError((error, c) => {
  const response = errorResponse(error);
  const status = failureStatus(response.error);
  console.error("[worker] Unhandled request error", {
    method: c.req.method,
    path: c.req.path,
    status,
    errorCode: response.error,
    errorName: error instanceof Error ? error.name : typeof error,
    upstreamStatus: error instanceof UpstreamError ? error.status : undefined,
    upstreamService: error instanceof UpstreamError ? error.service : undefined,
    upstreamReason: error instanceof UpstreamError ? error.reason : undefined,
    message: error instanceof Error ? error.message : String(error),
    connectionId: error instanceof McpExecutionError ? error.connectionId : undefined,
    toolName: error instanceof McpExecutionError ? error.toolName : undefined,
  });
  return c.json(response, status);
});
app.notFound(handleNotFound);
app.get("/", (c) => c.redirect("/setup", 302));
app.get("/health", async (c) => c.json(await getHealthStatus(c.env)));
app.post("/pairing/start", handlePairingStart);
app.post("/pairing/poll", handlePairingPoll);
app.get("/setup", handleSetupPage);
app.route("/setup/memory", assistantMemoryRoutes);
app.route("/setup/notes", memoryRoutes);
app.route("/setup/memories", memoryRoutes);
app.get("/setup/history", handleHistoryList);
app.get("/setup/history/:conversation_id", handleHistoryDetail);
app.get("/setup/history/:conversation_id/delete", handleHistoryDeleteConfirm);
app.post("/setup/history/:conversation_id/delete", handleHistoryDelete);
app.get("/setup/signin", handleSetupSignIn);
app.get("/setup/callback", handleSetupSignInCallback);
app.get("/oauth/client-metadata.json", handleClientMetadataDocument);
app.get("/setup/integrations/oauth/callback", handleIntegrationOAuthCallback);
app.get("/setup/integrations", handleIntegrationsList);
app.get("/setup/integrations/new", handleIntegrationNewForm);
app.post("/setup/integrations/new", handleIntegrationNewSubmit);
app.get("/setup/integrations/profiles", handleOAuthProfilesList);
app.get("/setup/integrations/profiles/new", handleOAuthProfileNewForm);
app.post("/setup/integrations/profiles/new", handleOAuthProfileNewSubmit);
app.get("/setup/integrations/profiles/:profileId", handleOAuthProfileEditForm);
app.post("/setup/integrations/profiles/:profileId", handleOAuthProfileEditSubmit);
app.post("/setup/integrations/profiles/:profileId/delete", handleOAuthProfileDelete);
app.get("/setup/integrations/:id", handleIntegrationDetail);
app.get("/setup/integrations/:id/auth", handleIntegrationAuthStep);
app.post("/setup/integrations/:id/connect-none", handleIntegrationConnectNone);
app.get("/setup/integrations/:id/edit", handleIntegrationEditForm);
app.post("/setup/integrations/:id/edit", handleIntegrationEditSubmit);
app.get("/setup/integrations/:id/token", handleIntegrationTokenForm);
app.post("/setup/integrations/:id/token", handleIntegrationTokenSubmit);
app.get("/setup/integrations/:id/oauth", handleIntegrationOAuthForm);
app.post("/setup/integrations/:id/oauth", handleIntegrationOAuthSubmit);
app.get("/setup/integrations/:id/tools", handleIntegrationTools);
app.post("/setup/integrations/:id/tools/permission", handleIntegrationToolPermission);
app.post("/setup/integrations/:id/refresh", handleIntegrationRefresh);
app.get("/setup/integrations/:id/reconnect", handleIntegrationReconnectConfirm);
app.post("/setup/integrations/:id/reconnect", handleIntegrationReconnectSubmit);
app.get("/setup/integrations/:id/disable", handleIntegrationDisableConfirm);
app.post("/setup/integrations/:id/disable", handleIntegrationDisableSubmit);
app.post("/setup/integrations/:id/enable", handleIntegrationEnableSubmit);
app.get("/setup/integrations/:id/delete", handleIntegrationDeleteConfirm);
app.post("/setup/integrations/:id/delete", handleIntegrationDeleteSubmit);
app.post("/setup/devices/link", handleSetupLinkDevice);
app.post("/setup/devices/:deviceId/remove", handleSetupRemoveDevice);
app.post("/setup/logout", handleSetupLogout);
app.use("/v1/*", requireWatchAuth);
app.route("/v1", pushDeviceRoutes);
app.route("/v1", memoryNotificationRoutes);
app.route("/v1", historyRoutes);
app.post("/v1/capture", async (c) => {
  const invalid = () =>
    c.json(
      { error: "invalid_request", display_summary: "Invalid request" },
      400,
    );
  let data: Record<string, unknown>;
  const contentType = (c.req.header("Content-Type") ?? "")
    .split(";", 1)[0]!
    .trim()
    .toLowerCase();
  try {
    if (contentType === "application/json") data = await c.req.json();
    else if (contentType === "multipart/form-data") {
      const form = await c.req.formData();
      data = Object.fromEntries(form.entries());
    } else return invalid();
  } catch {
    return invalid();
  }
  if (!data || typeof data !== "object") return invalid();
  const { recorded_at, timezone, client_capture_id, previous_client_capture_id } = data;
  if (
    typeof recorded_at !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(
      recorded_at,
    ) ||
    !Number.isFinite(Date.parse(recorded_at)) ||
    typeof timezone !== "string" ||
    !timezone ||
    /^[+-]/.test(timezone) ||
    typeof client_capture_id !== "string" ||
    !UUID_PATTERN.test(client_capture_id) ||
    (previous_client_capture_id !== undefined &&
      (typeof previous_client_capture_id !== "string" ||
        !UUID_PATTERN.test(previous_client_capture_id) ||
        previous_client_capture_id === client_capture_id)) ||
    c.req.header("Idempotency-Key") !== client_capture_id
  )
    return invalid();
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    return invalid();
  }
  let input: AgentInput | undefined;
  if (contentType === "application/json") {
    if (typeof data.transcript !== "string") return invalid();
    if (!data.transcript.trim())
      return c.json(
        { error: "empty_transcript", display_summary: "No speech detected" },
        400,
      );
    input = {
      kind: "text",
      transcript: data.transcript,
      recordedAt: recorded_at,
      timezone,
    };
  } else {
    const audio = data.audio;
    if (!(audio instanceof File)) return invalid();
    if (audio.size > 2 * 1024 * 1024)
      return c.json(
        { error: "payload_too_large", display_summary: "Audio too large" },
        413,
      );
    if (
      !audio.size ||
      !["audio/mp4", "audio/m4a", "audio/aac", "audio/ogg"].includes(audio.type)
    )
      return invalid();
  }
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
      const audio = data.audio as File;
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
export { app };
export default {
  fetch: app.fetch,
  scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil((async () => {
      await reconcileLegacyIndexWork(env.DB);
      await env.DB.prepare(`UPDATE outbox SET status='cancelled',updated_at=?,lease_token=NULL,lease_expires_at=NULL WHERE job_type='memory.notify' AND (status IN ('pending','published') OR (status='processing' AND lease_expires_at<=?)) AND (?=0 OR NOT EXISTS (SELECT 1 FROM memory_notification_events e WHERE e.event_id=outbox.dedupe_key AND e.expires_at>?))`).bind(Date.now(),Date.now(),env.FCM_SERVICE_ACCOUNT_JSON ? 1 : 0,Date.now()).run().catch(() => console.error("[push] Notification cancellation failed"));
      await publishOutbox(env);
      await pruneOutbox(env.DB);
      await env.DB.prepare(`DELETE FROM memory_notification_targets WHERE rowid IN (SELECT t.rowid FROM memory_notification_targets t JOIN memory_notification_events e ON e.event_id=t.event_id WHERE e.expires_at<=? LIMIT 100)`).bind(Date.now()).run().catch(() => console.error("[push] Target cleanup failed"));
      await pruneMemoryNotificationItems(env.DB).catch(() => console.error("[push] Notification cleanup failed"));
      await prunePushDevices(env.DB).catch(() => console.error("[push] Registration cleanup failed"));
    })());
  },
  queue(batch: MessageBatch<unknown>, env: Env) {
    return consumeOutboxBatch(batch, env, (bindings, job, token) => {
      if (job.job_type === "memory.notify") return processMemoryNotification(bindings, job, token);
      if (job.job_type === "memory.extract") return processExtractionOutboxJob(bindings, job, token);
      return job.job_type === "notes.index" ? processNotesIndexJob(bindings, job, token) : processAssistantIndexJob(bindings, job, token);
    });
  },
};
