import { afterEach, expect, it, vi } from "vitest";
import { app } from "../../src/index";
import { sha256Hex } from "../../src/auth";
import type { Env } from "../../src/types/env";
import type { UndoEntry } from "../../src/types/sinks";
import { mockKv } from "../helpers/mockKv";
import { mockFetch } from "../helpers/mockFetch";

afterEach(() => vi.unstubAllGlobals());

it("uses REST for pre-migration Undo records and preserves their provider IDs and old fields", async () => {
  const env = { PIPELINE_KV: mockKv() } as Env;
  await env.PIPELINE_KV.put("oauth:google:access_token:legacy", "token");
  await env.PIPELINE_KV.put("apikey:" + await sha256Hex("watch"), JSON.stringify({ userId: "legacy", active: true }));
  const entries: UndoEntry[] = [
    { domain: "tasks", op: "create", container_id: "legacy-list", external_id: "legacy-task", before_snapshot: null, undone: false },
    { domain: "tasks", op: "delete", container_id: "legacy-list", external_id: "deleted-task", undone: false,
      before_snapshot: { id: "deleted-task", title: "Trash", due: "2026-12-16T00:00:00.000Z", notes: "[7:00 PM]" } },
    { domain: "calendar", op: "update", container_id: "primary", external_id: "old-event", undone: false,
      before_snapshot: { id: "old-event", summary: "Dinner",
        start: { dateTime: "2026-12-16T19:00:00-05:00", timeZone: "America/New_York" },
        end: { dateTime: "2026-12-16T19:30:00-05:00", timeZone: "America/New_York" } } },
  ];
  await env.PIPELINE_KV.put("undo:legacy:cap_legacy", JSON.stringify(entries));
  const fetch = mockFetch([
    {
      method: "DELETE", url: "https://tasks.googleapis.com/tasks/v1/lists/legacy-list/tasks/legacy-task",
      response: new Response(null, { status: 204 }),
    },
    {
      method: "POST", url: "https://tasks.googleapis.com/tasks/v1/lists/legacy-list/tasks",
      response: async request => {
        expect(await request.json()).toEqual({ title: "Trash", due: "2026-12-16T00:00:00.000Z", notes: "[7:00 PM]" });
        return Response.json({ id: "restored" });
      },
    },
    {
      method: "PATCH", url: "https://www.googleapis.com/calendar/v3/calendars/primary/events/old-event",
      response: async request => {
        expect(await request.json()).toMatchObject({
          summary: "Dinner", start: { dateTime: "2026-12-16T19:00:00-05:00", timeZone: "America/New_York" },
        });
        return Response.json({ id: "old-event" });
      },
    },
  ]);
  const undo = () => app.request("/v1/capture/cap_legacy", {
    method: "DELETE", headers: { Authorization: "Bearer watch" },
  }, env);
  expect(await (await undo()).json()).toEqual({ capture_id: "cap_legacy", undone: true, reverted_count: 3 });
  expect(await (await undo()).json()).toEqual({ capture_id: "cap_legacy", undone: true, reverted_count: 0 });
  fetch.assertCalls(3);
});
