import type { CaptureAction, CaptureOutcome, UndoAvailability } from './capture';
import type { DynamicMcpExecutionSummary } from './integrations';
export type ConversationRow = { conversation_id: string; title: string; updated_at: string };
export type TurnRow = { client_capture_id: string; question: string; answer: string | null; created_at: string; actions_json: string; search_used: number | null; search_source_count: number | null };
export type HistoryTurn = { client_capture_id: string; question: string; answer: string | null; created_at: string; actions: CaptureAction[]; mcp_actions?: DynamicMcpExecutionSummary[]; search_used?: boolean; search_source_count?: number; capture_id?: string; error?: string; outcome?: CaptureOutcome; undo_available?: UndoAvailability; irreversible_count?: number; confirmed_action_count?: number; total_reverted_count?: number; remaining_count?: number };
export type SaveTurn = { userId: string; clientCaptureId: string; previousClientCaptureId?: string; question: string; answer?: string; createdAt: string; actions: CaptureAction[]; searchUsed?: boolean; searchSourceCount?: number; fingerprint?: string; responseJson?: string };
