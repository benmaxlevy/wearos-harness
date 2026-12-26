import { admitCaptureWork, requestCaptureStop } from "./db";
import type { Env } from "./types/env";
import { CaptureStoppedError } from "./utils/http";

type Stop = Parameters<typeof requestCaptureStop>[1];
type Identity = Pick<Stop, "userId" | "clientCaptureId">;
const contextHeader = "x-capture-coordinator";

function coordinator(env: Env, identity: Identity) {
  const namespace = env.CAPTURE_COORDINATOR;
  return namespace?.get(namespace.idFromName(JSON.stringify([identity.userId, identity.clientCaptureId])));
}

export async function recordStop(env: Env, input: Stop) {
  const stub = coordinator(env, input);
  if (!stub) return requestCaptureStop(env.DB, input);
  const response = await stub.fetch("https://capture.internal/stop", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error("Stop failed");
  return response.json<Awaited<ReturnType<typeof requestCaptureStop>>>();
}

export function captureFetch(env: Env, identity: Identity, leaseToken: string): typeof fetch | undefined {
  const stub = coordinator(env, identity);
  if (!stub) return undefined;
  return async (input, init) => {
    const request = new Request(input, init);
    request.headers.set(contextHeader, JSON.stringify({ ...identity, leaseToken }));
    const response = await stub.fetch(request);
    if (response.status === 409 && response.headers.get(contextHeader) === "stopped") {
      throw new CaptureStoppedError();
    }
    return response;
  };
}

export class CaptureCoordinator {
  private tail = Promise.resolve();

  constructor(_state: DurableObjectState, private readonly env: Env) {}

  // Release the mutex immediately after fetch starts, before waiting for headers or a stream.
  private async serialize<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  async fetch(request: Request): Promise<Response> {
    const context = request.headers.get(contextHeader);
    if (!context) {
      const input = await request.json<Stop>();
      return this.serialize(async () => Response.json(await requestCaptureStop(this.env.DB, input)));
    }
    const { userId, clientCaptureId, leaseToken } = JSON.parse(context);
    const outbound = new Request(request);
    outbound.headers.delete(contextHeader);
    const started = await this.serialize(async () => {
      if (!await admitCaptureWork(this.env.DB, userId, clientCaptureId, leaseToken)) {
        return { response: Response.json(null, { status: 409, headers: { [contextHeader]: "stopped" } }) };
      }
      return { response: fetch(outbound, { redirect: "manual" }) };
    });
    return started.response;
  }
}
