import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaptureResponse, CaptureStreamEvent } from "../src/types/capture";
import type { DynamicMcpApprovalPrompt } from "../src/types/integrations";
import {
  formatSseEvent,
  normalizeGeminiUsageMetadata,
  streamGeminiGenerateContent,
  UpstreamError,
} from "../src/utils/http";
import {
  createStreamingJsonExtractor,
  type StreamingJsonCandidate,
} from "../src/utils/streamingJson";

afterEach(() => vi.unstubAllGlobals());

function sseStreamFromChunks(chunks: string[], byteChunkSize?: number): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (byteChunkSize && byteChunkSize > 0) {
        const bytes = encoder.encode(chunks.join(""));
        for (let i = 0; i < bytes.byteLength; i += byteChunkSize) {
          controller.enqueue(bytes.slice(i, i + byteChunkSize));
        }
      } else {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
      }
      controller.close();
    },
  });
}

function parseFrame(frame: string): { event: string; data: unknown } {
  expect(frame.endsWith("\n\n")).toBe(true);
  const body = frame.slice(0, -2);
  const lines = body.split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[0]?.startsWith("event: ")).toBe(true);
  expect(lines[1]?.startsWith("data: ")).toBe(true);
  return {
    event: lines[0]!.slice("event: ".length),
    data: JSON.parse(lines[1]!.slice("data: ".length)),
  };
}

function feedByChunks(
  extractor: ReturnType<typeof createStreamingJsonExtractor>,
  chunks: string[],
): StreamingJsonCandidate[] {
  const out: StreamingJsonCandidate[] = [];
  for (const chunk of chunks) {
    out.push(...extractor.push(chunk));
  }
  out.push(...extractor.finish());
  return out;
}

describe("formatSseEvent", () => {
  it("formats all 6 capture stream events as single-line UTF-8 SSE frames", () => {
    const prompt: DynamicMcpApprovalPrompt = {
      id: "11111111-1111-4111-8111-111111111111",
      kind: "mcp_tool",
      source: "local_permission",
      service: "google-calendar",
      connection_id: "conn-1",
      connection_name: "Calendar",
      tool: "create_event",
      action_label: "Create event",
      message: "Allow event creation?",
      question: "Allow?",
      arguments_preview: '{"title":"Lunch"}',
      redacted_arguments: { title: "Lunch" },
      allow_once: true,
    };
    const capture: CaptureResponse = {
      capture_id: "cap-1",
      client_capture_id: "client-1",
      transcript: "What time is lunch?",
      actions: [],
      outcome: "answer",
      answer: "Lunch is at noon.",
      display_summary: "Lunch is at noon",
      display_subtitle: "Calendar",
    };

    const events: CaptureStreamEvent[] = [
      { type: "stage", data: { stage: "loading_tools", label: "Loading Calendar..." } },
      { type: "transcript", data: { text: "What time is lunch?" } },
      { type: "answer_delta", data: { text: "Lunch is\nsoon " } },
      { type: "result", data: capture },
      {
        type: "approval_required",
        data: {
          error: "approval_required",
          display_summary: "Calendar approval needed",
          approval: prompt,
          capture_id: "cap-1",
          actions: [],
          undo_available: "unavailable",
        },
      },
      {
        type: "error",
        data: {
          status: 502,
          body: { error: "upstream_error", display_summary: "Upstream error" },
        },
      },
    ];

    for (const event of events) {
      const frame = formatSseEvent(event);
      const parsed = parseFrame(frame);
      expect(parsed.event).toBe(event.type);
      expect(parsed.data).toEqual(event.data);
      expect("type" in (parsed.data as Record<string, unknown>)).toBe(false);
    }
  });
});

describe("createStreamingJsonExtractor", () => {
  it("emits transcript as soon as transcript closes and streams answer_delta chunks", () => {
    const extractor = createStreamingJsonExtractor();
    const beforeAnswer = extractor.push(
      '  {\n  "status": "ok",\n  "transcript": "What time is lunch?"',
    );
    expect(beforeAnswer).toEqual([{ type: "transcript", data: { text: "What time is lunch?" } }]);

    const rest = feedByChunks(extractor, [
      ', "display_summary": "Lunch time", "display_subtitle": "Today", "answer": "Lunch ',
      'is at 12:00.\\nSee you ',
      'then!" }',
    ]);
    expect(rest.every((event) => event.type === "answer_delta")).toBe(true);
    expect(rest.map((event) => event.data.text).join("")).toBe("Lunch is at 12:00.\nSee you then!");
    expect(extractor.status).toBe("done");
    expect(extractor.failed).toBe(false);
  });

  it("handles 1-char splits across all JSON escapes and unicode escapes", () => {
    const expectedAnswer = 'quote:" slash:\\ fwd:/ bs:\b ff:\f nl:\n cr:\r tab:\t accented:é';
    const json = JSON.stringify({
      status: "ok",
      transcript: "test\n\"quotes\"",
      display_summary: "ok",
      display_subtitle: "sub",
      answer: expectedAnswer,
    }).replace("é", "\\u00e9");

    const extractor = createStreamingJsonExtractor();
    const events = feedByChunks(extractor, [...json]);
    const transcript = events.find((e) => e.type === "transcript");
    const answer = events
      .filter((e) => e.type === "answer_delta")
      .map((e) => e.data.text)
      .join("");

    expect(transcript).toEqual({ type: "transcript", data: { text: 'test\n"quotes"' } });
    expect(answer).toBe(expectedAnswer);
    expect(extractor.status).toBe("done");
  });

  it("does not emit lone high surrogates for escaped or literal pairs split across chunks", () => {
    const escapedExtractor = createStreamingJsonExtractor();
    const escapedEvents = feedByChunks(escapedExtractor, [
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"Hi \\uD8',
      "3D",
      "\\",
      "uDE",
      '00!"}',
    ]);
    for (const event of escapedEvents) {
      if (event.type === "answer_delta") {
        expect(event.data.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
        expect(event.data.text).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      }
    }
    expect(
      escapedEvents
        .filter((e) => e.type === "answer_delta")
        .map((e) => e.data.text)
        .join(""),
    ).toBe("Hi 😀!");

    const emoji = "😀";
    const literalExtractor = createStreamingJsonExtractor();
    const literalEvents = feedByChunks(literalExtractor, [
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"Go ',
      emoji.slice(0, 1),
      emoji.slice(1),
      '"}',
    ]);
    expect(
      literalEvents
        .filter((e) => e.type === "answer_delta")
        .map((e) => e.data.text)
        .join(""),
    ).toBe("Go 😀");
  });

  it("emits transcript and answer_delta in order when both happen in one chunk", () => {
    const extractor = createStreamingJsonExtractor();
    const events = extractor.push(
      '{"status":"ok","transcript":"hey","display_summary":"s","display_subtitle":"d","answer":"  lead  "}',
    );
    expect(events).toEqual([
      { type: "transcript", data: { text: "hey" } },
      { type: "answer_delta", data: { text: "  lead  " } },
    ]);
  });

  it("succeeds cleanly when answer is omitted", () => {
    const extractor = createStreamingJsonExtractor();
    const events = feedByChunks(extractor, [
      '{"status":"ok","transcript":"Add milk","display_summary":"Added milk","display_subtitle":"Tasks"}',
    ]);
    expect(events).toEqual([{ type: "transcript", data: { text: "Add milk" } }]);
    expect(extractor.status).toBe("done");
    expect(extractor.failed).toBe(false);
  });

  it("handles omitted optional keys like display_subtitle while rejecting duplicate and out-of-order keys", () => {
    const omittedSubtitle = createStreamingJsonExtractor();
    const omittedEvents = feedByChunks(omittedSubtitle, [
      '{"status":"ok","transcript":"Hi","display_summary":"Done","answer":"Hello"}',
    ]);
    expect(omittedEvents).toEqual([
      { type: "transcript", data: { text: "Hi" } },
      { type: "answer_delta", data: { text: "Hello" } },
    ]);
    expect(omittedSubtitle.status).toBe("done");
    expect(omittedSubtitle.failed).toBe(false);

    const duplicateKey = createStreamingJsonExtractor();
    const duplicateEvents = feedByChunks(duplicateKey, [
      '{"status":"ok","transcript":"Hi","transcript":"Second","answer":"No"}',
    ]);
    expect(duplicateEvents).toEqual([{ type: "transcript", data: { text: "Hi" } }]);
    expect(duplicateKey.status).toBe("unsupported");
    expect(duplicateKey.failed).toBe(true);

    const outOfOrderAfterValidPrefix = createStreamingJsonExtractor();
    const outOfOrderEvents = feedByChunks(outOfOrderAfterValidPrefix, [
      '{"status":"ok","transcript":"Hi","display_subtitle":"Sub","display_summary":"Sum","answer":"No"}',
    ]);
    expect(outOfOrderEvents).toEqual([{ type: "transcript", data: { text: "Hi" } }]);
    expect(outOfOrderAfterValidPrefix.status).toBe("unsupported");
    expect(outOfOrderAfterValidPrefix.failed).toBe(true);
  });

  it("stops silently without throwing on unexpected key order, extra keys, or prose/fences", () => {
    const cases = [
      '{"transcript":"hi","status":"ok","display_summary":"s","display_subtitle":"d","answer":"a"}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","extra":"x"}',
      '```json\n{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a"}\n```',
      'Sure! {"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a"}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":null}',
    ];

    for (const input of cases) {
      const extractor = createStreamingJsonExtractor();
      expect(() => feedByChunks(extractor, [input])).not.toThrow();
      expect(extractor.status).toBe("unsupported");
      expect(extractor.failed).toBe(true);
    }
  });

  it("stops silently without throwing on malformed JSON", () => {
    const malformed = [
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"bad\\x"}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"\\u123Z"}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"\\uD83D"}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"\\uD83D\\n"}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"raw\nnewline"}',
      '{"status":"ok","transcript":"unterminated',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d"} trailing',
    ];

    for (const input of malformed) {
      const extractor = createStreamingJsonExtractor();
      expect(() => feedByChunks(extractor, [input])).not.toThrow();
      expect(extractor.status).toBe("malformed");
      expect(extractor.failed).toBe(true);
    }
  });

  it("stops silently when internal buffer or total input exceeds bounds", () => {
    const transcriptOverflow = createStreamingJsonExtractor({ maxBufferChars: 32 });
    const transcriptEvents = feedByChunks(transcriptOverflow, [
      '{"status":"ok","transcript":"',
      "x".repeat(40),
      '","display_summary":"s","display_subtitle":"d"}',
    ]);
    expect(transcriptEvents).toEqual([]);
    expect(transcriptOverflow.overflowed).toBe(true);
    expect(transcriptOverflow.failed).toBe(true);

    const totalOverflow = createStreamingJsonExtractor({ maxTotalChars: 40 });
    const totalEvents = feedByChunks(totalOverflow, [
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"hello"}',
    ]);
    expect(totalEvents).toEqual([{ type: "transcript", data: { text: "hi" } }]);
    expect(totalOverflow.overflowed).toBe(true);
    expect(totalOverflow.failed).toBe(true);
  });

  it("accepts optional trailing numeric source_count across chunk boundaries without emitting a count event", () => {
    for (const literal of ["3", "0", "50", "51", "-1", "-0", "1.5", "1e2", "1E+2", "1e-2", "1e999", "9007199254740992"]) {
      const json = `{"status":"ok","transcript":"Check news","display_summary":"News","display_subtitle":"","answer":"Summary here.", "source_count" : ${literal} }`;
      const extractor = createStreamingJsonExtractor();
      const events = feedByChunks(extractor, [...json]);
      expect(events.filter((e) => e.type === "transcript"), literal).toEqual([
        { type: "transcript", data: { text: "Check news" } },
      ]);
      expect(
        events
          .filter((e) => e.type === "answer_delta")
          .map((e) => e.data.text)
          .join(""),
        literal,
      ).toBe("Summary here.");
      expect(events.every((e) => e.type === "transcript" || e.type === "answer_delta"), literal).toBe(true);
      expect(extractor.status, literal).toBe("done");
      expect(extractor.failed, literal).toBe(false);
    }

    const withoutAnswer = createStreamingJsonExtractor();
    const noAnswerEvents = feedByChunks(withoutAnswer, [
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","source_count":',
      "4",
      "}",
    ]);
    expect(noAnswerEvents).toEqual([{ type: "transcript", data: { text: "hi" } }]);
    expect(withoutAnswer.status).toBe("done");
    expect(withoutAnswer.failed).toBe(false);
  });

  it("accepts non-numeric source_count values across chunk boundaries", () => {
    for (const value of ["3", null, true, false, { nested: [1, { text: "} ," }] }, [null, { x: [1, 2] }]]) {
      const json = JSON.stringify({ status: "ok", transcript: "hi", answer: "hello", source_count: value });
      const extractor = createStreamingJsonExtractor();
      const events = feedByChunks(extractor, [...json]);
      expect(extractor.status, json).toBe("done");
      expect(events.filter((e) => e.type === "transcript")).toEqual([{ type: "transcript", data: { text: "hi" } }]);
      expect(events.filter((e) => e.type === "answer_delta").map((e) => e.data.text).join("")).toBe("hello");
    }
  });

  it("limits ignored source_count values and rejects extra fields or malformed JSON", () => {
    const prefix = '{"answer":"hello","source_count":';
    for (const tail of ['null,"extra":true}', 'null,"source_count":2}', 'NaN}', 'Infinity}', 'true', '{"x":1}', '[1,]}']) {
      const extractor = createStreamingJsonExtractor();
      feedByChunks(extractor, [prefix, tail]);
      expect(extractor.status, tail).toBe("malformed");
    }
    const bounded = createStreamingJsonExtractor({ maxBufferChars: 32 });
    feedByChunks(bounded, [prefix, '"', "x".repeat(40), '"}']);
    expect(bounded.overflowed).toBe(true);
  });

  it("rejects malformed numeric source_count values and preserves unsupported fallback for extra fields", () => {
    const malformed = [
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":01}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":-}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":1.}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":1e}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":1e+}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":1 2}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":- 1}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":1. 2}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":1e 2}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":1e+ 2}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":0 1}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":12',
    ];
    for (const input of malformed) {
      const extractor = createStreamingJsonExtractor();
      feedByChunks(extractor, [input]);
      expect(extractor.status, input).toBe("malformed");
      expect(extractor.failed, input).toBe(true);
    }

    const unsupported = [
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":3,"extra":"x"}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":3,"source_count":4}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","source_count":3,"answer":"a"}',
      '{"status":"ok","transcript":"hi","display_summary":"s","display_subtitle":"d","answer":"a","source_count":3,}',
    ];
    for (const input of unsupported) {
      const extractor = createStreamingJsonExtractor();
      feedByChunks(extractor, [input]);
      expect(extractor.status, input).toBe("unsupported");
      expect(extractor.failed, input).toBe(true);
    }
  });
});

describe("streamGeminiGenerateContent", () => {
  it("converts :generateContent URLs, parses split UTF-8 bytes, CRLF, comments, multi-line data, and [DONE]", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        sseStreamFromChunks(
          [
            ": keepalive\r\n\r\n",
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hello "}]}}],"usageMetadata":{"promptTokenCount":12}}\r\n\r\n',
            "data: {\r\n",
            'data: "candidates":[{"content":{"parts":[{"text":"😀!"}]},"finishReason":"STOP"}],\r\n',
            'data: "usageMetadata":{"promptTokenCount":25}\r\n',
            "data: }\r\n\r\n",
            "data: [DONE]\r\n\r\n",
            "data: {not parsed after done\r\n\r\n",
          ],
          3,
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const deltas: string[] = [];
    const result = await streamGeminiGenerateContent(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent",
      { method: "POST", body: "{}" },
      { onTextDelta: (text) => deltas.push(text) },
    );

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-test:streamGenerateContent?alt=sse",
    );
    expect(deltas).toEqual(["Hello ", "😀!"]);
    expect(result).toEqual({
      candidates: [
        {
          content: { role: "model", parts: [{ text: "Hello 😀!" }] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 25 },
    });
  });

  it("dispatches a final frame at EOF even without a trailing blank line", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          sseStreamFromChunks([
            'data: {"candidates":[{"content":{"parts":[{"text":"done"}]},"finishReason":"STOP"}]}',
          ]),
        ),
      ),
    );
    const result = await streamGeminiGenerateContent(
      "https://example.test/v1beta/models/m:streamGenerateContent?alt=sse",
    );
    expect(result.candidates?.[0]?.content.parts).toEqual([{ text: "done" }]);
    expect(result.candidates?.[0]?.finishReason).toBe("STOP");
  });

  it("preserves thought parts without emitting them as deltas and merges functionCall parts cleanly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          sseStreamFromChunks([
            'data: {"candidates":[{"content":{"parts":[{"text":"plan","thought":true}]}}]}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"ing","thought":true,"thoughtSignature":"sig-t"}]}}]}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"Sure"},{"functionCall":{"name":"load_tools","args":{"names":["a"]},"id":"c1"},"thoughtSignature":"sig-1"}]}}]}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_events","args":{"day":"today"},"id":"c2"}}]},"finishReason":"STOP"}]}\n\n',
          ]),
        ),
      ),
    );

    const deltas: string[] = [];
    const result = await streamGeminiGenerateContent(
      "https://example.test/stream",
      {},
      { onTextDelta: (text) => deltas.push(text) },
    );

    expect(deltas).toEqual(["Sure"]);
    expect(result.candidates?.[0]?.content.parts).toEqual([
      { text: "planing", thought: true, thoughtSignature: "sig-t" },
      { text: "Sure" },
      { functionCall: { name: "load_tools", args: { names: ["a"] }, id: "c1" }, thoughtSignature: "sig-1" },
      { functionCall: { name: "get_events", args: { day: "today" }, id: "c2" } },
    ]);
    expect(result.candidates?.[0]?.finishReason).toBe("STOP");
  });

  it("preserves UpstreamError classification for non-2xx, fetch timeout/network, and stream read failures", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { status: "RESOURCE_EXHAUSTED", details: [{ reason: "RATE_LIMIT_EXCEEDED" }] },
          }),
          { status: 429 },
        ),
      ),
    );
    await expect(streamGeminiGenerateContent("https://example.test/stream")).rejects.toMatchObject({
      status: 429,
      service: "gemini",
      reason: "http_error",
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();

    const timeoutController = new AbortController();
    timeoutController.abort(new DOMException("Timed out", "TimeoutError"));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(timeoutController.signal.reason));
    await expect(
      streamGeminiGenerateContent("https://example.test/stream", {
        signal: timeoutController.signal,
      }),
    ).rejects.toMatchObject({ status: 502, service: "gemini", reason: "timeout" });

    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("socket reset")));
    await expect(streamGeminiGenerateContent("https://example.test/stream")).rejects.toMatchObject({
      status: 502,
      service: "gemini",
      reason: "network_failure",
    });

    const failingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(timeoutController.signal.reason);
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(failingStream)));
    await expect(
      streamGeminiGenerateContent("https://example.test/stream", {
        signal: timeoutController.signal,
      }),
    ).rejects.toMatchObject({ status: 502, service: "gemini", reason: "timeout" });
  });

  it("rejects malformed JSON chunks, missing body, and frame/stream size overflows", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response(sseStreamFromChunks(["data: {bad\n\n"]))),
    );
    await expect(streamGeminiGenerateContent("https://example.test/stream")).rejects.toBeInstanceOf(
      UpstreamError,
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response(null, { status: 200 })),
    );
    await expect(streamGeminiGenerateContent("https://example.test/stream")).rejects.toMatchObject({
      status: 502,
      service: "gemini",
      reason: "missing_body",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(sseStreamFromChunks([`data: {"x":"${"a".repeat(64)}"}\n\n`])),
      ),
    );
    await expect(
      streamGeminiGenerateContent("https://example.test/stream", {}, { maxFrameBytes: 32 }),
    ).rejects.toMatchObject({ status: 502, service: "gemini", reason: "frame_too_large" });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(sseStreamFromChunks([`data: {"x":"${"a".repeat(64)}"}\n\n`])),
      ),
    );
    await expect(
      streamGeminiGenerateContent("https://example.test/stream", {}, { maxStreamBytes: 32 }),
    ).rejects.toMatchObject({ status: 502, service: "gemini", reason: "stream_too_large" });
  });

  it("retains max valid cumulative promptTokenCount and candidatesTokenCount independently across chunks", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          sseStreamFromChunks([
            'data: {"candidates":[{"content":{"parts":[{"text":"A"}]}}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":0}}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"B"}]}}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":5}}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"C"}]}}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":-1}}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"D"}]}}],"usageMetadata":{"promptTokenCount":1.5,"candidatesTokenCount":12}}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"E"}]}}],"usageMetadata":{"promptTokenCount":"99","candidatesTokenCount":9007199254740992}}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"F"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":12}}\n\n',
          ]),
        ),
      ),
    );
    const result = await streamGeminiGenerateContent("https://example.test/stream");
    expect(result.usageMetadata).toEqual({
      promptTokenCount: 20,
      candidatesTokenCount: 12,
    });
  });

  it("preserves explicit zero usage counts and omits usageMetadata when all fields are invalid", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          sseStreamFromChunks([
            'data: {"candidates":[{"content":{"parts":[{"text":"zero"}]},"finishReason":"STOP"}],"usageMetadata":{"candidatesTokenCount":0,"promptTokenCount":"bad"}}\n\n',
          ]),
        ),
      ),
    );
    const zeroResult = await streamGeminiGenerateContent("https://example.test/stream");
    expect(zeroResult.usageMetadata).toEqual({ candidatesTokenCount: 0 });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          sseStreamFromChunks([
            'data: {"candidates":[{"content":{"parts":[{"text":"bad"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":-3,"candidatesTokenCount":2.7}}\n\n',
          ]),
        ),
      ),
    );
    const invalidResult = await streamGeminiGenerateContent("https://example.test/stream");
    expect("usageMetadata" in invalidResult).toBe(false);

    const negZero = normalizeGeminiUsageMetadata({ promptTokenCount: -0, candidatesTokenCount: -0 });
    expect(Object.is(negZero?.promptTokenCount, 0)).toBe(true);
    expect(Object.is(negZero?.candidatesTokenCount, 0)).toBe(true);
  });
});
