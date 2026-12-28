import type {
  OutboundDnsResolver,
  OutboundPolicyErrorCode,
  OutboundPolicyOptions,
  WorkerdDnsCapabilities,
} from "../types/mcpClient";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const BLOCKED_EXACT_HOSTNAMES = new Set([
  "localhost",
  "metadata",
  "metadata.goog",
  "metadata.google.internal",
  "ip6-localhost",
  "ip6-loopback",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
  ".corp",
  ".intranet",
  ".localdomain",
];

const FORBIDDEN_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "upgrade",
  "cookie",
  "cookie2",
]);

const FORBIDDEN_HEADER_PREFIXES = ["sec-fetch-", "x-forwarded-", "cf-"];

export class OutboundPolicyError extends Error {
  constructor(
    public readonly code: OutboundPolicyErrorCode,
    message?: string,
  ) {
    super(message ?? `Outbound request blocked: ${code}`);
    this.name = "OutboundPolicyError";
  }
}

function normalizeHostname(raw: string): string {
  const unbracketed = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  return unbracketed.toLowerCase().replace(/\.+$/, "");
}

function parseIpv4Octets(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isNonStandardIpv4Literal(host: string): boolean {
  // Reject integer/hex/octal/shorthand IPv4 encodings passed directly to validators or DNS hooks.
  return /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i.test(host);
}

function isBlockedIpv4Octets(octets: number[]): boolean {
  const a = octets[0] ?? 0;
  const b = octets[1] ?? 0;
  const c = octets[2] ?? 0;

  if (a === 0) return true; // 0.0.0.0/8 unspecified / "this network"
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

function splitIpv6Side(side: string): string[] | null {
  if (side === "") return [];
  const parts = side.split(":");
  if (parts.some((part) => part.length === 0)) return null;
  return parts;
}

function parseIpv6Hextets(host: string): number[] | null {
  if (!host.includes(":") || host.includes("%")) return null;
  let working = host;
  const lastColon = working.lastIndexOf(":");
  const tail = working.slice(lastColon + 1);

  if (tail.includes(".")) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const h1 = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
    const h2 = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
    const trailingHextets = [h1.toString(16), h2.toString(16)];
    working = `${working.slice(0, lastColon + 1)}0:0`;
    const segments = working.split("::");
    if (segments.length > 2) return null;
    const left = splitIpv6Side(segments[0] ?? "");
    const right = segments.length === 2 ? splitIpv6Side(segments[1] ?? "") : [];
    if (!left || !right) return null;
    // Replace the placeholder trailing 0:0 with computed IPv4 hextets.
    if (segments.length === 2) {
      if (right.length >= 2) right.splice(right.length - 2, 2, ...trailingHextets);
      else return null;
    } else if (left.length >= 2) {
      left.splice(left.length - 2, 2, ...trailingHextets);
    } else {
      return null;
    }
    const missing = 8 - (left.length + right.length);
    if (missing < 0 || (segments.length === 1 && missing !== 0)) return null;
    const full = segments.length === 2
      ? [...left, ...Array<string>(missing).fill("0"), ...right]
      : left;
    return parseHexGroups(full);
  }

  const segments = working.split("::");
  if (segments.length > 2) return null;
  const left = splitIpv6Side(segments[0] ?? "");
  const right = segments.length === 2 ? splitIpv6Side(segments[1] ?? "") : [];
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (segments.length === 1 && missing !== 0)) return null;
  const full = segments.length === 2
    ? [...left, ...Array<string>(missing).fill("0"), ...right]
    : left;
  return parseHexGroups(full);
}

function parseHexGroups(groups: string[]): number[] | null {
  if (groups.length !== 8) return null;
  const result: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    result.push(Number.parseInt(group, 16));
  }
  return result;
}

function isBlockedIpv6Hextets(h: number[]): boolean {
  const h0 = h[0] ?? 0;
  const h1 = h[1] ?? 0;
  const h2 = h[2] ?? 0;
  const h3 = h[3] ?? 0;
  const h4 = h[4] ?? 0;
  const h5 = h[5] ?? 0;
  const h6 = h[6] ?? 0;
  const h7 = h[7] ?? 0;

  // ::/96 (covers ::/128 unspecified, ::1/128 loopback, deprecated IPv4-compatible)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) return true;
  // 64:ff9b::/96 NAT64 well-known prefix
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
  // 64:ff9b:1::/48 NAT64 local-use
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) return true;
  // 100::/64 discard-only
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  // 2001::/32 Teredo & 2001:db8::/32 documentation
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8)) return true;
  // 2002::/16 6to4
  if (h0 === 0x2002) return true;
  // fc00::/7 ULA
  if ((h0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((h0 & 0xffc0) === 0xfe80) return true;
  // fec0::/10 deprecated site-local
  if ((h0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast
  if ((h0 & 0xff00) === 0xff00) return true;
  // Ensure unused variable lint doesn't flag h6/h7 if checked in strict configs.
  void (h6 | h7);
  return false;
}

export function isIpLiteral(rawHost: string): boolean {
  const host = normalizeHostname(rawHost);
  if (!host) return false;
  if (host.includes(":")) return true;
  return parseIpv4Octets(host) !== null || isNonStandardIpv4Literal(host);
}

export function isBlockedIpLiteral(rawHost: string): boolean {
  const host = normalizeHostname(rawHost);
  if (!host) return true;
  if (host.includes(":")) {
    const hextets = parseIpv6Hextets(host);
    // Malformed IPv6 literals or zone IDs fail closed.
    return hextets === null ? true : isBlockedIpv6Hextets(hextets);
  }
  const octets = parseIpv4Octets(host);
  if (octets) return isBlockedIpv4Octets(octets);
  // Non-standard numeric IPv4 notation fails closed.
  return isNonStandardIpv4Literal(host);
}

export function isBlockedHostname(rawHost: string): boolean {
  const host = normalizeHostname(rawHost);
  if (!host) return true;
  if (BLOCKED_EXACT_HOSTNAMES.has(host)) return true;
  if (BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  // Single-label hostnames (e.g. "redis", "metadata") are never public FQDN endpoints.
  if (!isIpLiteral(host) && !host.includes(".")) return true;
  return false;
}

export function validateOutboundHeaders(headers: HeadersInit | undefined): void {
  if (!headers) return;
  const normalized = new Headers(headers);
  normalized.forEach((value, rawName) => {
    const name = rawName.toLowerCase();
    if (/[\r\n\0]/.test(name) || /[\r\n\0]/.test(value)) {
      throw new OutboundPolicyError("unsafe_header", `Header "${name}" contains control characters`);
    }
    if (
      FORBIDDEN_HEADER_NAMES.has(name) ||
      FORBIDDEN_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))
    ) {
      throw new OutboundPolicyError("unsafe_header", `Header "${name}" is not allowed on outbound requests`);
    }
  });
}

const URL_IN_MESSAGE_PATTERN =
  /(?:https?|wss?|sse|stdio|command|exec):(?:\/\/|\\\/\\\/)[^\s"'<>()[\]{}]+/gi;
const INLINE_USERINFO_PATTERN = /(?:\/\/|\\\/\\\/)([^/\s\\@?#]+:[^/\s\\@?#]+)@/g;

export function redactUrlForMessage(raw: string | URL): string {
  try {
    const parsed = raw instanceof URL ? raw : new URL(raw);
    if (!parsed.host) return "[invalid-url]";
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "[invalid-url]";
  }
}

export function redactUrlsInMessage(message: string): string {
  let msg = message.replace(URL_IN_MESSAGE_PATTERN, (match) => {
    const trimmed = match.replace(/[.,;:!?]+$/, "");
    const suffix = match.slice(trimmed.length);
    const normalized = trimmed.replace(/\\\//g, "/");
    return `${redactUrlForMessage(normalized)}${suffix}`;
  });
  msg = msg.replace(INLINE_USERINFO_PATTERN, "//[redacted]@");
  return msg;
}

export function validateOutboundUrlSync(rawUrl: string | URL): URL {
  let url: URL;
  try {
    url = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(rawUrl);
  } catch {
    throw new OutboundPolicyError("invalid_url", `Invalid outbound URL: ${redactUrlForMessage(rawUrl)}`);
  }

  if (url.protocol !== "https:") {
    throw new OutboundPolicyError(
      "insecure_scheme",
      `Only HTTPS endpoints are permitted (received ${url.protocol})`,
    );
  }
  if (url.username || url.password) {
    throw new OutboundPolicyError(
      "url_credentials_forbidden",
      "URLs containing embedded userinfo credentials are not permitted",
    );
  }

  const host = normalizeHostname(url.hostname);
  if (!host) {
    throw new OutboundPolicyError("invalid_url", "Outbound URL must include a hostname");
  }
  if (isIpLiteral(host)) {
    if (isBlockedIpLiteral(host)) {
      throw new OutboundPolicyError(
        "blocked_ip_literal",
        `IP literal destination "${host}" is blocked by outbound policy`,
      );
    }
    return url;
  }
  if (isBlockedHostname(host)) {
    throw new OutboundPolicyError(
      "blocked_hostname",
      `Hostname "${host}" is blocked by outbound policy`,
    );
  }
  return url;
}

export async function validateOutboundUrl(
  rawUrl: string | URL,
  options?: { resolveHostIps?: OutboundDnsResolver; requireDnsResolution?: boolean },
): Promise<URL> {
  const url = validateOutboundUrlSync(rawUrl);
  const host = normalizeHostname(url.hostname);
  if (isIpLiteral(host)) return url;

  if (options?.resolveHostIps) {
    let addresses: string[];
    try {
      addresses = await options.resolveHostIps(host);
    } catch {
      throw new OutboundPolicyError(
        "dns_resolution_failed",
        `DNS resolution failed for "${host}"`,
      );
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw new OutboundPolicyError(
        "dns_resolution_failed",
        `DNS resolution returned no addresses for "${host}"`,
      );
    }
    for (const address of addresses) {
      if (!isIpLiteral(address)) {
        throw new OutboundPolicyError(
          "dns_resolution_failed",
          `DNS resolver returned invalid IP "${address}" for "${host}"`,
        );
      }
      if (isBlockedIpLiteral(address)) {
        throw new OutboundPolicyError(
          "blocked_resolved_ip",
          `Hostname "${host}" resolved to blocked IP "${address}"`,
        );
      }
    }
    return url;
  }

  if (options?.requireDnsResolution) {
    throw new OutboundPolicyError(
      "dns_resolution_required",
      "Runtime DNS resolution enforcement is required but unavailable",
    );
  }
  return url;
}

export function combineSignals(
  a?: AbortSignal | null,
  b?: AbortSignal | null,
): AbortSignal | undefined {
  if (!a && !b) return undefined;
  if (!a) return b ?? undefined;
  if (!b) return a;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
  const controller = new AbortController();
  const onAbort = (signal: AbortSignal) => () => controller.abort(signal.reason);
  if (a.aborted) {
    controller.abort(a.reason);
    return controller.signal;
  }
  if (b.aborted) {
    controller.abort(b.reason);
    return controller.signal;
  }
  const abortA = onAbort(a);
  const abortB = onAbort(b);
  a.addEventListener("abort", abortA, { once: true });
  b.addEventListener("abort", abortB, { once: true });
  return controller.signal;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || /timed?\s*out/i.test(error.message));
}

function wrapBoundedResponse(
  response: Response,
  maxResponseBytes: number,
  onPolicyError?: (error: OutboundPolicyError) => void,
): Response {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
    const declaredLength = Number(contentLengthHeader.trim());
    if (declaredLength > maxResponseBytes) {
      void response.body?.cancel().catch(() => {});
      const err = new OutboundPolicyError(
        "response_too_large",
        `Outbound response exceeded ${maxResponseBytes} bytes`,
      );
      onPolicyError?.(err);
      throw err;
    }
  }
  if (!response.body || response.status === 204 || response.status === 205 || response.status === 304) {
    return response;
  }
  const sourceReader = response.body.getReader();
  let bytesRead = 0;
  const boundedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await sourceReader.read();
      if (done) {
        controller.close();
        return;
      }
      bytesRead += value.byteLength;
      if (bytesRead > maxResponseBytes) {
        await sourceReader.cancel().catch(() => {});
        const err = new OutboundPolicyError(
          "response_too_large",
          `Outbound response exceeded ${maxResponseBytes} bytes`,
        );
        onPolicyError?.(err);
        controller.error(err);
        return;
      }
      controller.enqueue(value);
    },
    async cancel(reason) {
      await sourceReader.cancel(reason).catch(() => {});
    },
  });
  return new Response(boundedStream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function createSafeOutboundFetch(options?: OutboundPolicyOptions): typeof fetch {
  const redirectMode = options?.redirectMode ?? "reject";
  const maxRedirects = options?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options?.maxResponseBytes;
  const baseFetch = options?.baseFetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));

  const safeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const initialUrl = input instanceof Request ? input.url : input;
    const baseMethod = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const requestHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    const requestBody = baseMethod === "GET" || baseMethod === "HEAD"
      ? undefined
      : (init && "body" in init ? init.body : (input instanceof Request ? input.body : undefined));
    validateOutboundHeaders(requestHeaders);

    let currentUrl = await validateOutboundUrl(initialUrl, options);
    const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const signal = combineSignals(init?.signal ?? (input instanceof Request ? input.signal : undefined), timeoutSignal);

    for (let hop = 0; ; hop++) {
      let response: Response;
      try {
        const nextInit: RequestInit = {
          ...init,
          method: baseMethod,
          headers: requestHeaders,
          redirect: "manual",
          signal,
        };
        if (requestBody !== undefined) {
          nextInit.body = requestBody;
        } else {
          delete nextInit.body;
        }
        response = await baseFetch(currentUrl.href, nextInit);
      } catch (error) {
        if (error instanceof OutboundPolicyError) throw error;
        if (timeoutSignal?.aborted || isTimeoutError(error)) {
          throw new OutboundPolicyError("timeout", `Outbound request timed out after ${timeoutMs}ms`);
        }
        throw error;
      }

      if (response.type === "opaqueredirect") {
        await response.body?.cancel().catch(() => {});
        throw new OutboundPolicyError("redirect_opaque", "Opaque redirect cannot be validated");
      }

      if (!REDIRECT_STATUSES.has(response.status)) {
        return maxResponseBytes !== undefined && maxResponseBytes > 0
          ? wrapBoundedResponse(response, maxResponseBytes, options?.onPolicyError)
          : response;
      }

      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) {
        throw new OutboundPolicyError("redirect_not_allowed", `Redirect HTTP ${response.status} missing Location header`);
      }

      let targetUrl: URL;
      try {
        targetUrl = new URL(location, currentUrl);
      } catch {
        throw new OutboundPolicyError(
          "redirect_invalid_target",
          `Invalid redirect Location "${redactUrlForMessage(location)}"`,
        );
      }

      await validateOutboundUrl(targetUrl, options);

      if (targetUrl.origin !== currentUrl.origin) {
        throw new OutboundPolicyError(
          "redirect_cross_origin",
          `Cross-origin redirect to "${redactUrlForMessage(targetUrl)}" is blocked`,
        );
      }
      if (redirectMode === "reject") {
        throw new OutboundPolicyError(
          "redirect_not_allowed",
          `Redirect HTTP ${response.status} to "${redactUrlForMessage(targetUrl)}" is blocked by outbound policy`,
        );
      }
      if (baseMethod !== "GET" && baseMethod !== "HEAD" && response.status !== 307 && response.status !== 308) {
        throw new OutboundPolicyError(
          "redirect_method_change",
          `Redirect HTTP ${response.status} would change method ${baseMethod}`,
        );
      }
      if (requestBody instanceof ReadableStream) {
        throw new OutboundPolicyError(
          "redirect_not_allowed",
          "Cannot replay non-buffered streaming request body across redirect",
        );
      }
      if (hop >= maxRedirects) {
        throw new OutboundPolicyError(
          "redirect_limit_exceeded",
          `Exceeded maximum redirect hops (${maxRedirects})`,
        );
      }
      currentUrl = targetUrl;
    }
  };

  return safeFetch as typeof fetch;
}

export function probeWorkerdDnsCapabilities(): WorkerdDnsCapabilities {
  return {
    hasGlobalDns: typeof (globalThis as { dns?: unknown }).dns !== "undefined",
    hasAbortSignalTimeout: typeof AbortSignal.timeout === "function",
    hasAbortSignalAny: typeof AbortSignal.any === "function",
    manualRedirectSupported: (() => {
      try {
        const req = new Request("https://example.com/", { redirect: "manual" });
        return req.redirect === "manual";
      } catch {
        return false;
      }
    })(),
  };
}
