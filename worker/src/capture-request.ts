import type { Context } from "hono";
import type { Env, AppVariables } from "./types/env";
import type { AgentInput } from "./types/gemini";

type App = { Bindings: Env; Variables: AppVariables };
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type ParsedCapture = {
  ok: true;
  recordedAt: string;
  timezone: string;
  captureId: string;
  previousCaptureId: string | undefined;
  input: AgentInput | undefined;
  audio: File | undefined;
};

/** Validate a capture without reading audio before the caller acquires its local guard. */
export async function parseCaptureRequest(
  c: Context<App>,
): Promise<ParsedCapture | { ok: false; response: Response }> {
  const invalid = () => c.json({ error: "invalid_request", display_summary: "Invalid request" }, 400);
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
    } else return { ok: false, response: invalid() };
  } catch {
    return { ok: false, response: invalid() };
  }
  if (!data || typeof data !== "object") return { ok: false, response: invalid() };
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
    return { ok: false, response: invalid() };
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    return { ok: false, response: invalid() };
  }
  let input: AgentInput | undefined;
  if (contentType === "application/json") {
    if (typeof data.transcript !== "string") return { ok: false, response: invalid() };
    if (!data.transcript.trim()) {
      return {
        ok: false,
        response: c.json({ error: "empty_transcript", display_summary: "No speech detected" }, 400),
      };
    }
    input = {
      kind: "text",
      transcript: data.transcript,
      recordedAt: recorded_at,
      timezone,
    };
  } else {
    const audio = data.audio;
    if (!(audio instanceof File)) return { ok: false, response: invalid() };
    if (audio.size > 2 * 1024 * 1024) {
      return {
        ok: false,
        response: c.json({ error: "payload_too_large", display_summary: "Audio too large" }, 413),
      };
    }
    if (
      !audio.size ||
      !["audio/mp4", "audio/m4a", "audio/aac", "audio/ogg"].includes(audio.type)
    )
      return { ok: false, response: invalid() };
  }
  return {
    ok: true,
    recordedAt: recorded_at,
    timezone,
    captureId: client_capture_id,
    previousCaptureId: previous_client_capture_id as string | undefined,
    input,
    audio: contentType === "application/json" ? undefined : data.audio as File,
  };
}
