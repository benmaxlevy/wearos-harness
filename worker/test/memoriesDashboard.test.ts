import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../src/index";
import { sha256Hex } from "../src/auth";
import { createSession } from "../src/db";
import { getMemory, listMemories } from "../src/memories/repository";
import type { Env } from "../src/types/env";
import { createMockD1 } from "./helpers/mockD1";

describe("Memories dashboard", () => {
  let db: D1Database;
  let dispose: () => Promise<void>;
  let env: Env;
  const orig = Object.getOwnPropertyDescriptor(crypto.subtle, "timingSafeEqual");
  beforeAll(async () => {
    Object.defineProperty(crypto.subtle, "timingSafeEqual", {
      configurable: true, value: (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]),
    });
    ({ db, dispose } = await createMockD1());
    env = { DB: db, GEMINI_API_KEY: "test", GEMINI_MODEL: "test", GOOGLE_CLIENT_ID: "test", GOOGLE_CLIENT_SECRET: "test" };
    for (const user of ["alice", "bob"]) {
      await db.prepare("INSERT INTO users(user_id,google_sub,created_at,updated_at) VALUES(?,?,?,?)").bind(user, user, "2026-01-01", "2026-01-01").run();
      await createSession(db, {
        id: user, user_id: user, token_hash: await sha256Hex(user), csrf_token: `csrf-${user}`,
        expires_at: "2099-01-01T00:00:00.000Z", created_at: "2026-01-01T00:00:00.000Z",
      });
    }
  });
  afterAll(async () => {
    await dispose?.();
    if (orig) Object.defineProperty(crypto.subtle, "timingSafeEqual", orig);
    else Reflect.deleteProperty(crypto.subtle, "timingSafeEqual");
  });
  const request = (path: string, user?: string, fields?: Record<string, string>) => app.request(path, {
    method: fields ? "POST" : "GET",
    headers: { ...(user ? { Cookie: `setup_session=${user}` } : {}), ...(fields ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    ...(fields ? { body: new URLSearchParams(fields) } : {}),
  }, env);
  it("supports signed-in CRUD, filtering, escaped rendering, conflict and permanent deletion", async () => {
    const base = "/setup/notes";
    expect((await request(base)).status).toBe(302);
    const form = { csrf_token: "csrf-alice", title: "Avery <script>alert(1)</script>", content: "Cashew allergy", tags: "Food, Avery" };
    expect((await request(`${base}/new`, "alice", { ...form, csrf_token: "invalid" })).status).toBe(403);
    expect((await request(`${base}/new`, "alice", form)).status).toBe(303);
    const memory = (await listMemories(db, "alice"))[0]!;
    expect(memory.tags).toEqual(["Food", "Avery"]);
    // The old detail URL continues to address the same record, and both routes
    // share the same storage even after an edit through the new route.
    const legacy = `/setup/memories/${memory.memoryId}`;
    expect((await request(legacy, "alice")).status).toBe(200);
    expect(await (await request(legacy, "alice")).text()).toContain("Cashew allergy");
    const list = await request(`${base}?tag=food`, "alice");
    expect(list.status).toBe(200);
    expect(await list.text()).toContain("&lt;script&gt;");
    expect(await (await request(base, "bob")).text()).not.toContain("Cashew allergy");
    expect((await request(`${base}/${memory.memoryId}`, "bob")).status).toBe(404);
    const url = `${base}/${memory.memoryId}`;
    expect((await request(url, "alice", { ...form, version: "1", content: "Cashew and walnut allergy" })).status).toBe(303);
    expect(await (await request(legacy, "alice")).text()).toContain("Cashew and walnut allergy");
    const conflict = await request(url, "alice", { ...form, version: "1", content: "My preserved draft" });
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toContain("My preserved draft");
    const search = await request(`${base}?q=walnut`, "alice");
    expect(search.status).toBe(200);
    expect(await search.text()).toContain("walnut allergy");
    expect((await request(`${url}/delete`, "alice")).status).toBe(200);
    expect(await getMemory(db, "alice", memory.memoryId)).not.toBeNull();
    expect((await request(`${url}/delete`, "bob", { csrf_token: "csrf-bob", version: "2" })).status).toBe(404);
    expect((await request(`${url}/delete`, "alice", { csrf_token: "csrf-alice", version: "2" })).status).toBe(303);
    expect(await getMemory(db, "alice", memory.memoryId)).toBeNull();
  });
});
