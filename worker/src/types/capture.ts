import type { ErrorCode } from "./env";
import type { DynamicMcpExecutionSummary } from "./integrations";
import type { ApprovalDecision } from "./mcp";

export type GoogleBackend = "mcp" | "rest";
export type CaptureJsonRequest = { transcript: string; recorded_at: string; timezone: string; client_capture_id: string; previous_client_capture_id?: string };
export type SinkDomain = "tasks" | "calendar" | "keep" | "memory" | "assistant-memory";
export type CaptureOp = "create" | "update" | "delete";
export type UndoAvailability = "available" | "partial" | "unavailable";
export type CaptureOutcome = "answer" | "completed" | "partial" | "failed" | "unknown" | "no_changes";
export type CaptureAction = { domain: SinkDomain; op: CaptureOp; title: string; external_id: string; backend?: GoogleBackend; detail: string; provider?: string; connection_id?: string; connection_name?: string; reversible?: boolean; undo_reason?: string };
export type CaptureResponse = { capture_id: string; client_capture_id: string; conversation_id?: string; transcript: string; actions: CaptureAction[]; mcp_actions?: DynamicMcpExecutionSummary[]; undo_available?: UndoAvailability; irreversible_count?: number; confirmed_action_count?: number; outcome?: CaptureOutcome; answer?: string; search_used?: boolean; search_source_count?: number; search_suggestions_html?: string; memory_recall_count?: number; error?: ErrorCode; message?: string; connection_id?: string; connection_name?: string; tool_name?: string; display_summary: string; display_subtitle: string };
export type HealthResponse = { status: "ok" };
export type CaptureStateRow = {
  user_id: string;
  client_capture_id: string;
  capture_id: string;
  fingerprint: string;
  search_nonreplayable: number;
  search_block_json: string | null;
  response_json: string | null;
  response_status: number | null;
  prompt_tokens: number | null;
  in_flight_until: string | null;
  lease_token: string | null;
  created_at: string;
  expires_at: string;
};
export type CaptureAgentJournal = {
  decision?: ApprovalDecision;
  get<T>(stepKey: string): Promise<T | null>;
  put(stepKey: string, value: unknown): Promise<void>;
  addPromptTokens?(count: number): Promise<void>;
};
