import type { GoogleBackend } from "./sinks";
import type { ErrorCode } from "./env";
export type CaptureJsonRequest = { transcript: string; recorded_at: string; timezone: string; client_capture_id: string; previous_client_capture_id?: string };
export type SinkDomain = "tasks" | "calendar" | "keep";
export type CaptureOp = "create" | "update" | "delete";
export type CaptureAction = { domain: SinkDomain; op: CaptureOp; title: string; external_id: string; backend?: GoogleBackend; detail: string };
export type CaptureResponse = { capture_id: string; client_capture_id: string; conversation_id?: string; transcript: string; actions: CaptureAction[]; answer?: string; search_used?: boolean; search_source_count?: number; search_suggestions_html?: string; error?: ErrorCode; display_summary: string; display_subtitle: string };
export type UndoResponse = { capture_id: string; undone: boolean; reverted_count: number };
export type HealthResponse = { status: "ok"; oauth_configured: boolean; keep_configured: boolean };
