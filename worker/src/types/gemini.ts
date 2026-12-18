import type { CaptureAction } from "./capture";
import type { UndoEntry } from "./sinks";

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
  | { functionResponse: { name: string; response: Record<string, unknown>; id?: string } }
);
export type GeminiContent = { role?: "user" | "model"; parts: GeminiPart[] };
export type GeminiGenerateRequest = {
  contents: GeminiContent[];
  systemInstruction?: GeminiContent;
  tools?: { functionDeclarations: GeminiFunctionDeclaration[] }[];
  generationConfig?: { temperature?: number; responseMimeType?: string };
};
export type GeminiGenerateResponse = { candidates?: { content: GeminiContent; finishReason?: string }[] };
export type AgentStatus = "ok" | "target_not_found" | "ambiguous_target" | "empty_transcript";
export type AgentFinalSummary = {
  status: AgentStatus;
  transcript: string;
  display_summary: string;
  display_subtitle: string;
  answer?: string;
};
export type AgentInput = (
  | { kind: "audio"; buffer: ArrayBuffer; mimeType: string }
  | { kind: "text"; transcript: string }
) & { recordedAt: string; timezone: string; context?: GeminiContent[] };
export type AgentResult = AgentFinalSummary & { actions: CaptureAction[]; undoEntries: UndoEntry[]; failure?: unknown };
