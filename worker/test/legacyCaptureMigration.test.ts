import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { runCaptureAgent } from "../src/agent";
import { mockDeviceAuth } from "./helpers/mockDeviceAuth";
import { mockKv } from "./helpers/mockKv";
import { sha256Hex } from "../src/auth";
import type { Env } from "../src/types/env";

vi.mock("../src/agent", () => ({ runCaptureAgent: vi.fn() }));
const id = "550e8400-e29b-41d4-a716-446655440000";
let env: Env;
const original = Object.getOwnPropertyDescriptor(crypto.subtle, "timingSafeEqual");
const payload = { transcript: "hello", recorded_at: "2026-12-18T12:00:00.000Z", timezone: "UTC", client_capture_id: id };
const workKey = `work:idem:alice:${id}:capture`;
async function saveLegacyCapture() {
  const fingerprint = await sha256Hex(JSON.stringify([payload.recorded_at, payload.timezone, "text", payload.transcript, ""]));
  await env.PIPELINE_KV.put(workKey, JSON.stringify({ value: { fingerprint, id: "cap_old" } }));
}
async function post() {
  return app.request("/v1/capture", { method: "POST", headers: { Authorization: "Bearer token", "Content-Type": "application/json", "Idempotency-Key": id }, body: JSON.stringify(payload) }, env);
}
beforeEach(async () => {
  const devices = mockDeviceAuth();
  env = { PIPELINE_KV: mockKv(), DB: devices.db } as Env;
  await devices.add("token", "alice");
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    configurable: true,
    value: (a: Uint8Array, b: Uint8Array) => a.every((v, i) => v === b[i]),
  });
  vi.mocked(runCaptureAgent).mockReset().mockResolvedValue({ status: "ok", transcript: "hello", actions: [], undoEntries: [], display_summary: "Done", display_subtitle: "" });
});
afterEach(() => {
  if (original) Object.defineProperty(crypto.subtle, "timingSafeEqual", original);
  else Reflect.deleteProperty(crypto.subtle, "timingSafeEqual");
});

it("rejects an unversioned legacy journal capture before resuming incomplete work", async () => {
  await saveLegacyCapture();
  const response = await post();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: "stale_capture" });
  expect(runCaptureAgent).not.toHaveBeenCalled();
});

it("allows a versioned current capture journal to continue", async () => {
  const fingerprint = await sha256Hex(JSON.stringify([payload.recorded_at, payload.timezone, "text", payload.transcript, ""]));
  await env.PIPELINE_KV.put(workKey, JSON.stringify({ value: { fingerprint, id: "cap_current", contractVersion: 1 } }));
  const response = await post();
  expect(response.status).toBe(201);
  expect(runCaptureAgent).toHaveBeenCalledOnce();
});

it("returns completed idempotency responses before applying the migration guard", async () => {
  const completed = { capture_id: "cap_done", transcript: "hello", actions: [], display_summary: "Done", display_subtitle: "" };
  await env.PIPELINE_KV.put(`idem:alice:${id}`, JSON.stringify(completed));
  await saveLegacyCapture();
  const response = await post();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ capture_id: "cap_done" });
  expect(runCaptureAgent).not.toHaveBeenCalled();
});
