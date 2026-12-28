import { describe, expect, it, vi } from "vitest";
import {
  assertStreamableHttpEndpoint,
  connectMcpClient,
  McpClientError,
} from "../src/mcpClient";
import {
  createSafeOutboundFetch,
  OutboundPolicyError,
  redactUrlForMessage,
  redactUrlsInMessage,
  validateOutboundUrl,
  validateOutboundUrlSync,
} from "../src/utils/outbound";

const PATH_SECRET = "secret-path-token";
const QUERY_SECRET = "super-secret-query";
const USER_SECRET = "secret-user";
const PASS_SECRET = "secret-pass";
const REDIR_PATH_SECRET = "redirect-path-secret";
const REDIR_QUERY_SECRET = "redirect-query-secret";
const HEADER_SECRET = "bearer-secret-token";
const CUSTOM_HEADER_SECRET = "custom-header-secret";

function expectNoSecrets(message: string, extra: string[] = []): void {
  const secrets = [
    PATH_SECRET,
    QUERY_SECRET,
    USER_SECRET,
    PASS_SECRET,
    REDIR_PATH_SECRET,
    REDIR_QUERY_SECRET,
    HEADER_SECRET,
    CUSTOM_HEADER_SECRET,
    ...extra,
  ];
  for (const secret of secrets) {
    expect(message).not.toContain(secret);
  }
}

async function captureError(fn: () => Promise<unknown> | unknown): Promise<Error> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`Expected Error instance, got: ${String(error)}`);
  }
  throw new Error("Expected function to throw");
}

describe("redactUrlForMessage", () => {
  it("keeps only protocol//host and strips userinfo, path, query, and fragment", () => {
    expect(
      redactUrlForMessage(
        `https://${USER_SECRET}:${PASS_SECRET}@mcp.example.com/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}#frag`,
      ),
    ).toBe("https://mcp.example.com");

    expect(
      redactUrlForMessage(
        `https://${USER_SECRET}:${PASS_SECRET}@mcp.example.com:8443/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`,
      ),
    ).toBe("https://mcp.example.com:8443");

    expect(
      redactUrlForMessage(`https://[::1]:8080/${PATH_SECRET}?api_key=${QUERY_SECRET}`),
    ).toBe("https://[::1]:8080");

    expect(
      redactUrlForMessage(
        new URL(`https://mcp.example.com/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`),
      ),
    ).toBe("https://mcp.example.com");
  });

  it("returns [invalid-url] for unparseable URLs and host-less schemes", () => {
    expect(redactUrlForMessage(`not-a-url/${PATH_SECRET}?api_key=${QUERY_SECRET}`)).toBe(
      "[invalid-url]",
    );
    expect(
      redactUrlForMessage(`https://mcp.example.com:badport/${PATH_SECRET}?api_key=${QUERY_SECRET}`),
    ).toBe("[invalid-url]");
    expect(redactUrlForMessage(`command:npx server --token=${QUERY_SECRET}`)).toBe(
      "[invalid-url]",
    );
    expect(redactUrlForMessage(`file:///${PATH_SECRET}/etc/passwd`)).toBe("[invalid-url]");
    expect(redactUrlForMessage("")).toBe("[invalid-url]");
  });
});

describe("redactUrlsInMessage", () => {
  it("redacts JSON-escaped URLs, wss/sse/stdio schemes, trailing punctuation, and inline userinfo", () => {
    const jsonEscaped = `{"error":"Failed calling https:\\/\\/${USER_SECRET}:${PASS_SECRET}@mcp.example.com\\/${PATH_SECRET}\\/mcp?api_key=${QUERY_SECRET}."}`;
    const scrubbedJson = redactUrlsInMessage(jsonEscaped);
    expect(scrubbedJson).toContain("https://mcp.example.com.");
    expectNoSecrets(scrubbedJson);

    const mixedSchemes = [
      `Socket wss://${USER_SECRET}:${PASS_SECRET}@ws.example.com/${PATH_SECRET}?token=${QUERY_SECRET}!`,
      `Stream sse://sse.example.com/${PATH_SECRET}?token=${QUERY_SECRET};`,
      `Local stdio://local-server/${PATH_SECRET}?token=${QUERY_SECRET},`,
      `Exec command://runner/${PATH_SECRET}?token=${QUERY_SECRET}?`,
      `Bare //${USER_SECRET}:${PASS_SECRET}@proxy.example.com/ok:`,
    ].join(" ");
    const scrubbedMixed = redactUrlsInMessage(mixedSchemes);
    expect(scrubbedMixed).toContain("wss://ws.example.com!");
    expect(scrubbedMixed).toContain("sse://sse.example.com;");
    expect(scrubbedMixed).toContain("stdio://local-server,");
    expect(scrubbedMixed).toContain("command://runner?");
    expect(scrubbedMixed).toContain("//[redacted]@proxy.example.com/ok:");
    expectNoSecrets(scrubbedMixed);
  });
});

describe("outbound.ts URL & redirect redaction", () => {
  it("does not leak path, query, or userinfo secrets in URL validation errors", async () => {
    const cases: Array<{ raw: string; code: OutboundPolicyError["code"]; expected?: string }> = [
      {
        raw: `https://${USER_SECRET}:${PASS_SECRET}@mcp.example.com:notaport/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`,
        code: "invalid_url",
        expected: "[invalid-url]",
      },
      {
        raw: `not-a-url/${PATH_SECRET}?api_key=${QUERY_SECRET}`,
        code: "invalid_url",
        expected: "[invalid-url]",
      },
      {
        raw: `http://mcp.example.com/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`,
        code: "insecure_scheme",
        expected: "http:",
      },
      {
        raw: `https://${USER_SECRET}:${PASS_SECRET}@mcp.example.com/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`,
        code: "url_credentials_forbidden",
      },
      {
        raw: `https://localhost/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`,
        code: "blocked_hostname",
        expected: "localhost",
      },
      {
        raw: `https://127.0.0.1/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`,
        code: "blocked_ip_literal",
        expected: "127.0.0.1",
      },
    ];

    for (const testCase of cases) {
      const err = await captureError(() => validateOutboundUrlSync(testCase.raw));
      expect(err).toBeInstanceOf(OutboundPolicyError);
      expect((err as OutboundPolicyError).code).toBe(testCase.code);
      expectNoSecrets(err.message);
      if (testCase.expected) {
        expect(err.message).toContain(testCase.expected);
      }
    }

    const dnsErr = await captureError(() =>
      validateOutboundUrl(`https://rebind.example.com/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`, {
        resolveHostIps: async () => ["10.0.0.1"],
      }),
    );
    expect((dnsErr as OutboundPolicyError).code).toBe("blocked_resolved_ip");
    expect(dnsErr.message).toContain("rebind.example.com");
    expectNoSecrets(dnsErr.message);
  });

  it("sends the complete URL (including path and query secrets) when safeFetch allows the request", async () => {
    const fullUrl = `https://mcp.example.com/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`;
    const baseFetch = vi.fn(async () => Response.json({ ok: true })) as unknown as typeof fetch;

    const safeFetch = createSafeOutboundFetch({ baseFetch, redirectMode: "reject" });
    const response = await safeFetch(fullUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${HEADER_SECRET}` },
      body: "{}",
    });

    expect(response.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(1);
    const [sentUrl, sentInit] = (baseFetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(sentUrl).toBe(fullUrl);
    expect(sentInit.redirect).toBe("manual");
  });

  it("redacts redirect Location secrets and blocks cross-origin and rejected same-origin redirects without forwarding credentials", async () => {
    const initialUrl = `https://mcp.example.com/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`;

    const redirectCases: Array<{
      name: string;
      location: string;
      redirectMode: "reject" | "validate-same-origin";
      expectedCode: OutboundPolicyError["code"];
      expectedSubstring: string;
    }> = [
      {
        name: "invalid Location URL",
        location: `https://${USER_SECRET}:${PASS_SECRET}@other.example.com:badport/${REDIR_PATH_SECRET}?api_key=${REDIR_QUERY_SECRET}`,
        redirectMode: "reject",
        expectedCode: "redirect_invalid_target",
        expectedSubstring: "[invalid-url]",
      },
      {
        name: "cross-origin redirect (reject mode)",
        location: `https://other.example.com/${REDIR_PATH_SECRET}?api_key=${REDIR_QUERY_SECRET}`,
        redirectMode: "reject",
        expectedCode: "redirect_cross_origin",
        expectedSubstring: "https://other.example.com",
      },
      {
        name: "cross-origin redirect (validate-same-origin mode)",
        location: `https://other.example.com/${REDIR_PATH_SECRET}?api_key=${REDIR_QUERY_SECRET}`,
        redirectMode: "validate-same-origin",
        expectedCode: "redirect_cross_origin",
        expectedSubstring: "https://other.example.com",
      },
      {
        name: "scheme-relative cross-origin redirect",
        location: `//other.example.com/${REDIR_PATH_SECRET}?api_key=${REDIR_QUERY_SECRET}`,
        redirectMode: "validate-same-origin",
        expectedCode: "redirect_cross_origin",
        expectedSubstring: "https://other.example.com",
      },
      {
        name: "cross-origin redirect with userinfo",
        location: `https://${USER_SECRET}:${PASS_SECRET}@other.example.com/${REDIR_PATH_SECRET}?api_key=${REDIR_QUERY_SECRET}`,
        redirectMode: "validate-same-origin",
        expectedCode: "url_credentials_forbidden",
        expectedSubstring: "userinfo",
      },
      {
        name: "same-origin redirect blocked in reject mode",
        location: `https://mcp.example.com/${REDIR_PATH_SECRET}?api_key=${REDIR_QUERY_SECRET}`,
        redirectMode: "reject",
        expectedCode: "redirect_not_allowed",
        expectedSubstring: "https://mcp.example.com",
      },
      {
        name: "relative same-origin redirect blocked in reject mode",
        location: `/${REDIR_PATH_SECRET}?api_key=${REDIR_QUERY_SECRET}`,
        redirectMode: "reject",
        expectedCode: "redirect_not_allowed",
        expectedSubstring: "https://mcp.example.com",
      },
      {
        name: "http downgrade redirect",
        location: `http://mcp.example.com/${REDIR_PATH_SECRET}?api_key=${REDIR_QUERY_SECRET}`,
        redirectMode: "validate-same-origin",
        expectedCode: "insecure_scheme",
        expectedSubstring: "http:",
      },
    ];

    for (const tc of redirectCases) {
      const baseFetch = vi.fn(
        async () => new Response(null, { status: 307, headers: { Location: tc.location } }),
      ) as unknown as typeof fetch;

      const safeFetch = createSafeOutboundFetch({ baseFetch, redirectMode: tc.redirectMode });
      const err = await captureError(() =>
        safeFetch(initialUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${HEADER_SECRET}`,
            "X-Custom-Key": CUSTOM_HEADER_SECRET,
          },
          body: "{}",
        }),
      );

      expect(err, tc.name).toBeInstanceOf(OutboundPolicyError);
      expect((err as OutboundPolicyError).code, tc.name).toBe(tc.expectedCode);
      expect(err.message, tc.name).toContain(tc.expectedSubstring);
      expectNoSecrets(err.message);
      // Must never issue a second request (no credential forwarding to redirect target).
      expect(baseFetch, tc.name).toHaveBeenCalledTimes(1);
    }
  });
});

describe("mcpClient.ts URL & redirect redaction", () => {
  it("redacts unsupported MCP endpoint schemes without leaking userinfo, path, or query secrets", async () => {
    const cases: Array<{ url: string; expected: string }> = [
      {
        url: `wss://${USER_SECRET}:${PASS_SECRET}@mcp.example.com/${PATH_SECRET}/ws?api_key=${QUERY_SECRET}`,
        expected: "wss://mcp.example.com",
      },
      {
        url: `ws://mcp.example.com/${PATH_SECRET}?api_key=${QUERY_SECRET}`,
        expected: "ws://mcp.example.com",
      },
      {
        url: `stdio://${USER_SECRET}:${PASS_SECRET}@local-server/${PATH_SECRET}?api_key=${QUERY_SECRET}`,
        expected: "stdio://local-server",
      },
      {
        url: `command:npx my-server --token=${QUERY_SECRET}`,
        expected: "[invalid-url]",
      },
    ];

    for (const tc of cases) {
      const err = await captureError(() => assertStreamableHttpEndpoint(tc.url));
      expect(err).toBeInstanceOf(McpClientError);
      expect((err as McpClientError).code).toBe("unsupported_transport");
      expect(err.message).toContain(tc.expected);
      expectNoSecrets(err.message);
    }
  });

  it("blocks cross-origin redirects in connectMcpClient without forwarding credentials or leaking URL secrets", async () => {
    const endpoint = `https://mcp.example.com/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`;
    const baseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(endpoint);
      expect(init?.redirect).toBe("manual");
      return new Response(null, {
        status: 307,
        headers: {
          Location: `https://other.example.com/${REDIR_PATH_SECRET}?api_key=${REDIR_QUERY_SECRET}`,
        },
      });
    }) as unknown as typeof fetch;

    for (const redirectMode of ["reject", "validate-same-origin"] as const) {
      (baseFetch as unknown as ReturnType<typeof vi.fn>).mockClear();
      const err = await captureError(() =>
        connectMcpClient({
          url: endpoint,
          protocolMode: "2026-07-28",
          bearerToken: HEADER_SECRET,
          headers: { "X-Custom-Key": CUSTOM_HEADER_SECRET },
          outbound: { baseFetch, redirectMode },
        }),
      );

      expect(err).toBeInstanceOf(McpClientError);
      expect((err as McpClientError).code).toBe("invalid_endpoint");
      expect(err.message).toContain("https://other.example.com");
      expectNoSecrets(err.message);
      expect(baseFetch).toHaveBeenCalledTimes(1);
    }
  });

  it("redacts path secrets from SDK unfollowedRedirect messages when a custom safeFetch returns a 307", async () => {
    const endpoint = `https://mcp.example.com/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`;
    const rawSafeFetch = vi.fn(
      async () =>
        new Response(null, {
          status: 307,
          headers: {
            Location: `https://other.example.com/${REDIR_PATH_SECRET}?api_key=${REDIR_QUERY_SECRET}`,
          },
        }),
    ) as unknown as typeof fetch;

    const session = await connectMcpClient({
      url: endpoint,
      protocolMode: "2026-07-28",
      skipDiscoverProbe: true,
      bearerToken: HEADER_SECRET,
      safeFetch: rawSafeFetch,
    });
    const err = await captureError(async () => {
      try {
        await session.listTools();
      } finally {
        await session.close().catch(() => {});
      }
    });

    expect(err).toBeInstanceOf(McpClientError);
    expect(err.message).toContain("https://other.example.com");
    expectNoSecrets(err.message);
    expect(rawSafeFetch).toHaveBeenCalledTimes(1);
  });

  it("redacts URL secrets in non-redirect errors, 'redirected' errors, and wss:// scheme errors", async () => {
    const endpoint = `https://mcp.example.com/${PATH_SECRET}/mcp?api_key=${QUERY_SECRET}`;
    const errorMessages = [
      `Upstream failed calling ${endpoint}.`,
      `Request was redirected to https://other.example.com/${REDIR_PATH_SECRET}?api_key=${REDIR_QUERY_SECRET}!`,
      `WebSocket failed at wss://${USER_SECRET}:${PASS_SECRET}@ws.example.com/${PATH_SECRET}?api_key=${QUERY_SECRET}`,
      `JSON body: {"url":"https:\\/\\/mcp.example.com\\/${PATH_SECRET}?api_key=${QUERY_SECRET}"}`,
    ];

    for (const leakedMessage of errorMessages) {
      const failingFetch = vi.fn(async () => {
        throw new Error(leakedMessage);
      }) as unknown as typeof fetch;

      const session = await connectMcpClient({
        url: endpoint,
        protocolMode: "2026-07-28",
        skipDiscoverProbe: true,
        bearerToken: HEADER_SECRET,
        safeFetch: failingFetch,
      });
      const err = await captureError(async () => {
        try {
          await session.listTools();
        } finally {
          await session.close().catch(() => {});
        }
      });

      expect(err).toBeInstanceOf(McpClientError);
      expectNoSecrets(err.message);
    }
  });
});
