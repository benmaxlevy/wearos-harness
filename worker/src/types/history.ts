import type { CaptureAction, CaptureOutcome, UndoAvailability } from './capture';
import type { DynamicMcpExecutionSummary } from './integrations';

export type TokenUsageSummary = {
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  turn_count: number;
  input_turn_count: number;
  output_turn_count: number;
};

export type ConversationRow = {
  conversation_id: string;
  title: string;
  updated_at: string;
};

export type ConversationSummaryRow = ConversationRow & TokenUsageSummary;

export type ConversationSort = 'recent' | 'tokens';

export type HistoryDetailTab = 'transcript' | 'tokens';

export type TokenSeriesFilter = 'all' | 'input' | 'output';

export type RecentConversationCursor = {
  sort: 'recent';
  updated_at: string;
  conversation_id: string;
};

export type TokensConversationCursor = {
  sort: 'tokens';
  total_tokens: number | null;
  updated_at: string;
  conversation_id: string;
};

export type ConversationCursor = RecentConversationCursor | TokensConversationCursor;

export type TurnRow = {
  client_capture_id: string;
  question: string;
  answer: string | null;
  created_at: string;
  actions_json: string;
  search_used: number | null;
  search_source_count: number | null;
  prompt_tokens: number | null;
  output_tokens: number | null;
};

export type HistoryTurn = {
  client_capture_id: string;
  question: string;
  answer: string | null;
  created_at: string;
  actions: CaptureAction[];
  mcp_actions?: DynamicMcpExecutionSummary[];
  search_used?: boolean;
  search_source_count?: number;
  memory_recall_count?: number;
  capture_id?: string;
  error?: string;
  message?: string;
  connection_name?: string;
  tool_name?: string;
  outcome?: CaptureOutcome;
  undo_available?: UndoAvailability;
  irreversible_count?: number;
  confirmed_action_count?: number;
  total_reverted_count?: number;
  remaining_count?: number;
  input_tokens: number | null;
  output_tokens: number | null;
};

export type ConversationDetail = ConversationSummaryRow & {
  turns: HistoryTurn[];
};

export type UsageGroupBy = 'day' | 'week';

export type UsagePresetRange = 7 | 30 | 90;

export type UsageBucket = {
  start: string;
  end: string;
} & TokenUsageSummary;

export type UsageConversationRow = ConversationSummaryRow;

export type UsageResponse = {
  start: string;
  end: string;
  time_zone: string;
  group_by: UsageGroupBy;
  summary: TokenUsageSummary;
  buckets: UsageBucket[];
  conversations?: UsageConversationRow[];
  next_cursor?: string | null;
};

export type SaveTurn = {
  userId: string;
  clientCaptureId: string;
  previousClientCaptureId?: string;
  title?: string;
  question: string;
  answer?: string;
  createdAt: string;
  actions: CaptureAction[];
  searchUsed?: boolean;
  searchSourceCount?: number;
  fingerprint?: string;
  responseJson?: string;
  responseStatus?: number;
  extract?: boolean;
  searchBlockJson?: string;
  leaseToken?: string;
  requireNotStopped?: boolean;
  persistCaptureStateResponse?: boolean;
  expiresAt?: string;
};
