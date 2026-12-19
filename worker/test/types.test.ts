import { expect, test } from "vitest";
import type * as A from "../src/types/auth";
import type * as C from "../src/types/capture";
import type * as G from "../src/types/gemini";

test("auth and capture contracts", () => {
  const token: A.GoogleTokenResponse = { access_token: "a", expires_in: 3600, refresh_token: "r" };
  const request: C.CaptureJsonRequest = { transcript: "t", recorded_at: "r", timezone: "UTC", client_capture_id: "c" };
  const result: C.CaptureResponse = { capture_id: "c", client_capture_id: "c", transcript: "t", actions: [], display_summary: "s", display_subtitle: "s" };
  const health: C.HealthResponse = { status: "ok" };
  expect([token.expires_in, request.transcript, result.actions.length, health.status]).toEqual([3600, "t", 0, "ok"]);
});

test("Gemini and agent variants", () => {
  const audio: G.AgentInput = { kind: "audio", buffer: new ArrayBuffer(0), mimeType: "audio/mp4", recordedAt: "now", timezone: "UTC" };
  const text: G.AgentInput = { kind: "text", transcript: "hello", recordedAt: "now", timezone: "UTC" };
  const parts: G.GeminiPart[] = [
    { text: "thinking", thought: true, thoughtSignature: "sig" },
    { inlineData: { mimeType: audio.mimeType, data: "base64" } },
    { functionCall: { name: "mcp_demo_list_12345678", args: {}, id: "1" } },
    { functionResponse: { name: "mcp_demo_list_12345678", response: { items: [] }, id: "1" } },
  ];
  const request: G.GeminiGenerateRequest = { contents: [{ role: "user", parts }], generationConfig: { temperature: 0.1 } };
  const response: G.GeminiGenerateResponse = { candidates: [{ content: { role: "model", parts } }] };
  const result: G.AgentResult = { status: "ok", transcript: text.transcript, actions: [], display_summary: "done", display_subtitle: "" };
  expect(request.contents[0]?.parts).toHaveLength(4);
  expect(response.candidates?.[0]?.content.role).toBe("model");
  expect(result.status).toBe("ok");
});
