import type {
  StreamingJsonCandidate,
  StreamingJsonExtractor,
  StreamingJsonExtractorOptions,
  StreamingJsonStatus,
} from "../types/gemini";

export type {
  StreamingJsonCandidate,
  StreamingJsonExtractor,
  StreamingJsonExtractorOptions,
  StreamingJsonStatus,
};

type FieldKey =
  | "status"
  | "transcript"
  | "display_summary"
  | "display_subtitle"
  | "answer"
  | "source_count";

type ParserState =
  | "before_object"
  | "expect_first_key"
  | "expect_next_key"
  | "expect_colon"
  | "expect_value"
  | "in_string"
  | "in_number"
  | "in_source_count_tail"
  | "expect_comma_or_end"
  | "done";

type NumberPhase =
  | "after_minus"
  | "after_zero"
  | "int_digits"
  | "after_dot"
  | "frac_digits"
  | "after_exp"
  | "after_exp_sign"
  | "exp_digits";

type StringTarget = "key" | FieldKey;
type StringMode = "normal" | "escape" | "unicode";

const EXPECTED_KEYS: readonly FieldKey[] = [
  "status",
  "transcript",
  "display_summary",
  "display_subtitle",
  "answer",
  "source_count",
];

const DEFAULT_MAX_BUFFER_CHARS = 65_536;
const DEFAULT_MAX_TRANSCRIPT_CHARS = 16_384;
const DEFAULT_MAX_TOTAL_CHARS = 131_072;

const isJsonWhitespace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\r" || ch === "\n";

const isDigit = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return code >= 0x30 && code <= 0x39;
};

const isNonZeroDigit = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return code >= 0x31 && code <= 0x39;
};

const isHexDigit = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) ||
  (code >= 0x41 && code <= 0x46) ||
  (code >= 0x61 && code <= 0x66);

export function createStreamingJsonExtractor(
  options: StreamingJsonExtractorOptions = {},
): StreamingJsonExtractor {
  const maxBufferChars = Math.max(1, options.maxBufferChars ?? DEFAULT_MAX_BUFFER_CHARS);
  const maxTranscriptChars = Math.max(
    1,
    Math.min(options.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT_CHARS, maxBufferChars),
  );
  const maxTotalChars = Math.max(1, options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS);

  let status: StreamingJsonStatus = "active";
  let state: ParserState = "before_object";
  let numberPhase: NumberPhase = "int_digits";
  let stringTarget: StringTarget = "key";
  let stringMode: StringMode = "normal";
  let keyIndex = 0;
  let totalChars = 0;

  let keyBuffer = "";
  let transcriptBuffer = "";
  let unicodeHex = "";
  let pendingSurrogate: { code: number; escaped: boolean } | null = null;
  let answerDelta = "";
  let sourceCountTail = "";

  const fail = (nextStatus: "unsupported" | "overflowed" | "malformed") => {
    status = nextStatus;
    keyBuffer = "";
    transcriptBuffer = "";
    unicodeHex = "";
    pendingSurrogate = null;
    answerDelta = "";
    sourceCountTail = "";
  };

  const appendStringUnit = (text: string): boolean => {
    switch (stringTarget) {
      case "key":
        if (keyBuffer.length + text.length > maxBufferChars) {
          fail("overflowed");
          return false;
        }
        keyBuffer += text;
        return true;
      case "transcript":
        if (transcriptBuffer.length + text.length > maxTranscriptChars) {
          fail("overflowed");
          return false;
        }
        transcriptBuffer += text;
        return true;
      case "answer":
        answerDelta += text;
        return true;
      default:
        return true;
    }
  };

  const appendCodeUnit = (code: number, escaped: boolean): boolean => {
    if (code >= 0xd800 && code <= 0xdbff) {
      if (pendingSurrogate !== null) {
        fail("malformed");
        return false;
      }
      pendingSurrogate = { code, escaped };
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      if (pendingSurrogate === null || pendingSurrogate.escaped !== escaped) {
        fail("malformed");
        return false;
      }
      const combined = String.fromCharCode(pendingSurrogate.code, code);
      pendingSurrogate = null;
      return appendStringUnit(combined);
    }
    if (pendingSurrogate !== null) {
      fail("malformed");
      return false;
    }
    return appendStringUnit(String.fromCharCode(code));
  };

  const handleStringChar = (ch: string, emitted: StreamingJsonCandidate[]): void => {
    if (stringMode === "unicode") {
      if (!isHexDigit(ch.charCodeAt(0))) {
        fail("malformed");
        return;
      }
      unicodeHex += ch;
      if (unicodeHex.length === 4) {
        const code = Number.parseInt(unicodeHex, 16);
        unicodeHex = "";
        stringMode = "normal";
        appendCodeUnit(code, true);
      }
      return;
    }

    if (stringMode === "escape") {
      if (ch === "u") {
        stringMode = "unicode";
        unicodeHex = "";
        return;
      }
      if (pendingSurrogate !== null) {
        fail("malformed");
        return;
      }
      stringMode = "normal";
      switch (ch) {
        case '"':
          appendStringUnit('"');
          return;
        case "\\":
          appendStringUnit("\\");
          return;
        case "/":
          appendStringUnit("/");
          return;
        case "b":
          appendStringUnit("\b");
          return;
        case "f":
          appendStringUnit("\f");
          return;
        case "n":
          appendStringUnit("\n");
          return;
        case "r":
          appendStringUnit("\r");
          return;
        case "t":
          appendStringUnit("\t");
          return;
        default:
          fail("malformed");
          return;
      }
    }

    if (ch === "\\") {
      if (pendingSurrogate !== null && !pendingSurrogate.escaped) {
        fail("malformed");
        return;
      }
      stringMode = "escape";
      return;
    }

    if (ch === '"') {
      if (pendingSurrogate !== null) {
        fail("malformed");
        return;
      }
      if (stringTarget === "key") {
        const matchedIndex = EXPECTED_KEYS.indexOf(keyBuffer as FieldKey, keyIndex);
        if (matchedIndex === -1) {
          fail("unsupported");
          return;
        }
        keyIndex = matchedIndex;
        keyBuffer = "";
        state = "expect_colon";
        return;
      }
      if (stringTarget === "transcript") {
        emitted.push({ type: "transcript", data: { text: transcriptBuffer } });
        transcriptBuffer = "";
      } else if (stringTarget === "answer" && answerDelta.length > 0) {
        emitted.push({ type: "answer_delta", data: { text: answerDelta } });
        answerDelta = "";
      }
      state = "expect_comma_or_end";
      return;
    }

    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      fail("malformed");
      return;
    }
    appendCodeUnit(code, false);
  };

  const handleCommaOrEnd = (ch: string): void => {
    if (ch === ",") {
      keyIndex += 1;
      if (keyIndex >= EXPECTED_KEYS.length) {
        fail("unsupported");
      } else {
        state = "expect_next_key";
      }
    } else if (ch === "}") {
      state = "done";
    } else {
      fail("malformed");
    }
  };

  const handleNumberChar = (ch: string): void => {
    switch (numberPhase) {
      case "after_minus":
        if (ch === "0") {
          numberPhase = "after_zero";
        } else if (isNonZeroDigit(ch)) {
          numberPhase = "int_digits";
        } else {
          fail("malformed");
        }
        return;
      case "after_zero":
        if (ch === ".") {
          numberPhase = "after_dot";
        } else if (ch === "e" || ch === "E") {
          numberPhase = "after_exp";
        } else if (isJsonWhitespace(ch)) {
          state = "expect_comma_or_end";
        } else {
          handleCommaOrEnd(ch);
        }
        return;
      case "int_digits":
        if (isDigit(ch)) {
          return;
        }
        if (ch === ".") {
          numberPhase = "after_dot";
        } else if (ch === "e" || ch === "E") {
          numberPhase = "after_exp";
        } else if (isJsonWhitespace(ch)) {
          state = "expect_comma_or_end";
        } else {
          handleCommaOrEnd(ch);
        }
        return;
      case "after_dot":
        if (isDigit(ch)) {
          numberPhase = "frac_digits";
        } else {
          fail("malformed");
        }
        return;
      case "frac_digits":
        if (isDigit(ch)) {
          return;
        }
        if (ch === "e" || ch === "E") {
          numberPhase = "after_exp";
        } else if (isJsonWhitespace(ch)) {
          state = "expect_comma_or_end";
        } else {
          handleCommaOrEnd(ch);
        }
        return;
      case "after_exp":
        if (ch === "+" || ch === "-") {
          numberPhase = "after_exp_sign";
        } else if (isDigit(ch)) {
          numberPhase = "exp_digits";
        } else {
          fail("malformed");
        }
        return;
      case "after_exp_sign":
        if (isDigit(ch)) {
          numberPhase = "exp_digits";
        } else {
          fail("malformed");
        }
        return;
      case "exp_digits":
        if (isDigit(ch)) {
          return;
        }
        if (isJsonWhitespace(ch)) {
          state = "expect_comma_or_end";
        } else {
          handleCommaOrEnd(ch);
        }
        return;
    }
  };

  return {
    push(chunk: string): StreamingJsonCandidate[] {
      if (status !== "active" || chunk.length === 0) return [];
      const emitted: StreamingJsonCandidate[] = [];

      for (let i = 0; i < chunk.length; i++) {
        if (status !== "active") break;
        totalChars += 1;
        if (totalChars > maxTotalChars) {
          fail("overflowed");
          break;
        }
        const ch = chunk[i]!;

        if (state === "in_source_count_tail") {
          if (sourceCountTail.length >= maxBufferChars) {
            fail("overflowed");
          } else {
            sourceCountTail += ch;
          }
          continue;
        }

        if (state === "in_string") {
          handleStringChar(ch, emitted);
          continue;
        }

        if (state === "in_number") {
          handleNumberChar(ch);
          continue;
        }

        if (isJsonWhitespace(ch)) continue;

        switch (state) {
          case "before_object":
            if (ch === "{") {
              state = "expect_first_key";
            } else {
              fail("unsupported");
            }
            break;
          case "expect_first_key":
            if (ch === '"') {
              stringTarget = "key";
              stringMode = "normal";
              state = "in_string";
            } else if (ch === "}") {
              state = "done";
            } else {
              fail("malformed");
            }
            break;
          case "expect_next_key":
            if (ch === '"') {
              stringTarget = "key";
              stringMode = "normal";
              state = "in_string";
            } else {
              fail("malformed");
            }
            break;
          case "expect_colon":
            if (ch === ":") {
              state = "expect_value";
            } else {
              fail("malformed");
            }
            break;
          case "expect_value": {
            const target = EXPECTED_KEYS[keyIndex];
            if (!target) {
              fail("unsupported");
              break;
            }
            if (target === "source_count") {
              if (ch === "-") {
                state = "in_number";
                numberPhase = "after_minus";
              } else if (ch === "0") {
                state = "in_number";
                numberPhase = "after_zero";
              } else if (isNonZeroDigit(ch)) {
                state = "in_number";
                numberPhase = "int_digits";
              } else {
                // Validate the bounded remainder at EOF; the complete response
                // determines whether this value is a usable count.
                state = "in_source_count_tail";
                sourceCountTail = ch;
              }
              break;
            }
            if (ch === '"') {
              stringTarget = target;
              stringMode = "normal";
              state = "in_string";
            } else {
              fail("unsupported");
            }
            break;
          }
          case "expect_comma_or_end":
            handleCommaOrEnd(ch);
            break;
          case "done":
            fail("malformed");
            break;
        }
      }

      if (status === "active" && answerDelta.length > 0) {
        emitted.push({ type: "answer_delta", data: { text: answerDelta } });
        answerDelta = "";
      }
      return emitted;
    },

    finish(): StreamingJsonCandidate[] {
      if (status === "active" && state === "in_source_count_tail") {
        try {
          // Only the final field may be ignored. Parsing its value alone
          // rejects trailing keys and incomplete JSON, even across chunks.
          let end = sourceCountTail.length - 1;
          while (end >= 0 && isJsonWhitespace(sourceCountTail[end]!)) end--;
          if (sourceCountTail[end] !== "}") throw new Error("Missing closing brace");
          JSON.parse(sourceCountTail.slice(0, end));
          state = "done";
        } catch {
          fail("malformed");
        }
      }
      if (status === "active") {
        if (pendingSurrogate !== null || state !== "done") {
          fail("malformed");
        } else {
          status = "done";
        }
      }
      return [];
    },

    get status(): StreamingJsonStatus {
      return status;
    },
    get failed(): boolean {
      return status === "unsupported" || status === "overflowed" || status === "malformed";
    },
    get overflowed(): boolean {
      return status === "overflowed";
    },
  };
}
