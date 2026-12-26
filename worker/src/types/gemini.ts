import type { CaptureAction, CaptureStreamEvent } from "./capture";
import type {
  DynamicMcpDispatchOptions,
  DynamicMcpExecutionSummary,
  ToolSchemaDiagnostic,
} from "./integrations";

export type GeminiSchema = {
  type: string;
  description?: string;
  properties?: Record<string, GeminiSchema>;
  required?: string[];
  items?: GeminiSchema;
  enum?: string[];
  nullable?: boolean;
};
export type GeminiFunctionDeclaration = { name: string; description: string; parameters: GeminiSchema };
export type GeminiPart = { thoughtSignature?: string; thought?: boolean } & (
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: Record<string, unknown>; id?: string } }
  | { toolCall: Record<string, unknown> }
  | { toolResponse: Record<string, unknown> }
  | { functionResponse: { name: string; response: Record<string, unknown>; id?: string } }
);
export type GeminiContent = { role?: "user" | "model"; parts: GeminiPart[] };
export type GeminiGenerateRequest = {
  contents: GeminiContent[];
  systemInstruction?: GeminiContent;
  tools?: ({ functionDeclarations: GeminiFunctionDeclaration[] } | { googleSearch: Record<string, never> })[];
  toolConfig?: { includeServerSideToolInvocations: boolean };
  generationConfig?: { temperature?: number; responseMimeType?: string };
};
export type GeminiGroundingMetadata = {
  webSearchQueries?: string[];
  searchEntryPoint?: { renderedContent?: string };
  groundingChunks?: { web?: { uri?: string } }[];
  groundingSupports?: unknown[];
};
export type GeminiUsageMetadata = {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
};
export type GeminiGenerateResponse = {
  candidates?: { content: GeminiContent; finishReason?: string; groundingMetadata?: GeminiGroundingMetadata }[];
  usageMetadata?: GeminiUsageMetadata;
};
export type GeminiToolDiscovery = { toolNames: string[]; parts: GeminiPart[] };
export type GeminiJournalTurn = {
  value: GeminiGenerateResponse;
  lazyLoading?: true;
  discovery?: GeminiToolDiscovery;
};
export type AgentStatus = "ok" | "target_not_found" | "ambiguous_target" | "empty_transcript" | "no_integrations" | "stopped";
export type AgentFinalSummary = {
  status: AgentStatus;
  transcript: string;
  display_summary: string;
  display_subtitle: string;
  answer?: string;
  search_used?: boolean;
  search_source_count?: number;
  search_suggestions_html?: string;
  memory_recall_count?: number;
};
export type AgentInput = (
  | { kind: "audio"; buffer: ArrayBuffer; mimeType: string }
  | { kind: "text"; transcript: string }
) & {
  recordedAt: string;
  timezone: string;
  context?: GeminiContent[];
  clientCaptureId?: string;
  mcpDispatchOptions?: DynamicMcpDispatchOptions;
  stopSignal?: AbortSignal;
  checkAdmission?: () => Promise<boolean>;
  onStreamEvent?: (event: CaptureStreamEvent) => void;
};
export type AgentResult = AgentFinalSummary & {
  actions: CaptureAction[];
  mcpActions?: DynamicMcpExecutionSummary[];
  toolSchemaDiagnostics?: ToolSchemaDiagnostic[];
  failure?: unknown;
};

export type StreamGeminiOptions = {
  transport?: typeof fetch;
  onTextDelta?: (text: string) => void;
  maxStreamBytes?: number;
  maxFrameBytes?: number;
};

export type StreamingJsonCandidate =
  | { type: "transcript"; data: { text: string } }
  | { type: "answer_delta"; data: { text: string } };

export type StreamingJsonStatus =
  | "active"
  | "done"
  | "unsupported"
  | "overflowed"
  | "malformed";

export type StreamingJsonExtractorOptions = {
  maxBufferChars?: number;
  maxTranscriptChars?: number;
  maxTotalChars?: number;
};

export type StreamingJsonExtractor = {
  push(chunk: string): StreamingJsonCandidate[];
  finish(): StreamingJsonCandidate[];
  readonly status: StreamingJsonStatus;
  readonly failed: boolean;
  readonly overflowed: boolean;
};
