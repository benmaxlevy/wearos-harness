import { historyRoutes } from "./history-routes";
import { getHistoryContext, getSavedHistoryResponse, isDeletedHistoryCapture, saveHistoryTurn } from "./history";
import { Hono, type Context } from "hono";
import type { Env, AppVariables, ApiErrorResponse } from "./types/env";
import type { AgentInput } from "./types/gemini";
import type { CaptureResponse } from "./types/capture";
import {
  getHealthStatus,
  requireWatchAuth,
  sha256Hex,
} from "./auth";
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
import { runCaptureAgent } from "./agent";
import { executeUndo, getUndoProgress } from "./undo";
import { ApprovalRequired, GoogleActionError, Journal } from "./mcp";
import type { UndoEntry } from "./types/sinks";
import type { ApprovalDecision } from "./types/mcp";
import { UpstreamError } from "./utils/http";
import { formatDisplaySummary, formatDisplaySubtitle } from "./utils/format";

const inFlight = new Set<string>();
type App = { Bindings: Env; Variables: AppVariables };
const app = new Hono<App>();
const displayErrors = {
  approval_denied: "Google action declined",
  approval_unavailable: "Google needs confirmation",
  google_policy_block: "Blocked by Google policy",
  google_authorization_required: "Reauthorize Google",
  google_request_rejected: "Google rejected the action",
  write_outcome_unknown: "Check Google before retrying",
  upstream_error: "Upstream error",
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
  stale_capture: "Capture expired; please record again",
};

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
  const code = error instanceof GoogleActionError ? error.code
    : error instanceof UpstreamError && error.service === "google_oauth" ? "google_authorization_required"
    : error instanceof UpstreamError && (error.service === "search_replay_unavailable" || error.service === "search_attribution_unavailable" || error.service === "search_mixed_unavailable") ? error.service
    : error instanceof UpstreamError && error.service === "answer_unavailable" ? "answer_unavailable"
    : "upstream_error";
  return { error: code, display_summary: displayErrors[code] };
}

function failureStatus(code: ApiErrorResponse["error"]): 400 | 403 | 409 | 410 | 502 {
  if (code === "invalid_arguments") return 400;
  if (code === "legacy_integration_removed") return 410;
  if (
    code === "approval_denied" ||
    code === "google_policy_block" ||
    code === "google_authorization_required" ||
    code === "tool_denied" ||
    code === "connection_authorization_required" ||
    code === "connection_disabled" ||
    code === "authorization_changed"
  ) return 403;
  if (
    code === "search_mixed_unavailable" ||
    code === "search_replay_unavailable" ||
    code === "approval_unavailable" ||
    code === "write_outcome_unknown" ||
    code === "approval_invalidated" ||
    code === "stale_capture" ||
    code === "no_integrations" ||
    code === "undo_unavailable"
  ) return 409;
  return 502;
}

function approvalDecision(c: Context<App>): ApprovalDecision | null | undefined {
  const id = c.req.header("X-Approval-Id");
  const choice = c.req.header("X-Approval-Decision");
  if (!id && !choice) return undefined;
  if (id && /^[0-9a-f-]{36}$/i.test(id) && (choice === "allow_once" || choice === "deny")) return { id, choice };
  return null;
}

function approvalResponse(error: ApprovalRequired | McpApprovalRequired, fields: Record<string, unknown> = {}) {
  const summary =
    error instanceof McpApprovalRequired
      ? formatDisplaySummary(`${error.prompt.connection_name} approval needed`)
      : "Google approval needed";
  return { error: "approval_required", display_summary: summary, approval: error.prompt, ...fields };
}

async function rememberApproval(journal: Journal, error: ApprovalRequired | McpApprovalRequired): Promise<void> {
  await journal.memo(`approval-${error.prompt.id}`, async () => true);
}

function approvalNotFound(c: Context<App>) {
  return c.json({ error: "not_found", display_summary: "Approval not found" }, 404);
}

app.onError((error, c) => {
  const response = errorResponse(error);
  return c.json(response, failureStatus(response.error));
});
app.notFound(handleNotFound);
app.get("/", (c) => c.redirect("/setup", 302));
app.get("/health", async (c) => c.json(await getHealthStatus(c.env)));
app.post("/pairing/start", handlePairingStart);
app.post("/pairing/poll", handlePairingPoll);
app.get("/setup", handleSetupPage);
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
    !timezone || /^[+-]/.test(timezone) ||
    typeof client_capture_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      client_capture_id,
    ) ||
    (previous_client_capture_id !== undefined && (typeof previous_client_capture_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(previous_client_capture_id) || previous_client_capture_id === client_capture_id)) ||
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
  const key = `idem:${userId}:${client_capture_id}`;
  // The guard is isolate-local; KV has no cross-isolate atomic claim.
  if (inFlight.has(key))
    return c.json(
      { error: "upstream_error", display_summary: "Upstream error" },
      502,
    );
  inFlight.add(key);
  try {
    const cached = await c.env.PIPELINE_KV.get<CaptureResponse>(key, "json");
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
    const fingerprint = await sha256Hex(JSON.stringify([
      input.recordedAt, input.timezone, input.kind,
      input.kind === "text" ? input.transcript : await sha256Hex(input.buffer),
      input.kind === "audio" ? input.mimeType : "", ...(previous_client_capture_id ? [previous_client_capture_id] : []),
    ]));
    if (c.env.DB) {
      if (await isDeletedHistoryCapture(c.env.DB, userId, client_capture_id)) return c.json({ error: "context_not_found", display_summary: "Conversation unavailable" }, 404);
      const priorResponse = await getSavedHistoryResponse(c.env.DB, userId, client_capture_id);
      if (priorResponse?.response_json) {
        if (priorResponse.fingerprint !== fingerprint) return invalid();
        const prior = JSON.parse(priorResponse.response_json) as CaptureResponse;
        return c.json(prior, prior.error ? failureStatus(prior.error) : 200);
      }
    }
    const journal = new Journal(c.env.PIPELINE_KV, `work:${key}`, decision);
    if (decision && !await journal.get(`approval-${decision.id}`)) return approvalNotFound(c);
    if (await journal.get("cancelled"))
      return c.json({ error: "capture_cancelled", display_summary: "Capture cancelled by Undo" }, 409);
    const saved = await journal.memo("capture", async () => ({ fingerprint, id: `cap_${crypto.randomUUID()}`, contractVersion: 1 }));
    if (saved.fingerprint !== fingerprint) return invalid();
    if (cached) return c.json(cached, cached.error ? failureStatus(cached.error) : 200);
    // Older deployments journaled built-in Google tool calls in KV without durable
    // connection/grant identity. Never resume that incomplete work after migration.
    if (saved.contractVersion !== 1) {
      return c.json({ error: "stale_capture", display_summary: displayErrors.stale_capture }, 409);
    }
    const blocked = await journal.get<{ capture_id?: string; actions?: CaptureResponse["actions"]; mcp_actions?: CaptureResponse["mcp_actions"] } | boolean>("search-nonreplayable");
    if (blocked) return c.json({ error: "search_replay_unavailable", display_summary: "Search result expired", ...(typeof blocked === "object" ? blocked : {}) }, 409);
    const durable = previous_client_capture_id && c.env.DB
      ? await getHistoryContext(c.env.DB, userId, previous_client_capture_id, 4) : null;
    if (previous_client_capture_id && c.env.DB && !durable && await isDeletedHistoryCapture(c.env.DB, userId, previous_client_capture_id))
      return c.json({ error: "context_not_found", display_summary: "Conversation unavailable" }, 404);
    const context = await journal.memo("context", async () => {
      if (durable) return durable.turns.flatMap(turn => [
        { role: "user" as const, parts: [{ text: turn.question.slice(0, 4000) }] },
        { role: "model" as const, parts: [{ text: JSON.stringify({ answer: turn.answer?.slice(0, 2000), actions: turn.actions.slice(0, 8).map(a => ({ domain: String(a.domain).slice(0, 40), op: String(a.op).slice(0, 24), title: a.title.slice(0, 160), provider: a.provider?.slice(0, 80) })), integrations: turn.mcp_actions?.slice(0, 6).map(a => ({ provider: a.connectionName.slice(0, 80), tool: a.toolName.slice(0, 100), result: a.isError ? "failed" : a.isReadOnly ? "read" : "write confirmed" })) }) }] },
      ]);
      if (!previous_client_capture_id) return [];
      const completed = await c.env.PIPELINE_KV.get<CaptureResponse>(`idem:${userId}:${previous_client_capture_id}`, "json");
      if (!completed || completed.error) return null;
      const prior = await c.env.PIPELINE_KV.get<{ context: NonNullable<AgentInput["context"]> }>(`context:${userId}:${previous_client_capture_id}`, "json");
      return prior?.context ?? null;
    });
    if (!context) return c.json({ error: "context_not_found", display_summary: "Conversation unavailable" }, 404);
    async function saveUndo(entries: UndoEntry[]) {
      const snapshot = JSON.stringify(entries);
      const version = await sha256Hex(snapshot);
      await journal.memo(`undo-saved-${version}`, async () => {
        await c.env.PIPELINE_KV.put(`undo:${userId}:${saved.id}`, snapshot, { expirationTtl: 86400 });
        return true;
      });
    }
    const agentInput = { ...input, context, clientCaptureId: client_capture_id };
    const run = async () => {
      try {
        return await runCaptureAgent(c.env, userId, agentInput, journal, saveUndo);
      } catch (error) {
        if (error instanceof ApprovalRequired || error instanceof McpApprovalRequired) {
          await rememberApproval(journal, error);
          return error;
        }
        throw error;
      }
    };
    const result = await run();
    if (result instanceof ApprovalRequired || result instanceof McpApprovalRequired) return c.json(approvalResponse(result), 409);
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
    if (result.failure instanceof ApprovalRequired || result.failure instanceof McpApprovalRequired) {
      const irreversibleCount = result.mcpActions?.filter((action) => !action.isReadOnly && !action.isError).length ?? 0;
      await journal.memo("partial", async () => {
        await c.env.PIPELINE_KV.put(`capture:pending:${userId}:${saved.id}`, key, { expirationTtl: 86400 });
        return true;
      });
      await saveUndo(result.undoEntries);
      await c.env.PIPELINE_KV.put(`undo-meta:${userId}:${saved.id}`, JSON.stringify({ irreversible_count: irreversibleCount }), { expirationTtl: 86400 });
      await rememberApproval(journal, result.failure);
      return c.json(
        approvalResponse(result.failure, {
          capture_id: saved.id,
          actions: result.actions,
          ...(result.mcpActions?.length ? { mcp_actions: result.mcpActions } : {}),
          undo_available: result.undoEntries.length ? (irreversibleCount ? "partial" : "available") : "unavailable",
          irreversible_count: irreversibleCount,
        }),
        409,
      );
    }
    const failure = result.failure === undefined ? undefined : errorResponse(result.failure);
    const confirmedActionCount = result.actions.length + (result.mcpActions?.filter((action) => !action.isReadOnly && !action.isError).length ?? 0);
    const unknownOutcome = failure?.error === "write_outcome_unknown";
    const failedIntegration = result.mcpActions?.some((action) => action.isError) ?? false;
    const outcome = unknownOutcome ? "unknown" : failure || failedIntegration ? (confirmedActionCount ? "partial" : "failed")
      : confirmedActionCount ? "completed" : result.answer ? "answer" : "no_changes";
    const displaySummary = unknownOutcome ? "Outcome unknown; check the integration before retrying"
      : (failure || failedIntegration) && confirmedActionCount ? "Some changes completed"
      : failure ? failure.display_summary : failedIntegration ? "Integration error" : result.display_summary;
    const awaitingAuthorization = failure?.error === "connection_authorization_required" || failure?.error === "google_authorization_required";
    const shouldSave = !awaitingAuthorization && !!c.env.DB && (!!result.answer || !!durable || !!result.actions.length || !!result.mcpActions?.length);
    const conversationId = shouldSave ? (durable?.conversation_id ?? client_capture_id) : undefined;
    const persistedResponse: CaptureResponse = {
      capture_id: saved.id,
      client_capture_id,
      ...(conversationId ? { conversation_id: conversationId } : {}),
      transcript: result.transcript,
      actions: result.actions,
      ...(result.mcpActions?.length ? { mcp_actions: result.mcpActions } : {}),
      undo_available: result.undoEntries.length
        ? (result.mcpActions?.some((action) => !action.isReadOnly && !action.isError) ? "partial" : "available")
        : "unavailable",
      irreversible_count: result.mcpActions?.filter((action) => !action.isReadOnly && !action.isError).length ?? 0,
      confirmed_action_count: confirmedActionCount,
      outcome,
      ...(result.answer ? { answer: result.answer } : {}),
      ...(result.search_used ? { search_used: true, ...(result.search_source_count ? { search_source_count: result.search_source_count } : {}) } : {}),
      ...(failure && {
        error: failure.error,
        ...(failure.message ? { message: failure.message } : {}),
        ...(failure.connection_id ? { connection_id: failure.connection_id } : {}),
        ...(failure.connection_name ? { connection_name: failure.connection_name } : {}),
        ...(failure.tool_name ? { tool_name: failure.tool_name } : {}),
      }),
      display_summary: formatDisplaySummary(displaySummary),
      display_subtitle: formatDisplaySubtitle(result.display_subtitle),
    };
    const response: CaptureResponse = {
      ...persistedResponse,
      ...(result.search_used && result.search_suggestions_html ? { search_suggestions_html: result.search_suggestions_html } : {}),
    };
    await saveUndo(result.undoEntries);
    const irreversibleCount = result.mcpActions?.filter((action) => !action.isReadOnly && !action.isError).length ?? 0;
    await c.env.PIPELINE_KV.put(`undo-meta:${userId}:${saved.id}`, JSON.stringify({ irreversible_count: irreversibleCount }), { expirationTtl: 86400 });
    if (awaitingAuthorization) {
      await journal.memo("partial", async () => {
        await c.env.PIPELINE_KV.put(`capture:pending:${userId}:${saved.id}`, key, { expirationTtl: 86400 });
        return true;
      });
      return c.json(response, 403);
    }
    if (result.search_used) {
      await journal.put("search-nonreplayable", {
        capture_id: saved.id,
        actions: result.actions,
        ...(result.mcpActions?.length ? { mcp_actions: result.mcpActions } : {}),
      });
    }
    let threadDeleted = false;
    if (shouldSave && c.env.DB) {
      const storedId = await saveHistoryTurn(c.env.DB, {
        userId, clientCaptureId: client_capture_id,
        ...(durable && typeof previous_client_capture_id === "string" ? { previousClientCaptureId: previous_client_capture_id } : {}),
        question: result.transcript, answer: result.answer, createdAt: new Date().toISOString(), actions: result.actions,
        searchUsed: result.search_used, searchSourceCount: result.search_source_count,
        fingerprint, responseJson: JSON.stringify(persistedResponse),
      });
      if (durable && !storedId) {
        if (!result.actions.length && !result.mcpActions?.length) return c.json({ error: "context_not_found", display_summary: "Conversation unavailable" }, 404);
        delete response.conversation_id;
        threadDeleted = true;
      }
    }
    if (!failure && !threadDeleted && !result.search_used) {
      const turns = [...context, { role: "user" as const, parts: [{ text: result.transcript.slice(0, 4000) }] }, { role: "model" as const, parts: [{ text: JSON.stringify({ answer: result.answer?.slice(0, 2000), actions: result.actions.slice(0, 8).map(a => ({ domain: a.domain, op: a.op, title: a.title.slice(0, 160), provider: a.provider?.slice(0, 80) })), integrations: result.mcpActions?.slice(0, 6).map(a => ({ provider: a.connectionName.slice(0, 80), tool: a.toolName.slice(0, 100), result: a.isError ? "failed" : a.isReadOnly ? "read" : "write confirmed" })) }) }] }].slice(-8);
      await c.env.PIPELINE_KV.put(`context:${userId}:${client_capture_id}`, JSON.stringify({ context: turns }), { expirationTtl: 86400 });
    }
    if (!result.search_used) await c.env.PIPELINE_KV.put(key, JSON.stringify(response), { expirationTtl: 86400 });
    return c.json(response, failure ? failureStatus(failure.error) : 201);
  } finally {
    inFlight.delete(key);
  }
});
app.delete("/v1/capture/:capture_id", async (c) => {
  const decision = approvalDecision(c);
  if (decision === null) return c.json({ error: "invalid_request", display_summary: "Invalid request" }, 400);
  const userId = c.get("userId");
  const captureId = c.req.param("capture_id");
  const key = `work:undo:${userId}:${captureId}`;
  const pending = await c.env.PIPELINE_KV.get(`capture:pending:${userId}:${captureId}`);
  const locks = pending ? [key, pending] : [key];
  const journal = new Journal(c.env.PIPELINE_KV, key, decision);
  if (decision && !await journal.get(`approval-${decision.id}`)) return approvalNotFound(c);
  if (locks.some(lock => inFlight.has(lock)))
    return c.json({ error: "upstream_error", display_summary: "Undo in progress" }, 502);
  for (const lock of locks) inFlight.add(lock);
  let revertedBefore = 0;
  try {
    revertedBefore = (await getUndoProgress(c.env, userId, captureId))?.total_reverted_count ?? 0;
    if (pending) await new Journal(c.env.PIPELINE_KV, `work:${pending}`).memo("cancelled", async () => true);
    const result = await executeUndo(c.env, userId, captureId, journal);
    return result
      ? c.json(result, 200)
      : c.json({ error: "not_found", display_summary: "Item not found" }, 404);
  } catch (error) {
    const progress = await getUndoProgress(c.env, userId, captureId);
    const fields = { ...progress, capture_id: captureId, undone: false, reverted_count: Math.max(0, (progress?.total_reverted_count ?? 0) - revertedBefore) };
    if (error instanceof ApprovalRequired || error instanceof McpApprovalRequired) {
      await rememberApproval(journal, error);
      return c.json(approvalResponse(error, fields), 409);
    }
    if (error instanceof McpExecutionError || error instanceof GoogleActionError || error instanceof UpstreamError) {
      const failure = errorResponse(error);
      return c.json({ ...failure, ...fields }, failureStatus(failure.error));
    }
    throw error;
  } finally {
    for (const lock of locks) inFlight.delete(lock);
  }
});
export { app };
export default { fetch: app.fetch };
