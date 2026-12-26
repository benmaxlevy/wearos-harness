import type { CaptureStreamEvent } from "../types/capture";
import type {
  GeminiContent,
  GeminiGenerateResponse,
  GeminiGroundingMetadata,
  GeminiPart,
  GeminiUsageMetadata,
  StreamGeminiOptions,
} from "../types/gemini";

export type { StreamGeminiOptions };

const DEFAULT_MAX_GEMINI_STREAM_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_GEMINI_FRAME_BYTES = 512 * 1024;

export function formatSseEvent(event: CaptureStreamEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

export class CaptureStoppedError extends Error {
  constructor(message = "Capture stopped") {
    super(message);
    this.name = "CaptureStoppedError";
  }
}

export function isAbortStopped(signal?: AbortSignal | null): boolean {
  return Boolean(signal?.aborted && signal.reason instanceof CaptureStoppedError);
}

/**
 * Combines a caller stop signal with a timeout signal, tagging stop aborts with
 * `CaptureStoppedError` so callers never confuse Stop with an upstream timeout.
 */
export function combineAbortSignals(
  stopSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (!stopSignal) {
    return { signal: timeoutSignal, cleanup: () => {} };
  }
  const controller = new AbortController();
  const abortFromStop = () => {
    if (!controller.signal.aborted) {
      controller.abort(
        stopSignal.reason instanceof CaptureStoppedError
          ? stopSignal.reason
          : new CaptureStoppedError(),
      );
    }
  };
  const abortFromTimeout = () => {
    if (!controller.signal.aborted) {
      controller.abort(timeoutSignal.reason);
    }
  };
  if (stopSignal.aborted) {
    abortFromStop();
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (timeoutSignal.aborted) {
    abortFromTimeout();
    return { signal: controller.signal, cleanup: () => {} };
  }
  stopSignal.addEventListener("abort", abortFromStop, { once: true });
  timeoutSignal.addEventListener("abort", abortFromTimeout, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      stopSignal.removeEventListener("abort", abortFromStop);
      timeoutSignal.removeEventListener("abort", abortFromTimeout);
    },
  };
}

export class UpstreamError extends Error {
  constructor(
    public readonly status: number,
    public readonly service: string,
    public readonly reason?: string,
  ) {
    super(`Upstream ${service} failed with status ${status}`);
    this.name = "UpstreamError";
  }
}

export async function checkedFetch(
  url: string,
  init: RequestInit | undefined,
  service: string,
  transport: typeof fetch = fetch,
): Promise<Response> {
  if (isAbortStopped(init?.signal)) {
    throw new CaptureStoppedError();
  }
  let response: Response;
  try {
    response = await transport(url, init);
  } catch (error) {
    if (isAbortStopped(init?.signal) || error instanceof CaptureStoppedError) {
      throw new CaptureStoppedError();
    }
    throw new UpstreamError(502, service, init?.signal?.reason?.name === "TimeoutError" ? "timeout" : "network_failure");
  }
  if (!response.ok) {
    if (service === "gemini") {
      try {
        const { error } = await response.json() as {
          error?: { status?: string; details?: { reason?: string }[] };
        };
        // Log structured provider codes only, since error messages can contain request data.
        const isCode = (value: unknown): value is string =>
          typeof value === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(value);
        console.warn("[gemini] HTTP error", {
          status: response.status,
          providerStatus: isCode(error?.status) ? error.status : undefined,
          providerReasons: Array.isArray(error?.details)
            ? error.details.map(detail => detail?.reason).filter(isCode)
            : [],
        });
      } catch {
        // Preserve the HTTP error even when the provider returns a non-JSON body.
      }
    }
    throw new UpstreamError(response.status, service, "http_error");
  }
  return response;
}

export async function fetchJson<T>(
  url: string,
  init?: RequestInit,
  service = "upstream",
  transport?: typeof fetch,
): Promise<T> {
  const response = await checkedFetch(url, init, service, transport);
  try {
    return JSON.parse(await response.text()) as T;
  } catch {
    throw new UpstreamError(502, service, init?.signal?.reason?.name === "TimeoutError" ? "timeout" : "invalid_json");
  }
}

export async function fetchOk(
  url: string,
  init?: RequestInit,
  service = "upstream",
): Promise<void> {
  await checkedFetch(url, init, service);
}

export function jsonRequest(body: unknown, token?: string): RequestInit {
  const headers = token ? bearerHeaders(token) : new Headers();
  headers.set("Content-Type", "application/json");
  return { headers, body: JSON.stringify(body) };
}

export function bearerHeaders(token: string): Headers {
  return new Headers({ Authorization: `Bearer ${token}` });
}

type MergedCandidate = {
  content: GeminiContent;
  finishReason?: string;
  groundingMetadata?: GeminiGroundingMetadata;
};

const isTextPart = (part: GeminiPart): part is Extract<GeminiPart, { text: string }> =>
  "text" in part && typeof part.text === "string";

function toGeminiStreamUrl(url: string): string {
  if (url.includes(":streamGenerateContent")) return url;
  try {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith(":generateContent")) {
      parsed.pathname =
        parsed.pathname.slice(0, -":generateContent".length) + ":streamGenerateContent";
      parsed.searchParams.set("alt", "sse");
      return parsed.toString();
    }
  } catch {
    // Keep non-URL strings untouched.
  }
  return url;
}

function mergeGroundingMetadata(
  target: GeminiGroundingMetadata | undefined,
  incoming: GeminiGroundingMetadata | undefined,
): GeminiGroundingMetadata | undefined {
  if (!incoming) return target;
  if (!target) {
    return {
      ...(incoming.webSearchQueries ? { webSearchQueries: [...incoming.webSearchQueries] } : {}),
      ...(incoming.searchEntryPoint ? { searchEntryPoint: incoming.searchEntryPoint } : {}),
      ...(incoming.groundingChunks ? { groundingChunks: [...incoming.groundingChunks] } : {}),
      ...(incoming.groundingSupports ? { groundingSupports: [...incoming.groundingSupports] } : {}),
    };
  }
  const webSearchQueries =
    target.webSearchQueries || incoming.webSearchQueries
      ? [...new Set([...(target.webSearchQueries ?? []), ...(incoming.webSearchQueries ?? [])])]
      : undefined;
  const searchEntryPoint = incoming.searchEntryPoint?.renderedContent?.trim()
    ? incoming.searchEntryPoint
    : (target.searchEntryPoint?.renderedContent?.trim()
        ? target.searchEntryPoint
        : (target.searchEntryPoint ?? incoming.searchEntryPoint));
  const groundingChunks =
    target.groundingChunks || incoming.groundingChunks
      ? [...(target.groundingChunks ?? []), ...(incoming.groundingChunks ?? [])]
      : undefined;
  const groundingSupports =
    target.groundingSupports || incoming.groundingSupports
      ? [...(target.groundingSupports ?? []), ...(incoming.groundingSupports ?? [])]
      : undefined;
  return {
    ...(webSearchQueries ? { webSearchQueries } : {}),
    ...(searchEntryPoint ? { searchEntryPoint } : {}),
    ...(groundingChunks ? { groundingChunks } : {}),
    ...(groundingSupports ? { groundingSupports } : {}),
  };
}

export function isValidTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function normalizeGeminiUsageMetadata(usage: unknown): GeminiUsageMetadata | undefined {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const raw = usage as { promptTokenCount?: unknown; candidatesTokenCount?: unknown };
  const promptTokenCount = isValidTokenCount(raw.promptTokenCount)
    ? (raw.promptTokenCount === 0 ? 0 : raw.promptTokenCount)
    : undefined;
  const candidatesTokenCount = isValidTokenCount(raw.candidatesTokenCount)
    ? (raw.candidatesTokenCount === 0 ? 0 : raw.candidatesTokenCount)
    : undefined;
  if (promptTokenCount === undefined && candidatesTokenCount === undefined) return undefined;
  return {
    ...(promptTokenCount !== undefined ? { promptTokenCount } : {}),
    ...(candidatesTokenCount !== undefined ? { candidatesTokenCount } : {}),
  };
}

function mergeTokenUsage(target: GeminiUsageMetadata, incoming: unknown): void {
  const normalized = normalizeGeminiUsageMetadata(incoming);
  if (!normalized) return;
  if (normalized.promptTokenCount !== undefined) {
    target.promptTokenCount =
      target.promptTokenCount === undefined
        ? normalized.promptTokenCount
        : Math.max(target.promptTokenCount, normalized.promptTokenCount);
  }
  if (normalized.candidatesTokenCount !== undefined) {
    target.candidatesTokenCount =
      target.candidatesTokenCount === undefined
        ? normalized.candidatesTokenCount
        : Math.max(target.candidatesTokenCount, normalized.candidatesTokenCount);
  }
}

function mergeGeminiChunk(
  candidates: MergedCandidate[],
  tokenUsage: GeminiUsageMetadata,
  chunk: GeminiGenerateResponse,
  onTextDelta?: (text: string) => void,
  signal?: AbortSignal | null,
): void {
  mergeTokenUsage(tokenUsage, chunk.usageMetadata);
  if (!Array.isArray(chunk.candidates)) return;

  for (let i = 0; i < chunk.candidates.length; i++) {
    if (isAbortStopped(signal)) throw new CaptureStoppedError();
    const incoming = chunk.candidates[i];
    if (!incoming || typeof incoming !== "object") continue;

    let target = candidates[i];
    if (!target) {
      target = { content: { parts: [] } };
      candidates[i] = target;
    }
    if (incoming.finishReason !== undefined) {
      target.finishReason = incoming.finishReason;
    }
    if (incoming.groundingMetadata) {
      target.groundingMetadata = mergeGroundingMetadata(
        target.groundingMetadata,
        incoming.groundingMetadata,
      );
    }
    if (incoming.content?.role !== undefined) {
      target.content.role = incoming.content.role;
    }
    const parts = incoming.content?.parts;
    if (!Array.isArray(parts)) continue;

    for (const part of parts) {
      if (isAbortStopped(signal)) throw new CaptureStoppedError();
      if (!part || typeof part !== "object") continue;
      if (isTextPart(part)) {
        if (i === 0 && part.thought !== true && part.text.length > 0) {
          if (isAbortStopped(signal)) throw new CaptureStoppedError();
          onTextDelta?.(part.text);
        }
        const prev = target.content.parts[target.content.parts.length - 1];
        if (
          prev &&
          isTextPart(prev) &&
          Boolean(prev.thought) === Boolean(part.thought) &&
          !prev.thoughtSignature
        ) {
          prev.text += part.text;
          if (part.thoughtSignature !== undefined) {
            prev.thoughtSignature = part.thoughtSignature;
          }
        } else {
          target.content.parts.push({ ...part });
        }
      } else {
        target.content.parts.push(part);
      }
    }
  }
}

export async function streamGeminiGenerateContent(
  url: string,
  init?: RequestInit,
  options: StreamGeminiOptions = {},
): Promise<GeminiGenerateResponse> {
  const signal = init?.signal;
  if (isAbortStopped(signal)) {
    throw new CaptureStoppedError();
  }
  const maxStreamBytes = options.maxStreamBytes ?? DEFAULT_MAX_GEMINI_STREAM_BYTES;
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_GEMINI_FRAME_BYTES;
  const response = await checkedFetch(toGeminiStreamUrl(url), init, "gemini", options.transport);
  if (isAbortStopped(signal)) {
    await response.body?.cancel().catch(() => {});
    throw new CaptureStoppedError();
  }
  if (!response.body) {
    throw new UpstreamError(502, "gemini", "missing_body");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const encoder = new TextEncoder();
  const candidates: MergedCandidate[] = [];
  const tokenUsage: GeminiUsageMetadata = {};

  let totalBytes = 0;
  let frameBytes = 0;
  let lineBuffer = "";
  let lineBufferBytes = 0;
  let dataLines: string[] = [];
  let pendingCr = false;
  let doneSentinel = false;
  let streamEnded = false;

  const dispatchFrame = () => {
    if (isAbortStopped(signal)) throw new CaptureStoppedError();
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n");
    dataLines = [];
    frameBytes = 0;
    if (payload === "[DONE]" || payload.trim() === "[DONE]") {
      doneSentinel = true;
      return;
    }
    let chunk: unknown;
    try {
      chunk = JSON.parse(payload);
    } catch {
      throw new UpstreamError(502, "gemini", "invalid_json");
    }
    if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) {
      throw new UpstreamError(502, "gemini", "invalid_json");
    }
    mergeGeminiChunk(
      candidates,
      tokenUsage,
      chunk as GeminiGenerateResponse,
      options.onTextDelta,
      signal,
    );
  };

  const handleLine = (line: string, lineBytes: number) => {
    if (doneSentinel) return;
    if (line === "") {
      dispatchFrame();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      // Prefix before `value` is ASCII ("data", optional ":", optional " "), so code units equal UTF-8 bytes.
      const valueBytes = lineBytes - (line.length - value.length);
      frameBytes += valueBytes + 1;
      if (frameBytes > maxFrameBytes) {
        throw new UpstreamError(502, "gemini", "frame_too_large");
      }
      dataLines.push(value);
    }
  };

  const feedText = (text: string) => {
    let start = 0;
    if (pendingCr) {
      pendingCr = false;
      if (text.length > 0 && text[0] === "\n") {
        start = 1;
      }
    }
    while (start < text.length && !doneSentinel) {
      let breakIndex = -1;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (ch === "\r" || ch === "\n") {
          breakIndex = i;
          break;
        }
      }
      if (breakIndex === -1) {
        const segment = text.slice(start);
        lineBuffer += segment;
        if (segment.length > 0) {
          lineBufferBytes += encoder.encode(segment).byteLength;
        }
        if (lineBufferBytes + frameBytes > maxFrameBytes) {
          throw new UpstreamError(502, "gemini", "frame_too_large");
        }
        return;
      }
      const segment = text.slice(start, breakIndex);
      const line = lineBuffer + segment;
      const lineBytes = lineBufferBytes + (segment.length > 0 ? encoder.encode(segment).byteLength : 0);
      if (lineBytes + frameBytes > maxFrameBytes) {
        throw new UpstreamError(502, "gemini", "frame_too_large");
      }
      lineBuffer = "";
      lineBufferBytes = 0;
      handleLine(line, lineBytes);
      if (text[breakIndex] === "\r") {
        if (breakIndex + 1 >= text.length) {
          pendingCr = true;
          start = text.length;
        } else if (text[breakIndex + 1] === "\n") {
          start = breakIndex + 2;
        } else {
          start = breakIndex + 1;
        }
      } else {
        start = breakIndex + 1;
      }
    }
  };

  const readWithAbort = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (isAbortStopped(signal)) throw new CaptureStoppedError();
    if (!signal) return reader.read();
    return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
      const onAbort = () => {
        if (isAbortStopped(signal)) {
          reject(new CaptureStoppedError());
        } else {
          reject(
            new UpstreamError(
              502,
              "gemini",
              signal.reason?.name === "TimeoutError" ? "timeout" : "network_failure",
            ),
          );
        }
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      reader.read().then(
        (result) => {
          signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  };

  try {
    while (!doneSentinel) {
      if (isAbortStopped(signal)) throw new CaptureStoppedError();
      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await readWithAbort();
      } catch (error) {
        if (error instanceof CaptureStoppedError || isAbortStopped(signal)) {
          throw new CaptureStoppedError();
        }
        if (error instanceof UpstreamError) {
          throw error;
        }
        throw new UpstreamError(
          502,
          "gemini",
          signal?.reason?.name === "TimeoutError" ? "timeout" : "network_failure",
        );
      }
      if (isAbortStopped(signal)) throw new CaptureStoppedError();
      if (readResult.done) {
        streamEnded = true;
        break;
      }
      totalBytes += readResult.value.byteLength;
      if (totalBytes > maxStreamBytes) {
        throw new UpstreamError(502, "gemini", "stream_too_large");
      }
      feedText(decoder.decode(readResult.value, { stream: true }));
    }

    if (isAbortStopped(signal)) throw new CaptureStoppedError();
    if (!doneSentinel) {
      const tail = decoder.decode();
      if (tail.length > 0) feedText(tail);
      if (!doneSentinel && lineBuffer.length > 0) {
        const line = lineBuffer;
        const lineBytes = lineBufferBytes;
        lineBuffer = "";
        lineBufferBytes = 0;
        handleLine(line, lineBytes);
      }
      if (!doneSentinel) dispatchFrame();
    }
  } finally {
    if (!streamEnded) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }

  const hasUsage =
    tokenUsage.promptTokenCount !== undefined ||
    tokenUsage.candidatesTokenCount !== undefined;
  return {
    ...(candidates.length ? { candidates } : {}),
    ...(hasUsage ? { usageMetadata: tokenUsage } : {}),
  };
}
