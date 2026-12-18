import {
  McpClientError,
  connectMcpClient,
  createGoogleApprovalContinuation,
} from "../mcpClient";
import type { Env } from "../types/env";
import type {
  DynamicMcpApprovalPrompt,
  DynamicMcpDispatchOptions,
  DynamicMcpDispatchResult,
  DynamicMcpToolBinding,
  McpConnectionAuthHeadersResult,
  McpExecutionErrorCode,
  McpExecutionInvocationRow,
  McpToolExecutionState,
  StoredElicitationState,
} from "../types/integrations";
import type { ApprovalDecision } from "../types/mcp";
import type { McpToolCallContinuation } from "../types/mcpClient";
import {
  cancelPendingInvocation,
  claimApprovedInvocation,
  claimDirectInvocation,
  completeInvocation,
  createPendingApprovalInvocation,
  denyPendingInvocation,
  failInvocation,
  getInvocationByStep,
  markInvocationUnknownOutcome,
  saveElicitationChallenge,
} from "./journal";
import {
  DEFAULT_AUTH_TIMEOUT_MS,
  DEFAULT_MAX_MCP_RESPONSE_BYTES,
  createInstrumentedSafeFetch,
  getValidConnectionAuthHeaders,
  sanitizeSecretMessage,
} from "./oauth";
import { getToolExecutionState, isGrantRotation, markConnectionStatus } from "./registry";
import {
  MAX_TOOL_RESULT_CHARS,
  buildRedactedApprovalPreview,
  formatBoundedToolResult,
  isReadOnlyHint,
  validateMcpArguments,
} from "./schema";

const MAX_ELICITATION_ROUNDS = 4;

const sameOrRotatedGrant = isGrantRotation;

export class McpApprovalRequired extends Error {
  constructor(public readonly prompt: DynamicMcpApprovalPrompt) {
    super(`${prompt.connection_name} approval required`);
    this.name = "McpApprovalRequired";
  }
}

export class McpExecutionError extends Error {
  constructor(
    public readonly code: McpExecutionErrorCode,
    message: string,
    public readonly meta: {
      connectionId?: string;
      connectionName?: string;
      toolName?: string;
      displaySummary?: string;
    } = {},
  ) {
    super(message);
    this.name = "McpExecutionError";
  }

  get connectionId(): string | undefined {
    return this.meta.connectionId;
  }

  get connectionName(): string | undefined {
    return this.meta.connectionName;
  }

  get toolName(): string | undefined {
    return this.meta.toolName;
  }

  get displaySummary(): string | undefined {
    return this.meta.displaySummary;
  }
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function parseElicitationState(raw: string | null): StoredElicitationState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredElicitationState;
    if (parsed?.kind === "google_approval" && parsed.challenge && parsed.prompt) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function buildLocalApprovalPrompt(row: McpExecutionInvocationRow): DynamicMcpApprovalPrompt {
  const storedArgs = parseJsonRecord(row.arguments_json);
  const preview = buildRedactedApprovalPreview(storedArgs);
  const actionLabel = `${row.connection_name}: ${row.tool_name}`;
  return {
    id: row.approval_id ?? row.invocation_id,
    kind: "mcp_tool",
    source: "local_permission",
    service: row.connection_name,
    connection_id: row.connection_id,
    connection_name: row.connection_name,
    tool: row.tool_name,
    action_label: actionLabel,
    message: `Allow ${row.connection_name} to run ${row.tool_name}?`,
    question: `Allow ${row.tool_name} on ${row.connection_name}?`,
    arguments_preview: preview.summaryText,
    redacted_arguments: preview.redactedArgs,
    allow_once: true,
  };
}

export function buildPromptForPendingRow(row: McpExecutionInvocationRow): DynamicMcpApprovalPrompt {
  const elicitation = parseElicitationState(row.elicitation_json);
  if (elicitation) {
    return {
      ...elicitation.prompt,
      id: row.approval_id ?? elicitation.prompt.id,
    };
  }
  return buildLocalApprovalPrompt(row);
}

function mapKnownErrorCode(raw: string | null): McpExecutionErrorCode {
  switch (raw) {
    case "approval_denied":
    case "approval_unavailable":
    case "approval_invalidated":
    case "google_policy_block":
    case "tool_denied":
    case "tool_unavailable":
    case "connection_disabled":
    case "connection_authorization_required":
    case "connection_unavailable":
    case "authorization_changed":
    case "invalid_arguments":
    case "request_rejected":
    case "write_outcome_unknown":
    case "undo_unavailable":
    case "legacy_integration_removed":
      return raw;
    default:
      return "connection_unavailable";
  }
}

export function metaFromRow(row: Pick<McpExecutionInvocationRow, "connection_id" | "connection_name" | "tool_name">) {
  return {
    connectionId: row.connection_id,
    connectionName: row.connection_name,
    toolName: row.tool_name,
  };
}

export function throwForTerminalRow(row: McpExecutionInvocationRow): never | DynamicMcpDispatchResult {
  const meta = metaFromRow(row);
  if (row.status === "completed" && row.result_json) {
    return JSON.parse(row.result_json) as DynamicMcpDispatchResult;
  }
  if (row.status === "denied") {
    throw new McpExecutionError("approval_denied", row.error_message ?? "Action declined", meta);
  }
  if (row.status === "cancelled") {
    const code = mapKnownErrorCode(row.error_code ?? "approval_invalidated");
    throw new McpExecutionError(code, row.error_message ?? "Pending approval is no longer valid", meta);
  }
  if (row.status === "claimed" || row.status === "unknown_outcome") {
    throw new McpExecutionError(
      "write_outcome_unknown",
      `Outcome unknown for ${row.connection_name}: ${row.tool_name}. Check before retrying.`,
      { ...meta, displaySummary: `Check ${row.connection_name} before retrying` },
    );
  }
  const code = mapKnownErrorCode(row.error_code);
  throw new McpExecutionError(
    code,
    row.error_message ?? `${row.connection_name} failed to execute ${row.tool_name}`,
    meta,
  );
}

export function diagnoseBindingFailure(
  liveState: McpToolExecutionState | null,
  invocation: Pick<McpExecutionInvocationRow, "connection_id" | "connection_name" | "tool_name" | "grant_id" | "material_hash">,
): { code: McpExecutionErrorCode; message: string } | null {
  if (!liveState || !liveState.enabled || liveState.connectionStatus === "disabled") {
    return {
      code: "connection_disabled",
      message: `${invocation.connection_name} is disabled or removed`,
    };
  }
  if (!liveState.presentInCatalog) {
    return {
      code: "tool_unavailable",
      message: `${invocation.tool_name} is no longer available on ${invocation.connection_name}`,
    };
  }
  if (liveState.permission === "deny") {
    return {
      code: "tool_denied",
      message: `${invocation.connection_name}: ${invocation.tool_name} is denied`,
    };
  }
  if (liveState.activeGrantId !== invocation.grant_id) {
    return {
      code: "authorization_changed",
      message: `${invocation.connection_name} authorization changed; please reconnect or start a new request`,
    };
  }
  if (liveState.materialHash !== invocation.material_hash) {
    return {
      code: "approval_invalidated",
      message: `${invocation.connection_name}: ${invocation.tool_name} changed and needs a new request`,
    };
  }
  return null;
}

function extractSecretValues(headers: Record<string, string>): string[] {
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (!value) continue;
    if (/authorization|key|token|secret|cookie/i.test(key)) {
      secrets.push(value);
      const bearer = /^Bearer\s+(.+)$/i.exec(value);
      if (bearer?.[1]) secrets.push(bearer[1]);
    }
  }
  return secrets;
}

async function resolveAuthHeaders(
  db: D1Database,
  env: Env,
  userId: string,
  connectionId: string,
  connectionName: string,
  toolName: string,
  options: DynamicMcpDispatchOptions,
): Promise<Exclude<McpConnectionAuthHeadersResult, { kind: "error" }>> {
  const getHeaders = options.getAuthHeadersFn ?? getValidConnectionAuthHeaders;
  const result = await getHeaders(db, env, userId, connectionId, {
    outbound: options.outbound,
    timeoutMs: options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
    nowIso: options.nowIso,
  });
  if (result.kind === "authorization_required") {
    return result;
  }
  if (result.kind === "error") {
    throw new McpExecutionError(
      result.code === "connection_disabled" ? "connection_disabled" : "connection_unavailable",
      `${connectionName}: ${result.message}`,
      { connectionId, connectionName, toolName },
    );
  }
  return result;
}

async function executeClaimedInvocation(input: {
  db: D1Database;
  env: Env;
  userId: string;
  invocation: McpExecutionInvocationRow;
  endpointUrl: string;
  endpointHost: string;
  authHeaders: Record<string, string>;
  grantId: string | null;
  continuation?: McpToolCallContinuation;
  nextRound: number;
  outputMode?: "bounded_envelope" | "raw_json";
  options: DynamicMcpDispatchOptions;
}): Promise<DynamicMcpDispatchResult> {
  const { db, env, userId, invocation, options } = input;
  const meta = metaFromRow(invocation);
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES;
  const maxResultChars = options.maxResultChars ?? MAX_TOOL_RESULT_CHARS;
  const secretValues = extractSecretValues(input.authHeaders);
  const exactArgs = parseJsonRecord(invocation.arguments_json);
  const connectFn = options.connectMcpClientFn ?? connectMcpClient;

  const safe = createInstrumentedSafeFetch({
    ...options.outbound,
    timeoutMs,
    maxResponseBytes,
  });

  let sawUnsupportedElicitation = false;
  let session;
  let sentToolCall = false;

  try {
    session = await connectFn({
      url: input.endpointUrl,
      protocolMode: "auto",
      headers: input.authHeaders,
      timeoutMs,
      safeFetch: safe.fetch,
      inputRequiredAutoFulfill: false,
      elicitationHandler: async () => {
        sawUnsupportedElicitation = true;
        return { action: "cancel" };
      },
    });

    sentToolCall = true;
    const outcome = await session.callTool(invocation.tool_name, exactArgs, input.continuation);

    if (sawUnsupportedElicitation) {
      const msg = `${invocation.connection_name} requested interactive input that cannot be completed on the watch`;
      await failInvocation(db, userId, invocation.invocation_id, "approval_unavailable", msg, options.nowIso);
      throw new McpExecutionError("approval_unavailable", msg, {
        ...meta,
        displaySummary: `${invocation.connection_name} needs input`,
      });
    }

    if (outcome.kind === "input_required") {
      if (outcome.googleChallenge && input.nextRound <= MAX_ELICITATION_ROUNDS) {
        const nextApprovalId = crypto.randomUUID();
        const storedArgs = parseJsonRecord(invocation.arguments_json);
        const preview = buildRedactedApprovalPreview(storedArgs);
        const prompt: DynamicMcpApprovalPrompt = {
          id: nextApprovalId,
          kind: "mcp_tool",
          source: "server_elicitation",
          service: invocation.connection_name,
          connection_id: invocation.connection_id,
          connection_name: invocation.connection_name,
          tool: invocation.tool_name,
          action_label: `${invocation.connection_name}: ${invocation.tool_name}`,
          message: outcome.googleChallenge.message,
          question: outcome.googleChallenge.question,
          arguments_preview: preview.summaryText,
          redacted_arguments: preview.redactedArgs,
          allow_once: outcome.googleChallenge.allowOnce,
        };
        const elicitationState: StoredElicitationState = {
          kind: "google_approval",
          challenge: outcome.googleChallenge,
          round: input.nextRound,
          prompt,
        };
        const saved = await saveElicitationChallenge(db, {
          userId,
          invocationId: invocation.invocation_id,
          approvalId: nextApprovalId,
          grantId: input.grantId,
          elicitationJson: JSON.stringify(elicitationState),
          nowIso: options.nowIso,
        });
        if (!saved) {
          throw new McpExecutionError(
            "write_outcome_unknown",
            `Outcome unknown for ${invocation.connection_name}: ${invocation.tool_name}`,
            meta,
          );
        }
        throw new McpApprovalRequired(prompt);
      }

      const msg = `${invocation.connection_name} requested interactive input that is not supported on the watch`;
      await failInvocation(db, userId, invocation.invocation_id, "approval_unavailable", msg, options.nowIso);
      throw new McpExecutionError("approval_unavailable", msg, {
        ...meta,
        displaySummary: `${invocation.connection_name} needs confirmation`,
      });
    }

    if (outcome.isError) {
      if (
        outcome.googleErrorReasons.includes("UserDeniedAction") ||
        /user declined the confirmation/i.test(outcome.text)
      ) {
        const msg = `${invocation.connection_name} action declined`;
        await failInvocation(db, userId, invocation.invocation_id, "approval_denied", msg, options.nowIso);
        throw new McpExecutionError("approval_denied", msg, {
          ...meta,
          displaySummary: `${invocation.connection_name} action declined`,
        });
      }
      if (
        outcome.googleErrorReasons.includes("AdminPolicyBlock") ||
        /administrator has blocked/i.test(outcome.text)
      ) {
        const msg = `${invocation.connection_name} blocked this action by policy`;
        await failInvocation(db, userId, invocation.invocation_id, "google_policy_block", msg, options.nowIso);
        throw new McpExecutionError("google_policy_block", msg, {
          ...meta,
          displaySummary: `Blocked by ${invocation.connection_name}`,
        });
      }
    }

    let dispatchResult: DynamicMcpDispatchResult;
    if (input.outputMode === "raw_json") {
      if (outcome.isError) {
        const msg = `${invocation.connection_name} rejected ${invocation.tool_name}`;
        await failInvocation(db, userId, invocation.invocation_id, "request_rejected", msg, options.nowIso);
        throw new McpExecutionError("request_rejected", msg, {
          ...meta,
          displaySummary: `${invocation.connection_name} rejected the action`,
        });
      }
      let rawValue: unknown = outcome.structuredContent;
      if (rawValue === undefined && outcome.text) {
        try {
          rawValue = JSON.parse(outcome.text);
        } catch {
          rawValue = undefined;
        }
      }
      if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
        const msg = `${invocation.connection_name} returned an invalid response for ${invocation.tool_name}`;
        if (invocation.is_read_only === 1) {
          await failInvocation(db, userId, invocation.invocation_id, "connection_unavailable", msg, options.nowIso);
          throw new McpExecutionError("connection_unavailable", msg, meta);
        }
        await markInvocationUnknownOutcome(db, userId, invocation.invocation_id, "write_outcome_unknown", msg, options.nowIso);
        throw new McpExecutionError("write_outcome_unknown", msg, meta);
      }
      if (invocation.is_read_only !== 1 && typeof (rawValue as Record<string, unknown>).id !== "string") {
        const msg = `${invocation.connection_name} returned no write identifier for ${invocation.tool_name}`;
        await markInvocationUnknownOutcome(db, userId, invocation.invocation_id, "write_outcome_unknown", msg, options.nowIso);
        throw new McpExecutionError("write_outcome_unknown", msg, meta);
      }
      dispatchResult = {
        summary: {
          invocationId: invocation.invocation_id,
          connectionId: invocation.connection_id,
          connectionName: invocation.connection_name,
          toolName: invocation.tool_name,
          isReadOnly: invocation.is_read_only === 1,
          isError: false,
          summary: `${invocation.connection_name}: ${invocation.tool_name}`,
          truncated: false,
          undoAvailable: false,
        },
        response: rawValue as Record<string, unknown>,
      };
    } else {
      const formatted = formatBoundedToolResult(
        {
          connectionId: invocation.connection_id,
          connectionName: invocation.connection_name,
          toolName: invocation.tool_name,
        },
        outcome,
        maxResultChars,
      );

      dispatchResult = {
        summary: {
          invocationId: invocation.invocation_id,
          connectionId: invocation.connection_id,
          connectionName: invocation.connection_name,
          toolName: invocation.tool_name,
          isReadOnly: invocation.is_read_only === 1,
          isError: formatted.isError,
          summary: formatted.summary,
          truncated: formatted.truncated,
          undoAvailable: false,
        },
        response: formatted.response,
      };
    }

    const resultJson = JSON.stringify(dispatchResult);
    if (input.outputMode === "raw_json" && resultJson.length > 1_000_000) {
      const msg = `${invocation.connection_name} returned an oversized response for ${invocation.tool_name}`;
      if (invocation.is_read_only === 1) {
        await failInvocation(db, userId, invocation.invocation_id, "connection_unavailable", msg, options.nowIso);
        throw new McpExecutionError("connection_unavailable", msg, meta);
      }
      await markInvocationUnknownOutcome(db, userId, invocation.invocation_id, "write_outcome_unknown", msg, options.nowIso);
      throw new McpExecutionError("write_outcome_unknown", msg, meta);
    }
    await completeInvocation(db, {
      userId,
      invocationId: invocation.invocation_id,
      resultJson,
      grantId: input.grantId,
      nowIso: options.nowIso,
    });

    return dispatchResult;
  } catch (error) {
    if (error instanceof McpApprovalRequired || error instanceof McpExecutionError) {
      throw error;
    }

    const challenge = safe.getLastAuthChallenge();
    const policyError = safe.getLastPolicyError();
    const activeError = policyError ?? error;
    const rawMessage = activeError instanceof Error ? activeError.message : "MCP execution failed";
    const safeMessage = sanitizeSecretMessage(
      rawMessage,
      secretValues,
      `${invocation.connection_name} request failed`,
    );

    if (sawUnsupportedElicitation) {
      const msg = `${invocation.connection_name} requested interactive input that cannot be completed on the watch`;
      await failInvocation(db, userId, invocation.invocation_id, "approval_unavailable", msg, options.nowIso);
      throw new McpExecutionError("approval_unavailable", msg, meta);
    }

    const status = activeError instanceof McpClientError ? activeError.status : challenge?.status;
    if (
      (activeError instanceof McpClientError && activeError.code === "authorization_required") ||
      status === 401 ||
      status === 403
    ) {
      const msg = `Reconnect ${invocation.connection_name} to continue`;
      await markConnectionStatus(db, userId, invocation.connection_id, {
        status: "authorization_required",
        lastError: safeMessage,
        expectedGrantId: input.grantId,
        nowIso: options.nowIso,
      }).catch(() => {});
      await failInvocation(
        db,
        userId,
        invocation.invocation_id,
        "connection_authorization_required",
        msg,
        options.nowIso,
      );
      throw new McpExecutionError("connection_authorization_required", msg, {
        ...meta,
        displaySummary: `Reconnect ${invocation.connection_name}`,
      });
    }

    if (
      activeError instanceof McpClientError &&
      (activeError.code === "request_rejected" || activeError.code === "approval_unavailable")
    ) {
      await failInvocation(db, userId, invocation.invocation_id, activeError.code, safeMessage, options.nowIso);
      throw new McpExecutionError(activeError.code, `${invocation.connection_name}: ${safeMessage}`, meta);
    }

    if (sentToolCall) {
      const msg = `Outcome unknown for ${invocation.connection_name}: ${invocation.tool_name}. Check before retrying.`;
      await markInvocationUnknownOutcome(
        db,
        userId,
        invocation.invocation_id,
        "write_outcome_unknown",
        msg,
        options.nowIso,
      );
      throw new McpExecutionError("write_outcome_unknown", msg, {
        ...meta,
        displaySummary: `Check ${invocation.connection_name} before retrying`,
      });
    }

    const msg = `${invocation.connection_name} is unavailable: ${safeMessage}`;
    await failInvocation(db, userId, invocation.invocation_id, "connection_unavailable", msg, options.nowIso);
    throw new McpExecutionError("connection_unavailable", msg, {
      ...meta,
      displaySummary: `${invocation.connection_name} unavailable`,
    });
  } finally {
    await session?.close().catch(() => {});
    void env; // keep signature symmetry for future auditing/keying
  }
}

/**
 * Replays an already-recorded step (used when a tool has since been removed
 * from the active catalog, e.g. completed step 1 whose tool was later denied).
 */
export async function replayExistingMcpInvocation(
  db: D1Database,
  userId: string,
  clientCaptureId: string,
  stepKey: string,
): Promise<DynamicMcpDispatchResult | null> {
  const existing = await getInvocationByStep(db, userId, clientCaptureId, stepKey);
  if (!existing) return null;
  if (existing.status === "completed" && existing.result_json) {
    return JSON.parse(existing.result_json) as DynamicMcpDispatchResult;
  }
  return throwForTerminalRow(existing);
}

/**
 * Dispatches a dynamic remote MCP tool call with strict permission enforcement,
 * original-schema validation, redacted Ask previews, atomic D1 claims, and
 * conservative write-outcome safety.
 */
export async function dispatchDynamicMcpTool(input: {
  env: Env;
  userId: string;
  clientCaptureId: string;
  stepKey: string;
  binding: DynamicMcpToolBinding;
  args: Record<string, unknown>;
  decision?: ApprovalDecision;
  options?: DynamicMcpDispatchOptions;
}): Promise<DynamicMcpDispatchResult> {
  const { env, userId, clientCaptureId, stepKey, binding, args, decision } = input;
  const options = input.options ?? {};
  const db = env.DB;
  if (!db) {
    throw new McpExecutionError("connection_unavailable", "Integration database is not configured", {
      connectionId: binding.connectionId,
      connectionName: binding.connectionName,
      toolName: binding.toolName,
    });
  }

  // 1. Check durable journal first so completed replays reuse results and pending
  //    Ask prompts are never auto-executed by a later Ask -> Allow change.
  const existing = await getInvocationByStep(db, userId, clientCaptureId, stepKey);
  if (existing) {
    if (existing.status !== "pending_approval") {
      return throwForTerminalRow(existing);
    }

    const liveState = await getToolExecutionState(
      db,
      userId,
      existing.connection_id,
      existing.tool_name,
    );
    const invalidReason = diagnoseBindingFailure(liveState, existing);
    if (invalidReason) {
      await cancelPendingInvocation(
        db,
        userId,
        existing.invocation_id,
        invalidReason.code,
        invalidReason.message,
        options.nowIso,
      );
      throw new McpExecutionError(invalidReason.code, invalidReason.message, metaFromRow(existing));
    }

    if (!decision || decision.id !== existing.approval_id) {
      throw new McpApprovalRequired(buildPromptForPendingRow(existing));
    }

    if (decision.choice === "deny") {
      const denied = await denyPendingInvocation(
        db,
        userId,
        existing.invocation_id,
        existing.approval_id,
        options.nowIso,
      );
      if (denied) {
        throw new McpExecutionError(
          "approval_denied",
          `${existing.connection_name} action declined`,
          {
            ...metaFromRow(existing),
            displaySummary: `${existing.connection_name} action declined`,
          },
        );
      }
      const latest = await getInvocationByStep(db, userId, clientCaptureId, stepKey);
      if (latest) return throwForTerminalRow(latest);
      throw new McpExecutionError("approval_invalidated", "Pending approval is no longer available", metaFromRow(existing));
    }

    const elicitation = parseElicitationState(existing.elicitation_json);
    if (elicitation && !elicitation.challenge.allowOnce) {
      await cancelPendingInvocation(
        db,
        userId,
        existing.invocation_id,
        "approval_unavailable",
        "Server approval does not permit allow_once",
        options.nowIso,
      );
      throw new McpExecutionError(
        "approval_unavailable",
        `${existing.connection_name} approval does not permit allow_once`,
        metaFromRow(existing),
      );
    }

    const claim = await claimApprovedInvocation(db, {
      userId,
      invocationId: existing.invocation_id,
      approvalId: decision.id,
      nowIso: options.nowIso,
    });
    if (!claim.claimed) {
      if (claim.reason === "state_changed" && claim.existing) {
        const refreshedLive = await getToolExecutionState(
          db,
          userId,
          claim.existing.connection_id,
          claim.existing.tool_name,
        );
        const failure = diagnoseBindingFailure(refreshedLive, claim.existing) ?? {
          code: "approval_invalidated" as const,
          message: "Pending approval is no longer valid",
        };
        await cancelPendingInvocation(
          db,
          userId,
          claim.existing.invocation_id,
          failure.code,
          failure.message,
          options.nowIso,
        );
        throw new McpExecutionError(failure.code, failure.message, metaFromRow(claim.existing));
      }
      if (claim.existing) {
        if (claim.existing.status === "pending_approval") {
          throw new McpApprovalRequired(buildPromptForPendingRow(claim.existing));
        }
        return throwForTerminalRow(claim.existing);
      }
      throw new McpExecutionError("approval_invalidated", "Pending approval was removed", metaFromRow(existing));
    }

    const auth = await resolveAuthHeaders(
      db,
      env,
      userId,
      claim.invocation.connection_id,
      claim.invocation.connection_name,
      claim.invocation.tool_name,
      options,
    ).catch(async (error) => {
      const code = error instanceof McpExecutionError ? error.code : "connection_unavailable";
      const msg = error instanceof Error ? error.message : "Failed to load credentials";
      await failInvocation(db, userId, claim.invocation.invocation_id, code, msg, options.nowIso);
      throw error;
    });

    if (auth.kind === "authorization_required") {
      const msg = `Reconnect ${claim.invocation.connection_name}: ${auth.message}`;
      await failInvocation(
        db,
        userId,
        claim.invocation.invocation_id,
        "connection_authorization_required",
        msg,
        options.nowIso,
      );
      throw new McpExecutionError("connection_authorization_required", msg, {
        ...metaFromRow(claim.invocation),
        displaySummary: `Reconnect ${claim.invocation.connection_name}`,
      });
    }
    if (
      (auth.kind === "headers" && !auth.refreshed && auth.grantId !== claim.invocation.grant_id) ||
      (auth.kind === "none" && claim.invocation.grant_id !== null)
    ) {
      const msg = `${claim.invocation.connection_name} authorization changed before execution`;
      await failInvocation(
        db,
        userId,
        claim.invocation.invocation_id,
        "authorization_changed",
        msg,
        options.nowIso,
      );
      throw new McpExecutionError("authorization_changed", msg, metaFromRow(claim.invocation));
    }

    const continuation = elicitation
      ? createGoogleApprovalContinuation(elicitation.challenge, "allow_once")
      : undefined;

    return executeClaimedInvocation({
      db,
      env,
      userId,
      invocation: claim.invocation,
      endpointUrl: liveState!.endpointUrl,
      endpointHost: liveState!.endpointHost,
      authHeaders: auth.headers,
      grantId: auth.kind === "headers" ? auth.grantId : null,
      continuation,
      nextRound: (elicitation?.round ?? 0) + 1,
      options,
    });
  }

  // 2. Fresh step: recheck live connection, tool presence, permission, and material hash.
  const liveState = await getToolExecutionState(db, userId, binding.connectionId, binding.toolName);
  const meta = {
    connectionId: binding.connectionId,
    connectionName: binding.connectionName,
    toolName: binding.toolName,
  };
  if (!liveState || !liveState.enabled || liveState.connectionStatus === "disabled") {
    throw new McpExecutionError("connection_disabled", `${binding.connectionName} is disabled`, meta);
  }
  if (!liveState.presentInCatalog) {
    throw new McpExecutionError(
      "tool_unavailable",
      `${binding.toolName} is no longer available on ${binding.connectionName}`,
      meta,
    );
  }
  if (liveState.permission === "deny") {
    throw new McpExecutionError(
      "tool_denied",
      `${binding.connectionName}: ${binding.toolName} is denied`,
      meta,
    );
  }
  if (liveState.materialHash !== binding.materialHash) {
    throw new McpExecutionError(
      "approval_invalidated",
      `${binding.connectionName}: ${binding.toolName} changed and needs review`,
      meta,
    );
  }

  // 3. Validate model-supplied arguments strictly against the ORIGINAL stored MCP inputSchema.
  const validation = validateMcpArguments(liveState.inputSchema, args);
  if (!validation.ok) {
    throw new McpExecutionError(
      "invalid_arguments",
      `Invalid arguments for ${binding.connectionName}: ${binding.toolName} (${validation.errors.join("; ")})`,
      { ...meta, displaySummary: `Invalid ${binding.connectionName} arguments` },
    );
  }

  const argumentsJson = JSON.stringify(args);
  const readOnly = isReadOnlyHint(liveState.annotations);

  // 4. Ask: persist exact pending invocation bound to current grant/revision/hash/args and prompt user.
  if (liveState.permission === "ask") {
    const pendingRow = await createPendingApprovalInvocation(db, {
      invocationId: crypto.randomUUID(),
      userId,
      clientCaptureId,
      stepKey,
      connectionId: liveState.connectionId,
      connectionName: liveState.connectionName,
      grantId: liveState.activeGrantId,
      catalogRevision: liveState.catalogRevision,
      toolName: liveState.toolName,
      materialHash: liveState.materialHash,
      argumentsJson,
      isReadOnly: readOnly,
      nowIso: options.nowIso,
    });
    if (pendingRow.status !== "pending_approval") {
      return throwForTerminalRow(pendingRow);
    }
    throw new McpApprovalRequired(buildPromptForPendingRow(pendingRow));
  }

  // 5. Allow: resolve credentials first, then atomically claim before sending tools/call.
  const auth = await resolveAuthHeaders(
    db,
    env,
    userId,
    liveState.connectionId,
    liveState.connectionName,
    liveState.toolName,
    options,
  );
  if (auth.kind === "authorization_required") {
    throw new McpExecutionError(
      "connection_authorization_required",
      `Reconnect ${liveState.connectionName}: ${auth.message}`,
      { ...meta, displaySummary: `Reconnect ${liveState.connectionName}` },
    );
  }

  const grantId = auth.kind === "headers" ? auth.grantId : null;
  const claim = await claimDirectInvocation(db, {
    invocationId: crypto.randomUUID(),
    userId,
    clientCaptureId,
    stepKey,
    connectionId: liveState.connectionId,
    connectionName: liveState.connectionName,
    grantId,
    catalogRevision: liveState.catalogRevision,
    toolName: liveState.toolName,
    materialHash: liveState.materialHash,
    argumentsJson,
    isReadOnly: readOnly,
    nowIso: options.nowIso,
  });

  if (!claim.claimed) {
    if (claim.existing) {
      if (claim.existing.status === "pending_approval") {
        throw new McpApprovalRequired(buildPromptForPendingRow(claim.existing));
      }
      return throwForTerminalRow(claim.existing);
    }
    const refreshedLive = await getToolExecutionState(db, userId, binding.connectionId, binding.toolName);
    const failure = diagnoseBindingFailure(refreshedLive, {
      connection_id: binding.connectionId,
      connection_name: binding.connectionName,
      tool_name: binding.toolName,
      grant_id: grantId,
      material_hash: binding.materialHash,
    });
    throw new McpExecutionError(
      failure?.code ?? "connection_unavailable",
      failure?.message ?? `${binding.connectionName}: ${binding.toolName} is no longer permitted`,
      meta,
    );
  }

  return executeClaimedInvocation({
    db,
    env,
    userId,
    invocation: claim.invocation,
    endpointUrl: liveState.endpointUrl,
    endpointHost: liveState.endpointHost,
    authHeaders: auth.headers,
    grantId,
    nextRound: 1,
    options,
  });
}

function stripUndefinedArgs(args: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) clean[key] = value;
  }
  return clean;
}

/**
 * Executes a single remote MCP tool call on behalf of a service-specific adapter
 * (after the adapter's primary permission gate passed, or during explicit user Undo).
 * Always enforces connection enabled state, tool presence, explicit Deny, material hash,
 * grant binding, original schema validation, atomic D1 claim, and server elicitation.
 */
export async function executeAdapterMcpTool<T>(input: {
  env: Env;
  userId: string;
  connectionId: string;
  clientCaptureId: string;
  stepKey: string;
  toolName: string;
  args: Record<string, unknown>;
  isReadOnly: boolean;
  decision?: ApprovalDecision;
  expectedGrantId?: string | null;
  onGrantRefreshed?: (oldGrantId: string, newGrantId: string) => void;
  options?: DynamicMcpDispatchOptions;
}): Promise<{ value: T; grantId: string | null }> {
  const { env, userId, connectionId, clientCaptureId, stepKey, toolName, isReadOnly, decision } = input;
  const options = input.options ?? {};
  const db = env.DB;
  if (!db) {
    throw new McpExecutionError("connection_unavailable", "Integration database is not configured", {
      connectionId,
      toolName,
    });
  }

  const existing = await getInvocationByStep(db, userId, clientCaptureId, stepKey);
  if (existing) {
    const requestedArgs = JSON.stringify(stripUndefinedArgs(input.args));
    if (existing.connection_id !== connectionId || existing.tool_name !== toolName || existing.arguments_json !== requestedArgs) {
      throw new McpExecutionError("approval_invalidated", "Saved integration call does not match this request", metaFromRow(existing));
    }
    if (existing.status !== "pending_approval") {
      const terminal = throwForTerminalRow(existing);
      const currentGrant = input.expectedGrantId === undefined ? existing.grant_id : input.expectedGrantId;
      if (!(await sameOrRotatedGrant(db, userId, connectionId, existing.grant_id, currentGrant)) &&
        !(await sameOrRotatedGrant(db, userId, connectionId, currentGrant, existing.grant_id))) {
        throw new McpExecutionError("authorization_changed", "Saved adapter result belongs to a different authorization grant", metaFromRow(existing));
      }
      const returnGrant = await sameOrRotatedGrant(db, userId, connectionId, existing.grant_id, currentGrant) ? currentGrant : existing.grant_id;
      if (returnGrant !== currentGrant && returnGrant !== null && currentGrant !== null) input.onGrantRefreshed?.(currentGrant, returnGrant);
      return { value: terminal.response as T, grantId: returnGrant };
    }
    const liveState = await getToolExecutionState(db, userId, existing.connection_id, existing.tool_name);
    const invalidReason = diagnoseBindingFailure(liveState, existing);
    if (invalidReason) {
      await cancelPendingInvocation(db, userId, existing.invocation_id, invalidReason.code, invalidReason.message, options.nowIso);
      throw new McpExecutionError(invalidReason.code, invalidReason.message, metaFromRow(existing));
    }
    if (input.expectedGrantId !== undefined && liveState?.activeGrantId !== input.expectedGrantId &&
      !(await sameOrRotatedGrant(db, userId, connectionId, input.expectedGrantId, liveState?.activeGrantId ?? null))) {
      throw new McpExecutionError("authorization_changed", `${existing.connection_name} authorization changed`, metaFromRow(existing));
    }
    if (!decision || decision.id !== existing.approval_id) {
      throw new McpApprovalRequired(buildPromptForPendingRow(existing));
    }
    if (decision.choice === "deny") {
      const denied = await denyPendingInvocation(db, userId, existing.invocation_id, existing.approval_id, options.nowIso);
      if (denied) {
        throw new McpExecutionError("approval_denied", `${existing.connection_name} action declined`, {
          ...metaFromRow(existing),
          displaySummary: `${existing.connection_name} action declined`,
        });
      }
      const latest = await getInvocationByStep(db, userId, clientCaptureId, stepKey);
      if (latest) {
        const terminal = throwForTerminalRow(latest);
        return { value: terminal.response as T, grantId: latest.grant_id };
      }
      throw new McpExecutionError("approval_invalidated", "Pending approval is no longer available", metaFromRow(existing));
    }
    const elicitation = parseElicitationState(existing.elicitation_json);
    if (elicitation && !elicitation.challenge.allowOnce) {
      await cancelPendingInvocation(db, userId, existing.invocation_id, "approval_unavailable", "Server approval does not permit allow_once", options.nowIso);
      throw new McpExecutionError("approval_unavailable", `${existing.connection_name} approval does not permit allow_once`, metaFromRow(existing));
    }
    const claim = await claimApprovedInvocation(db, {
      userId,
      invocationId: existing.invocation_id,
      approvalId: decision.id,
      nowIso: options.nowIso,
    });
    if (!claim.claimed) {
      if (claim.reason === "state_changed" && claim.existing) {
        const refreshedLive = await getToolExecutionState(db, userId, claim.existing.connection_id, claim.existing.tool_name);
        const failure = diagnoseBindingFailure(refreshedLive, claim.existing) ?? {
          code: "approval_invalidated" as const,
          message: "Pending approval is no longer valid",
        };
        await cancelPendingInvocation(db, userId, claim.existing.invocation_id, failure.code, failure.message, options.nowIso);
        throw new McpExecutionError(failure.code, failure.message, metaFromRow(claim.existing));
      }
      if (claim.existing) {
        if (claim.existing.status === "pending_approval") {
          throw new McpApprovalRequired(buildPromptForPendingRow(claim.existing));
        }
        const terminal = throwForTerminalRow(claim.existing);
        return { value: terminal.response as T, grantId: claim.existing.grant_id };
      }
      throw new McpExecutionError("approval_invalidated", "Pending approval was removed", metaFromRow(existing));
    }
    const auth = await resolveAuthHeaders(
      db,
      env,
      userId,
      claim.invocation.connection_id,
      claim.invocation.connection_name,
      claim.invocation.tool_name,
      options,
    ).catch(async (error) => {
      const code = error instanceof McpExecutionError ? error.code : "connection_unavailable";
      const msg = error instanceof Error ? error.message : "Failed to load credentials";
      await failInvocation(db, userId, claim.invocation.invocation_id, code, msg, options.nowIso);
      throw error;
    });
    if (auth.kind === "authorization_required") {
      const msg = `Reconnect ${claim.invocation.connection_name}: ${auth.message}`;
      await failInvocation(db, userId, claim.invocation.invocation_id, "connection_authorization_required", msg, options.nowIso);
      throw new McpExecutionError("connection_authorization_required", msg, {
        ...metaFromRow(claim.invocation),
        displaySummary: `Reconnect ${claim.invocation.connection_name}`,
      });
    }
    if (
      (auth.kind === "headers" && auth.grantId !== claim.invocation.grant_id &&
        !(await sameOrRotatedGrant(db, userId, connectionId, claim.invocation.grant_id, auth.grantId))) ||
      (auth.kind === "none" && claim.invocation.grant_id !== null)
    ) {
      const msg = `${claim.invocation.connection_name} authorization changed before execution`;
      await failInvocation(db, userId, claim.invocation.invocation_id, "authorization_changed", msg, options.nowIso);
      throw new McpExecutionError("authorization_changed", msg, metaFromRow(claim.invocation));
    }
    const nextGrantId = auth.kind === "headers" ? auth.grantId : null;
    if (auth.kind === "headers" && auth.refreshed && claim.invocation.grant_id && auth.grantId !== claim.invocation.grant_id) {
      input.onGrantRefreshed?.(claim.invocation.grant_id, auth.grantId);
    }
    const continuation = elicitation
      ? createGoogleApprovalContinuation(elicitation.challenge, "allow_once")
      : undefined;
    const executed = await executeClaimedInvocation({
      db,
      env,
      userId,
      invocation: claim.invocation,
      endpointUrl: liveState!.endpointUrl,
      endpointHost: liveState!.endpointHost,
      authHeaders: auth.headers,
      grantId: nextGrantId,
      continuation,
      nextRound: (elicitation?.round ?? 0) + 1,
      outputMode: "raw_json",
      options,
    });
    return { value: executed.response as T, grantId: nextGrantId };
  }

  const liveState = await getToolExecutionState(db, userId, connectionId, toolName);
  const meta = { connectionId, connectionName: liveState?.connectionName, toolName };
  if (!liveState || !liveState.enabled || liveState.connectionStatus === "disabled") {
    throw new McpExecutionError("connection_disabled", `${liveState?.connectionName ?? "Integration"} is disabled`, meta);
  }
  if (!liveState.presentInCatalog) {
    throw new McpExecutionError("tool_unavailable", `${toolName} is not available on ${liveState.connectionName}`, meta);
  }
  if (liveState.permission === "deny") {
    throw new McpExecutionError("tool_denied", `${liveState.connectionName}: ${toolName} is denied`, meta);
  }
  if (input.expectedGrantId !== undefined && liveState.activeGrantId !== input.expectedGrantId &&
    !(await sameOrRotatedGrant(db, userId, connectionId, input.expectedGrantId, liveState.activeGrantId))) {
    throw new McpExecutionError("authorization_changed", `${liveState.connectionName} authorization changed`, meta);
  }

  const cleanArgs = stripUndefinedArgs(input.args);
  const validation = validateMcpArguments(liveState.inputSchema, cleanArgs);
  if (!validation.ok) {
    throw new McpExecutionError(
      "invalid_arguments",
      `Invalid arguments for ${liveState.connectionName}: ${toolName} (${validation.errors.join("; ")})`,
      { ...meta, displaySummary: `Invalid ${liveState.connectionName} arguments` },
    );
  }

  if (liveState.permission === "ask") {
    const pending = await createPendingApprovalInvocation(db, {
      invocationId: crypto.randomUUID(), userId, clientCaptureId, stepKey,
      connectionId: liveState.connectionId, connectionName: liveState.connectionName,
      grantId: liveState.activeGrantId, catalogRevision: liveState.catalogRevision,
      toolName: liveState.toolName, materialHash: liveState.materialHash,
      argumentsJson: JSON.stringify(cleanArgs), isReadOnly, nowIso: options.nowIso,
    });
    if (pending.status === "pending_approval") {
      throw new McpApprovalRequired(buildPromptForPendingRow(pending));
    }
    if (pending.status === "completed" && pending.result_json) {
      return { value: JSON.parse(pending.result_json) as T, grantId: pending.grant_id };
    }
    throwForTerminalRow(pending);
  }

  const auth = await resolveAuthHeaders(
    db,
    env,
    userId,
    liveState.connectionId,
    liveState.connectionName,
    liveState.toolName,
    options,
  );
  if (auth.kind === "authorization_required") {
    throw new McpExecutionError(
      "connection_authorization_required",
      `Reconnect ${liveState.connectionName}: ${auth.message}`,
      { ...meta, displaySummary: `Reconnect ${liveState.connectionName}` },
    );
  }

  const priorGrantId = liveState.activeGrantId;
  const grantId = auth.kind === "headers" ? auth.grantId : null;
  if (!(await sameOrRotatedGrant(db, userId, connectionId, priorGrantId, grantId))) {
    throw new McpExecutionError("authorization_changed", `${liveState.connectionName} authorization changed`, meta);
  }
  if (auth.kind === "headers" && auth.refreshed && priorGrantId && grantId && grantId !== priorGrantId) {
    input.onGrantRefreshed?.(priorGrantId, grantId);
  }
  const claim = await claimDirectInvocation(db, {
    invocationId: crypto.randomUUID(),
    userId,
    clientCaptureId,
    stepKey,
    connectionId: liveState.connectionId,
    connectionName: liveState.connectionName,
    grantId,
    catalogRevision: liveState.catalogRevision,
    toolName: liveState.toolName,
    materialHash: liveState.materialHash,
    argumentsJson: JSON.stringify(cleanArgs),
    isReadOnly,
    allowAskPermission: false,
    nowIso: options.nowIso,
  });

  if (!claim.claimed) {
    if (claim.existing) {
      if (claim.existing.status === "pending_approval") {
        throw new McpApprovalRequired(buildPromptForPendingRow(claim.existing));
      }
      if (claim.existing.status === "completed" && claim.existing.result_json) {
        const saved = JSON.parse(claim.existing.result_json) as DynamicMcpDispatchResult;
        if (claim.existing.connection_id !== connectionId || claim.existing.tool_name !== toolName || claim.existing.arguments_json !== JSON.stringify(cleanArgs)) {
          throw new McpExecutionError("approval_invalidated", "Concurrent adapter call used a different binding", metaFromRow(claim.existing));
        }
        return { value: saved.response as T, grantId: claim.existing.grant_id };
      }
      const terminal = throwForTerminalRow(claim.existing);
      return { value: terminal.response as T, grantId: claim.existing.grant_id };
    }
    const refreshedLive = await getToolExecutionState(db, userId, connectionId, toolName);
    const failure = diagnoseBindingFailure(refreshedLive, {
      connection_id: connectionId,
      connection_name: liveState.connectionName,
      tool_name: toolName,
      grant_id: grantId,
      material_hash: liveState.materialHash,
    });
    throw new McpExecutionError(
      failure?.code ?? "connection_unavailable",
      failure?.message ?? `${liveState.connectionName}: ${toolName} is no longer permitted`,
      meta,
    );
  }

  const executed = await executeClaimedInvocation({
    db,
    env,
    userId,
    invocation: claim.invocation,
    endpointUrl: liveState.endpointUrl,
    endpointHost: liveState.endpointHost,
    authHeaders: auth.headers,
    grantId,
    nextRound: 1,
    outputMode: "raw_json",
    options,
  });
  return { value: executed.response as T, grantId };
}
