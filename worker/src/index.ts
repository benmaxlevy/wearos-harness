import { Hono } from "hono";
import type { Env, AppVariables, ApiErrorResponse } from "./types/env";
import type { AgentInput } from "./types/gemini";
import type { CaptureResponse } from "./types/capture";
import {
  getHealthStatus,
  handleIssueApiKey,
  handleAuthLogin,
  handleAuthCallback,
  requireWatchAuth,
} from "./auth";
import { runCaptureAgent } from "./agent";
import { executeUndo, revertEntries } from "./undo";
import { formatDisplaySummary, formatDisplaySubtitle } from "./utils/format";

const inFlight = new Set<string>();
const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
app.onError((_error, c) => {
  const response: ApiErrorResponse = {
    error: "upstream_error",
    display_summary: "Upstream error",
  };
  return c.json(response, 502);
});
app.get("/health", async (c) => c.json(await getHealthStatus(c.env)));
app.post("/admin/keys", handleIssueApiKey);
app.get("/auth/login", handleAuthLogin);
app.get("/auth/callback", handleAuthCallback);
app.use("/v1/*", requireWatchAuth);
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
  const { recorded_at, timezone, client_capture_id } = data;
  if (
    typeof recorded_at !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(
      recorded_at,
    ) ||
    !Number.isFinite(Date.parse(recorded_at)) ||
    typeof timezone !== "string" ||
    !timezone ||
    typeof client_capture_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      client_capture_id,
    ) ||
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
    if (cached) return c.json(cached, 200);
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
    const result = await runCaptureAgent(c.env, userId, input);
    if (result.status === "empty_transcript")
      return c.json(
        { error: result.status, display_summary: "No speech detected" },
        400,
      );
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
    const response: CaptureResponse = {
      capture_id: `cap_${crypto.randomUUID()}`,
      client_capture_id,
      transcript: result.transcript,
      actions: result.actions,
      display_summary: formatDisplaySummary(result.display_summary),
      display_subtitle: formatDisplaySubtitle(result.display_subtitle),
    };
    try {
      await c.env.PIPELINE_KV.put(
        `undo:${userId}:${response.capture_id}`,
        JSON.stringify(result.undoEntries),
        { expirationTtl: 86400 },
      );
      await c.env.PIPELINE_KV.put(key, JSON.stringify(response), {
        expirationTtl: 86400,
      });
    } catch (error) {
      try {
        await revertEntries(c.env, userId, result.undoEntries);
      } catch {
        /* Preserve the storage failure. */
      }
      throw error;
    }
    return c.json(response, 201);
  } finally {
    inFlight.delete(key);
  }
});
app.delete("/v1/capture/:capture_id", async (c) => {
  const result = await executeUndo(
    c.env,
    c.get("userId"),
    c.req.param("capture_id"),
  );
  return result
    ? c.json(result, 200)
    : c.json({ error: "not_found", display_summary: "Item not found" }, 404);
});
export { app };
export default { fetch: app.fetch };
