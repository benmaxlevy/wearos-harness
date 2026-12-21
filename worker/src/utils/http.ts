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
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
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
): Promise<T> {
  const response = await checkedFetch(url, init, service);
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
