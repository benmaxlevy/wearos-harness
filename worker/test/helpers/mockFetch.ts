import { expect, vi } from "vitest";

export function mockFetch(
  routes: {
    method: string;
    url: string;
    response: Response | ((request: Request) => Response | Promise<Response>);
  }[],
) {
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const route = routes.find(
        (r) =>
          r.url === request.url && r.method.toUpperCase() === request.method,
      );
      if (!route)
        throw new Error(`Unexpected fetch: ${request.method} ${request.url}`);
      return typeof route.response === "function"
        ? route.response(request)
        : route.response.clone();
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return {
    assertCalls(count: number) {
      expect(fetchMock).toHaveBeenCalledTimes(count);
    },
    fetchMock,
  };
}
