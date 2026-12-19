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
  if (!response.ok) throw new UpstreamError(response.status, service, "http_error");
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
