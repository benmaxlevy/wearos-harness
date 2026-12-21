import { Hono } from "hono";
import type { Env, AppVariables } from "../types/env";

export const PUSH_REGISTRATION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export async function prunePushDevices(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare("DELETE FROM push_devices WHERE device_id IN (SELECT device_id FROM push_devices WHERE updated_at <= ? ORDER BY updated_at LIMIT 100)").bind(new Date(now - PUSH_REGISTRATION_TTL_MS).toISOString()).run();
}

export const pushDeviceRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();
const invalid = { error: "invalid_request", display_summary: "Invalid request" };

pushDeviceRoutes.put("/device/push-token", async c => {
  let value: unknown;
  try {
    const body = await c.req.text();
    if (body.length > 8192) return c.json(invalid, 400);
    value = JSON.parse(body);
  } catch {
    return c.json(invalid, 400);
  }
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return c.json(invalid, 400);
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length !== 1 || typeof record.token !== "string" || record.token.length < 1 || record.token.length > 4096 || /\s/.test(record.token)) return c.json(invalid, 400);
    const token = record.token;
    const deviceId = c.get("deviceId");
    const userId = c.get("userId");
    const generation = crypto.randomUUID();
    const now = new Date().toISOString();
    const cutoff = new Date(Date.now() - PUSH_REGISTRATION_TTL_MS).toISOString();
    const results = await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM push_devices WHERE device_id = ? AND user_id = ? AND updated_at <= ?").bind(deviceId, userId, cutoff),
      c.env.DB.prepare("DELETE FROM push_devices WHERE token = ? AND device_id <> ? AND EXISTS (SELECT 1 FROM devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL)").bind(token, deviceId, deviceId, userId),
      c.env.DB.prepare(`INSERT INTO push_devices (device_id,user_id,token,generation,registered_at,updated_at)
        SELECT id,user_id,?,?,?,? FROM devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL
        ON CONFLICT(device_id) DO UPDATE SET user_id=excluded.user_id, token=excluded.token,
        generation=CASE WHEN push_devices.token=excluded.token AND push_devices.user_id=excluded.user_id THEN push_devices.generation ELSE excluded.generation END,
        registered_at=CASE WHEN push_devices.token=excluded.token AND push_devices.user_id=excluded.user_id THEN push_devices.registered_at ELSE excluded.registered_at END,
        updated_at=excluded.updated_at RETURNING generation`).bind(token, generation, now, now, deviceId, userId),
    ]);
    const row = results[2]?.results[0] as { generation: string } | undefined;
    if (!row) return c.json({ error: "unauthorized", display_summary: "Unauthorized" }, 401);
    return c.json({ generation: row.generation });
  } catch {
    return c.json({ error: "internal_error", display_summary: "Request failed" }, 500);
  }
});
pushDeviceRoutes.delete("/device/push-token", async c => {
  try {
    const generation = c.req.query("generation");
    if (!generation || generation.length > 128) return c.json(invalid, 400);
    const statement = c.env.DB.prepare("DELETE FROM push_devices WHERE device_id = ? AND user_id = ? AND generation = ?").bind(c.get("deviceId"), c.get("userId"), generation);
    await statement.run();
    return c.body(null, 204);
  } catch {
    return c.json({ error: "internal_error", display_summary: "Request failed" }, 500);
  }
});
