import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { requireWatchAuth, sha256Hex } from "../src/auth";
import { prunePushDevices, pushDeviceRoutes } from "../src/push/devices";
import type { Env, AppVariables } from "../src/types/env";
import { createMockD1 } from "./helpers/mockD1";

const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
app.use("/v1/*", requireWatchAuth);
app.route("/v1", pushDeviceRoutes);
let db: D1Database;
let dispose: () => Promise<void>;
let env: Env;
const call = (credential: string, method: string, token?: string, generation?: string) => app.request(`/v1/device/push-token${generation ? `?generation=${generation}` : ""}`, { method, headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" }, ...(token === undefined ? {} : { body: JSON.stringify({ token }) }) }, env);
const generation = async (response: Response) => (await response.json() as { generation: string }).generation;
beforeAll(async () => {
  ({ db, dispose } = await createMockD1());
  env = { DB: db, GEMINI_MODEL: "test", GEMINI_API_KEY: "test", GOOGLE_CLIENT_ID: "test", GOOGLE_CLIENT_SECRET: "test" };
  for (const [user, device, credential] of [["u1", "d1", "watch1"], ["u2", "d2", "watch2"]]) {
    await db.prepare("INSERT INTO users (user_id,google_sub,created_at,updated_at) VALUES (?,?,?,?)").bind(user,user,"now","now").run();
    await db.prepare("INSERT INTO devices (id,user_id,label,token_hash,created_at) VALUES (?,?,?,?,?)").bind(device,user,device,await sha256Hex(credential!),"now").run();
  }
});
afterAll(async () => { if (dispose) await dispose(); });
describe("watch push registration", () => {
  it("registers, replays, rotates, fences opt-out, reassigns and revokes", async () => {
    expect((await call("bad", "PUT", "push1")).status).toBe(401);
    expect((await call("watch1", "PUT", "")).status).toBe(400);
    const first = await generation(await call("watch1", "PUT", "push1"));
    expect(first).toBeTruthy();
    expect(await generation(await call("watch1", "PUT", "push1"))).toBe(first);
    const second = await generation(await call("watch1", "PUT", "push2"));
    expect(second).not.toBe(first);
    expect((await call("watch1", "DELETE", undefined, first)).status).toBe(204);
    expect(await generation(await call("watch1", "PUT", "push2"))).toBe(second);
    expect((await call("watch2", "DELETE", undefined, second)).status).toBe(204);
    expect(await generation(await call("watch1", "PUT", "push2"))).toBe(second);
    const third = await generation(await call("watch2", "PUT", "push2"));
    expect(third).not.toBe(second);
    // Simulate revocation after middleware authenticated d1 but before the write batch.
    await db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ?").bind("now", "d1").run();
    const racedApp = new Hono<{ Bindings: Env; Variables: AppVariables }>();
    racedApp.use("/v1/*", async (c, next) => { c.set("deviceId", "d1"); c.set("userId", "u1"); await next(); });
    racedApp.route("/v1", pushDeviceRoutes);
    expect((await racedApp.request("/v1/device/push-token", { method: "PUT", body: JSON.stringify({ token: "push2" }) }, env)).status).toBe(401);
    await db.prepare("UPDATE devices SET revoked_at = NULL WHERE id = ?").bind("d1").run();
    expect(await db.prepare("SELECT device_id FROM push_devices WHERE token = ?").bind("push2").first()).toEqual({ device_id: "d2" });
    expect((await call("watch2", "DELETE", undefined, third)).status).toBe(204);
    expect((await call("watch2", "DELETE", undefined, third)).status).toBe(204);
    const fourth = await generation(await call("watch2", "PUT", "push2"));
    expect(fourth).not.toBe(third);
    await db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ?").bind("now", "d2").run();
    expect(await db.prepare("SELECT * FROM push_devices WHERE device_id = ?").bind("d2").first()).toBeNull();
    expect((await call("watch2", "PUT", "push2")).status).toBe(401);
    await call("watch1", "PUT", "old-token");
    await db.prepare("UPDATE push_devices SET updated_at = ? WHERE device_id = ?").bind("2000-01-01T00:00:00.000Z", "d1").run();
    await prunePushDevices(db);
    expect(await db.prepare("SELECT * FROM push_devices WHERE device_id = ?").bind("d1").first()).toBeNull();
  });
});
